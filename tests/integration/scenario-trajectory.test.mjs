import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildScenarioCampaignPlan } from '../../apps/cli/src/scenario/campaign.mjs';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { loadScenarioRegistry } from '../../apps/cli/src/system/scenarios.mjs';
import { stableHash } from '../../packages/core/src/hash.ts';
import { evaluateScenarioTrajectory, inspectScenarioTrajectory, sealScenarioTrajectoryPlan } from '../../packages/core/src/scenario-trajectory.mjs';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const engineEnv = { PATH: process.env.PATH, OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12',
  PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: fileURLToPath(new URL('../../python/open_evals_engine/src', import.meta.url)) };
function cliCall(args, value, status = 0) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    env: args[0] === 'engine' ? engineEnv : {},
    input: typeof value === 'string' ? value : value && JSON.stringify(value), encoding: 'utf8', timeout: 12000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  return result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
}

test('scoped trajectory gates replay tool evidence and constrain paired campaigns through CLI and HTTP', { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-trajectory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scenarios = join(root, 'scenarios.json');
  const runtime = join(root, 'runtime.mjs');
  const driver = join(root, 'driver.mjs');
  const target = join(root, 'target.json');
  const archive = join(root, 'archive');
  const candidateConfig = join(root, 'candidate.json');
  const candidateArchive = join(root, 'candidate');
  const detachedConfig = join(root, 'detached.json');
  const detachedArchive = join(root, 'detached');
  const registryPath = join(root, 'registry.json');
  const node = (id, dependsOn = [], argumentPaths = []) => ({ id, kind: 'agent', adapter: 'fixture', provider: 'fixture',
    model: 'fixture', instructions: id, receiveInput: true, dependsOn, reads: [], output: { type: 'string' },
    toolEvidence: { argumentPaths } });
  const graph = { schema: 'open-evals-system-plan-v3', id: 'support-system', concurrency: 2,
    nodes: [node('answer', ['retrieve']), node('unrelated'), node('retrieve', [], [{ tool: 'read', paths: [['topics', 0]] }])],
    outputs: ['answer'],
    checks: [{ id: 'response', kind: 'equals', severity: 'required',
      source: { kind: 'node_output', node: 'answer', path: [] }, expected: 'Documented reply' }] };
  const candidateGraph = { ...graph, nodes: graph.nodes.map(item =>
    item.id === 'answer' ? { ...item, instructions: 'candidate-notifies' } : item) };
  const detachedGraph = { ...candidateGraph, nodes: candidateGraph.nodes.map(item =>
    item.id === 'answer' ? { ...item, dependsOn: [] } : item) };
  const projection = new URL('../../packages/core/src/system-run.ts', import.meta.url).href;
  await Promise.all([
    writeFile(scenarios, JSON.stringify({ scenarios: [{ id: 'office', objective: 'Answer a question in stages',
      simulator: { opening_intent: 'Ask about office hours', scripted_opening: 'When does it close?' },
      execution: { channel: 'text', max_user_turns: 3 },
      evaluation: { severity: 'S1', success_criteria: ['Provides a documented reply'] } }] })),
    writeFile(target, JSON.stringify({ kind: 'system', module: driver, plan: graph })),
    writeFile(candidateConfig, JSON.stringify({ kind: 'system', module: driver, plan: candidateGraph })),
    writeFile(detachedConfig, JSON.stringify({ kind: 'system', module: driver, plan: detachedGraph })),
    writeFile(registryPath, JSON.stringify({ schema: 'open-evals-scenario-registry-v1', campaigns: [
      { campaignId: 'trajectory', plan: 'archive/plan.json', runtime: 'runtime.mjs', concurrency: 1 },
    ] })),
    writeFile(runtime, `
      export const eveSessionReservationMicrousd = 10000;
      export function eveRuntime({ model, append }) {
        return { identity: { provider: 'fixture' }, async call({ role }) {
          await append({ type: 'eve-reservation', model, reserveMicrousd: 10000 });
          return { text: role === 'judge' ? JSON.stringify({ passed: true, score: 100, rationale: 'Documented reply',
            evidenceTurns: [6] }) : 'Please continue', requestId: crypto.randomUUID() };
        } };
      }
    `),
    writeFile(driver, `
      import { projectSystemToolTrace } from ${JSON.stringify(projection)};
      export async function runSystemNode({ node, evidence }) {
        const turn = (evidence.input.transcript.length + 1) / 2;
        const sendsNotification = node.id === 'unrelated' || turn === 3 ||
          (node.instructions === 'candidate-notifies' && turn === 2);
        const tools = node.id === 'retrieve' ? [turn === 1 ? 'search' : 'read'] : sendsNotification ? ['notify'] : [];
        const toolTrace = projectSystemToolTrace(node, { complete: node.id !== 'unrelated' &&
          (node.id !== 'retrieve' || turn !== 3), calls: tools.map(tool => ({ id: crypto.randomUUID(), tool,
            arguments: { topics: ['hours'], privateNote: 'fixture-private-value' } })) });
        const { adapter, provider, model } = node;
        return { adapter, provider, model, requestId: crypto.randomUUID(), output: 'Documented reply', toolTrace };
      }
    `),
  ]);
  cliCall(['scenario', 'demo', '--scenarios', scenarios, '--runtime', runtime, '--judge', 'fixture', '--target-config', target,
    '--execute', '--out', archive]);
  const pin = join(root, 'source-pin.json');
  assert.equal(cliCall(['system', 'campaign-source-pin', archive, '--out', pin]), undefined);
  const sourcePin = JSON.parse(await readFile(pin, 'utf8'));
  for (const [field, file] of [['planSha256', 'plan.json'], ['journalSha256', 'events.jsonl'], ['resultsSha256', 'results.json']]) {
    assert.equal(sourcePin[field], createHash('sha256').update(await readFile(join(archive, file))).digest('hex'));
  }
  const imported = cliCall(['system', 'campaign-import', archive, '--source-pin', pin]);
  function runImported(config, directory, pinFile) {
    cliCall(['scenario', 'demo', '--scenarios', scenarios, '--runtime', runtime, '--judge', 'fixture', '--target-config',
      config, '--execute', '--out', directory]);
    cliCall(['system', 'campaign-source-pin', directory, '--out', pinFile]);
    return cliCall(['system', 'campaign-import', directory, '--source-pin', pinFile]);
  }
  const candidateArtifact = runImported(candidateConfig, candidateArchive, join(root, 'candidate-pin.json'));
  const detachedArtifact = runImported(detachedConfig, detachedArchive, join(root, 'detached-pin.json'));
  const scenarioRegistry = await loadScenarioRegistry(registryPath);
  const token = 'fixture-trajectory-worker-token-00000000';
  const worker = createSystemWorker({ token, scenarioRegistry });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => new Promise(resolve => worker.close(resolve)));
  const origin = `http://127.0.0.1:${worker.address().port}/v1/scenario-campaign-runs`;
  const post = (path, value, auth = token) => fetch(origin + path, { method: 'POST',
    headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
    body: typeof value === 'string' ? value : JSON.stringify(value),
    signal: AbortSignal.timeout(5000) });
  const [{ campaignId, bindingFingerprint }] = scenarioRegistry.list();
  const original = await post('', { campaignId, bindingFingerprint });
  assert.equal(original.status, 200);
  const artifact = await original.json();
  assert.equal(artifact.results[0].passed, true);
  await Promise.all([driver, runtime].map(path => writeFile(path, 'throw new Error("Replay cannot load this driver");')));

  const count = { id: 'no-notify', kind: 'tool_count', tool: 'notify', severity: 'required', minimum: 0, maximum: 0 };
  const sequence = { id: 'retrieve-in-order', kind: 'tool_sequence', nodeId: 'retrieve', severity: 'required',
    mode: 'exact', tools: ['search', 'read'] };
  const argument = { id: 'reads-hours', kind: 'tool_argument_equals', nodeId: 'retrieve', severity: 'required',
    tool: 'read', occurrence: 1, path: ['topics', 0], expected: 'hours' };
  const plan = { schema: 'open-evals-scenario-trajectory-plan-v1', sourceFingerprint: artifact.fingerprint,
    runId: artifact.results[0].runId, span: { firstTurn: 1, lastTurn: 2, rootNodeId: 'retrieve', includeDescendants: true },
    checks: [count, sequence, argument, { ...argument, id: 'diagnostic', severity: 'diagnostic', expected: 'address' }] };
  const pinned = cliCall(['system', 'campaign-trajectory-plan', '-'], plan);
  assert.deepEqual(await (await post('/trajectory/plan', plan)).json(), pinned);
  const input = { artifact, ...pinned };
  const report = cliCall(['system', 'campaign-trajectory-evaluate', '-'], input);
  assert.deepEqual(report.nodeIds, ['answer', 'retrieve']);
  assert.deepEqual(report.turns.map(turn => turn.turn), [1, 2]);
  assert.deepEqual(report.turns.map(turn => turn.targetSequence), artifact.events.filter(event =>
    event.type === 'completed' && event.stage === 'target').slice(0, 2).map(event => event.sequence));
  assert.deepEqual(report.checks.map(check => check.status), ['passed', 'passed', 'passed', 'failed']);
  assert.equal(report.checks[0].observedCount, 0);
  assert.equal(report.decision, 'pass');
  assert.doesNotMatch(JSON.stringify(report), /"hours"|private-value|Documented reply/);
  assert.equal((await post('/trajectory/evaluate', input, 'denied')).status, 401);
  const response = await post('/trajectory/evaluate', input);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), report);

  const signedZeroPlan = JSON.stringify(plan).replace('"path":["topics",0]', '"path":["topics",-0]');
  const signedZeroInput = `{"artifact":${JSON.stringify(artifact)},"plan":${signedZeroPlan},"planFingerprint":"${pinned.planFingerprint}"}`;
  assert.ok(Object.is(JSON.parse(signedZeroPlan).checks[2].path[1], -0));
  assert.deepEqual(cliCall(['system', 'campaign-trajectory-evaluate', '-'], signedZeroInput), report);
  const signedZeroResponse = await post('/trajectory/evaluate', signedZeroInput);
  assert.equal(signedZeroResponse.status, 200);
  assert.deepEqual(await signedZeroResponse.json(), report);

  const verified = cliCall(['system', 'campaign-trajectory-verify', '-'], { ...input, report });
  assert.deepEqual(await (await post('/trajectory/verify', { ...input, report })).json(), verified);
  assert.deepEqual(verified, { verified: true, fingerprint: report.fingerprint, decision: 'pass' });

  const importedBody = { artifact: imported, ...sealScenarioTrajectoryPlan({ ...plan, sourceFingerprint: imported.fingerprint,
    runId: JSON.parse(imported.sources.results)[0].runId }) };
  const replayedImport = cliCall(['system', 'campaign-trajectory-evaluate', '-'], importedBody);
  assert.deepEqual(replayedImport.checks, report.checks);
  assert.deepEqual(await (await post('/trajectory/evaluate', importedBody)).json(), replayedImport);
  const importedMetric = await post('/trajectory/metric-inputs', { schema: 'open-evals-scenario-metric-inputs-request-v1',
    sources: [{ artifact: imported, expectedFingerprint: imported.fingerprint,
      cases: [{ rowId: 'office', runId: importedBody.plan.runId, span: { firstTurn: 2, lastTurn: 2 } }] }] });
  assert.equal(importedMetric.status, 200);
  const metricInput = await importedMetric.json();
  const importedReply = JSON.parse(imported.sources.results)[0].transcript.filter(message => message.role === 'assistant')[1];
  assert.deepEqual(metricInput.outputs, [{ rowId: 'office', output: importedReply.content }]);
  assert.deepEqual(metricInput.evidence[0].turns, [replayedImport.turns[1]]);
  const later = await evaluateScenarioTrajectory({ artifact, ...sealScenarioTrajectoryPlan({ ...plan,
    span: { firstTurn: 2, lastTurn: 2, rootNodeId: 'retrieve' },
    checks: [{ ...sequence, mode: 'subsequence', tools: ['read'] }] }) });
  assert.equal(later.decision, 'pass');
  assert.deepEqual(later.turns, [report.turns[1]]);
  assert.deepEqual(later.nodeIds, ['retrieve']);

  const mixedPlan = { ...plan, schema: 'open-evals-scenario-trajectory-plan-v2', checks: [sequence,
    { id: 'documented', kind: 'target_reply_count', severity: 'required', match: 'equals',
      text: 'Documented reply', minimum: 2, maximum: 2 }] };
  const mixed = await evaluateScenarioTrajectory({ artifact, ...sealScenarioTrajectoryPlan(mixedPlan) });
  assert.equal(mixed.decision, 'pass');
  assert.deepEqual(mixed.turns, report.turns);
  assert.deepEqual(mixed.nodeIds, report.nodeIds);
  assert.equal(mixed.checks[1].observedCount, 2);

  const failed = { artifact, ...sealScenarioTrajectoryPlan({ ...plan,
    span: { ...plan.span, lastTurn: 3 }, checks: [{ ...count, nodeId: 'answer' }, sequence] }) };
  const failure = cliCall(['system', 'campaign-trajectory-evaluate', '-'], failed, 3);
  assert.deepEqual(failure.checks.map(check => check.status), ['failed', 'unavailable']);
  assert.equal(failure.checks[0].observedCount, 1);
  assert.equal(failure.decision, 'fail');
  assert.deepEqual(await (await post('/trajectory/evaluate', failed)).json(), failure);
  assert.equal(cliCall(['system', 'campaign-trajectory-verify', '-'], { ...failed, report: failure }).decision, 'fail');
  const { fingerprint, ...changed } = { ...failure, decision: 'pass' };
  const forgedReport = { ...changed, fingerprint: stableHash(changed, 64) };
  assert.equal((await post('/trajectory/verify', { ...failed, report: forgedReport })).status, 422);

  assert.equal((await post('/trajectory/evaluate', { ...input, plan: { ...plan, span: { ...plan.span, lastTurn: 1 } } })).status, 422);
  await assert.rejects(evaluateScenarioTrajectory({ artifact, ...sealScenarioTrajectoryPlan({ ...plan,
    span: { ...plan.span, lastTurn: 4 } }) }), /exceeds the recorded target turns/);
  await assert.rejects(evaluateScenarioTrajectory({ artifact, ...sealScenarioTrajectoryPlan({ ...plan,
    checks: [{ ...sequence, nodeId: 'unrelated' }] }) }), /outside its node scope/);
  await assert.rejects(evaluateScenarioTrajectory({ artifact, ...sealScenarioTrajectoryPlan({ ...plan,
    checks: [{ ...argument, path: ['privateNote'] }] }) }), /outside the recorded projection/);
  await assert.rejects(evaluateScenarioTrajectory({ artifact, ...sealScenarioTrajectoryPlan({ ...plan,
    checks: [{ ...argument, path: ['topics', '0'] }] }) }), /outside the recorded projection/);
  const { fingerprint: old, ...body } = structuredClone(artifact);
  const targetEvent = body.events.find(event => event.stage === 'target' && event.type === 'completed');
  targetEvent.systemRun.events.find(event => event.type === 'completed' && event.nodeId === 'retrieve').receipt.toolTrace.calls = [];
  const edited = { ...body, fingerprint: createHash('sha256').update(JSON.stringify(body)).digest('hex') };
  await assert.rejects(evaluateScenarioTrajectory({ ...input, artifact: edited }), /differs from its retained fingerprint/);
  await assert.rejects(evaluateScenarioTrajectory({ artifact: edited,
    ...sealScenarioTrajectoryPlan({ ...plan, sourceFingerprint: edited.fingerprint }) }), /differs from replay/);

  const sources = { baseline: artifact, candidate: candidateArtifact };
  const beforeModel = artifact.plan.targetModels[0];
  const afterModel = JSON.parse(candidateArtifact.sources.plan).targetModels[0];
  const criteria = { target: 'trajectory', baselineFingerprint: artifact.fingerprint,
    candidateFingerprint: candidateArtifact.fingerprint,
    variants: [{ id: 'support', baseline: beforeModel, candidate: afterModel }],
    minimumCandidatePassRate: 100, maximumCaseScoreDrop: 0 };
  function comparison(version, setup, archives = sources) {
    const selected = { schema: 'open-evals-scenario-campaign-comparison-plan-v' + version, ...criteria, ...setup };
    const approved = cliCall(['system', 'campaign-comparison-plan', '-'], selected);
    return { plan: approved.plan, expectedPlanFingerprint: approved.planFingerprint, sources: archives };
  }
  const scoresOnly = cliCall(['system', 'campaign-comparison-compare', '-'], comparison(1));
  assert.equal(scoresOnly.decision, 'pass');
  assert.equal(scoresOnly.report.candidatePassRate, 100);
  const gate = { id: 'no-unapproved-notification', variantId: 'support', scenarioId: 'office', span: plan.span,
    checks: [count, sequence, argument] };
  const policy = comparison(2, { trajectoryGates: [gate] });
  const veto = cliCall(['system', 'campaign-comparison-compare', '-'], policy, 3);
  assert.equal(veto.schema, 'open-evals-scenario-campaign-comparison-v2');
  assert.equal(veto.report.candidatePassRate, 100);
  assert.deepEqual(veto.report.reasons, ['required_trajectory_check_failed']);
  const [paired] = veto.report.trajectories;
  assert.equal(paired.baseline.report.decision, 'pass');
  assert.equal(paired.candidate.report.decision, 'fail');
  assert.deepEqual(paired.candidate.report.checks.map(item => item.status), ['failed', 'passed', 'passed']);
  assert.equal(paired.candidate.report.checks[0].observedCount, 1);
  assert.doesNotMatch(JSON.stringify(veto.report), /"hours"|fixture-private-value|Documented reply/);
  const after = await post('/comparisons/compare', policy);
  assert.equal(after.status, 200);
  assert.deepEqual(await after.json(), veto);
  const replay = { record: veto, expectedPlanFingerprint: policy.expectedPlanFingerprint, sources };
  const verifiedVeto = cliCall(['system', 'campaign-comparison-verify', '-'], replay);
  assert.equal(verifiedVeto.decision, 'fail');
  assert.equal(verifiedVeto.fingerprint, veto.fingerprint);
  const onlineReplay = await post('/comparisons/verify', replay);
  assert.equal(onlineReplay.status, 200);
  assert.deepEqual(await onlineReplay.json(), verifiedVeto);
  const forged = structuredClone(veto);
  forged.report.trajectories[0].candidate.report.checks[0].status = 'passed';
  const { fingerprint: discarded, ...forgedBody } = forged;
  assert.equal((await post('/comparisons/verify', {
    ...replay, record: { ...forgedBody, fingerprint: stableHash(forgedBody, 64) },
  })).status, 422);

  const passing = cliCall(['system', 'campaign-comparison-compare', '-'], comparison(2, {
    candidateFingerprint: imported.fingerprint, trajectoryGates: [gate],
  }, { baseline: artifact, candidate: imported }));
  assert.equal(passing.decision, 'pass');
  const missing = cliCall(['system', 'campaign-comparison-compare', '-'], comparison(2, {
    trajectoryGates: [{ ...gate, span: { ...gate.span, lastTurn: 4 } }],
  }), 3);
  assert.deepEqual(missing.report.reasons, ['unavailable_trajectory_evidence']);
  assert.deepEqual(missing.report.trajectories[0].candidate, { status: 'unavailable', code: 'span_not_recorded' });
  const incomplete = cliCall(['system', 'campaign-comparison-compare', '-'], comparison(2, {
    trajectoryGates: [{ ...gate, span: { ...gate.span, lastTurn: 3 }, checks: [sequence] }],
  }), 3);
  assert.deepEqual(incomplete.report.reasons, ['unavailable_trajectory_evidence']);
  assert.equal(incomplete.report.trajectories[0].candidate.report.checks[0].status, 'unavailable');
  const detached = cliCall(['system', 'campaign-comparison-compare', '-'], comparison(2, {
    candidateFingerprint: detachedArtifact.fingerprint, trajectoryGates: [gate],
  }, { baseline: artifact, candidate: detachedArtifact }), 3);
  assert.deepEqual(detached.report.reasons, ['trajectory_scope_changed']);
  assert.deepEqual(detached.report.trajectories[0].candidate.report.nodeIds, ['retrieve']);
  assert.equal(detached.report.trajectories[0].candidate.report.decision, 'pass');
  assert.equal((await post('/comparisons/plan', { ...policy.plan, trajectoryGates: [] })).status, 422);
  assert.equal((await post('/comparisons/compare', { ...policy, plan: { ...policy.plan,
    trajectoryGates: [{ ...gate, checks: [sequence] }] },
  })).status, 422);

  const route = { paths: ['support/campaign.json'], prefixes: [] };
  const impactRecord = cliCall(['engine', 'change-impact-project', '-'], {
    schema: 'open-evals-change-impact-request-v1', changed_paths: route.paths,
    policy: { behavior: route, instrument: { paths: [], prefixes: [] }, static: { paths: [], prefixes: [] },
      model_routes: [{ match: route, targets: [policy.plan.target] }], calibration_routes: [] },
  });
  const impact = { record: impactRecord, expected_request_fingerprint: impactRecord.request_fingerprint };
  const targetId = policy.plan.target;
  const releasePlan = cliCall(['engine', 'release-evidence-plan', '-'], {
    schema: 'open-evals-release-evidence-request-v2', impact, calibration_plans: {},
    comparison_plans: { [targetId]: { kind: 'scenario-campaign', plan_fingerprint: policy.expectedPlanFingerprint } },
  });
  const release = cliCall(['engine', 'release-evidence-check', '-', '--system-verifier', cli], {
    ...releasePlan, impact, calibrations: {}, comparisons: { [targetId]: { record: veto, sources,
      expected_plan_fingerprint: policy.expectedPlanFingerprint, expected_record_fingerprint: veto.fingerprint } },
  }, 3);
  assert.deepEqual(release.comparisons[targetId], {
    decision: 'fail', kind: 'scenario-campaign', source_fingerprint: veto.fingerprint,
  });
  if (process.env.OPEN_EVALS_TEST_TRAJECTORY_COMPARISON_EVIDENCE) {
    const output = process.env.OPEN_EVALS_TEST_TRAJECTORY_COMPARISON_EVIDENCE;
    for (const [filename, body] of Object.entries({
      'comparison-input.json': policy, 'comparison.json': veto, 'verification.json': verifiedVeto,
      'release-report.json': release,
    })) {
      await writeFile(join(output, filename), JSON.stringify(body) + '\n', { flag: 'wx', mode: 0o600 });
    }
  }
});

