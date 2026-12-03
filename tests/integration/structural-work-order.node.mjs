import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadSystemRegistry } from '../../apps/cli/src/system/registry.mjs';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { stableHash } from '../../packages/core/src/hash.ts';
import { systemBindingReference } from '../../packages/core/src/system-run.ts';

const executable = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const driverSource = await readFile(new URL('./fixtures/structural-graph-driver.mjs', import.meta.url));
const driver = { module: 'driver.mjs', sha256: createHash('sha256').update(driverSource).digest('hex') };
const node = (id, dependsOn = [], reads = []) => ({ id, kind: 'llm', adapter: 'fixture', provider: 'fixture',
  model: 'fixture-model', instructions: `Fixed instructions for ${id}`, dependsOn, reads, receiveInput: true,
  output: { type: 'object' } });
const cases = [1, 2].map(row => ({ caseId: `case-${row}`, input: { row } }));
const holdout = [{ caseId: 'reserve', input: { row: 3 } }];
const pins = entries => entries.map(({ caseId, input }) => ({ caseId, inputFingerprint: stableHash(input, 64) }));
const graph = (id, nodes, checks, output) => ({ schema: 'open-evals-system-plan-v2', id, concurrency: 1, nodes, checks, outputs: [output] });
const equals = (id, node, path, expected) => ({ id, kind: 'equals', severity: 'required',
  source: { kind: 'node_output', node, path: [path] }, expected });

