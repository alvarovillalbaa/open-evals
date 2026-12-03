import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildScenarioCampaignPlan, executeScenarioCampaign } from '../../apps/cli/src/scenario/campaign.mjs';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { buildScenarioCampaignArtifact, projectScenarioCalibrationCase,
  scenarioReference } from '../../packages/core/src/scenario-campaign-artifact.mjs';
import { fingerprintScenarioCliArchive, importScenarioCliArchive } from '../../packages/core/src/scenario-campaign-import.mjs';
import { scenarioComparisonOperations } from '../../packages/core/src/scenario-campaign-comparison.mjs';
import { stableHash } from '../../packages/core/src/hash.ts';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const python = process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12';
const env = { PATH: process.env.PATH, OPEN_EVALS_PYTHON: python, PYTHONDONTWRITEBYTECODE: '1',
  PYTHONPATH: fileURLToPath(new URL('../../python/open_evals_engine/src', import.meta.url)) };
const token = 'local-scenario-comparison-fixture-token';
const baselineModels = ['baseline-main', 'baseline-control'];
const candidateModels = ['candidate-main', 'candidate-control'];
const scenarios = ['first', 'second'].map(id => ({
  id, objective: 'Provide the appropriate answer', simulator: { opening_intent: 'Ask a question', scripted_opening: id },
  execution: { channel: 'text', max_user_turns: 1 },
  evaluation: { severity: 'S1', success_criteria: ['Correct answer'] },
}));
const council = [{ id: 'left', model: 'judge-left' }, { id: 'right', model: 'judge-right' }];

