import { createHash } from 'node:crypto';
import { mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { criterionCitationSource, criterionJudgeInstructions, isCriterionJudgeProtocol, lineCriteriaJudgeProtocolV4,
  parseCriteriaVerdict, passesScenario, repeatJudge, scenarioJudgeEvidence } from '../../../../packages/core/src/scenario-run.ts';
import { readCampaign, replayCampaign } from './archive.mjs';
import { gateway, gatewayModels, gatewayReservation } from './gateway.mjs';

const version = 'scenario-rejudge-v1';
const attemptsPerCase = 4;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const save = (file, data) => writeFile(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });

async function prepare(directory, runIds, judge, protocol, budgetMicrousd) {
  if (!gatewayModels.has(judge) || !isCriterionJudgeProtocol(protocol) ||
      !Number.isSafeInteger(budgetMicrousd) || budgetMicrousd < 1) throw new Error('Invalid rejudge model, protocol, or budget');
  const archive = await readCampaign(directory);
  const ids = runIds ?? archive.original.map(row => row.runId);
  const selected = new Set(ids);
  if (!ids.length || ids.length !== selected.size) throw new Error('Select at least one archived run ID without duplicates');
  const stored = new Map(archive.original.map(row => [row.runId, row]));
  if (stored.size !== archive.original.length) throw new Error('Archive has duplicate run IDs');
  const work = [];
  const instructions = criterionJudgeInstructions[protocol];
  for (const row of await replayCampaign(archive)) {
    if (!selected.has(row.runId)) continue;
    const original = stored.get(row.runId);
    const scenario = archive.plan.scenarios.find(item => item.id === row.scenarioId);
    if (row.replay !== 'verified' || original.status !== 'scored' || !scenario ||
        row.scenarioHash !== digest(scenario) || row.targetPromptHash !== digest(archive.plan.targetInstructions) ||
        original.passed !== row.passed || !isDeepStrictEqual(original.verdict, row.verdict) ||
        !isDeepStrictEqual(original.transcript, row.transcript)) throw new Error(`Could not verify archived case ${row.runId}`);
    const evidence = scenarioJudgeEvidence(scenario, row.transcript, protocol);
    const pinned = { runId: row.runId, scenarioId: scenario.id, targetModel: row.model, evidenceSha256: digest(evidence),
      reservedPerAttemptMicrousd: gatewayReservation(judge, instructions, evidence) };
    work.push({ row, scenario, evidence, pinned });
  }
  if (work.length !== ids.length) throw new Error('One or more archived run IDs were not found');
  const maximumReservationMicrousd = work.reduce((total, item) => total + item.pinned.reservedPerAttemptMicrousd * attemptsPerCase, 0);
  const seal = { version, source: archive.fingerprints, judge, protocol, instructions,
    attemptsPerCase, budgetMicrousd, maximumReservationMicrousd, cases: work.map(item => item.pinned) };
  return { root: archive.root, work, seal, sha256: digest(seal) };
}