async function fixture(t, plan, reviewChecks = [], protectedCases = holdout) {
  const folder = await mkdtemp(join(tmpdir(), 'open-evals-structural-work-order-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(join(folder, driver.module), driverSource);
  let registry, sequence = 0;
  const calls = [], control = {};
  async function register(plans, structuralWorkOrderFingerprints) {
    const file = join(folder, `registry-${++sequence}.json`);
    await writeFile(file, JSON.stringify({ schema: 'open-evals-system-registry-v1', systems: plans.map(plan => ({ plan, driver })),
      ...(structuralWorkOrderFingerprints === undefined ? {} : { structuralWorkOrderFingerprints }) }),
      { flag: 'wx' });
    registry = await loadSystemRegistry(file);
    return file;
  }
  await register([plan]);
  const [baseline] = registry.list();
  const token = 'local-structural-work-order-fixture-token';
  const server = createSystemWorker({ token, experiments: true, registry: { list: () => registry.list(),
    approvesStructuralWorkOrder: pin => registry.approvesStructuralWorkOrder(pin), get(...args) {
    const selected = registry.get(...args);
    return { ...selected, async driver(request) {
      calls.push(request.evidence.input?.row);
      const callIndex = calls.length;
      const result = await selected.driver(request);
      if (control.reuse && (control.reuseAt === undefined || callIndex === control.reuseAt)) {
        result.requestId = control.reuse;
        control.reuse = null;
        delete control.reuseAt;
      }
      if (control.mode === 'drift' && request.node.id === 'right' && request.node.dependsOn.includes('left')) result.output.guard = false;
      if (control.mode === 'regression' && request.node.id === 'right' && request.node.dependsOn.length === 0) result.output.guard = false;
      if (control.mode === 'holdout-review' && request.node.id === 'right' && request.evidence.input?.row === 3) result.output.guard = false;
      if (selected.plan.schema === 'open-evals-system-plan-v10' && control.mode !== 'missing-usage') {
        const extra = control.mode === 'expensive' && request.node.id === 'right' && !request.node.dependsOn.length ? 1 : 0;
        result.usage = { inputTokens: 2 + extra, outputTokens: 1 };
      }
      return result;
    } };
  } } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function post(path, value, authorized = true) {
    const response = await fetch(origin + path, { method: 'POST', body: JSON.stringify(value),
      headers: { ...(authorized ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' } });
    return { status: response.status, body: await response.json() };
  }
  const call = (operation, value, authorized) => post('/v1/prompt-improvement/attribution/' + operation, value, authorized);
  const diagnosticPlan = { schema: 'open-evals-prompt-diagnostic-plan-v1', systemId: plan.id,
    baselineBindingFingerprint: baseline.bindingFingerprint, diagnosticCases: pins(cases), protectedHoldout: pins(protectedCases),
    mutableComponents: [], reviewChecks };
  const planned = await call('diagnostic-plan', diagnosticPlan);
  assert.equal(planned.status, 200);
  const sources = [];
  for (const entry of cases) {
    const result = await post('/v1/system-runs', { systemId: plan.id, bindingFingerprint: baseline.bindingFingerprint, ...entry });
    assert.equal(result.status, 200);
    sources.push({ artifact: result.body, expectedArtifactFingerprint: result.body.fingerprint });
  }
  const input = { plan: planned.body.plan, expectedPlanFingerprint: planned.body.planFingerprint, sources };
  const diagnosis = await call('diagnose', input);
  assert.equal(diagnosis.status, 200);
  const diagnostic = { ...input, report: diagnosis.body, expectedReportFingerprint: diagnosis.body.fingerprint };
  return { baseline, calls, control, register, diagnostic, call, post };
}

const cli = (operation, value, args = []) => spawnSync(process.execPath,
  [executable, 'system', `improvement-attribution-${operation}`, '-', ...args],
  { input: JSON.stringify(value), encoding: 'utf8', timeout: 10000 });
const proof = (approved, record) => ({ ...approved, record, expectedRecordFingerprint: record.fingerprint });

test('an approved scheduling work order repairs overlap and preserves the evaluator and diagnostic cohort', async t => {
  const plan = graph('scheduling-fixture', [node('left'), node('right', ['left']), node('unrelated')], [
    { id: 'overlap', kind: 'parallel_overlap', severity: 'required', nodes: ['left', 'right'] },
    equals('guard', 'right', 'guard', true),
  ], 'right');
  const { baseline, calls, control, register, diagnostic, call } = await fixture(t, plan, [{ checkId: 'guard', disposition: 'safety_review' }]);
  assert.equal(diagnostic.report.decision, 'review_required');
  assert.deepEqual(diagnostic.report.failures.map(row => [row.checkId, row.disposition]), [['overlap', 'structural_review']]);
  const edits = [{ kind: 'set_concurrency', value: 2 }, { kind: 'set_link', from: 'left', to: 'right', mode: 'absent' }];
  const draft = { diagnostic, structuralCheckIds: ['overlap'], edits, minimumRepairedCases: 2, maximumInvocations: 12 };
  const before = calls.length;
  for (const modified of [
    { ...draft, maximumInvocations: 11 },
    { ...draft, structuralCheckIds: ['guard'] },
    { ...draft, edits: [{ kind: 'set_link', from: 'right', to: 'left', mode: 'order' }] },
    { ...draft, edits: [{ kind: 'set_link', from: 'right', to: 'unrelated', mode: 'order' }] },
    { ...draft, edits: [{ ...edits[0], instructions: 'Unapproved prompt edit' }] },
  ]) assert.equal((await call('structural-plan', modified)).status, 422);
  const planned = await call('structural-plan', draft);
  assert.equal(planned.status, 200, JSON.stringify(planned.body));
  assert.equal(planned.body.plan.invocationLimit, 12);
  assert.deepEqual(planned.body.candidate.plan, { ...plan, concurrency: 2,
    nodes: [plan.nodes[0], { ...plan.nodes[1], dependsOn: [] }, plan.nodes[2]] });
  assert.equal(planned.body.candidate.reference.driverSha256, baseline.driverSha256);
  const local = cli('structural-plan', draft);
  assert.equal(local.status, 0, local.stderr);
  assert.deepEqual(JSON.parse(local.stdout), planned.body);
  const approved = { draft, expectedPlanFingerprint: planned.body.planFingerprint };
  assert.equal((await call('structural-run', approved, false)).status, 401);
  assert.equal((await call('structural-run', { ...approved, expectedPlanFingerprint: planned.body.plan.studyFingerprint })).status, 422);
  assert.equal((await call('structural-run', approved)).status, 409);
  assert.equal(calls.length, before);
  await register([plan, planned.body.candidate.plan], ['a'.repeat(64)]);
  assert.deepEqual(await call('structural-run', approved), { status: 403, body: { error: 'structural_work_order_not_approved' } });
  assert.equal(calls.length, before);
  const registryFile = await register([plan, planned.body.candidate.plan], [approved.expectedPlanFingerprint]);
  const response = await call('structural-run', approved);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const record = response.body;
  assert.equal(record.decision, 'pass');
  assert.deepEqual(record.repaired, cases.map(({ caseId }) => ({ caseId, checkId: 'overlap' })));
  assert.equal(record.release.decision, 'pass');
  assert.equal(calls.length - before, 12);
  assert.ok(calls.every(row => row !== 3));
  const expected = { verified: true, fingerprint: record.fingerprint, planFingerprint: approved.expectedPlanFingerprint, decision: 'pass' };
  assert.deepEqual(await call('structural-verify', proof(approved, record)), { status: 200, body: expected });
  const offline = cli('structural-verify', proof(approved, record));
  assert.equal(offline.status, 0, offline.stderr);
  assert.deepEqual(JSON.parse(offline.stdout), expected);
  const locallyMeasured = cli('structural-run', approved, ['--registry', registryFile]);
  assert.equal(locallyMeasured.status, 0, locallyMeasured.stderr);
  assert.equal((await call('structural-verify', proof(approved, JSON.parse(locallyMeasured.stdout)))).status, 200);

  const { fingerprint: _, ...changed } = structuredClone(record);
  changed.repaired = [];
  assert.equal((await call('structural-verify', proof(approved, { ...changed, fingerprint: stableHash(changed, 64) }))).status, 422);
  for (const [mode, expected] of [['drift', 'structural_baseline_drift'], ['regression', 'structural_release_check_failed'],
    ['reused', 'structural_receipt_reused']]) {
    control.mode = mode;
    if (mode === 'reused') control.reuse = diagnostic.sources[0].artifact.run.events.find(event => event.type === 'completed').receipt.requestId;
    const failed = await call('structural-run', approved);
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(failed.body.decision, 'fail');
    assert.ok(failed.body.reasons.includes(expected));
    assert.equal((await call('structural-verify', proof(approved, failed.body))).status, 200);
    if (mode === 'drift' && process.env.OPEN_EVALS_TEST_STRUCTURAL_DRIFT_ARCHIVE) {
      await writeFile(process.env.OPEN_EVALS_TEST_STRUCTURAL_DRIFT_ARCHIVE, JSON.stringify(proof(approved, failed.body)) + '\n',
        { flag: 'wx', mode: 0o600 });
    }
  }
  if (process.env.OPEN_EVALS_TEST_STRUCTURAL_WORK_ORDER_ARCHIVE) {
    await writeFile(process.env.OPEN_EVALS_TEST_STRUCTURAL_WORK_ORDER_ARCHIVE, JSON.stringify(proof(approved, record)) + '\n',
      { flag: 'wx', mode: 0o600 });
  }
});

test('a declared structural handoff repair changes data routing while keeping prompt text and check definitions', async t => {
  const plan = graph('handoff-fixture', [node('weak'), node('strong'), node('receiver', ['weak'], ['weak'])],
    [equals('source', 'receiver', 'label', 'strong')], 'receiver');
  const { calls, register, diagnostic, call } = await fixture(t, plan, [{ checkId: 'source', disposition: 'structural_review' }]);
  const edits = [{ kind: 'set_link', from: 'weak', to: 'receiver', mode: 'order' },
    { kind: 'set_link', from: 'strong', to: 'receiver', mode: 'read' }];
  const draft = { diagnostic, structuralCheckIds: ['source'], edits, minimumRepairedCases: 2, maximumInvocations: 12 };
  assert.equal((await call('structural-plan', { ...draft, edits: [{ kind: 'set_concurrency', value: 2 }] })).status, 422);
  const prepared = await call('structural-plan', draft);
  assert.equal(prepared.status, 200);
  const candidate = prepared.body.candidate.plan;
  assert.deepEqual(candidate.nodes[2], { ...plan.nodes[2], dependsOn: ['weak', 'strong'], reads: ['strong'] });
  assert.deepEqual(candidate.checks, plan.checks);
  await register([plan, candidate], [prepared.body.planFingerprint]);
  const approved = { draft, expectedPlanFingerprint: prepared.body.planFingerprint };
  const result = await call('structural-run', approved);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.decision, 'pass');
  assert.deepEqual(result.body.repaired, cases.map(({ caseId }) => ({ caseId, checkId: 'source' })));
  assert.equal(calls.length, 18);
  assert.equal((await call('structural-verify', proof(approved, result.body))).status, 200);
});

test('a structural finding does not bypass a pending safety review', async t => {
  const plan = graph('safety-review-fixture', [node('left'), node('right')], [
    { id: 'overlap', kind: 'parallel_overlap', severity: 'required', nodes: ['left', 'right'] },
    equals('guard', 'right', 'guard', false),
  ], 'right');
  const { calls, diagnostic, call } = await fixture(t, plan, [{ checkId: 'guard', disposition: 'safety_review' }]);
  assert.deepEqual(diagnostic.report.failures.map(row => row.disposition), ['structural_review', 'safety_review']);
  assert.equal((await call('structural-plan', { diagnostic, structuralCheckIds: ['overlap'],
    edits: [{ kind: 'set_concurrency', value: 2 }], minimumRepairedCases: 1, maximumInvocations: 8 })).status, 422);
  assert.equal(calls.length, 4);
});

test('structural qualification executes the reserved cases and repeatability only after separate approval', async t => {
  const reserved = [...holdout, { caseId: 'reserve-2', input: { row: 4 } }];
  const plan = { ...graph('qualification-fixture', [node('left'), node('right', ['left'])], [
    { id: 'overlap', kind: 'parallel_overlap', severity: 'required', nodes: ['left', 'right'] },
    equals('guard', 'right', 'guard', true),
  ], 'right'), schema: 'open-evals-system-plan-v10' };
  const { baseline, calls, control, register, diagnostic, call, post } = await fixture(t, plan,
    [{ checkId: 'guard', disposition: 'safety_review' }], reserved);
  const measurement = { diagnostic, structuralCheckIds: ['overlap'], minimumRepairedCases: 2, maximumInvocations: 8,
    edits: [{ kind: 'set_concurrency', value: 2 }, { kind: 'set_link', from: 'left', to: 'right', mode: 'absent' }] };
  const planned = await call('structural-plan', measurement);
  assert.equal(planned.status, 200, JSON.stringify(planned.body));
  const candidate = planned.body.candidate;
  const orderPin = planned.body.planFingerprint;
  await register([plan, candidate.plan], [orderPin]);
  const approvedOrder = { draft: measurement, expectedPlanFingerprint: orderPin };
  const measured = await call('structural-run', approvedOrder);
  assert.equal(measured.body.decision, 'pass', JSON.stringify(measured.body));
  const workOrder = proof(approvedOrder, measured.body);
  const study = { schema: 'open-evals-system-study-plan-v4', systemId: plan.id,
    baselineBindingFingerprint: baseline.bindingFingerprint, candidateBindingFingerprint: candidate.reference.bindingFingerprint,
    absoluteThreshold: 0, maximumRegression: 0, maximumInvocations: 13, cases: reserved,
    repeatability: [{ id: 'right-label', caseId: 'reserve', policy: { schema: 'open-evals-system-repeatability-plan-v2',
      selection: { kind: 'node_output', nodeId: 'right', path: ['label'] },
      trials: 5, labels: ['left', 'right'], minimumAgreementPercent: 100 } }] };
  const draft = { workOrder, study, minimumHoldoutRepairs: 2 };
  const before = calls.length;
  assert.ok(calls.every(row => row === 1 || row === 2));
  for (const changed of [
    { ...draft, workOrder: { ...workOrder, expectedRecordFingerprint: '0'.repeat(64) } },
    { ...draft, study: { ...study, cases: [...reserved].reverse() } },
    { ...draft, study: { ...study, cases: [{ ...reserved[0], input: cases[0].input }, reserved[1]] } },
    { ...draft, study: { ...study, candidateBindingFingerprint: '1'.repeat(64) } },
    { ...draft, study: { ...study, maximumInvocations: 12 } },
  ]) assert.equal((await call('structural-qualify-plan', changed)).status, 422);
  const qualification = await call('structural-qualify-plan', draft);
  assert.equal(qualification.status, 200, JSON.stringify(qualification.body));
  assert.equal(qualification.body.plan.invocationLimit, 13);
  assert.equal(qualification.body.plan.workOrderFingerprint, workOrder.expectedRecordFingerprint);
  const pin = qualification.body.planFingerprint;
  const approved = { ...draft, expectedPlanFingerprint: pin };
  assert.equal((await call('structural-qualify-run', approved, false)).status, 401);
  assert.equal((await call('structural-qualify-run', { ...approved, expectedPlanFingerprint: orderPin })).status, 422);
  assert.deepEqual(await call('structural-qualify-run', approved),
    { status: 403, body: { error: 'structural_qualification_not_approved' } });
  await register([plan, candidate.plan], [pin]);
  assert.deepEqual(await call('structural-qualify-run', approved),
    { status: 403, body: { error: 'structural_work_order_not_approved' } });
  assert.equal(calls.length, before);
  const file = await register([plan, candidate.plan], [orderPin, pin]);
  const fixturePlan = cli('structural-qualify-plan', draft);
  assert.equal(fixturePlan.status, 0, fixturePlan.stderr);
  assert.deepEqual(JSON.parse(fixturePlan.stdout), qualification.body);
  const completed = await call('structural-qualify-run', approved);
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  const record = completed.body;
  assert.equal(record.decision, 'pass', JSON.stringify(record.reasons));
  assert.equal(record.release.repeatability[0].decision, 'pass');
  assert.deepEqual(record.repaired, reserved.map(({ caseId }) => ({ caseId, checkId: 'overlap' })));
  assert.equal(calls.length - before, 13);
  assert.ok(calls.slice(before).every(row => row === 3 || row === 4));
  const replay = record => proof({ workOrder, expectedPlanFingerprint: pin }, record);
  const verified = await call('structural-qualify-verify', replay(record));
  assert.deepEqual(verified, { status: 200, body: { verified: true, fingerprint: record.fingerprint,
    planFingerprint: pin, decision: 'pass' } });
  const offline = cli('structural-qualify-verify', replay(record));
  assert.equal(offline.status, 0, offline.stderr);
  assert.deepEqual(JSON.parse(offline.stdout), verified.body);
  const locallyMeasured = cli('structural-qualify-run', approved, ['--registry', file]);
  assert.equal(locallyMeasured.status, 0, locallyMeasured.stderr);
  assert.equal(JSON.parse(locallyMeasured.stdout).decision, 'pass');
  const { fingerprint: _, ...changed } = structuredClone(record);
  changed.repaired.pop();
  assert.equal((await call('structural-qualify-verify', replay({ ...changed, fingerprint: stableHash(changed, 64) }))).status, 422);

  control.reuse = measured.body.study.sources.candidate[0].run.events.find(event => event.type === 'completed').receipt.requestId;
  const reused = await call('structural-qualify-run', approved);
  assert.equal(reused.status, 200, JSON.stringify(reused.body));
  assert.deepEqual(reused.body.reasons, ['holdout_provider_receipt_reused']);
  assert.equal((await call('structural-qualify-verify', replay(reused.body))).body.decision, 'fail');

  control.reuse = diagnostic.sources[0].artifact.run.events.find(event => event.type === 'completed').receipt.requestId;
  control.reuseAt = calls.length + 9;
  const reusedTrial = await call('structural-qualify-run', approved);
  assert.equal(reusedTrial.status, 200, JSON.stringify(reusedTrial.body));
  assert.equal(reusedTrial.body.release.repeatability[0].decision, 'pass');
  assert.deepEqual(reusedTrial.body.reasons, ['holdout_provider_receipt_reused']);

  control.mode = 'holdout-review';
  const held = await call('structural-qualify-run', approved);
  assert.equal(held.status, 200, JSON.stringify(held.body));
  assert.equal(held.body.release.decision, 'pass');
  assert.equal(held.body.decision, 'fail');
  assert.deepEqual(held.body.reasons, ['holdout_review_required']);
  assert.deepEqual(held.body.review, [{ caseId: 'reserve', checkId: 'guard', disposition: 'safety_review',
    baseline: 'failed', candidate: 'failed' }]);
  assert.equal((await call('structural-qualify-verify', replay(held.body))).body.decision, 'fail');

  const path = process.env.OPEN_EVALS_TEST_STRUCTURAL_QUALIFICATION_ARCHIVE;
  if (path) {
    await writeFile(join(path, 'replay.json'), JSON.stringify(replay(record)) + '\n', { flag: 'wx', mode: 0o600 });
    await writeFile(join(path, 'review.json'), JSON.stringify(replay(held.body)) + '\n', { flag: 'wx', mode: 0o600 });
  }

  await t.test('seal the exact structural graph revisions and replay fresh A/B outcomes', async abTest => {
    const ab = (operation, value, authorized) => post('/v1/prompt-experiments/' + operation, value, authorized);
    const local = (operation, value) => spawnSync(process.execPath,
      [executable, 'system', 'experiment-' + operation, '-'], { input: JSON.stringify(value), encoding: 'utf8', timeout: 10000 });
    const preparation = { qualification: replay(record), definitionId: 'structural-qualification-fixture',
      baselineVersionId: 'sequential', candidateVersionId: 'parallel', criticalCheckIds: ['overlap', 'guard'],
      design: { id: 'qualified-structural-ab', startsAt: '2026-11-25T12:00:00.000Z', assignmentEndsAt: '2026-11-25T13:00:00.000Z',
        outcomeEndsAt: '2026-11-25T14:00:00.000Z', candidateWeightBps: 5000, minUnitsPerArm: 6, minQualityDeltaBps: 0,
        alphaBps: 1000, maxCostIncreaseBps: 0, maxLatencyIncreaseBps: 0 } };
    const before = calls.length;
    assert.equal((await ab('structural-plan', preparation, false)).status, 401);
    assert.equal((await ab('structural-plan', { ...preparation, criticalCheckIds: ['guard'] })).status, 422);
    assert.equal((await ab('structural-plan', { ...preparation, criticalCheckIds: ['overlap'] })).status, 422);
    assert.equal((await ab('structural-plan', { ...preparation, qualification: replay(held.body) })).status, 422);
    assert.equal((await ab('campaign-plan', preparation)).status, 422);
    const ready = await ab('structural-plan', preparation);
    assert.equal(ready.status, 200, JSON.stringify(ready.body));
    const launch = ready.body;
    assert.equal(launch.plan.schema, 'open-evals-prompt-ab-plan-v5');
    assert.equal(launch.plan.baseline.promptSha256, launch.plan.candidate.promptSha256);
    assert.equal(launch.plan.baseline.graphBindingFingerprint, baseline.bindingFingerprint);
    assert.equal(launch.plan.candidate.graphBindingFingerprint, candidate.reference.bindingFingerprint);
    assert.equal(launch.workOrderFingerprint, workOrder.expectedRecordFingerprint);
    assert.equal(launch.qualificationFingerprint, record.fingerprint);
    const localPlan = local('structural-plan', preparation);
    assert.equal(localPlan.status, 0, localPlan.stderr);
    assert.deepEqual(JSON.parse(localPlan.stdout), launch);
    assert.equal(calls.length, before);

    control.mode = undefined;
    const alternative = { ...candidate.plan, concurrency: 3 };
    const bindingFor = { baseline: launch.graph.baselineBindingFingerprint, candidate: launch.graph.candidateBindingFingerprint };
    const assignment = { plan: launch.plan, planFingerprint: launch.plan.fingerprint };
    await register([plan, candidate.plan, alternative], [orderPin, pin]);
    const otherPin = systemBindingReference(alternative, driver.sha256).bindingFingerprint;
    const exposures = [], counts = { baseline: 0, candidate: 0 };
    for (let index = 0; index < 100 && exposures.length < 12; index++) {
      const assigned = await ab('assign', { ...assignment, assignmentUnitId: `unit-${index}`, assignedAt: '2026-11-25T12:30:00.000Z' });
      assert.equal(assigned.status, 200);
      const { arm, graphBindingFingerprint } = assigned.body;
      assert.equal(graphBindingFingerprint, bindingFor[arm]);
      if (counts[arm]++ >= 6) continue;
      exposures.push({ requestId: `structural-ab-${index}`, ...assigned.body });
    }
    assert.equal(exposures.length, 12);
    async function observe(exposure, input, bindingFingerprint = bindingFor[exposure.arm], status = 200) {
      const graphRun = await post('/v1/system-runs', { systemId: plan.id, bindingFingerprint, caseId: exposure.requestId, input });
      assert.equal(graphRun.status, 200, JSON.stringify(graphRun.body));
      const source = { artifact: graphRun.body, artifactFingerprint: graphRun.body.fingerprint };
      const projected = await ab('system-outcome', { ...assignment, exposure, ...source,
        recordedAt: '2026-11-25T13:10:00.000Z', costMicrousd: 20, latencyMs: 10 });
      assert.equal(projected.status, status, JSON.stringify(projected.body));
      return { source, outcome: projected.body };
    }
    const candidateIndex = exposures.findIndex(exposure => exposure.arm === 'candidate');
    const exposure = exposures[candidateIndex];
    const freshInput = index => ({ row: 100 + index });
    await observe(exposure, freshInput(candidateIndex), baseline.bindingFingerprint, 422);
    await observe(exposure, freshInput(candidateIndex), otherPin, 422);
    const observations = [];
    for (const [index, assigned] of exposures.entries()) observations.push(await observe(assigned, freshInput(index)));
    assert.equal(observations[candidateIndex].outcome.graphBindingFingerprint, candidate.reference.bindingFingerprint);
    const sealed = await ab('seal', { ...assignment, exposures, sealedAt: preparation.design.assignmentEndsAt });
    assert.equal(sealed.status, 200, JSON.stringify(sealed.body));
    const replace = observation => observations.map((row, index) => index === candidateIndex ? observation : row);
    async function analyze(rows, decision) {
      const report = await ab('analyze', { cohort: sealed.body, cohortFingerprint: sealed.body.fingerprint,
        analyzedAt: preparation.design.outcomeEndsAt, outcomes: rows.map(row => row.outcome) });
      assert.equal(report.status, 200, JSON.stringify(report.body));
      assert.equal(report.body.decision, decision);
      return { preparation, expectedLaunchFingerprint: launch.fingerprint, report: report.body,
        reportFingerprint: report.body.fingerprint, sources: rows.map(row => row.source) };
    }
    const eligible = await analyze(observations, 'candidate_eligible');
    const verified = await ab('structural-verify', eligible);
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    assert.equal(verified.body.verifiedGraphOutcomes, 12);
    assert.equal(verified.body.workOrderFingerprint, workOrder.expectedRecordFingerprint);
    const offline = local('structural-verify', eligible);
    assert.equal(offline.status, 0, offline.stderr);
    assert.deepEqual(JSON.parse(offline.stdout), verified.body);
    assert.equal((await ab('structural-verify', { ...eligible, expectedLaunchFingerprint: orderPin })).status, 422);
    for (const input of [cases[0].input, reserved[0].input]) {
      const reused = await analyze(replace(await observe(exposure, input)), 'candidate_eligible');
      assert.equal((await ab('structural-verify', reused)).status, 422);
    }
    control.reuse = record.study.repeatability['right-label'].trials[0].receipt.requestId;
    const reusedTrial = await analyze(replace(await observe(exposure, freshInput(candidateIndex))), 'candidate_eligible');
    assert.equal((await ab('structural-verify', reusedTrial)).status, 422);
    control.mode = 'regression';
    const veto = await analyze(replace(await observe(exposure, freshInput(candidateIndex))), 'no_winner');
    assert.ok(veto.report.reasons.includes('candidate_critical_failure'));
    assert.equal((await ab('structural-verify', veto)).body.decision, 'no_winner');

    await abTest.test('derive exact cost and full-case latency from pinned graph artifacts', async () => {
      const accounting = { schema: 'open-evals-system-ab-resource-accounting-v1', rates: [{
        provider: 'fixture', model: 'fixture-model', inputMicrousdPerMillion: 1, outputMicrousdPerMillion: 1,
      }] };
      const pricedPreparation = { ...preparation, resourceAccounting: accounting };
      const unsuitable = await ab('structural-plan', { ...pricedPreparation, resourceAccounting: { ...accounting,
        rates: [{ ...accounting.rates[0], model: 'unknown' }] } });
      assert.equal(unsuitable.status, 422);
      const priced = await ab('structural-plan', pricedPreparation);
      assert.equal(priced.status, 200, JSON.stringify(priced.body));
      const pricedAssignment = { plan: priced.body.plan, planFingerprint: priced.body.plan.fingerprint };
      assert.deepEqual(priced.body.plan.design.outcomeEvidence.resourceAccounting, accounting);
      const pricedExposures = [];
      for (const exposure of exposures) {
        const assigned = await ab('assign', { ...pricedAssignment, assignmentUnitId: exposure.assignmentUnitId, assignedAt: exposure.assignedAt });
        assert.equal(assigned.status, 200);
        assert.equal(assigned.body.arm, exposure.arm);
        pricedExposures.push({ requestId: exposure.requestId, ...assigned.body });
      }
      const cohort = await ab('seal', { ...pricedAssignment, exposures: pricedExposures, sealedAt: preparation.design.assignmentEndsAt });
      assert.equal(cohort.status, 200);
      function retime(source, totalMicros) {
        const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
        const { fingerprint: _artifactPin, ...body } = source.artifact;
        const { fingerprint: _runPin, ...trace } = body.run;
        const timed = { ...trace, timing: { targetMicros: totalMicros - 10, totalMicros } };
        const rebuilt = { ...body, run: { ...timed, fingerprint: hash(timed) } };
        const artifactFingerprint = hash(rebuilt);
        return { artifact: { ...rebuilt, fingerprint: artifactFingerprint }, artifactFingerprint };
      }
      async function outcome(source, exposure, extra) {
        return ab('system-outcome', { ...pricedAssignment, exposure, ...source, recordedAt: '2026-11-25T13:10:00.000Z', ...extra });
      }
      async function sourceFor(index, mode) {
        control.mode = mode;
        const entry = exposures[index];
        return (await observe(entry, freshInput(index))).source;
      }
      const normal = observations.map(({ source }) => retime(source, 1001));
      const rows = [];
      for (const [index, source] of normal.entries()) {
        const result = await outcome(source, pricedExposures[index]);
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.deepEqual(result.body.resources, { costPicousd: '6', latencyMicros: 1001 });
        assert.equal(result.body.costMicrousd, 1);
        assert.equal(result.body.latencyMs, 2);
        rows.push(result.body);
      }
      const candidateExposure = pricedExposures[candidateIndex];
      assert.equal((await outcome(normal[candidateIndex], candidateExposure, { costMicrousd: 0, latencyMs: 0 })).status, 422);
      const incomplete = await sourceFor(candidateIndex, 'missing-usage');
      assert.equal((await outcome(incomplete, candidateExposure)).status, 422);
      const costly = retime(await sourceFor(candidateIndex, 'expensive'), 1002);
      const projected = await outcome(costly, candidateExposure);
      assert.equal(projected.status, 200, JSON.stringify(projected.body));
      assert.deepEqual(projected.body.resources, { costPicousd: '7', latencyMicros: 1002 });
      assert.equal(projected.body.costMicrousd, rows[candidateIndex].costMicrousd);
      assert.equal(projected.body.latencyMs, rows[candidateIndex].latencyMs);
      async function study(outcomes, sources, reasons) {
        const result = await ab('analyze', { cohort: cohort.body, cohortFingerprint: cohort.body.fingerprint,
          analyzedAt: preparation.design.outcomeEndsAt, outcomes });
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.deepEqual(result.body.reasons, reasons);
        return { preparation: pricedPreparation, expectedLaunchFingerprint: priced.body.fingerprint,
          report: result.body, reportFingerprint: result.body.fingerprint, sources };
      }
      const good = await study(rows, normal, []);
      assert.equal((await ab('structural-verify', good)).body.decision, 'candidate_eligible');
      const withExtra = rows.map((entry, index) => index === candidateIndex ? projected.body : entry);
      const sources = normal.map((entry, index) => index === candidateIndex ? costly : entry);
      const denied = await study(withExtra, sources, ['cost_guardrail_exceeded', 'latency_guardrail_exceeded']);
      assert.equal((await ab('structural-verify', denied)).body.decision, 'no_winner');

      const forged = rows.map((entry, index) => index === candidateIndex
        ? { ...entry, evidenceFingerprint: costly.artifactFingerprint } : entry);
      assert.equal((await ab('structural-verify', await study(forged, sources, []))).status, 422);
      const changedRate = structuredClone(good);
      changedRate.preparation.resourceAccounting.rates[0].inputMicrousdPerMillion = 0;
      assert.equal((await ab('structural-verify', changedRate)).status, 422);
      control.mode = undefined;
      const directory = process.env.OPEN_EVALS_TEST_METERED_AB_ARCHIVE;
      if (directory) {
        await writeFile(join(directory, 'replay.json'), JSON.stringify(good) + '\n', { flag: 'wx', mode: 0o600 });
        await writeFile(join(directory, 'budget.json'), JSON.stringify(denied) + '\n', { flag: 'wx', mode: 0o600 });
      }
    });

    const directory = process.env.OPEN_EVALS_TEST_STRUCTURAL_AB_ARCHIVE;
    if (directory) {
      await writeFile(join(directory, 'replay.json'), JSON.stringify(eligible) + '\n', { flag: 'wx', mode: 0o600 });
      await writeFile(join(directory, 'veto.json'), JSON.stringify(veto) + '\n', { flag: 'wx', mode: 0o600 });
    }
  });
});