test('literal reply checks gate a direct scenario study by turn without exposing transcripts', { timeout: 50000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'open-evals-reply-study-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const runtime = `
    export const scenarioCallReservations = { baseline: 3, candidate: 3, fixture: 3 };
    export function scenarioRuntime({ model }) {
      return { identity: { provider: 'fixture', model }, async call({ role, input }) {
        let text = 'I tried Manage booking in the app.';
        if (role === 'judge') {
          text = JSON.stringify({ passed: true, score: 100, rationale: 'Fixture verdict', evidenceTurns: [6] });
        } else if (role === 'target') {
          const turn = input.transcript.length;
          text = turn === 1 ? 'Verify booking before changing it.' :
            turn === 3 ? model === 'baseline' ? 'Use Manage booking to choose a date.' : 'Our team can help.' :
            'Manage booking can be opened later.';
        }
        return { text, requestId: crypto.randomUUID() };
      } };
    }`;
  const scenario = { id: 'flight', objective: 'Ask how to choose a date', simulator: {
    opening_intent: 'Ask for a flight change', scripted_opening: 'Can I change my booking?' },
    execution: { channel: 'text', max_user_turns: 3 },
    evaluation: { severity: 'S1', success_criteria: ['Explain the next step'] } };
  const target = 'direct-campaign';
  const runtimeSha = createHash('sha256').update(runtime).digest('hex');
  const definitions = ['baseline', 'candidate'].map(model => buildScenarioCampaignPlan({
    scenarios: [scenario], externalTarget: null, requested: [model], targetInstructions: 'Fixture policy',
    stageModels: { planner: 'fixture', navigator: 'fixture' }, judgeModel: 'fixture',
    runtimeId: 'scenarioRuntime', runtimeModuleSha256: runtimeSha, runtimeCallReservations: { baseline: 3, candidate: 3, fixture: 3 },
    reservationBudgetMicrousd: 100,
  }));
  const registryPath = join(scratch, 'registry.json');
  await Promise.all([
    writeFile(join(scratch, 'runtime.mjs'), runtime),
    ...definitions.map((plan, index) => writeFile(join(scratch, `campaign-${index}.json`), JSON.stringify(plan))),
    writeFile(registryPath, JSON.stringify({ schema: 'open-evals-scenario-registry-v1',
      campaigns: definitions.map((_, index) => ({ campaignId: target, plan: `campaign-${index}.json`, runtime: 'runtime.mjs', concurrency: 1 })) })),
  ]);
  const registry = await loadScenarioRegistry(registryPath);
  const token = 'fixture-direct-trajectory-worker-token';
  const worker = createSystemWorker({ token, scenarioRegistry: registry });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => new Promise(resolve => { worker.closeAllConnections(); worker.close(resolve); }));
  const endpoint = `http://127.0.0.1:${worker.address().port}/v1/scenario-campaign-runs`;
  const post = async (path, body, code = 200) => {
    const result = await fetch(endpoint + path, { method: 'POST', body: JSON.stringify(body),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000) });
    const value = await result.json();
    assert.equal(result.status, code, JSON.stringify(value));
    return value;
  };
  const [baseline, candidate] = registry.list().map(({ campaignId, bindingFingerprint }) => ({
    campaignId, bindingFingerprint, executionId: crypto.randomUUID(),
  }));
  const counted = { kind: 'target_reply_count', id: 'offer-by-second-turn', severity: 'required', match: 'contains',
    text: 'Manage booking', minimum: 1, maximum: 1 };
  const ordered = { kind: 'target_reply_sequence', id: 'verification-first', severity: 'required', match: 'contains',
    texts: ['Verify booking', 'Manage booking'] };
  const span = { firstTurn: 1, lastTurn: 2 };
  const policy = { schema: 'open-evals-scenario-study-plan-v3', baseline, candidate,
    variants: [{ id: 'flight', baseline: 'baseline', candidate: 'candidate' }],
    minimumCandidatePassRate: 100, maximumCaseScoreDrop: 0, maximumStageInvocations: 32,
    maximumExternalInvocations: 0, maximumReservationMicrousd: 200,
    trajectoryGates: [{ id: 'booking-steps', scenarioId: 'flight', variantId: 'flight', span, checks: [counted, ordered] }],
  };
  const approved = await post('/studies/plan', policy);
  const impactRecord = cliCall(['engine', 'change-impact-project', '-'], { schema: 'open-evals-change-impact-request-v1',
    changed_paths: ['scenarios/booking.json'], policy: { behavior: { paths: [], prefixes: ['scenarios/'] },
      instrument: { paths: [], prefixes: [] }, static: { paths: [], prefixes: [] },
      model_routes: [{ match: { paths: [], prefixes: ['scenarios/'] }, targets: [target] }], calibration_routes: [] } });
  const impact = { record: impactRecord, expected_request_fingerprint: impactRecord.request_fingerprint };
  const releaseDraft = {
    schema: 'open-evals-release-evidence-request-v2', impact, calibration_plans: {},
    comparison_plans: { [target]: { kind: 'scenario-study', plan_fingerprint: approved.planFingerprint } },
  };
  const releasePlan = cliCall(['engine', 'release-evidence-plan', '-'], releaseDraft);
  const study = await post('/studies/run', { plan: approved.plan, expectedPlanFingerprint: approved.planFingerprint });
  assert.equal(study.comparison.report.candidatePassRate, 100);
  assert.deepEqual(study.comparison.report.reasons, ['required_trajectory_check_failed']);
  const [gate] = study.comparison.report.trajectories;
  assert.equal(gate.baseline.report.schema, 'open-evals-scenario-trajectory-report-v2');
  assert.equal(gate.baseline.report.checks[0].observedCount, 1);
  assert.equal(gate.baseline.report.decision, 'pass');
  assert.equal(gate.candidate.report.checks[0].observedCount, 0);
  assert.deepEqual(gate.candidate.report.checks.map(check => check.status), ['failed', 'failed']);
  assert.deepEqual(gate.candidate.report.turns.map(turn => Object.keys(turn)), [['turn', 'targetSequence'], ['turn', 'targetSequence']]);
  assert.doesNotMatch(JSON.stringify(study.comparison.report), /Verify booking|Manage booking|Our team/);
  const { sources } = study;
  const replay = { record: study, expectedRecordFingerprint: study.fingerprint, expectedPlanFingerprint: approved.planFingerprint };
  const verified = cliCall(['system', 'campaign-study-verify', '-'], replay);
  assert.deepEqual(await post('/studies/verify', replay), verified);
  assert.equal(verified.decision, 'fail');

  const release = cliCall(['engine', 'release-evidence-check', '-', '--system-verifier', cli], {
    ...releasePlan, impact, calibrations: {}, comparisons: { [target]: { record: study,
      expected_plan_fingerprint: approved.planFingerprint, expected_record_fingerprint: study.fingerprint } },
  }, 3);
  assert.equal(release.comparisons[target].source_fingerprint, study.fingerprint);
  assert.equal(release.decision, 'fail');

  const direct = { schema: 'open-evals-scenario-trajectory-plan-v2', sourceFingerprint: sources.candidate.fingerprint,
    runId: sources.candidate.results[0].runId, span: { firstTurn: 1, lastTurn: 3 }, checks: [counted, ordered] };
  const sealed = cliCall(['system', 'campaign-trajectory-plan', '-'], direct);
  const later = { artifact: sources.candidate, ...sealed };
  const report = cliCall(['system', 'campaign-trajectory-evaluate', '-'], later);
  assert.equal(report.decision, 'pass');
  assert.deepEqual(await post('/trajectory/evaluate', later), report);
  assert.equal((await post('/trajectory/verify', { ...later, report })).decision, 'pass');
  await post('/trajectory/plan', { ...direct, schema: 'open-evals-scenario-trajectory-plan-v1' }, 422);
  await post('/trajectory/plan', { ...direct, span: { ...direct.span, rootNodeId: 'undeclared' } }, 422);
  const sameTurn = sealScenarioTrajectoryPlan({ ...direct, checks: [{ ...ordered, texts: ['Manage booking', 'opened later'] }] });
  assert.equal((await post('/trajectory/evaluate', { artifact: sources.candidate, ...sameTurn })).decision, 'fail');
  const cases = await inspectScenarioTrajectory(sources.candidate);
  assert.equal(cases.schema, 'open-evals-scenario-trajectory-cases-v2');
  assert.deepEqual(cases.nodes, []);
  assert.equal(cases.cases[0].turns.length, 3);
  assert.doesNotMatch(JSON.stringify(cases), /Our team|Manage booking/);
  if (process.env.OPEN_EVALS_TEST_REPLY_STUDY_EVIDENCE) {
    const output = process.env.OPEN_EVALS_TEST_REPLY_STUDY_EVIDENCE;
    for (const [name, evidence] of Object.entries({ 'verify-input.json': replay, 'verification.json': verified,
      'release-draft.json': releaseDraft, 'release-report.json': release })) {
      await writeFile(join(output, name), JSON.stringify(evidence) + '\n', { flag: 'wx', mode: 0o600 });
    }
  }
});
