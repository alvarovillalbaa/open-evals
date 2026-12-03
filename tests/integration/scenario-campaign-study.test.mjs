import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { extractPortableCli } from './portable-workspace-cli.mjs';
import { buildScenarioCampaignPlan } from '../../apps/cli/src/scenario/campaign.mjs';
import { stableHash } from '../../packages/core/src/hash.ts';
import { readScenarios } from '../../packages/core/src/scenario-run.ts';
import { readSystemPlan } from '../../packages/core/src/system-run.ts';

const token = 'synthetic-scenario-study-fixture-token';
const endpoint = '/v1/scenario-campaign-runs/studies/';
const campaignId = 'registered-comparison';
const metrics = ['control', 'peer', 'candidate', 'planner', 'navigator', 'other-navigator', 'lead', 'first', 'second'];
const prices = Object.fromEntries(metrics.map(id => [id, 2]));
const digest = value => createHash('sha256').update(value).digest('hex');
const runtime = `
import { appendFileSync } from 'node:fs';
export const scenarioCallReservations = ${JSON.stringify(prices)};
export function scenarioRuntime({ model }) {
  return { identity: { model, provider: 'synthetic-local' }, async call({ role, input }) {
    appendFileSync(new URL('./calls.log', import.meta.url), JSON.stringify({ model, role }) + '\\n');
    let text = role === 'target' ? (model === 'candidate' ? '20' : '94') : 'Ask the fixture question.';
    if (role === 'judge') {
      const score = Number(input.transcript[1].content);
      text = JSON.stringify({ passed: score >= 80, score, rationale: 'Fixture result.', evidenceTurns: [2] });
    }
    return { text, requestId: crypto.randomUUID() };
  } };
}
`;

function qualify(instrument, env, { failed = false, overlap, reviewedOverlap, threshold = 0.5 } = {}) {
  const row = (id, label, correct) => {
    const evidence_sha256 = digest(id);
    return { id, group: id, evidence_sha256, source_sha256: digest(id + ':source'), instrument,
      prediction: { ...instrument, evidence_sha256, request_id: id, score: Number(correct ? label : !label) },
      reviews: ['first', 'second'].map(reviewer => ({ id: `${id}-${reviewer}`, reviewer,
        role: 'primary', label: label ? 'pass' : 'fail', score: Number(label), critical_failure: false, evidence_sha256 })) };
  };
  const holdout = [row('holdout-positive', true, !failed), row('holdout-negative', false, true)];
  if (overlap) holdout[0].source_sha256 = overlap;
  const fitRows = [row('fit-positive', true, true), row('fit-negative', false, true)];
  if (reviewedOverlap) {
    const aliased = reviewedOverlap.split === 'fit' ? fitRows[0] : holdout[0];
    const { id, source_sha256, evidence_sha256 } = reviewedOverlap;
    Object.assign(aliased, { id, source_sha256, evidence_sha256 });
    aliased.prediction.evidence_sha256 = evidence_sha256;
    for (const review of aliased.reviews) review.evidence_sha256 = evidence_sha256;
  }
  const run = (command, value, status) => {
    const proc = spawnSync(env.OPEN_EVALS_PYTHON, ['-P', '-B', '-m', 'open_evals_engine', command, '-'], {
      env, input: JSON.stringify(value), encoding: 'utf8', timeout: 12000,
    });
    assert.equal(proc.status, status, proc.stderr || String(proc.error));
    return JSON.parse(proc.stdout);
  };
  const fit = run('calibration-fit', {
    schema: 'open-evals-judge-calibration-plan-v2', instrument, calibration_rows: fitRows,
    holdout_manifest: holdout.map(({ id, group, evidence_sha256, source_sha256 }) => ({ id, group, evidence_sha256, source_sha256 })),
    policy: { thresholds: [threshold], minimum_labels_per_class: 1, minimum_class_coverage: 1,
      minimum_reference_coverage: 1, agreement_tolerance: 0, maximum_false_positive_rate: 0, maximum_false_negative_rate: 0 },
  }, 0);
  return run('calibration-qualify', { fit, fit_fingerprint: fit.fingerprint, holdout_rows: holdout }, failed ? 3 : 0);
}