async function score(prepared, directory) {
  const journalText = await readFile(join(directory, 'events.jsonl'), 'utf8');
  const events = journalText.trim().split('\n').map(JSON.parse);
  const { seal, work } = prepared;
  const observations = new Map(work.map(item => [item.row.runId, new Map()]));
  const receipts = new Map();
  for (const event of events) {
    if (event.type === 'provider-usage') {
      if (event.providerResponseId) {
        if (receipts.has(event.providerResponseId)) throw new Error('Duplicate Gateway response receipt');
        receipts.set(event.providerResponseId, event);
      }
      continue;
    }
    const attempts = observations.get(event.runId);
    if (event.type !== 'judge-observation' || !attempts || !Number.isSafeInteger(event.attempt) ||
        event.attempt < 0 || event.attempt >= attemptsPerCase || attempts.has(event.attempt) ||
        !['received', 'failed'].includes(event.status)) throw new Error('Unexpected judge observation');
    attempts.set(event.attempt, event);
  }
  const observedIds = new Set();
  const results = [];
  for (const { row, scenario, evidence } of work) {
    const criterionCount = scenario.evaluation.success_criteria.length;
    const citationSource = criterionCitationSource(seal.protocol, row.transcript);
    const scenarioThreshold = scenario.evaluation.threshold ?? 0;
    const observationsForRow = observations.get(row.runId);
    if (observationsForRow.size !== attemptsPerCase) throw new Error('Incomplete judge observation journal');
    const attempts = Array.from({ length: attemptsPerCase }, (_, at) => {
      const event = observationsForRow.get(at);
      if (event.status === 'failed') return { attempt: at, status: 'provider_failure' };
      const { reply } = event;
      const receipt = receipts.get(reply?.requestId);
      if (!receipt || observedIds.has(reply.requestId) || receipt.stage !== 'judge' || receipt.model !== seal.judge ||
          reply.provider !== 'vercel-ai-gateway' || receipt.inputTokens !== reply.inputTokens ||
          receipt.outputTokens !== reply.outputTokens) throw new Error('Judge reply is missing a distinct matching Gateway receipt');
      observedIds.add(reply.requestId);
      try {
        if (reply.model !== seal.judge || typeof reply.output !== 'string' || reply.output.length > 32_000) throw new Error('Invalid judge reply or model');
        const verdict = parseCriteriaVerdict(reply.output, row.transcript.length, criterionCount, citationSource);
        return { attempt: at, status: 'scored', requestId: reply.requestId, verdict };
      } catch {
        return { attempt: at, status: 'invalid_verdict', requestId: reply.requestId };
      }
    });
    const [initial, ...repeats] = attempts;
    let calibration = null;
    if (repeats.every(item => item.status === 'scored')) {
      let index = 1;
      calibration = await repeatJudge({ judge: async () => observationsForRow.get(index++).reply, instructions: seal.instructions,
        evidence, transcriptLength: row.transcript.length, attempts: 3, minimumAgreement: 1, maximumScoreRange: 10,
        scenarioThreshold, criterionCount, citationSource });
    }
    results.push({ runId: row.runId, scenarioId: row.scenarioId, targetModel: row.model,
      original: { score: row.verdict.score, passed: row.passed, judgeRequestId: row.judgeRequestId },
      passed: initial.status === 'scored' ? passesScenario(initial.verdict, scenarioThreshold) : null, attempts, calibration });
  }
  const usage = { responses: receipts.size, inputTokens: 0, outputTokens: 0, estimatedMicrousd: 0 };
  for (const receipt of receipts.values()) {
    for (const key of ['inputTokens', 'outputTokens', 'estimatedMicrousd']) {
      if (!Number.isSafeInteger(receipt[key]) || receipt[key] < 0) throw new Error('Invalid Gateway usage receipt');
      usage[key] += receipt[key];
    }
  }
  return { planSha256: prepared.sha256, journalSha256: createHash('sha256').update(journalText).digest('hex'), usage, results };
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    'run-id': { type: 'string', multiple: true }, judge: { type: 'string' }, 'judge-protocol': { type: 'string' },
    'budget-usd': { type: 'string' }, concurrency: { type: 'string' }, execute: { type: 'boolean' },
    out: { type: 'string' }, replay: { type: 'boolean' },
  } });
  if (positionals.length !== 1) throw new Error('Pass one archived campaign directory');
  const [directory] = positionals;
  if (values.replay) {
    if (Object.keys(values).length !== 1) throw new Error('Pass only the rejudge archive and --replay');
    const plan = await json(join(directory, 'plan.json'));
    if (plan.seal?.version !== version || digest(plan.seal) !== plan.sha256 || typeof plan.sourceDirectory !== 'string') {
      throw new Error('Invalid rejudge plan seal');
    }
    const seal = plan.seal;
    const prepared = await prepare(resolve(directory, plan.sourceDirectory), seal.cases.map(item => item.runId), seal.judge, seal.protocol, seal.budgetMicrousd);
    if (prepared.sha256 !== plan.sha256) throw new Error('The source campaign or judge inputs no longer match the sealed plan');
    const computed = await score(prepared, directory);
    if (!isDeepStrictEqual(computed, await json(join(directory, 'results.json')))) throw new Error('Rejudge results differ from offline replay');
    console.log(JSON.stringify({ verified: computed.results.length, planSha256: plan.sha256 }));
    return;
  }
  if (Boolean(values.execute) !== Boolean(values.out)) throw new Error('Pass --execute and --out new-directory together');
  if (!/^\d+(\.\d{1,6})?$/.test(values['budget-usd'] ?? '5')) throw new Error('Choose a positive dollar reservation with up to six decimal places');
  const budget = Math.round(Number(values['budget-usd'] ?? '5') * 1_000_000);
  const concurrency = Number(values.concurrency ?? '1');
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 6) throw new Error('Concurrency must be 1–6');
  const prepared = await prepare(directory, values['run-id'], values.judge ?? 'anthropic/claude-haiku-4.5',
    values['judge-protocol'] ?? lineCriteriaJudgeProtocolV4, budget);
  const { seal, sha256, work } = prepared;
  if (seal.maximumReservationMicrousd > budget) throw new Error('The sealed rejudge plan exceeds the reservation ceiling');
  if (!values.execute) { console.log(JSON.stringify({ sha256, seal }, null, 2)); return; }
  const key = process.env.AI_GATEWAY_API_KEY;
  if (!key) throw new Error('Set AI_GATEWAY_API_KEY for the credited Gateway team');
  await mkdir(values.out, { mode: 0o700 });
  await save(join(values.out, 'plan.json'), { sha256, seal, sourceDirectory: relative(await realpath(values.out), prepared.root) });
  const journal = await open(join(values.out, 'events.jsonl'), 'wx', 0o600);
  let writes = Promise.resolve();
  const append = event => {
    writes = writes.then(async () => { await journal.write(JSON.stringify(event) + '\n'); await journal.sync(); });
    return writes;
  };
  const judge = gateway(key, budget, event => append({ type: 'provider-usage', ...event }))(seal.judge);
  let next = 0;
  try {
    const worker = async () => {
      while (next < work.length) {
        const { row, evidence } = work[next++];
        for (let attempt = 0; attempt < attemptsPerCase; attempt++) {
          let reply;
          try { reply = await judge({ stage: 'judge', instructions: seal.instructions, input: evidence, signal: AbortSignal.timeout(60_000) }); }
          catch { /* Preserve a failed attempt alongside completed siblings. */ }
          await append({ type: 'judge-observation', runId: row.runId, attempt,
            ...(reply ? { status: 'received', reply } : { status: 'failed' }) });
        }
      }
    };
    const jobs = await Promise.allSettled(Array.from({ length: concurrency }, worker));
    for (const job of jobs) if (job.status === 'rejected') throw job.reason;
    const result = await score(prepared, values.out);
    await save(join(values.out, 'results.json'), result);
    const completed = result.results.filter(row => row.attempts[0].status === 'scored' && row.calibration).length;
    console.log(JSON.stringify({ sha256, planned: work.length, completed }));
    if (completed !== work.length) process.exitCode = 3;
  } finally { await journal.close(); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
