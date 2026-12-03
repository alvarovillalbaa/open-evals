import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { openAIDecisionsPreferenceJudge } from '../../../../packages/adapters/src/openai-decisions.ts';
import { readBytes, writePrivateBytes } from '../private-files.ts';
import { readPairwiseRequest, runPairwiseEngine } from './pairwise-judge.mjs';
import { parseSystemJson, SystemWorkerError } from './registry.mjs';

const usage = 'open-evals system pairwise-study <study.json|-> --archive <directory> [--qualification-plan <file> --qualification-fingerprint <pin>] (--execute [--max-new-calls <n>] [--concurrency <1-8>] | --replay [--qualification-evidence-out <file> (--human-review-request <file> | --release-projection <file> --projection-fingerprint <pin>)])';
const suiteInputLimit = 4_194_304;
const sha = /^[a-f0-9]{64}$/;
const encoded = value => Buffer.from(JSON.stringify(value) + '\n');
const invalid = () => new SystemWorkerError(422, 'invalid_pairwise_study_archive');

async function syncDirectory(path) {
  const directory = await open(path, 'r');
  try { await directory.sync(); }
  finally { await directory.close(); }
}

async function readJournalFile(path) {
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  return info ? readBytes(path, 4096, true) : null;
}

async function openArchive(path, manifest, execute, qualificationPin) {
  const directory = resolve(path);
  let created = false;
  if (execute) {
    try { await mkdir(directory, { mode: 0o700 }); created = true; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const info = await lstat(directory);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid())) throw invalid();
  const actual = await realpath(directory);
  const marker = join(actual, 'study.json');
  const study = {
    plan_fingerprint: manifest.plan_fingerprint,
    manifest_fingerprint: manifest.fingerprint,
  };
  const identity = encoded({ schema: 'open-evals-pairwise-study-state-v1', ...study });
  const qualifiedIdentity = pin => encoded({
    schema: 'open-evals-pairwise-study-state-v2',
    ...study,
    qualification_plan_fingerprint: pin,
  });
  if (created) {
    await writePrivateBytes(marker, qualificationPin ? qualifiedIdentity(qualificationPin) : identity);
  }
  const stored = await readJournalFile(marker);
  if (!stored) throw invalid();
  if (stored.equals(identity)) {
    if (execute && qualificationPin) {
      throw new SystemWorkerError(422, 'pairwise_study_qualification_not_preregistered');
    }
  } else {
    let pin;
    try { pin = parseSystemJson(stored)?.qualification_plan_fingerprint; }
    catch { throw invalid(); }
    if (typeof pin !== 'string' || !sha.test(pin) || !stored.equals(qualifiedIdentity(pin))) throw invalid();
    if ((execute || qualificationPin) && qualificationPin !== pin) {
      throw new SystemWorkerError(422, 'pairwise_study_qualification_pin_mismatch');
    }
  }
  if (execute) {
    // A competing runner can see the marker before its creator has synced the parent.
    await syncDirectory(actual);
    await syncDirectory(dirname(actual));
  }
  return actual;
}

function archiveJobs(directory, manifest) {
  return manifest.jobs.map(job => {
    if (!sha.test(job.view_id) || !sha.test(job.job_fingerprint)) throw invalid();
    return {
      ...job,
      reservation: join(directory, job.view_id + '.reserved.json'),
      receipt: join(directory, job.view_id + '.receipt.json'),
      reservationBytes: encoded({
        schema: 'open-evals-pairwise-study-reservation-v1',
        view_id: job.view_id,
        job_fingerprint: job.job_fingerprint,
      }),
    };
  });
}

async function readProgress(jobs) {
  const receipts = {};
  const reserved = new Set();
  for (const job of jobs) {
    // A published receipt always has its reservation. Read it first to tolerate another process completing this job.
    const receipt = await readJournalFile(job.receipt);
    const claim = await readJournalFile(job.reservation);
    if (claim) {
      if (!claim.equals(job.reservationBytes)) throw invalid();
      reserved.add(job.view_id);
    }
    if (receipt) {
      if (!claim) throw invalid();
      receipts[job.view_id] = parseSystemJson(receipt);
    }
  }
  return { receipts, reserved };
}

