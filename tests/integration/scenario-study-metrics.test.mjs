import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, stat, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { extractPortableCli } from './portable-workspace-cli.mjs';
import { projectWorkspaceScenarioStudyResult, readWorkspaceScenarioStudyCollect, readWorkspaceScenarioStudyResult,
  sealScenarioStudyPlan } from '../../packages/core/src/scenario-study.mjs';
import { stableHash } from '../../packages/core/src/hash.ts';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';

const fixtures = new URL('../../docs/results/2026/11-26/scenario-reply-trajectory/', import.meta.url);
const load = async name => JSON.parse(await readFile(new URL(name, fixtures), 'utf8'));
const { record: archived } = await load('verify-input.json');
const { trajectoryGates: [{ scenarioId, variantId, span }], ...previous } = archived.plan;
const reference = 'Verify booking before changing it.\n\nUse Manage booking to choose a date.';
const candidate = 'Verify booking before changing it.\n\nOur team can help.';
const wording = { id: 'wording', scenarioId, variantId, span, reference, metric: 'levenshtein_similarity',
  implementationVersion: 1, minimumCandidateScore: 60, maximumScoreDrop: 10 };
const binding = { provider: 'local', model: 'synthetic-vectors', dimensions: 2, revision_sha256: 'b'.repeat(64) };
const meaning = { ...wording, id: 'meaning', metric: 'embedding_cosine_from_vectors', minimumCandidateScore: 70, binding };
const digest = value => createHash('sha256').update(value).digest('hex');
const evidence = (arm, text, vector) => ({
  schema: 'open-evals-embedding-pair-v1', request_id: 'synthetic-' + arm, binding, input_tokens: 0,
  output_sha256: digest(text), reference_sha256: digest(reference), output_vector: vector, reference_vector: [0, 5],
});
const metricEvidence = { meaning: {
  baseline: evidence('baseline', reference, [0, 5]),
  candidate: evidence('candidate', candidate, [4, 3]),
} };