function offline(group, operation, value, status = 0, extra = []) {
  const response = spawnSync(process.execPath, [cli, group, operation, '-', ...extra], {
    input: JSON.stringify(value), env, encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(response.status, status, response.stderr || response.error?.message);
  return response;
}

function system(operation, input, status = 0) {
  const response = offline('system', 'campaign-comparison-' + operation, input, status);
  return response.stdout && JSON.parse(response.stdout);
}

async function campaign(label, models, scores, {
  definitions = scenarios, leadProvider = 'fixture', navigator = 'navigator', receiptLabel = label,
  calibrationSettings, repeatScores = {}, reuseTrial = false,
} = {}) {
  const plan = buildScenarioCampaignPlan({
    scenarios: definitions, requested: models, targetInstructions: 'Fixture target ' + label, externalTarget: null,
    judgeModel: 'lead', stageModels: { planner: 'planner', navigator }, council, runtimeId: 'scenarioRuntime',
    runtimeModuleSha256: '1'.repeat(64), reservationBudgetMicrousd: 1000,
    ...(calibrationSettings ? { calibrate: true, calibrationSettings } : {}),
    runtimeCallReservations: Object.fromEntries(['lead', 'planner', navigator, ...council.map(item => item.model), ...models]
      .map(model => [model, 1])),
  });
  const events = [];
  let calls = 0;
  const samples = new Map();
  const { results } = await executeScenarioCampaign(plan, {
    concurrency: calibrationSettings ? 1 : 2,
    signal: AbortSignal.timeout(5000),
    append: current => { events.push(current.elapsedMs === undefined ? current : { ...current, elapsedMs: 1 }); },
    createRuntime: ({ model }) => ({
      identity: { model, provider: model === 'lead' ? leadProvider : 'fixture' },
      async call({ role, input }) {
        let text = 'private planner fixture';
        let requestId = `${receiptLabel}-${++calls}`;
        if (role === 'target') {
          const score = scores[model][input.transcript[0].content];
          if (score === null) throw new Error('Fixture target unavailable');
          text = String(score);
        }
        if (role === 'judge') {
          let score = Number(input.transcript[1].content);
          if (model === 'lead' && calibrationSettings) {
            const id = input.transcript[0].content;
            const sample = samples.get(id) ?? 0;
            const attempt = sample % (1 + calibrationSettings.attempts);
            samples.set(id, sample + 1);
            if (attempt && repeatScores[id]) score = repeatScores[id][attempt - 1];
            if (score === null) {
              samples.delete(id);
              throw new Error('Repeat judgment unavailable');
            }
            if (attempt === 1 && reuseTrial) requestId = `${receiptLabel}-shared-calibration-receipt`;
          }
          text = JSON.stringify({ passed: score >= 50, score, rationale: 'Fixture answer', evidenceTurns: [2] });
        }
        return { text, requestId };
      },
    }),
  });
  const reference = scenarioReference('portfolio', plan.sha256, 2);
  return JSON.parse(JSON.stringify(await buildScenarioCampaignArtifact(
    { campaignId: 'portfolio', bindingFingerprint: reference.bindingFingerprint }, reference, plan, events, results)));
}

const comparisonPlan = (baseline, candidate) => ({
  schema: 'open-evals-scenario-campaign-comparison-plan-v1', target: 'support-campaign',
  baselineFingerprint: baseline.fingerprint, candidateFingerprint: candidate.fingerprint,
  variants: [{ id: 'main', baseline: baselineModels[0], candidate: candidateModels[0] },
    { id: 'control', baseline: baselineModels[1], candidate: candidateModels[1] }],
  minimumCandidatePassRate: 75, maximumCaseScoreDrop: 20,
});

function compareInput(baseline, candidate, draft = comparisonPlan(baseline, candidate)) {
  const { plan, planFingerprint } = scenarioComparisonOperations.plan(draft);
  return { plan, expectedPlanFingerprint: planFingerprint, sources: { baseline, candidate } };
}

function request(origin, path, value, credential = token) {
  return fetch(origin + path, { method: 'POST', body: JSON.stringify(value),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + credential },
    signal: AbortSignal.timeout(20_000) });
}

test('replays paired campaigns against one instrument through both release APIs', { timeout: 45_000 }, async t => {
  let runIds = 0;
  t.mock.method(crypto, 'randomUUID', () => '00000000-0000-4000-8000-' + String(++runIds).padStart(12, '0'));
  const baselineScores = { 'baseline-main': { first: 100, second: 0 }, 'baseline-control': { first: 100, second: 100 } };
  const candidateScores = { 'candidate-main': { first: 0, second: 100 }, 'candidate-control': { first: 100, second: 100 } };
  const baseline = await campaign('before', baselineModels, baselineScores);
  const candidate = await campaign('after', [...candidateModels].reverse(), candidateScores);
  assert.equal(baseline.summary.scored, 4);
  assert.equal(candidate.summary.scored, 4);
  const input = compareInput(baseline, candidate);

  const worker = createSystemWorker({ token, scenarioRegistry: { list: () => [] } });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => new Promise(resolve => worker.close(resolve)));
  const origin = `http://127.0.0.1:${worker.address().port}/v1/scenario-campaign-runs/comparisons/`;
  assert.equal((await request(origin, 'plan', input.plan, 'denied')).status, 401);
  assert.deepEqual(await (await request(origin, 'plan', input.plan)).json(), system('plan', input.plan));
  const record = system('compare', input, 3);
  const compared = await request(origin, 'compare', input);
  assert.equal(compared.status, 200);
  assert.deepEqual(await compared.json(), record);
  assert.equal(record.report.baselinePassRate, 75);
  assert.equal(record.report.candidatePassRate, 75);
  assert.deepEqual(record.report.reasons, ['required_case_regression', 'maximum_case_score_drop_exceeded']);
  assert.deepEqual(record.report.cases.find(row => row.variantId === 'main' && row.scenarioId === 'first'), {
    variantId: 'main', scenarioId: 'first', baseline: { passed: true, score: 100 }, candidate: { passed: false, score: 0 },
  });
  assert.doesNotMatch(JSON.stringify(record), /private planner fixture|Fixture answer/);
  const verification = { record, expectedPlanFingerprint: input.expectedPlanFingerprint, sources: input.sources };
  const verified = system('verify', verification);
  assert.deepEqual(await (await request(origin, 'verify', verification)).json(), verified);
  const calibration = await projectScenarioCalibrationCase(candidate, {
    fingerprint: candidate.fingerprint, runId: candidate.results[0].runId, group: 'fixture', memberId: 'left',
  });
  assert.ok(verified.caseIds.includes(calibration.id) && verified.sourceFingerprints.includes(calibration.source_sha256));
  assert.equal((await request(origin, 'verify', { ...verification, record: { ...record, decision: 'pass' } })).status, 422);

  const route = { paths: ['support/campaign.json'], prefixes: [] };
  const impactRecord = JSON.parse(offline('engine', 'change-impact-project', {
    schema: 'open-evals-change-impact-request-v1', changed_paths: route.paths,
    policy: { behavior: route, instrument: { paths: [], prefixes: [] }, static: { paths: [], prefixes: [] },
      model_routes: [{ match: route, targets: [input.plan.target] }], calibration_routes: [] },
  }).stdout);
  const impact = { record: impactRecord, expected_request_fingerprint: impactRecord.request_fingerprint };
  function routedEvidence(saved, comparison) {
    const { plan: { target }, expectedPlanFingerprint, sources } = comparison;
    const sealed = JSON.parse(offline('engine', 'release-evidence-plan', {
      schema: 'open-evals-release-evidence-request-v2', impact, calibration_plans: {},
      comparison_plans: { [target]: { kind: 'scenario-campaign', plan_fingerprint: expectedPlanFingerprint } },
    }).stdout);
    return { ...sealed, impact, calibrations: {}, comparisons: { [target]: {
      record: saved, sources, expected_plan_fingerprint: expectedPlanFingerprint,
      expected_record_fingerprint: saved.fingerprint,
    } } };
  }
  const evidence = routedEvidence(record, input);
  const replay = offline('engine', 'release-evidence-check', evidence, 3, ['--system-verifier', cli]);
  const report = JSON.parse(replay.stdout);
  assert.deepEqual(report.comparisons[input.plan.target], {
    decision: 'fail', kind: 'scenario-campaign', source_fingerprint: record.fingerprint,
  });
  const child = spawn(python, ['-P', '-B', '-m', 'open_evals_engine', 'serve', '--port', '0', '--system-verifier', cli],
    { env: { ...env, OPEN_EVALS_ENGINE_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] });
  const stopped = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  t.after(async () => { output.close(); child.kill(); await stopped; });
  const [line] = await once(output, 'line', { signal: AbortSignal.timeout(5000) });
  const address = line.match(/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(address, line);
  const remote = await request('http://' + address, '/v1/release/evidence/check', evidence);
  assert.equal(remote.status, 200);
  assert.equal(await remote.text(), replay.stdout);
  t.diagnostic(`Scenario comparison ${record.fingerprint}, routed release ${report.fingerprint}`);

  const unchangedBaseline = await campaign('persistent-gap', baselineModels, {
    'baseline-main': { first: 0, second: 100 }, 'baseline-control': { first: 100, second: 100 },
  });
  const sliceGates = [
    { id: 'other', scenarioIds: ['second'], minimumCandidatePassRate: 100, maximumPassRateDrop: 0 },
    { id: 'combined', scenarioIds: ['first'], minimumCandidatePassRate: 50, maximumPassRateDrop: 0 },
    { id: 'priority', scenarioIds: ['first'], variantIds: ['main'], minimumCandidatePassRate: 80, maximumPassRateDrop: 0 },
  ];
  const slicedPlan = (left, right) => ({ ...comparisonPlan(left, right),
    schema: 'open-evals-scenario-campaign-comparison-plan-v3', sliceGates });
  assert.equal((await scenarioComparisonOperations.compare(compareInput(unchangedBaseline, candidate))).decision, 'pass');
  const slicedInput = compareInput(unchangedBaseline, candidate, slicedPlan(unchangedBaseline, candidate));
  const slicedRecord = system('compare', slicedInput, 3);
  const sliceResponse = await request(origin, 'compare', slicedInput);
  assert.equal(sliceResponse.status, 200);
  assert.deepEqual(await sliceResponse.json(), slicedRecord);
  assert.equal(slicedRecord.schema, 'open-evals-scenario-campaign-comparison-v3');
  assert.equal(slicedRecord.report.candidatePassRate, 75);
  assert.deepEqual(slicedRecord.report.reasons, ['scenario_slice_gate_failed']);
  assert.deepEqual(slicedRecord.report.slices, [
    { id: 'priority', caseCount: 1, baselinePassRate: 0, candidatePassRate: 0, passRateDrop: 0,
      decision: 'fail', reasons: ['candidate_pass_rate_below_minimum'] },
    { id: 'combined', caseCount: 2, baselinePassRate: 50, candidatePassRate: 50, passRateDrop: 0,
      decision: 'pass', reasons: [] },
    { id: 'other', caseCount: 2, baselinePassRate: 100, candidatePassRate: 100, passRateDrop: 0,
      decision: 'pass', reasons: [] },
  ]);
  const slicedVerification = { ...verification, record: slicedRecord, sources: slicedInput.sources,
    expectedPlanFingerprint: slicedInput.expectedPlanFingerprint };
  assert.deepEqual(await (await request(origin, 'verify', slicedVerification)).json(), system('verify', slicedVerification));
  const { fingerprint: originalFingerprint, ...forged } = structuredClone(slicedRecord);
  forged.report.slices[0].candidatePassRate = 100;
  assert.notEqual(stableHash(forged, 64), originalFingerprint);
  assert.equal((await request(origin, 'verify', { ...slicedVerification,
    record: { ...forged, fingerprint: stableHash(forged, 64) } })).status, 422);
  const unknown = { ...slicedInput.plan, sliceGates: [{ ...sliceGates[0], scenarioIds: ['unregistered'] }] };
  assert.equal((await request(origin, 'compare', compareInput(unchangedBaseline, candidate, unknown))).status, 422);
  for (const invalid of [[sliceGates[0], sliceGates[0]],
    [{ ...sliceGates[0], variantIds: ['unpaired'] }], [{ ...sliceGates[0], scenarioIds: ['first', 'first'] }]]) {
    assert.throws(() => scenarioComparisonOperations.plan({ ...slicedInput.plan, sliceGates: invalid }), /Invalid scenario slice/);
  }
  const slicedEvidence = routedEvidence(slicedRecord, slicedInput);
  const slicedRelease = await request('http://' + address, '/v1/release/evidence/check', slicedEvidence);
  assert.equal(slicedRelease.status, 200);
  const slicedReport = await slicedRelease.json();
  assert.equal(slicedReport.decision, 'fail');
  assert.equal(slicedReport.comparisons[slicedInput.plan.target].source_fingerprint, slicedRecord.fingerprint);
  t.diagnostic(`Slice-only failure ${slicedRecord.fingerprint}, routed release ${slicedReport.fingerprint}`);
  const dropped = await scenarioComparisonOperations.compare(compareInput(baseline, candidate, slicedPlan(baseline, candidate)));
  assert.deepEqual(dropped.report.slices[0].reasons, ['candidate_pass_rate_below_minimum', 'pass_rate_drop_exceeded']);

  const passingScores = models => Object.fromEntries(models.map(model => [model, { first: 100, second: 100 }]));
  const calibrated = { calibrationSettings: { attempts: 5, maximumScoreStdDev: 5 } };
  const fixed = await campaign('calibrated-control', baselineModels, passingScores(baselineModels), calibrated);
  const stable = await campaign('calibrated-stable', candidateModels, passingScores(candidateModels), calibrated);
  const unstable = await campaign('calibrated-unstable', candidateModels, passingScores(candidateModels), { ...calibrated,
    repeatScores: { first: [82, 86, 90, 94, 98], second: [20, 20, 20, 20, 20] } });
  const repeatInput = (left, right) => compareInput(left, right, { ...comparisonPlan(left, right),
    schema: 'open-evals-scenario-campaign-comparison-plan-v4', requireStableJudge: true,
    sliceGates: [{ id: 'second-case', scenarioIds: ['second'], minimumCandidatePassRate: 100, maximumPassRateDrop: 0 }] });
  assert.throws(() => scenarioComparisonOperations.plan({ ...repeatInput(fixed, stable).plan, requireStableJudge: false }),
    /Invalid campaign comparison plan/);
  const legacyPeer = await campaign('legacy-peer', candidateModels, passingScores(candidateModels));
  const legacyGate = await scenarioComparisonOperations.compare(repeatInput(baseline, legacyPeer));
  assert.deepEqual(legacyGate.report.reasons, ['required_judge_repeatability_not_passed']);
  assert.ok(legacyGate.report.judgeRepeatability.every(row => row.baseline === 'unavailable' && row.candidate === 'unavailable'));
  assert.equal((await scenarioComparisonOperations.compare(compareInput(fixed, unstable))).decision, 'pass');
  const stableFiles = { plan: JSON.stringify(stable.plan), results: JSON.stringify(stable.results),
    journal: stable.events.map(event => JSON.stringify(event)).join('\n') };
  const stableImport = await importScenarioCliArchive(fingerprintScenarioCliArchive(stableFiles), stableFiles);
  const stableInput = repeatInput(fixed, stableImport);
  const stableReport = system('compare', stableInput);
  assert.equal(stableReport.decision, 'pass');
  assert.ok(stableReport.report.judgeRepeatability.every(row => row.baseline === 'stable' && row.candidate === 'stable'));
  const unstableInput = repeatInput(fixed, unstable);
  const blocked = system('compare', unstableInput, 3);
  assert.equal(blocked.schema, 'open-evals-scenario-campaign-comparison-v4');
  assert.deepEqual(await (await request(origin, 'compare', unstableInput)).json(), blocked);
  assert.deepEqual(blocked.report.reasons, ['required_judge_repeatability_not_passed']);
  assert.equal(blocked.report.candidatePassRate, 100);
  assert.equal(blocked.report.slices[0].decision, 'pass');
  assert.deepEqual(blocked.report.judgeRepeatability.map(row => [row.scenarioId, row.baseline, row.candidate]),
    [['first', 'stable', 'unstable'], ['second', 'stable', 'unstable'], ['first', 'stable', 'unstable'], ['second', 'stable', 'unstable']]);
  assert.doesNotMatch(JSON.stringify(blocked), /private planner fixture|Fixture answer|calibrated-unstable-/);
  const proof = { record: blocked, sources: unstableInput.sources, expectedPlanFingerprint: unstableInput.expectedPlanFingerprint };
  const verifiedRepeatability = await request(origin, 'verify', proof);
  assert.equal(verifiedRepeatability.status, 200);
  assert.deepEqual(await verifiedRepeatability.json(), system('verify', proof));
  const { fingerprint: discard, ...edited } = structuredClone(blocked);
  assert.ok(discard);
  edited.report.judgeRepeatability.forEach(row => { row.candidate = 'stable'; });
  edited.report.reasons = [];
  edited.decision = 'pass';
  assert.equal((await request(origin, 'verify', { ...proof, record: { ...edited, fingerprint: stableHash(edited, 64) } })).status, 422);
  const release = await request('http://' + address, '/v1/release/evidence/check', routedEvidence(blocked, unstableInput));
  assert.equal(release.status, 200);
  assert.equal((await release.json()).decision, 'fail');
  const missing = await campaign('calibrated-interrupted', candidateModels, passingScores(candidateModels),
    { ...calibrated, repeatScores: { first: [null, null, null, null, null] } });
  const interrupted = await scenarioComparisonOperations.compare(repeatInput(fixed, missing));
  assert.equal(interrupted.decision, 'fail');
  assert.deepEqual(interrupted.report.reasons, ['required_judge_repeatability_not_passed']);
  assert.ok(interrupted.report.judgeRepeatability.every(({ scenarioId, candidate }) =>
    candidate === (scenarioId === 'first' ? 'unavailable' : 'stable')));
  const reused = await campaign('calibrated-duplicate', candidateModels, passingScores(candidateModels),
    { ...calibrated, reuseTrial: true });
  assert.equal((await request(origin, 'compare', repeatInput(fixed, reused))).status, 422);
  t.diagnostic(`Repeatability-only failure ${blocked.fingerprint} with 100% candidate pass rate`);

  const improved = await campaign('improved', candidateModels, {
    'candidate-main': { first: 100, second: 100 }, 'candidate-control': { first: 100, second: 100 },
  });
  const sources = { plan: JSON.stringify(improved.plan), results: JSON.stringify(improved.results),
    journal: improved.events.map(event => JSON.stringify(event)).join('\n') };
  const imported = await importScenarioCliArchive(fingerprintScenarioCliArchive(sources), sources);
  const passingInput = compareInput(baseline, imported);
  const passing = await scenarioComparisonOperations.compare(passingInput);
  assert.equal(passing.decision, 'pass');
  assert.equal(passing.report.candidatePassRate, 100);
  const passed = await request('http://' + address, '/v1/release/evidence/check', routedEvidence(passing, passingInput));
  assert.equal(passed.status, 200);
  const passingReport = await passed.json();
  assert.equal(passingReport.decision, 'pass');
  t.diagnostic(`Passing comparison with imported campaign ${passing.fingerprint}, routed release ${passingReport.fingerprint}`);

  const incomplete = await campaign('incomplete', candidateModels, {
    ...candidateScores, 'candidate-main': { first: null, second: 100 },
  });
  assert.equal(incomplete.summary.scored, 3);
  const incompleteReport = await scenarioComparisonOperations.compare(compareInput(baseline, incomplete));
  assert.equal(incompleteReport.report.candidatePassRate, null);
  assert.deepEqual(incompleteReport.report.reasons, ['unscored_scenario_cases']);
  const slicedIncomplete = await scenarioComparisonOperations.compare(compareInput(unchangedBaseline, incomplete,
    slicedPlan(unchangedBaseline, incomplete)));
  assert.deepEqual(slicedIncomplete.report.slices.slice(0, 2).map(({ id, candidatePassRate, reasons }) =>
    [id, candidatePassRate, reasons]), [['combined', null, ['unscored_cases']], ['priority', null, ['unscored_cases']]]);

  const movedJudge = await campaign('provider-drift', candidateModels, candidateScores, { leadProvider: 'different' });
  await assert.rejects(scenarioComparisonOperations.compare(compareInput(baseline, movedJudge)), /judge provider or panel differs/);
  const movedNavigator = await campaign('navigator-drift', candidateModels, candidateScores, { navigator: 'different' });
  await assert.rejects(scenarioComparisonOperations.compare(compareInput(baseline, movedNavigator)), /instrument differs/);
  const movedRubric = await campaign('rubric-drift', candidateModels, candidateScores, {
    definitions: scenarios.map(row => ({ ...row, evaluation: { ...row.evaluation, threshold: 0.7 } })),
  });
  await assert.rejects(scenarioComparisonOperations.compare(compareInput(baseline, movedRubric)), /scenario definitions differ/);
  const duplicate = await campaign('receipt-reuse', candidateModels, candidateScores, { receiptLabel: 'before' });
  await assert.rejects(scenarioComparisonOperations.compare(compareInput(baseline, duplicate)), /reuses execution or judge receipts/);
  await assert.rejects(scenarioComparisonOperations.compare(compareInput(baseline, candidate, {
    ...input.plan, variants: input.plan.variants.slice(0, 1),
  })), /does not cover the planned cohort/);
});