async function dispatchWaves(study, directory, available, { budget, concurrency, judge }) {
  for (let cursor = 0; cursor < available.length && budget > 0;) {
    const wave = available.slice(cursor, cursor + Math.min(budget, concurrency));
    cursor += wave.length;
    const batch = await runPairwiseEngine('pairwise-judge-views', { ...study, view_ids: wave.map(job => job.view_id) });
    if (batch.schema !== 'open-evals-pairwise-judge-views-v1' ||
        batch.plan_fingerprint !== study.expected_plan_fingerprint ||
        !Array.isArray(batch.jobs) || batch.jobs.length !== wave.length ||
        wave.some((job, index) => batch.jobs[index]?.view?.id !== job.view_id ||
          batch.jobs[index]?.fingerprint !== job.job_fingerprint)) throw invalid();

    const claims = [];
    for (const [index, job] of wave.entries()) {
      if (await writePrivateBytes(job.reservation, job.reservationBytes) === 'created') {
        claims.push({ job, view: batch.jobs[index] });
      }
    }
    if (claims.length === 0) continue;
    budget -= claims.length;
    await syncDirectory(directory);

    const results = await Promise.allSettled(claims.map(async ({ job, view }) => {
      let receipt;
      try { receipt = await judge(view, AbortSignal.timeout(60_000)); }
      catch { return false; }
      await writePrivateBytes(job.receipt, encoded(receipt));
      return true;
    }));
    await syncDirectory(directory);
    const error = results.find(result => result.status === 'rejected');
    if (error) throw error.reason;
    // A provider error leaves its claim in doubt and stops dispatch of subsequent waves.
    if (results.some(result => !result.value)) break;
  }
}

async function fullQualificationEvidence(reviewPath, input, record) {
  const human_review_request = parseSystemJson(await readBytes(reviewPath, suiteInputLimit));
  const review = await runPairwiseEngine('human-review-plan', human_review_request);
  if (review.fingerprint !== input.study.expected_human_plan_fingerprint) {
    throw new SystemWorkerError(422, 'calibration_suite_pairwise_review_source_mismatch');
  }
  return { record, fingerprint: record.fingerprint, input, human_review_request };
}

async function writeQualificationEvidence(out, evidence) {
  const bytes = encoded(evidence);
  if (bytes.length > suiteInputLimit) {
    throw new SystemWorkerError(422, 'paired_calibration_suite_input_too_large');
  }
  const destination = resolve(out);
  if (await writePrivateBytes(destination, bytes) === 'unchanged' &&
      !(await readBytes(destination, suiteInputLimit, true)).equals(bytes)) throw invalid();
  await syncDirectory(dirname(destination));
}