test('portable study and release replay veto scoped metric regressions even when both campaign verdicts pass',
  { timeout: 60_000 }, async t => {
    const engineWheel = process.env.OPEN_EVALS_TEST_INSTALLED_ENGINE;
    const frozenArchive = process.env.OPEN_EVALS_TEST_FROZEN_WORKERS;
    const distributionPin = process.env.OPEN_EVALS_TEST_ENGINE_PIN;
    const portable = await extractPortableCli(t, { engineWheel, frozenArchive });
    const systemVerifier = engineWheel ? portable.file('open-evals-workers/apps/cli/bin/open-evals.mjs') : portable.executable;
    const python = process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12';
    let input = 0;
    async function invoke(operation, value, expected = 0) {
      const path = portable.file(`input-${++input}.json`);
      await writeFile(path, JSON.stringify(value), { mode: 0o600 });
      const args = operation[0] === 'engine' ? operation : ['system', 'campaign-study-' + operation[0]];
      const result = await portable.invoke([...args, path], {
        OPEN_EVALS_PYTHON: python,
      });
      assert.equal(result.code, expected, result.stderr);
      return result.stdout ? JSON.parse(result.stdout) : undefined;
    }
    const requestFor = (metricGates, receipts) => {
      const { plan, planFingerprint } = sealScenarioStudyPlan({ ...previous, schema: 'open-evals-scenario-study-plan-v4', metricGates });
      return { plan, expectedPlanFingerprint: planFingerprint, ...(receipts ? { metricEvidence: receipts } : {}) };
    };
    const request = requestFor([wording, meaning], metricEvidence);
    const collect = { ...request, sources: archived.sources };
    const projectionRequest = { plan: request.plan, expectedPlanFingerprint: request.expectedPlanFingerprint,
      expectedSourceFingerprints: { baseline: archived.sources.baseline.fingerprint, candidate: archived.sources.candidate.fingerprint },
      sources: archived.sources };
    const projectionInput = portable.file('embedding-selection.json'), projectionOutput = portable.file('embedding-inputs.json');
    await writeFile(projectionInput, JSON.stringify(projectionRequest), { mode: 0o600 });
    const projectionRun = await portable.invoke(['system', 'campaign-study-embedding-inputs', projectionInput, '--out', projectionOutput]);
    assert.equal(projectionRun.code, 0, projectionRun.stderr);
    assert.equal(projectionRun.stdout, '');
    assert.equal((await stat(projectionOutput)).mode & 0o777, 0o600);
    const projection = JSON.parse(await readFile(projectionOutput, 'utf8'));
    assert.deepEqual(projection.gates.map(gate => [gate.id, gate.baseline.capture.output, gate.candidate.capture.output]), [
      ['meaning', reference, candidate],
    ]);
    assert.deepEqual(projection.gates[0].candidate.turns, [{ turn: 1, targetSequence: 6 }, { turn: 2, targetSequence: 10 }]);
    const token = 'local-study-embedding-test-token';
    let createWorker = createSystemWorker, engine, engineOrigin, expectedWheel;
    if (distributionPin) {
      assert.ok(engineWheel && frozenArchive);
      const module = name => pathToFileURL(portable.file('open-evals-workers/apps/cli/src/system/' + name + '.mjs'));
      ({ createSystemWorker: createWorker } = await import(module('server')));
      const { attestSystemEngine } = await import(module('registry'));
      engine = await attestSystemEngine(distributionPin);
      expectedWheel = JSON.parse(await readFile(distributionPin, 'utf8')).wheel_sha256;
      const server = spawn(python, ['-I', '-B', '-m', 'open_evals_engine', 'serve', '--port', '0', '--system-verifier',
        systemVerifier, '--distribution-pin', distributionPin], {
        cwd: portable.child.cwd, env: { PATH: process.env.PATH, OPEN_EVALS_PYTHON: python, OPEN_EVALS_ENGINE_TOKEN: token },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      const exited = once(server, 'exit');
      t.after(async () => { if (server.exitCode === null && server.signalCode === null) server.kill(); await exited; });
      const [ready] = await Promise.race([once(server.stdout, 'data', { signal: AbortSignal.timeout(10000) }),
        exited.then(() => { throw new Error('Installed engine worker exited before startup'); })]);
      const address = /127\.0\.0\.1:\d+/.exec(String(ready))?.[0];
      assert.ok(address);
      engineOrigin = 'http://' + address;
    }
    const worker = createWorker({ token, scenarioRegistry: {}, engine });
    worker.listen(0, '127.0.0.1');
    await once(worker, 'listening');
    t.after(() => new Promise(resolve => { worker.closeAllConnections(); worker.close(resolve); }));
    const systemOrigin = `http://127.0.0.1:${worker.address().port}`;
    const endpoint = systemOrigin + '/v1/scenario-campaign-runs/studies/embedding-inputs';
    const post = (body, bearer) => fetch(endpoint, { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: 'Bearer ' + bearer,
    }, body: JSON.stringify(body) });
    assert.equal((await post(projectionRequest, 'wrong')).status, 401);
    assert.equal((await post({ ...projectionRequest, expectedSourceFingerprints: {
      ...projectionRequest.expectedSourceFingerprints, candidate: 'e'.repeat(64),
    } }, token)).status, 422);
    const projectionResponse = await post(projectionRequest, token);
    assert.equal(projectionResponse.status, 200);
    assert.equal(projectionResponse.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await projectionResponse.json(), projection);
    if (engineOrigin) {
      for (const origin of [engineOrigin, systemOrigin]) {
        const capabilities = await fetch(origin + '/v1/capabilities', { headers: { Authorization: 'Bearer ' + token } });
        assert.equal(capabilities.status, 200);
        assert.equal((await capabilities.json()).distribution.wheelSha256, expectedWheel);
      }
    }

    const assemblyOutput = portable.file('metric-evidence.json');
    await invoke(['engine', 'embeddings-assemble-study', '--projection-fingerprint', projection.fingerprint, '--out', assemblyOutput],
      { projection, receipts: metricEvidence });
    assert.equal((await stat(assemblyOutput)).mode & 0o777, 0o600);
    collect.metricEvidence = JSON.parse(await readFile(assemblyOutput, 'utf8'));
    assert.deepEqual(collect.metricEvidence, metricEvidence);
    const alternate = structuredClone(projection);
    alternate.gates[0].candidate.capture.output = reference;
    const unused = portable.file('rejected-evidence.json');
    await invoke(['engine', 'embeddings-assemble-study', '--projection-fingerprint', projection.fingerprint, '--out', unused],
      { projection: alternate, receipts: metricEvidence }, 2);
    await invoke(['engine', 'embeddings-assemble-study', '--projection-fingerprint', projection.fingerprint, '--out', unused],
      { projection, receipts: { meaning: { ...metricEvidence.meaning, candidate: metricEvidence.meaning.baseline } } }, 2);
    await assert.rejects(stat(unused), { code: 'ENOENT' });
    const record = await invoke(['collect'], collect, 3);
    assert.equal(record.comparison.decision, 'pass');
    assert.equal(record.decision, 'fail');
    assert.deepEqual(record.metricReport.gates.map(({ baseline, candidate, outcome }) => [baseline, candidate, outcome]), [
      [100, 61.1111, 'score_drop_exceeded'],
      [100, 60, 'threshold_failed'],
    ]);
    assert.equal(record.metricReport.evidenceFingerprint, stableHash(metricEvidence, 64));
    const verify = { expectedPlanFingerprint: request.expectedPlanFingerprint, expectedRecordFingerprint: record.fingerprint,
      record, metricEvidence };
    const verified = await invoke(['verify'], verify);
    assert.deepEqual(verified, { verified: true, decision: 'fail', fingerprint: record.fingerprint,
      planFingerprint: request.expectedPlanFingerprint });
    const approval = readWorkspaceScenarioStudyCollect(request);
    const projected = projectWorkspaceScenarioStudyResult(record, approval, archived.sources);
    assert.equal(Object.hasOwn(projected, 'sources'), false);
    assert.equal(Object.hasOwn(projected, 'metricEvidence'), false);
    assert.deepEqual(readWorkspaceScenarioStudyResult(projected, approval), {
      decision: 'fail', fingerprint: record.fingerprint, planFingerprint: request.expectedPlanFingerprint,
    });
    assert.throws(() => readWorkspaceScenarioStudyResult({ ...projected, decision: 'pass' }, approval));

    const stale = structuredClone(metricEvidence);
    stale.meaning.candidate.output_sha256 = digest(reference);
    const wrongText = await invoke(['collect'], { ...collect, metricEvidence: stale }, 3);
    assert.deepEqual(wrongText.metricReport.gates.map(row => [row.candidate, row.outcome]), [
      [61.1111, 'score_drop_exceeded'], [null, 'unavailable'],
    ]);
    await invoke(['verify'], { ...verify, metricEvidence: stale }, 2);
    const edited = structuredClone(record);
    edited.metricReport.gates[0].candidate = 100;
    const { fingerprint: oldPin, ...body } = edited;
    edited.fingerprint = stableHash(body, 64);
    await invoke(['verify'], { ...verify, expectedRecordFingerprint: edited.fingerprint, record: edited }, 2);

    async function release(studyRequest, study, expected) {
      const draft = await load('release-draft.json');
      const target = studyRequest.plan.baseline.campaignId;
      draft.comparison_plans[target].plan_fingerprint = studyRequest.expectedPlanFingerprint;
      const releasePlan = await invoke(['engine', 'release-evidence-plan'], draft);
      const evidence = {
        ...releasePlan, impact: draft.impact, calibrations: {}, comparisons: { [target]: {
          record: study, expected_plan_fingerprint: studyRequest.expectedPlanFingerprint,
          expected_record_fingerprint: study.fingerprint, metric_evidence: metricEvidence,
        } },
      };
      const report = await invoke(['engine', 'release-evidence-check', '--system-verifier', systemVerifier], evidence, expected);
      if (engineOrigin) {
        const response = await fetch(engineOrigin + '/v1/release/evidence/check', { method: 'POST', headers: {
          'Content-Type': 'application/json', Authorization: 'Bearer ' + token,
        }, body: JSON.stringify(evidence), signal: AbortSignal.timeout(20000) });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), report);
      }
      assert.equal(report.comparisons[target].source_fingerprint, study.fingerprint);
      return report;
    }
    const rejected = await release(request, record, 3);
    assert.equal(rejected.decision, 'fail');
    const permitted = requestFor([{ ...wording, maximumScoreDrop: 40 },
      { ...meaning, minimumCandidateScore: 60, maximumScoreDrop: 40 }], metricEvidence);
    const passing = await invoke(['collect'], { ...permitted, sources: archived.sources });
    assert.equal(passing.decision, 'pass');
    const accepted = await release(permitted, passing, 0);
    assert.equal(accepted.decision, 'pass');
    t.diagnostic(JSON.stringify({ projection: projection.fingerprint, blockedStudy: record.fingerprint, blockedRelease: rejected.fingerprint,
      passingStudy: passing.fingerprint, passingRelease: accepted.fingerprint, metricReport: record.metricReport }));
  });