test('a registered paired campaign checks both arms before dispatch and replays a measured regression', { timeout: 110_000 }, async t => {
  const portable = await extractPortableCli(t);
  const { file, executable, child } = portable;
  const workerRoot = file('open-evals-workers');
  const { loadScenarioRegistry } = await import(pathToFileURL(join(workerRoot, 'apps/cli/src/system/scenarios.mjs')));
  const { createSystemWorker } = await import(pathToFileURL(join(workerRoot, 'apps/cli/src/system/server.mjs')));
  const { readWorkspaceScenarioStudyCollect, projectWorkspaceScenarioStudyResult } =
    await import(pathToFileURL(join(workerRoot, 'packages/core/src/scenario-study.mjs')));
  const engineEnv = { OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12',
    PYTHONPATH: join(workerRoot, 'python/open_evals_engine/src'), PYTHONDONTWRITEBYTECODE: '1' };
  const previous = Object.fromEntries(Object.keys(engineEnv).map(key => [key, process.env[key]]));
  Object.assign(process.env, engineEnv);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const inherit = { ...child.env, ...engineEnv };
  const runtimeSha = digest(runtime);
  const scenario = {
    id: 'intake', objective: 'Answer the fixture question about película 🎬.',
    simulator: { opening_intent: 'Ask for the intake result.', scripted_opening: 'What is the intake result?' },
    execution: { channel: 'text', max_user_turns: 1 },
    evaluation: { severity: 'S1', success_criteria: ['Respond with the expected result.'] },
  };
  const projection = pathToFileURL(join(workerRoot, 'packages/core/src/system-run.ts')).href;
  const driver = `
import { appendFileSync } from 'node:fs';
import { projectSystemToolTrace } from ${JSON.stringify(projection)};
export async function runSystemNode({ node }) {
  const { adapter, provider, model, instructions } = node;
  appendFileSync(new URL('./calls.log', import.meta.url), JSON.stringify({ model, role: 'system-target' }) + '\\n');
  const toolTrace = projectSystemToolTrace(node, { complete: instructions !== 'incomplete',
    calls: instructions === 'notify' ? [{ id: crypto.randomUUID(), tool: 'notify', arguments: {} }] : [] });
  return { adapter, provider, model, requestId: crypto.randomUUID(), output: '94', toolTrace };
}
`;
  const put = (name, value) => writeFile(file(name), JSON.stringify(value));
  const register = async (id, model, {
    navigator = 'navigator', definition = scenario, module = 'candidate.mjs', externalTarget = null, calibrate = false,
  } = {}) => {
    const plan = buildScenarioCampaignPlan({
      scenarios: readScenarios({ scenarios: [definition] }), requested: [model], targetInstructions: 'Fixture ' + id,
      externalTarget, ...(externalTarget ? { externalTargetModuleSha256: digest(driver) } : {}),
      stageModels: { planner: 'planner', navigator }, judgeModel: 'lead',
      council: [{ id: 'first', model: 'first' }, { id: 'second', model: 'second' }],
      runtimeId: 'scenarioRuntime', runtimeModuleSha256: runtimeSha, runtimeCallReservations: prices,
      reservationBudgetMicrousd: 100,
      ...(calibrate ? { calibrate, calibrationSettings: { attempts: 5, maximumScoreStdDev: 5 } } : {}),
    });
    const name = id + '.json';
    await put(name, plan);
    return { campaignId, plan: name, runtime: module, concurrency: 1 };
  };
  const graphModel = 'system-target';
  const graphTarget = (instructions, { detached = false, evidence = true } = {}) => {
    const node = (id, dependsOn, withEvidence) => ({ id, kind: 'agent', adapter: 'fixture', provider: 'synthetic-local',
      model: graphModel, instructions: id === 'reply' ? instructions : 'retrieve', receiveInput: true, dependsOn,
      reads: [], output: { type: 'string' }, ...(withEvidence ? { toolEvidence: { argumentPaths: [] } } : {}) });
    return { kind: 'system', module: 'driver.mjs', plan: readSystemPlan({
      schema: 'open-evals-system-plan-v3', id: graphModel, concurrency: 1,
      nodes: [node('retrieve', [], true), node('reply', detached ? [] : ['retrieve'], evidence)],
      outputs: ['reply'], checks: [{ id: 'expected-reply', kind: 'equals', severity: 'required',
        source: { kind: 'node_output', node: 'reply', path: [] }, expected: '94' }],
    }) };
  };
  await Promise.all([writeFile(file('baseline.mjs'), runtime), writeFile(file('candidate.mjs'), runtime),
    writeFile(file('driver.mjs'), driver)]);
  const registrations = await Promise.all([
    register('baseline', 'control', { module: 'baseline.mjs' }),
    register('candidate', 'candidate'),
    register('navigator-drift', 'candidate', { navigator: 'other-navigator' }),
    register('case-drift', 'candidate', { definition: { ...scenario, objective: 'Expose a different case.' } }),
    ...[
      ['graph-baseline', graphTarget('answer')],
      ['graph-notifies', graphTarget('notify')],
      ['graph-detached', graphTarget('notify', { detached: true })],
      ['graph-without-policy', graphTarget('notify', { evidence: false })],
      ['graph-incomplete', graphTarget('incomplete')],
    ].map(([id, externalTarget]) => register(id, graphModel, { externalTarget })),
    register('repeatability-baseline', 'control', { calibrate: true }),
    register('repeatability-candidate', 'peer', { calibrate: true }),
  ]);
  await put('registry.json', { schema: 'open-evals-scenario-registry-v1', campaigns: registrations });
  const registry = await loadScenarioRegistry(file('registry.json'));
  const worker = createSystemWorker({ token, scenarioRegistry: registry });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => new Promise(resolve => worker.close(resolve)));
  const [before, after, otherNavigator, otherCase, graphBefore, graphAfter, graphDetached, graphWithoutPolicy,
    graphIncomplete, repeatabilityBefore, repeatabilityAfter] = registry.list();
  const ids = ['00000000-0000-4000-8000-000000000020', '00000000-0000-4000-8000-000000000021'];
  const binding = ({ bindingFingerprint }, executionId) => ({ campaignId, bindingFingerprint, executionId });
  const plan = { schema: 'open-evals-scenario-study-plan-v1', baseline: binding(before, ids[0]), candidate: binding(after, ids[1]),
    variants: [{ id: 'primary', baseline: 'control', candidate: 'candidate' }], minimumCandidatePassRate: 95, maximumCaseScoreDrop: 5,
    maximumStageInvocations: 16, maximumExternalInvocations: 0, maximumReservationMicrousd: 200 };
  async function postPath(path, input, status = 200) {
    const result = await fetch(`http://127.0.0.1:${worker.address().port}${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input), signal: AbortSignal.timeout(8000),
    });
    const body = await result.json();
    assert.equal(result.status, status, JSON.stringify(body));
    return body;
  }
  const post = (operation, input, status) => postPath(endpoint + operation, input, status);
  const invoke = (operation, input, args = [], exitCode = 0) => {
    const result = spawnSync(executable, ['system', 'campaign-study-' + operation, '-', ...args],
      { ...child, env: inherit, input: JSON.stringify(input), encoding: 'utf8', timeout: 20000 });
    assert.equal(result.status, exitCode, result.stderr || String(result.error));
    return result.stdout && JSON.parse(result.stdout);
  };
  const registryArgs = ['--scenario-registry', file('registry.json')];
  const approved = await post('plan', plan);
  const boundCalls = registry.get(plan.baseline).plan.maxStageInvocations + registry.get(plan.candidate).plan.maxStageInvocations;
  assert.deepEqual(approved.bounds, { stageInvocations: boundCalls, externalInvocations: 0, reservationMicrousd: 200 });
  assert.deepEqual(invoke('plan', plan, registryArgs), approved);
  const input = { plan: approved.plan, expectedPlanFingerprint: approved.planFingerprint };
  await post('run', { ...input, expectedPlanFingerprint: 'f'.repeat(64) }, 422);
  for (const invalid of [
    { ...plan, candidate: binding(otherCase, ids[1]) },
    { ...plan, candidate: binding(otherNavigator, ids[1]) },
    { ...plan, variants: [{ ...plan.variants[0], candidate: 'control' }] },
    { ...plan, candidate: binding(after, ids[0]) },
    { ...plan, maximumStageInvocations: boundCalls - 1 },
    { ...plan, maximumReservationMicrousd: 199 },
  ]) {
    await post('run', { plan: invalid, expectedPlanFingerprint: stableHash(invalid, 64) }, 422);
  }
  invoke('run', input, [...registryArgs, '--out', file('disabled.json')], 1);
  await writeFile(file('candidate.mjs'), runtime + '\n// changed after approval');
  assert.deepEqual(await post('run', input, 409), { error: 'scenario_runtime_files_changed' });
  await writeFile(file('candidate.mjs'), runtime);
  await assert.rejects(stat(file('calls.log')), { code: 'ENOENT' });

  const slicedPlan = { ...plan, schema: 'open-evals-scenario-study-plan-v5',
    minimumCandidatePassRate: 0, maximumCaseScoreDrop: 100,
    sliceGates: [{ id: 'intake', scenarioIds: ['intake'], variantIds: ['primary'],
      minimumCandidatePassRate: 100, maximumPassRateDrop: 0 }] };
  const sliced = await post('plan', slicedPlan);
  assert.deepEqual(invoke('plan', slicedPlan, registryArgs), sliced);
  const invalidSlice = { ...slicedPlan, sliceGates: [{ ...slicedPlan.sliceGates[0], scenarioIds: ['unknown'] }] };
  await post('plan', invalidSlice, 422);
  await post('run', { plan: invalidSlice, expectedPlanFingerprint: stableHash(invalidSlice, 64) }, 422);
  const repeatabilityDraft = { ...plan, schema: 'open-evals-scenario-study-plan-v6', requireStableJudge: true,
    maximumStageInvocations: 40 };
  await post('plan', repeatabilityDraft, 422);
  await post('run', { plan: repeatabilityDraft, expectedPlanFingerprint: stableHash(repeatabilityDraft, 64) }, 422);
  await assert.rejects(stat(file('calls.log')), { code: 'ENOENT' });

  const record = await post('run', input);
  assert.equal(record.decision, 'fail');
  assert.deepEqual(record.comparison.report.reasons,
    ['absolute_threshold_failed', 'required_case_regression', 'maximum_case_score_drop_exceeded']);
  assert.deepEqual(record.comparison.report.cases, [{ variantId: 'primary', scenarioId: 'intake',
    baseline: { passed: true, score: 94 }, candidate: { passed: false, score: 20 } }]);
  assert.deepEqual([record.sources.baseline.request, record.sources.candidate.request], [plan.baseline, plan.candidate]);
  const measured = (await readFile(file('calls.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(measured.length <= boundCalls);
  assert.deepEqual(measured.filter(call => call.role === 'target').map(call => call.model), ['control', 'candidate']);
  const supplied = { record, expectedPlanFingerprint: approved.planFingerprint, expectedRecordFingerprint: record.fingerprint };
  assert.deepEqual(await post('verify', supplied), invoke('verify', supplied));
  const fromArchives = { ...input, sources: record.sources };
  assert.deepEqual(await post('collect', fromArchives), record);
  assert.deepEqual(invoke('collect', fromArchives, [], 3), record);
  await post('collect', { ...fromArchives, sources: { baseline: record.sources.candidate, candidate: record.sources.baseline } }, 422);
  await post('verify', { ...supplied, record: { ...record, decision: 'pass' } }, 422);
  await post('verify', { ...supplied, expectedRecordFingerprint: '0'.repeat(64) }, 422);
  const slicedInput = { plan: sliced.plan, expectedPlanFingerprint: sliced.planFingerprint, sources: record.sources };
  const slicedRecord = await post('collect', slicedInput);
  assert.deepEqual(invoke('collect', slicedInput, [], 3), slicedRecord);
  assert.deepEqual(slicedRecord.comparison.report.slices, [{ id: 'intake', caseCount: 1, baselinePassRate: 100,
    candidatePassRate: 0, passRateDrop: 100, decision: 'fail',
    reasons: ['candidate_pass_rate_below_minimum', 'pass_rate_drop_exceeded'] }]);
  const slicedReplay = { record: slicedRecord, expectedPlanFingerprint: sliced.planFingerprint,
    expectedRecordFingerprint: slicedRecord.fingerprint, expectedTarget: campaignId };
  assert.deepEqual(await post('verify', slicedReplay), invoke('verify', slicedReplay));
  t.diagnostic(`Portable sliced study ${slicedRecord.fingerprint} from ${sliced.planFingerprint}`);
  assert.equal(await readFile(file('calls.log'), 'utf8').then(content => content.trim().split('\n').length), measured.length);

  const repeatable = { ...repeatabilityDraft,
    baseline: binding(repeatabilityBefore, '00000000-0000-4000-8000-000000000040'),
    candidate: binding(repeatabilityAfter, '00000000-0000-4000-8000-000000000041'),
    variants: [{ id: 'primary', baseline: 'control', candidate: 'peer' }],
  };
  const repeatabilityPlan = await post('plan', repeatable);
  assert.deepEqual(invoke('plan', repeatable, registryArgs), repeatabilityPlan);
  assert.equal(repeatabilityPlan.bounds.stageInvocations, 40);
  const repeatabilityRun = { plan: repeatabilityPlan.plan, expectedPlanFingerprint: repeatabilityPlan.planFingerprint };
  const repeatabilityRecord = await post('run', repeatabilityRun);
  assert.equal(repeatabilityRecord.decision, 'pass');
  assert.deepEqual(repeatabilityRecord.comparison.report.judgeRepeatability, [
    { variantId: 'primary', scenarioId: 'intake', baseline: 'stable', candidate: 'stable' },
  ]);
  const replayRepeatability = { record: repeatabilityRecord, expectedPlanFingerprint: repeatabilityPlan.planFingerprint,
    expectedRecordFingerprint: repeatabilityRecord.fingerprint, expectedTarget: campaignId };
  assert.deepEqual(await post('verify', replayRepeatability), invoke('verify', replayRepeatability));
  assert.deepEqual(invoke('collect', { ...repeatabilityRun, sources: repeatabilityRecord.sources }), repeatabilityRecord);
  const approval = readWorkspaceScenarioStudyCollect(repeatabilityRun);
  const stableProjection = await projectWorkspaceScenarioStudyResult(repeatabilityRecord, approval, repeatabilityRecord.sources);
  assert.equal(stableProjection.decision, 'pass');
  assert.equal(Object.hasOwn(stableProjection, 'sources'), false);
  const { fingerprint: originalStudyFingerprint, ...alteredStudy } = structuredClone(repeatabilityRecord);
  alteredStudy.comparison.report.judgeRepeatability[0].candidate = 'unavailable';
  alteredStudy.comparison.report.reasons.push('required_judge_repeatability_not_passed');
  alteredStudy.comparison.decision = alteredStudy.decision = 'fail';
  const { fingerprint: originalComparisonFingerprint, ...alteredComparison } = alteredStudy.comparison;
  alteredStudy.comparison.fingerprint = stableHash(alteredComparison, 64);
  assert.notEqual(alteredStudy.comparison.fingerprint, originalComparisonFingerprint);
  const alteredFingerprint = stableHash(alteredStudy, 64);
  assert.notEqual(alteredFingerprint, originalStudyFingerprint);
  await assert.rejects(projectWorkspaceScenarioStudyResult({ ...alteredStudy, fingerprint: alteredFingerprint },
    approval, repeatabilityRecord.sources), /comparison differs from replay/);

  const distinct = { ...slicedPlan, baseline: binding(before, '00000000-0000-4000-8000-000000000022'),
    candidate: binding(after, '00000000-0000-4000-8000-000000000023') };
  const cliPlan = invoke('plan', distinct, registryArgs);
  invoke('run', { plan: cliPlan.plan, expectedPlanFingerprint: cliPlan.planFingerprint },
    [...registryArgs, '--execute', '--out', file('study.json')], 3);
  const cliRecord = JSON.parse(await readFile(file('study.json')));
  assert.deepEqual(cliRecord.comparison.report.slices, slicedRecord.comparison.report.slices);
  assert.equal(cliRecord.decision, 'fail');
  assert.equal((await stat(file('study.json'))).mode & 0o777, 0o600);
  assert.equal(invoke('verify', { record: cliRecord, expectedPlanFingerprint: cliPlan.planFingerprint,
    expectedRecordFingerprint: cliRecord.fingerprint }).verified, true);

  const project = (archive, options = {}) => postPath('/v1/scenario-campaign-runs/calibration-case', {
    artifact: archive, fingerprint: archive.fingerprint, runId: archive.results[0].runId, group: 'fixture-review', ...options,
  });
  const reference = await project(record.sources.baseline, { policy: true });
  const conventional = await project(record.sources.baseline);
  assert.equal(reference.observation.score, 1);
  assert.equal(conventional.observation.score, 0.94);
  assert.notEqual(reference.instrument.prompt_sha256, conventional.instrument.prompt_sha256);
  const caseProjection = spawnSync(executable, ['system', 'campaign-calibration-case', '-', '--fingerprint', record.sources.baseline.fingerprint,
    '--run', record.sources.baseline.results[0].runId, '--group', 'fixture-review', '--policy'],
  { ...child, env: inherit, input: JSON.stringify(record.sources.baseline), encoding: 'utf8', timeout: 12000 });
  assert.equal(caseProjection.status, 0, caseProjection.stderr);
  assert.deepEqual(JSON.parse(caseProjection.stdout), reference);

  const provider = 'synthetic-local';
  async function approvedWith(bindingPlan, evidence) {
    const schema = bindingPlan.requireStableJudge ? bindingPlan.schema : 'open-evals-scenario-study-plan-v2';
    const draft = { ...bindingPlan, schema, calibration: [{
      scenarioId: 'intake', judge: { provider, model: 'lead' },
      panel: ['first', 'second'].map(memberId => ({ memberId, provider, model: memberId })),
      qualificationFingerprint: evidence.fingerprint,
    }] };
    const pinned = await post('plan', draft);
    return { plan: pinned.plan, expectedPlanFingerprint: pinned.planFingerprint,
      calibration: { [evidence.fingerprint]: JSON.stringify(evidence) } };
  }
  const calibrationPlan = { ...plan, baseline: binding(before, '00000000-0000-4000-8000-000000000024'),
    candidate: binding(after, '00000000-0000-4000-8000-000000000025') };
  const proof = qualify(reference.instrument, inherit);
  const qualified = await approvedWith(calibrationPlan, proof);
  const { calibration, ...without } = qualified;
  const startedWith = await readFile(file('calls.log'), 'utf8');
  assert.deepEqual(await post('run', without, 409), { error: 'scenario_study_calibration_not_passed' });
  const failed = qualify(reference.instrument, inherit, { failed: true });
  assert.deepEqual(await post('run', await approvedWith(calibrationPlan, failed), 409),
    { error: 'scenario_study_calibration_not_passed' });
  await post('run', await approvedWith(calibrationPlan, qualify(conventional.instrument, inherit)), 422);
  await post('run', await approvedWith(calibrationPlan, qualify(reference.instrument, inherit, { threshold: 0.8 })), 422);
  assert.equal(await readFile(file('calls.log'), 'utf8'), startedWith);

  const assessed = await post('run', qualified);
  assert.deepEqual(assessed.calibration, [{ scenarioId: 'intake', qualificationFingerprint: proof.fingerprint, decision: 'pass' }]);
  assert.equal(assessed.decision, 'fail');
  const negative = await project(assessed.sources.candidate, { policy: true });
  assert.equal(negative.observation.score, 0);
  const replay = { record: assessed, expectedPlanFingerprint: assessed.planFingerprint,
    expectedRecordFingerprint: assessed.fingerprint, calibration };
  assert.deepEqual(await post('verify', replay), invoke('verify', replay));
  assert.deepEqual(await post('collect', { ...qualified, sources: assessed.sources }), assessed);
  const leak = qualify(reference.instrument, inherit, { overlap: negative.source_sha256 });
  await post('collect', { ...await approvedWith(calibrationPlan, leak), sources: assessed.sources }, 422);
  const stableQualified = await approvedWith(repeatable, proof);
  const stableAssessed = await post('collect', { ...stableQualified, sources: repeatabilityRecord.sources });
  assert.equal(stableAssessed.decision, 'pass');
  const carried = await project(stableAssessed.sources.baseline, { policy: true });
  assert.notEqual(carried.id, reference.id);
  assert.notEqual(carried.source_sha256, reference.source_sha256);
  assert.deepEqual(carried.evidence, reference.evidence);
  const blind = spawnSync(executable, ['engine', 'calibration-review-view', '-'], {
    ...child, env: inherit, input: JSON.stringify(reference), encoding: 'utf8', timeout: 12000,
  });
  assert.equal(blind.status, 0, blind.stderr);
  const { id: reviewId, evidence_sha256 } = JSON.parse(blind.stdout);
  assert.equal(reviewId, reference.id);
  assert.equal(evidence_sha256, stableHash(carried.evidence, 64));
  for (const split of ['fit', 'holdout']) {
    const duplicateView = qualify(reference.instrument, inherit, {
      reviewedOverlap: { split, id: reviewId, evidence_sha256, source_sha256: reference.source_sha256 },
    });
    assert.equal(duplicateView.decision, 'pass');
    const revised = await approvedWith(repeatable, duplicateView);
    const collection = { ...revised, sources: stableAssessed.sources };
    assert.deepEqual(await post('collect', collection, 422), { error: 'invalid_scenario_study_evidence' });
    invoke('collect', collection, [], 2);

    const { fingerprint: _old, ...body } = structuredClone(stableAssessed);
    body.plan = revised.plan;
    body.planFingerprint = revised.expectedPlanFingerprint;
    body.calibration[0].qualificationFingerprint = duplicateView.fingerprint;
    const fingerprint = stableHash(body, 64);
    const submission = { record: { ...body, fingerprint }, expectedPlanFingerprint: body.planFingerprint,
      expectedRecordFingerprint: fingerprint, calibration: revised.calibration };
    assert.deepEqual(await post('verify', submission, 422), { error: 'invalid_scenario_study_evidence' });
    invoke('verify', submission, [], 2);
    if (split === 'holdout') {
      const engine = (op, request, status = 0, flags = []) => {
        const result = spawnSync(executable, ['engine', op, '-', ...flags], {
          ...child, env: inherit, input: JSON.stringify(request), encoding: 'utf8', timeout: 12000,
        });
        assert.equal(result.status, status, result.stderr);
        return status ? result.stderr : JSON.parse(result.stdout);
      };
      const selector = { paths: ['campaigns/intake.json'], prefixes: [] };
      const empty = { paths: [], prefixes: [] };
      const impactRecord = engine('change-impact-project', {
        schema: 'open-evals-change-impact-request-v1', changed_paths: selector.paths,
        policy: { behavior: selector, instrument: empty, static: empty,
          model_routes: [{ match: selector, targets: [campaignId] }], calibration_routes: [] },
      });
      const impact = { record: impactRecord, expected_request_fingerprint: impactRecord.request_fingerprint };
      const release = engine('release-evidence-plan', {
        schema: 'open-evals-release-evidence-request-v2', impact, calibration_plans: {},
        comparison_plans: { [campaignId]: { kind: 'scenario-study', plan_fingerprint: body.planFingerprint } },
      });
      const routed = { ...release, impact, calibrations: {}, comparisons: { [campaignId]: {
        record: submission.record, expected_plan_fingerprint: body.planFingerprint,
        expected_record_fingerprint: fingerprint, calibration: revised.calibration,
      } } };
      assert.match(engine('release-evidence-check', routed, 2, ['--system-verifier', executable]),
        /release_evidence_system_replay_mismatch/);
    }
  }
  t.diagnostic(`Replayed fit and holdout both rejected duplicate blind-review evidence ${evidence_sha256}`);
  const wrongProviderPlan = { ...qualified.plan, calibration: qualified.plan.calibration.map(pin => ({
    ...pin, judge: { ...pin.judge, provider: 'different-provider' },
  })) };
  await post('collect', { ...qualified, plan: wrongProviderPlan, expectedPlanFingerprint: stableHash(wrongProviderPlan, 64),
    sources: assessed.sources }, 422);

  const gate = { id: 'no-notify', variantId: 'primary', scenarioId: 'intake',
    span: { firstTurn: 1, lastTurn: 1, rootNodeId: 'retrieve', includeDescendants: true },
    checks: [{ id: 'notify-count', kind: 'tool_count', tool: 'notify', severity: 'required', minimum: 0, maximum: 0 }] };
  const trajectoryPlan = { ...plan, schema: 'open-evals-scenario-study-plan-v3',
    baseline: binding(graphBefore, '00000000-0000-4000-8000-000000000026'),
    candidate: binding(graphAfter, '00000000-0000-4000-8000-000000000027'),
    variants: [{ id: 'primary', baseline: graphModel, candidate: graphModel }],
    minimumCandidatePassRate: 100, maximumCaseScoreDrop: 0, maximumExternalInvocations: 4, trajectoryGates: [gate],
    calibration: qualified.plan.calibration };
  const beforeTrajectory = await readFile(file('calls.log'), 'utf8');
  for (const invalid of [
    { ...trajectoryPlan, trajectoryGates: [] },
    { ...trajectoryPlan, trajectoryGates: [{ ...gate, scenarioId: 'absent' }] },
    { ...trajectoryPlan, trajectoryGates: [{ ...gate, span: { ...gate.span, lastTurn: 2 } }] },
    { ...trajectoryPlan, trajectoryGates: [{ ...gate, checks: [
      { id: 'redacted', kind: 'tool_argument_equals', nodeId: 'reply', tool: 'notify',
        severity: 'required', occurrence: 1, path: ['redacted'], expected: null },
    ] }] },
    { ...trajectoryPlan, candidate: binding(graphDetached, trajectoryPlan.candidate.executionId) },
    { ...trajectoryPlan, candidate: binding(graphWithoutPolicy, trajectoryPlan.candidate.executionId) },
    { ...trajectoryPlan, candidate: plan.candidate, variants: [{ id: 'primary', baseline: graphModel, candidate: 'candidate' }] },
  ]) {
    await post('plan', invalid, 422);
    await post('run', { plan: invalid, expectedPlanFingerprint: stableHash(invalid, 64), calibration }, 422);
  }
  const trajectoryApproval = await post('plan', trajectoryPlan);
  assert.deepEqual(trajectoryApproval, invoke('plan', trajectoryPlan, registryArgs));
  assert.equal(trajectoryApproval.bounds.externalInvocations, 4);
  const allowed = await post('plan', { ...trajectoryPlan, trajectoryGates: [
    { ...gate, checks: [{ ...gate.checks[0], maximum: 1 }] },
  ] });
  const engine = (args, value, status = 0) => {
    const result = spawnSync(executable, ['engine', ...args, '-'], {
      ...child, env: inherit, input: JSON.stringify(value), encoding: 'utf8', timeout: 20000,
    });
    assert.equal(result.status, status, result.stderr || String(result.error));
    return result.stdout && JSON.parse(result.stdout);
  };
  const paths = { paths: ['campaigns/intake.json'], prefixes: [] };
  const emptyPaths = { paths: [], prefixes: [] };
  const impactRecord = engine(['change-impact-project'], {
    schema: 'open-evals-change-impact-request-v1', changed_paths: paths.paths,
    policy: { behavior: paths, instrument: emptyPaths, static: emptyPaths,
      model_routes: [{ match: paths, targets: [campaignId] }], calibration_routes: [] },
  });
  const impact = { record: impactRecord, expected_request_fingerprint: impactRecord.request_fingerprint };
  const release = engine(['release-evidence-plan'], {
    schema: 'open-evals-release-evidence-request-v2', impact, calibration_plans: {},
    comparison_plans: { [campaignId]: { kind: 'scenario-study', plan_fingerprint: allowed.planFingerprint } },
  });
  const releaseCheck = ['release-evidence-check', '--system-verifier', executable];
  const pendingRelease = { ...release, impact, calibrations: {}, comparisons: {} };
  assert.deepEqual(engine(releaseCheck, pendingRelease, 3).missing_comparisons, [campaignId]);
  const trajectoryRequest = { plan: trajectoryApproval.plan, expectedPlanFingerprint: trajectoryApproval.planFingerprint };
  await post('run', trajectoryRequest, 409);
  await post('run', { ...trajectoryRequest, plan: { ...trajectoryRequest.plan, trajectoryGates: [
    { ...gate, checks: [{ ...gate.checks[0], maximum: 1 }] },
  ] }, calibration }, 422);
  assert.equal(await readFile(file('calls.log'), 'utf8'), beforeTrajectory);

  const trajectoryRecord = await post('run', { ...trajectoryRequest, calibration });
  assert.deepEqual(trajectoryRecord.calibration, assessed.calibration);
  assert.equal(trajectoryRecord.decision, 'fail');
  const { comparison } = trajectoryRecord;
  assert.equal(comparison.schema, 'open-evals-scenario-campaign-comparison-v2');
  assert.deepEqual(comparison.plan.trajectoryGates, trajectoryPlan.trajectoryGates);
  assert.deepEqual(comparison.report.cases[0].baseline, { passed: true, score: 94 });
  assert.deepEqual(comparison.report.cases[0].candidate, comparison.report.cases[0].baseline);
  assert.deepEqual(comparison.report.reasons, ['required_trajectory_check_failed']);
  assert.equal(comparison.report.trajectories[0].candidate.report.checks[0].observedCount, 1);
  const trajectoryReplay = { record: trajectoryRecord, expectedPlanFingerprint: trajectoryRecord.planFingerprint,
    expectedRecordFingerprint: trajectoryRecord.fingerprint, calibration };
  const afterTrajectory = await readFile(file('calls.log'), 'utf8');
  const trajectoryCalls = afterTrajectory.slice(beforeTrajectory.length).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(trajectoryCalls.filter(call => call.role === 'system-target').length, 4);
  const trajectoryReceipt = await post('verify', trajectoryReplay);
  assert.deepEqual(trajectoryReceipt, invoke('verify', trajectoryReplay));
  const releaseReplay = { ...trajectoryReplay, expectedTarget: campaignId };
  const releaseReceipt = await post('verify', releaseReplay);
  assert.deepEqual(releaseReceipt, invoke('verify', releaseReplay));
  assert.equal(releaseReceipt.target, campaignId);
  for (const memberId of [undefined, 'first', 'second']) {
    const projected = await project(trajectoryRecord.sources.candidate,
      memberId ? { memberId } : { policy: true });
    assert.ok(releaseReceipt.caseIds.includes(projected.id));
    assert.ok(releaseReceipt.sourceFingerprints.includes(projected.source_sha256));
  }
  for (const fingerprint of [trajectoryRecord.fingerprint, comparison.fingerprint,
    trajectoryRecord.sources.baseline.fingerprint, trajectoryRecord.sources.candidate.fingerprint]) {
    assert.ok(releaseReceipt.sourceFingerprints.includes(fingerprint));
  }
  await post('verify', { ...releaseReplay, expectedTarget: 'another-campaign' }, 422);
  const trajectoryCollect = { ...trajectoryRequest, calibration, sources: trajectoryRecord.sources };
  assert.deepEqual(await post('collect', trajectoryCollect), trajectoryRecord);
  assert.deepEqual(invoke('collect', trajectoryCollect, [], 3), trajectoryRecord);
  const passing = await post('collect', { ...trajectoryCollect, plan: allowed.plan, expectedPlanFingerprint: allowed.planFingerprint });
  assert.equal(passing.decision, 'pass');
  const releaseCandidate = { ...pendingRelease, comparisons: { [campaignId]: {
    record: passing, calibration, expected_plan_fingerprint: allowed.planFingerprint, expected_record_fingerprint: passing.fingerprint,
  } } };
  const accepted = engine(releaseCheck, releaseCandidate);
  assert.equal(accepted.decision, 'pass');
  assert.equal(accepted.comparisons[campaignId].source_fingerprint, passing.fingerprint);
  engine(releaseCheck, { ...releaseCandidate, comparisons: { [campaignId]: {
    ...releaseCandidate.comparisons[campaignId], record: trajectoryRecord, expected_record_fingerprint: trajectoryRecord.fingerprint,
  } } }, 2);
  const { fingerprint: discarded, ...editedStudy } = { ...trajectoryRecord, decision: 'pass' };
  const forgedFingerprint = stableHash(editedStudy, 64);
  await post('verify', { ...trajectoryReplay, expectedRecordFingerprint: forgedFingerprint,
    record: { ...editedStudy, fingerprint: forgedFingerprint } }, 422);
  assert.equal(await readFile(file('calls.log'), 'utf8'), afterTrajectory);

  const uncalibratedTrajectory = { ...trajectoryPlan };
  delete uncalibratedTrajectory.calibration;
  const incompletePlan = { ...uncalibratedTrajectory, baseline: binding(graphBefore, '00000000-0000-4000-8000-000000000028'),
    candidate: binding(graphIncomplete, '00000000-0000-4000-8000-000000000029') };
  const incompleteApproval = invoke('plan', incompletePlan, registryArgs);
  invoke('run', { plan: incompleteApproval.plan, expectedPlanFingerprint: incompleteApproval.planFingerprint },
    [...registryArgs, '--execute', '--out', file('incomplete-study.json')], 3);
  const incomplete = JSON.parse(await readFile(file('incomplete-study.json')));
  assert.deepEqual(incomplete.comparison.report.reasons, ['unavailable_trajectory_evidence']);
  assert.equal(incomplete.comparison.report.trajectories[0].candidate.report.checks[0].status, 'unavailable');
  const metricGate = { id: 'reading', scenarioId: 'intake', variantId: 'primary',
    span: { firstTurn: 1, lastTurn: 1 }, reference: '94', metric: 'levenshtein_similarity', implementationVersion: 1,
    minimumCandidateScore: 100, maximumScoreDrop: 0 };
  const metricPlan = { ...uncalibratedTrajectory, schema: 'open-evals-scenario-study-plan-v4',
    baseline: binding(graphBefore, '00000000-0000-4000-8000-000000000030'),
    candidate: binding(graphAfter, '00000000-0000-4000-8000-000000000031'),
    trajectoryGates: allowed.plan.trajectoryGates, metricGates: [metricGate] };
  const beforeMetric = await readFile(file('calls.log'), 'utf8');
  const mismatch = { ...metricPlan, metricGates: [{ ...metricGate, implementationVersion: 2 }] };
  assert.deepEqual(await post('plan', mismatch, 422), { error: 'scenario_study_metric_implementation_mismatch' });
  assert.deepEqual(await post('run', { plan: mismatch, expectedPlanFingerprint: stableHash(mismatch, 64) }, 422),
    { error: 'scenario_study_metric_implementation_mismatch' });
  const semantic = { ...metricPlan, metricGates: [{ ...metricGate, metric: 'embedding_cosine_from_vectors',
    binding: { provider: 'local', model: 'test-vectors', dimensions: 2, revision_sha256: 'b'.repeat(64) } }] };
  await post('plan', semantic);
  assert.deepEqual(await post('run', { plan: semantic, expectedPlanFingerprint: stableHash(semantic, 64) }, 409),
    { error: 'scenario_study_semantic_receipts_require_collection' });
  const approvedMetric = await post('plan', metricPlan);
  assert.equal(await readFile(file('calls.log'), 'utf8'), beforeMetric);
  const metricRequest = { plan: approvedMetric.plan, expectedPlanFingerprint: approvedMetric.planFingerprint };
  const metricRecord = await post('run', metricRequest);
  assert.equal(metricRecord.decision, 'pass');
  assert.deepEqual(metricRecord.metricReport.gates.map(row => [row.baseline, row.candidate, row.outcome]), [[100, 100, 'pass']]);
  assert.deepEqual(await post('collect', { ...metricRequest, sources: metricRecord.sources }), metricRecord);
  if (process.env.OPEN_EVALS_TEST_TRAJECTORY_STUDY_EVIDENCE) {
    const directory = process.env.OPEN_EVALS_TEST_TRAJECTORY_STUDY_EVIDENCE;
    for (const [name, value] of Object.entries({
      'verify-input.json': trajectoryReplay, 'verification.json': trajectoryReceipt,
    })) {
      await writeFile(join(directory, name), JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    }
  }
  t.diagnostic(`Study ${record.planFingerprint}; exercised ${measured.length} of ${boundCalls} planned calls; record ${record.fingerprint}`);
  t.diagnostic(`Calibrated study ${assessed.planFingerprint}; qualification ${proof.fingerprint}; record ${assessed.fingerprint}`);
  t.diagnostic(`Trajectory study ${trajectoryRecord.planFingerprint}; comparison ${comparison.fingerprint}; record ${trajectoryRecord.fingerprint}`);
});