export async function executePairwiseStudy(args, {
  key = process.env.OPENAI_API_KEY, transport, stdout = text => process.stdout.write(text),
} = {}) {
  const { positionals, values, tokens } = parseArgs({
    args, tokens: true, allowPositionals: true, options: {
      archive: { type: 'string' }, execute: { type: 'boolean' }, replay: { type: 'boolean' },
      'max-new-calls': { type: 'string' },
      concurrency: { type: 'string' },
      'qualification-plan': { type: 'string' },
      'qualification-fingerprint': { type: 'string' },
      'human-review-request': { type: 'string' },
      'release-projection': { type: 'string' },
      'projection-fingerprint': { type: 'string' },
      'qualification-evidence-out': { type: 'string' },
    },
  });
  const options = tokens.filter(token => token.kind === 'option').map(token => token.name);
  const maximum = values['max-new-calls'];
  const concurrency = values.concurrency;
  const qualification = values['qualification-plan'];
  const qualificationPin = values['qualification-fingerprint'];
  const reviewSource = values['human-review-request'];
  const releaseProjection = values['release-projection'];
  const projectionPin = values['projection-fingerprint'];
  const evidenceOutput = values['qualification-evidence-out'];
  const compact = releaseProjection !== undefined || projectionPin !== undefined;
  if (positionals.length !== 1 || !values.archive || !!values.execute === !!values.replay ||
      new Set(options).size !== options.length || (maximum !== undefined &&
        (!values.execute || !/^[1-9][0-9]{0,2}$/.test(maximum) || Number(maximum) > 256)) ||
      (concurrency !== undefined && (!values.execute || !/^[1-8]$/.test(concurrency))) ||
      ((qualification !== undefined || qualificationPin !== undefined) &&
        (!qualification || !sha.test(qualificationPin ?? ''))) ||
      (compact && (!releaseProjection || !sha.test(projectionPin ?? '') || reviewSource !== undefined)) ||
      ((reviewSource !== undefined || evidenceOutput !== undefined || compact) &&
        (!values.replay || !qualification || !evidenceOutput || (!compact && !reviewSource)))) {
    throw new SystemWorkerError(422, usage);
  }
  if (values.execute && !key?.trim()) throw new SystemWorkerError(422, 'Set OPENAI_API_KEY for OpenAI Decisions');
  const request = parseSystemJson(await readPairwiseRequest(positionals[0]));
  const { human_reviews = {}, ...study } = request;
  const plan = qualification ? parseSystemJson(await readBytes(qualification, 131_072)) : null;
  if (values.execute && qualification) {
    const checked = await runPairwiseEngine('pairwise-judge-qualification-plan', {
      schema: 'open-evals-pairwise-qualification-request-v1',
      study, groups: plan?.groups, policy: plan?.policy,
    });
    if (checked.fingerprint !== qualificationPin || !isDeepStrictEqual(checked, plan)) {
      throw new SystemWorkerError(422, 'pairwise_qualification_plan_pin_mismatch');
    }
  }
  const manifest = await runPairwiseEngine('pairwise-judge-manifest', study);
  const directory = await openArchive(values.archive, manifest, values.execute, qualificationPin);
  const jobs = archiveJobs(directory, manifest);
  if (values.replay && qualification) {
    const { receipts } = await readProgress(jobs);
    const input = {
      plan, expected_qualification_fingerprint: qualificationPin,
      study: { ...study, human_reviews, receipts },
    };
    const report = await runPairwiseEngine('pairwise-judge-qualify', input);
    if (evidenceOutput && compact) {
      const projection = parseSystemJson(await readBytes(releaseProjection, suiteInputLimit));
      const portable = { projection, expected_projection_fingerprint: projectionPin, receipts, human_reviews };
      const replayed = await runPairwiseEngine('pairwise-release-replay', portable);
      if (replayed.fingerprint !== report.fingerprint) throw invalid();
      await writeQualificationEvidence(evidenceOutput, {
        ...portable, record: report, fingerprint: report.fingerprint,
      });
    } else if (evidenceOutput) {
      await writeQualificationEvidence(evidenceOutput, await fullQualificationEvidence(reviewSource, input, report));
    }
    stdout(JSON.stringify(report) + '\n');
    return report.decision === 'qualified' ? 0 : 3;
  }
  const collect = async () => {
    const progress = await readProgress(jobs);
    return { ...progress, report: await runPairwiseEngine('pairwise-judge-resolve',
      { ...study, human_reviews, receipts: progress.receipts }) };
  };
  let progress = await collect();
  if (values.execute) {
    await dispatchWaves(study, directory, jobs.filter(job => !progress.reserved.has(job.view_id)), {
      budget: maximum === undefined ? jobs.length : Number(maximum),
      concurrency: concurrency === undefined ? 1 : Number(concurrency),
      judge: openAIDecisionsPreferenceJudge({ key, transport }),
    });
    progress = await collect();
  }
  const unresolved = jobs.filter(job => progress.reserved.has(job.view_id) &&
    !Object.hasOwn(progress.receipts, job.view_id)).map(job => job.view_id);
  stdout(JSON.stringify({
    schema: 'open-evals-pairwise-study-progress-v1',
    manifest_fingerprint: manifest.fingerprint,
    planned: jobs.length,
    reserved: progress.reserved.size,
    received: Object.keys(progress.receipts).length,
    in_doubt_view_ids: unresolved,
    report: progress.report,
  }) + '\n');
  return progress.report.status === 'pending' ? 3 : 0;
}
