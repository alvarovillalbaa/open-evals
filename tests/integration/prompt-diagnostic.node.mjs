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

const executable = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const source = `
  export async function runSystemNode({ node, evidence }) {
    const { input } = evidence;
    const receipt = output => ({ adapter: node.adapter, provider: node.provider, model: node.model,
      requestId: crypto.randomUUID(), output });
    if (node.id === 'proposer') {
      const onlyFormat = input.failures.every(failure => failure.checkId === 'format');
      const formatComponent = input.components.some(component => component.componentId === 'formatting') ? 'formatting' : 'phrasing';
      return receipt({ proposals: onlyFormat ? [
        { id: 'generated-format', componentId: formatComponent,
          replacement: formatComponent === 'formatting' ? 'Use normalized fields' : 'Use structured answer' },
      ] : [
        { id: 'generated-extraction', componentId: 'extraction', replacement: 'Use complete evidence' },
        { id: 'generated-phrasing', componentId: 'phrasing', replacement: 'Use fallback phrasing' },
      ] });
    }
    if (node.id === 'reviewer') return receipt({ verdicts: input.candidates.map(candidate => ({
      id: candidate.id, bindingFingerprint: candidate.bindingFingerprint,
      decision: candidate.replacement === 'Use fallback phrasing' ? 'reject' : 'accept',
      reason: candidate.replacement === 'Use fallback phrasing' ? 'unsupported_change' : 'acceptable',
    })) });
    const { row, mode, notes } = evidence.input;
    if (node.id === 'extract' && mode === 'offline') throw new Error('Fixture unavailable');
    const extracted = mode === 'passing' || node.instructions.includes('Use complete evidence');
    const ok = evidence.dependencies[0]?.output.extracted || (row === 1 && node.instructions.includes('Use fallback phrasing'));
    const format = mode === 'graph-campaign' ? node.instructions.includes('Use structured answer') :
      !['multi-round', 'holdout'].includes(mode) || (node.id === 'extract'
        ? node.instructions.includes('Use normalized fields') : evidence.dependencies[0]?.output.format === true);
    return receipt({ extracted, ok: Boolean(ok), format, guard: mode !== 'review', notes });
  }
`;
const driver = { module: 'fixture.mjs', sha256: createHash('sha256').update(source).digest('hex') };
const node = (id, instructions, dependsOn = [], reads = []) => ({ id, instructions, dependsOn, reads,
  kind: 'llm', adapter: 'fixture', provider: 'fixture', model: 'fixture-model', receiveInput: true,
  output: { type: 'object' } });
const extract = node('extract', 'Extract | Only use header | Legacy shape | Stop');
const audit = node('audit', 'Audit | Diagnostic tag | Stop');
const answer = node('answer', 'Answer | Repeat supplied claim | Stop', ['extract', 'audit'], ['extract']);
const graph = { schema: 'open-evals-system-plan-v10', id: 'diagnostic-fixture', concurrency: 2,
  nodes: [extract, audit, answer], outputs: ['answer'], checks: ['ok', 'guard', 'format'].map(key => ({
    id: key, severity: 'required', kind: 'equals', source: { kind: 'node_output', node: 'answer', path: [key] }, expected: true,
  })),
};
const component = (node, componentId, text) => ({
  nodeId: node.id, componentId, start: node.instructions.indexOf(text), end: node.instructions.indexOf(text) + text.length,
});
const notes = 'private synthetic diagnostic notes';
const extraProviderField = 'unrequested fixture response text';
const cases = [1, 2].map(row => ({ caseId: `case-${row}`, input: { row, mode: 'diagnostic', notes } }));
const reserved = { caseId: 'reserve', input: { row: 3, mode: 'holdout', notes } };
const pins = entries => entries.map(({ caseId, input }) => ({ caseId, inputFingerprint: stableHash(input, 64) }));

test('diagnose archived graph failures and materialize scoped proposals for paired execution', { timeout: 45000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'open-evals-prompt-diagnostic-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const registryFile = join(folder, 'registry.json');
  const writeRegistry = (file, plans) => writeFile(file, JSON.stringify({
    schema: 'open-evals-system-registry-v1', systems: plans.map(plan => ({ plan, driver })),
  }), { flag: 'wx' });
  await writeFile(join(folder, driver.module), source);
  await writeRegistry(registryFile, [graph]);
  let registry = await loadSystemRegistry(registryFile);
  const [baseline] = registry.list();
  const dispatched = [], roleCalls = [];
  let generatorReceipt, simulate, reusedHoldoutReceipt, reusedFrontierReceipt;
  const token = 'local-prompt-diagnostic-fixture-token';
  const server = createSystemWorker({ token, experiments: true, registry: { list: () => registry.list(), get(...args) {
    const binding = registry.get(...args);
    return { ...binding, async driver(request) {
      if (!['proposer', 'reviewer'].includes(request.node.id)) {
        dispatched.push(request.evidence.input.row);
        const holdout = request.evidence.input.mode === 'holdout';
        if (holdout && simulate === 'holdout_unavailable' && request.node.id === 'extract' &&
            request.node.instructions.includes('Use normalized fields')) throw new Error('Fixture holdout unavailable');
        const result = await binding.driver(request);
        result.usage = { inputTokens: 2, outputTokens: 1 };
        const upstream = request.evidence.dependencies[0]?.output;
        if (request.node.id === 'answer' && request.node.instructions.includes('Use alternate complete answer')) result.output.ok = true;
        if (simulate === 'frontier_regression' && request.node.id === 'extract' &&
            request.node.instructions.includes('Use narrower evidence')) result.output.guard = false;
        if (simulate === 'frontier_regression' && request.node.id === 'answer' && upstream?.guard === false) result.output.guard = false;
        if (simulate === 'baseline_drift' && request.node.id === 'answer' && upstream?.extracted && !upstream.format) {
          result.output.ok = false;
        }
        if (holdout && simulate === 'holdout_regression' && request.node.id === 'answer' && upstream?.format) result.output.guard = false;
        if (simulate === 'experiment_critical' && request.node.id === 'answer' && upstream?.extracted) result.output.guard = false;
        if ((holdout || simulate === 'experiment_reuse') && reusedHoldoutReceipt) {
          result.requestId = reusedHoldoutReceipt;
          reusedHoldoutReceipt = undefined;
        }
        return result;
      }
      roleCalls.push({ nodeId: request.node.id, input: request.evidence.input });
      const result = await binding.driver(request);
      if (request.node.id === 'proposer') {
        if (simulate?.startsWith('frontier')) {
          const [scope] = request.evidence.input.components;
          const componentId = simulate === 'frontier_out_of_scope' ? 'phrasing' : scope.componentId;
          result.output = { proposals: simulate === 'frontier_empty' ? [] : [{ id: 'frontier-edit', componentId,
            replacement: componentId === 'extraction' ? 'Use narrower evidence' : 'Use alternate complete answer' }] };
        }
        if (reusedFrontierReceipt) {
          result.requestId = reusedFrontierReceipt;
          reusedFrontierReceipt = undefined;
        }
        generatorReceipt = result.requestId;
        if (simulate === 'wrong_component') result.output.proposals[0].componentId = 'logging';
        if (simulate === 'empty') result.output.proposals = [];
        if (simulate === 'extra_proposer_field') result.output.internalNotes = extraProviderField;
      } else {
        if (simulate === 'unavailable') throw new Error('Fixture review unavailable');
        if (simulate === 'wrong_binding') result.output.verdicts[0].bindingFingerprint = 'f'.repeat(64);
        if (simulate === 'reject') Object.assign(result.output.verdicts[0], { decision: 'reject', reason: 'instruction_conflict' });
        if (simulate === 'parallel_all') {
          for (const verdict of result.output.verdicts) Object.assign(verdict, { decision: 'accept', reason: 'acceptable' });
        }
        if (simulate === 'reused') result.requestId = generatorReceipt;
        if (simulate === 'extra_reviewer_field') result.output.verdicts[0].internalNotes = extraProviderField;
      }
      return result;
    } };
  } } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, value, authorized = true) => {
    const response = await fetch(origin + path, { method: 'POST', body: JSON.stringify(value),
      headers: { ...(authorized ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' } });
    return { status: response.status, body: await response.json() };
  };
  const attributionPath = '/v1/prompt-improvement/attribution';
  const call = (operation, value, authorized) => post(`${attributionPath}/${operation}`, value, authorized);
  const cli = (operation, value, extra = []) => spawnSync(process.execPath,
    [executable, 'system', `improvement-attribution-${operation}`, '-', ...extra],
    { input: JSON.stringify(value), encoding: 'utf8', timeout: 10000 });
  const plan = { schema: 'open-evals-prompt-diagnostic-plan-v1', systemId: graph.id,
    baselineBindingFingerprint: baseline.bindingFingerprint, diagnosticCases: pins(cases), protectedHoldout: pins([reserved]),
    reviewChecks: [{ checkId: 'guard', disposition: 'safety_review' }],
    mutableComponents: [
      component(extract, 'extraction', 'Only use header'),
      component(answer, 'phrasing', 'Repeat supplied claim'),
      component(audit, 'logging', 'Diagnostic tag'),
    ],
  };
  assert.equal((await call('diagnostic-plan', plan, false)).status, 401);
  assert.equal((await call('diagnostic-plan', { ...plan, protectedHoldout: pins([{ ...cases[0], caseId: 'alias' }]) })).status, 422);
  assert.equal((await call('diagnostic-plan', { ...plan, mutableComponents: [{ ...plan.mutableComponents[0], end: 1000 }] })).status, 422);
  assert.equal(dispatched.length, 0);

  async function gather(diagnosticCases, policy = plan) {
    const sealed = await call('diagnostic-plan', { ...policy, diagnosticCases: pins(diagnosticCases) });
    assert.equal(sealed.status, 200);
    const offlinePlan = cli('diagnostic-plan', sealed.body.plan, ['--registry', registryFile]);
    assert.equal(offlinePlan.status, 0, offlinePlan.stderr);
    assert.deepEqual(JSON.parse(offlinePlan.stdout), sealed.body);
    const sources = [];
    for (const entry of diagnosticCases) {
      const result = await post('/v1/system-runs', { systemId: graph.id, bindingFingerprint: baseline.bindingFingerprint, ...entry });
      assert.equal(result.status, 200);
      sources.push({ artifact: result.body, expectedArtifactFingerprint: result.body.fingerprint });
    }
    return { plan: sealed.body.plan, expectedPlanFingerprint: sealed.body.planFingerprint, sources };
  }
  const evidence = await gather(cases);
  const diagnosed = await call('diagnose', evidence);
  assert.equal(diagnosed.status, 200);
  const report = diagnosed.body;
  assert.equal(report.decision, 'ready_for_proposals');
  assert.deepEqual(report.failures.map(({ checkId, nodeIds, upstreamNodeIds, componentIds, cases }) =>
    ({ checkId, nodeIds, upstreamNodeIds, componentIds, cases: cases.map(item => item.caseId) })), [
    { checkId: 'ok', nodeIds: ['answer'], upstreamNodeIds: ['extract'], componentIds: ['extraction', 'phrasing'], cases: ['case-1', 'case-2'] },
  ]);
  assert.ok(report.failures[0].cases.every(({ eventIndices }) => eventIndices.length === 1));
  assert.ok([notes, reserved.caseId, extract.instructions, answer.instructions].every(text => !JSON.stringify(report).includes(text)));
  const locallyDiagnosed = cli('diagnose', evidence);
  assert.equal(locallyDiagnosed.status, 0, locallyDiagnosed.stderr);
  assert.deepEqual(JSON.parse(locallyDiagnosed.stdout), report);
  const diagnostic = { ...evidence, report, expectedReportFingerprint: report.fingerprint };
  assert.equal((await call('diagnostic-verify', diagnostic)).status, 200);
  assert.equal((await call('diagnose', { ...evidence, sources: evidence.sources.toReversed() })).status, 422);
  assert.equal((await call('diagnose', { ...evidence, sources: [
    { ...evidence.sources[0], expectedArtifactFingerprint: 'a'.repeat(64) }, evidence.sources[1],
  ] })).status, 422);

  const proposed = {
    diagnostic, minimumRepairedCases: 2, maximumInvocations: 24,
    proposals: [
      { id: 'evidence-repair', componentId: 'extraction', replacement: 'Use complete evidence' },
      { id: 'answer-repair', componentId: 'phrasing', replacement: 'Use fallback phrasing' },
    ],
  };
  assert.equal((await call('diagnostic-candidates', { ...proposed, maximumInvocations: 23 })).status, 422);
  assert.equal((await call('diagnostic-candidates', { ...proposed,
    proposals: [{ id: 'irrelevant', componentId: 'logging', replacement: 'New tag' }] })).status, 422);
  const { fingerprint: _, ...changed } = structuredClone(report);
  changed.failures[0].componentIds.push('logging');
  const falsePin = stableHash(changed, 64);
  assert.equal((await call('diagnostic-candidates', { ...proposed,
    diagnostic: { ...diagnostic, report: { ...changed, fingerprint: falsePin }, expectedReportFingerprint: falsePin } })).status, 422);
  const preparation = await call('diagnostic-candidates', proposed);
  assert.equal(preparation.status, 200, JSON.stringify(preparation.body));
  const prepared = preparation.body;
  const locallyPrepared = cli('diagnostic-candidates', proposed);
  assert.equal(locallyPrepared.status, 0, locallyPrepared.stderr);
  assert.deepEqual(JSON.parse(locallyPrepared.stdout), prepared);
  assert.deepEqual(prepared.candidates[0].plan, { ...graph,
    nodes: [{ ...extract, instructions: 'Extract | Use complete evidence | Legacy shape | Stop' }, audit, answer] });
  const execution = { plan: prepared.executionPlan, expectedPlanFingerprint: prepared.executionPlanFingerprint };
  assert.equal((await call('execution-run', execution)).status, 409);
  assert.equal(dispatched.length, 6);
  const executionRegistryFile = join(folder, 'reviewed-registry.json');
  await writeRegistry(executionRegistryFile, [graph, ...prepared.candidates.map(candidate => candidate.plan)]);
  registry = await loadSystemRegistry(executionRegistryFile);
  const executed = await call('execution-run', execution);
  assert.equal(executed.status, 200, JSON.stringify(executed.body));
  assert.equal(executed.body.invocationLimit, 24);
  assert.equal(executed.body.report.route.interventionId, 'evidence-repair');
  assert.equal(executed.body.report.interventions[1].repairedCases, 1);
  assert.equal(dispatched.length, 30);
  assert.ok(dispatched.every(row => row === 1 || row === 2));
  const executionProof = { record: executed.body, expectedPlanFingerprint: execution.expectedPlanFingerprint,
    expectedRecordFingerprint: executed.body.fingerprint };
  assert.equal((await call('execution-verify', executionProof)).status, 200);

  for (const [mode, expected] of [['offline', 'incomplete'], ['review', 'review_required'], ['passing', 'no_prompt_opportunity']]) {
    const other = await gather([{ ...cases[0], input: { ...cases[0].input, mode } }]);
    const refusal = await call('diagnose', other);
    assert.equal(refusal.status, 200);
    assert.equal(refusal.body.decision, expected);
    const proof = { ...other, report: refusal.body, expectedReportFingerprint: refusal.body.fingerprint };
    assert.equal((await call('diagnostic-candidates', { ...proposed, diagnostic: proof })).status, 422);
    if (mode === 'offline') {
      assert.equal(refusal.body.failedNodes[0].nodeId, 'extract');
      assert.equal(refusal.body.failedNodes[0].reason, 'invocation_error');
    }
  }
  if (process.env.OPEN_EVALS_TEST_PROMPT_DIAGNOSTIC_ARCHIVE) {
    await writeFile(process.env.OPEN_EVALS_TEST_PROMPT_DIAGNOSTIC_ARCHIVE,
      JSON.stringify({ diagnostic, proposed, prepared, executionProof }) + '\n', { flag: 'wx', mode: 0o600 });
  }

  const earlierStudy = executionProof.record;
  await t.test('generate two interventions, replay independent review and execute only the approved one', async roleTest => {
    const role = (name, instructions) => ({ schema: 'open-evals-system-plan-v1', id: `fixture-${name}`,
      concurrency: 1, outputs: [name], nodes: [node(name, instructions)] });
    const proposer = role('proposer', 'Propose scoped prompt replacements.');
    const reviewer = role('reviewer', 'Review the exact proposed changes independently.');
    const roleRegistryFile = join(folder, 'proposal-registry.json');
    await writeRegistry(roleRegistryFile, [graph, proposer, reviewer]);
    registry = await loadSystemRegistry(roleRegistryFile);
    const [, generatorRef, reviewerRef] = registry.list();
    const binding = ({ systemId, bindingFingerprint }) => ({ systemId, bindingFingerprint });
    const plan = { schema: 'open-evals-prompt-proposal-plan-v1', diagnosticFingerprint: report.fingerprint,
      generator: binding(generatorRef), reviewer: binding(reviewerRef),
      maximumProposals: 2, minimumRepairedCases: 2, maximumInvocations: 24 };
    const sameRole = await call('proposal-plan', { plan: { ...plan, reviewer: plan.generator }, diagnostic });
    assert.equal(sameRole.status, 422);
    const wrongRole = await call('proposal-plan', { plan: { ...plan, reviewer: binding(baseline) }, diagnostic });
    assert.equal(wrongRole.status, 422);
    const overBudget = await call('proposal-plan', { plan: { ...plan, maximumInvocations: 23 }, diagnostic });
    assert.equal(overBudget.status, 422);
    const planned = await call('proposal-plan', { plan, diagnostic });
    assert.equal(planned.status, 200, JSON.stringify(planned.body));
    const localPlan = cli('proposal-plan', { plan, diagnostic }, ['--registry', roleRegistryFile]);
    assert.equal(localPlan.status, 0, localPlan.stderr);
    assert.deepEqual(JSON.parse(localPlan.stdout), planned.body);
    const request = { plan: planned.body.plan, diagnostic, expectedPlanFingerprint: planned.body.planFingerprint };
    assert.equal((await call('proposal-run', request, false)).status, 401);
    assert.equal((await call('proposal-run', { ...request, expectedPlanFingerprint: 'e'.repeat(64) })).status, 422);
    assert.equal(roleCalls.length, 0);

    const executed = await call('proposal-run', request);
    assert.equal(executed.status, 200, JSON.stringify(executed.body));
    const record = executed.body;
    assert.equal(record.decision, 'ready_for_execution');
    assert.deepEqual(roleCalls.map(({ nodeId }) => nodeId), ['proposer', 'reviewer']);
    for (const { input } of roleCalls) {
      const serialized = JSON.stringify(input);
      assert.ok([notes, reserved.caseId, cases[0].caseId, extract.instructions, audit.instructions, answer.instructions]
        .every(text => !serialized.includes(text)));
    }
    assert.equal(roleCalls[1].input.generatorArtifactFingerprint, record.generator.fingerprint);
    assert.deepEqual(record.verdicts.map(row => row.decision), ['accept', 'reject']);
    assert.deepEqual(record.accepted.candidates.map(row => row.intervention.id), ['generated-extraction']);

    const verification = record => ({ diagnostic, record, expectedPlanFingerprint: request.expectedPlanFingerprint,
      expectedRecordFingerprint: record.fingerprint });
    const proof = verification(record);
    const verified = await call('proposal-verify', proof);
    assert.deepEqual(verified, { status: 200, body: { verified: true, fingerprint: record.fingerprint, decision: record.decision } });
    const localVerify = cli('proposal-verify', proof);
    assert.equal(localVerify.status, 0, localVerify.stderr);
    assert.deepEqual(JSON.parse(localVerify.stdout), verified.body);
    const localRun = cli('proposal-run', request, ['--registry', roleRegistryFile]);
    assert.equal(localRun.status, 0, localRun.stderr);
    assert.equal((await call('proposal-verify', verification(JSON.parse(localRun.stdout)))).status, 200);
    assert.equal(roleCalls.length, 2);

    const { fingerprint: _, ...unreviewed } = structuredClone(record);
    unreviewed.accepted = prepared;
    assert.equal((await call('proposal-verify', verification({ ...unreviewed, fingerprint: stableHash(unreviewed, 64) }))).status, 422);
    for (const [mode, decision, calls] of [
      ['wrong_component', 'generator_invalid', 1], ['empty', 'no_proposals', 1],
      ['extra_proposer_field', 'generator_invalid', 1], ['extra_reviewer_field', 'reviewer_invalid', 2],
      ['wrong_binding', 'reviewer_invalid', 2], ['reused', 'reviewer_invalid', 2],
      ['unavailable', 'reviewer_unavailable', 2], ['reject', 'rejected', 2],
    ]) {
      const before = roleCalls.length;
      simulate = mode;
      const stopped = await call('proposal-run', request);
      assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
      assert.equal(stopped.body.decision, decision);
      assert.equal(stopped.body.accepted, null);
      assert.equal(JSON.stringify(stopped.body).includes(extraProviderField), false);
      assert.equal(roleCalls.length - before, calls);
      assert.equal((await call('proposal-verify', verification(stopped.body))).status, 200);
    }
    simulate = undefined;

    await roleTest.test('run and replay one sealed round without publishing generated bindings', async () => {
      const draft = { plan: { schema: 'open-evals-prompt-optimization-round-plan-v1', proposal: plan }, diagnostic };
      const plannedRound = await call('round-plan', draft);
      assert.equal(plannedRound.status, 200);
      assert.equal(plannedRound.body.proposalPlanFingerprint, request.expectedPlanFingerprint);
      assert.notEqual(plannedRound.body.planFingerprint, request.expectedPlanFingerprint);
      const localRoundPlan = cli('round-plan', draft, ['--registry', roleRegistryFile]);
      assert.equal(localRoundPlan.status, 0, localRoundPlan.stderr);
      assert.deepEqual(JSON.parse(localRoundPlan.stdout), plannedRound.body);
      const round = { ...draft, plan: plannedRound.body.plan, expectedPlanFingerprint: plannedRound.body.planFingerprint };
      const roleBefore = roleCalls.length, targetBefore = dispatched.length;
      assert.equal((await call('round-run', round, false)).status, 401);
      assert.equal((await call('round-run', { ...round, expectedPlanFingerprint: request.expectedPlanFingerprint })).status, 422);
      assert.equal(roleCalls.length, roleBefore);
      assert.equal(dispatched.length, targetBefore);
      const shared = registry.list();
      const manifest = await readFile(roleRegistryFile);
      const result = await call('round-run', round);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      const measured = result.body;
      assert.equal(measured.decision, 'route_ready');
      assert.equal(measured.invocationLimit, 14);
      assert.equal(measured.selection.interventionId, 'generated-extraction');
      assert.equal(measured.selection.bindingFingerprint, record.accepted.candidates[0].reference.bindingFingerprint);
      assert.equal(measured.execution.report.interventions[0].repairedCases, 2);
      assert.deepEqual(Object.keys(measured.execution.studies), ['generated-extraction']);
      assert.deepEqual(roleCalls.slice(roleBefore).map(role => role.nodeId), ['proposer', 'reviewer']);
      assert.equal(dispatched.length - targetBefore, 12);
      assert.deepEqual(registry.list(), shared);
      assert.deepEqual(await readFile(roleRegistryFile), manifest);
      assert.equal((await post('/v1/system-runs', { systemId: graph.id, bindingFingerprint: measured.selection.bindingFingerprint,
        ...cases[0] })).status, 409);

      const roundProof = record => ({ record, diagnostic, expectedPlanFingerprint: round.expectedPlanFingerprint,
        expectedRecordFingerprint: record.fingerprint });
      const expected = { verified: true, fingerprint: measured.fingerprint, decision: 'route_ready', invocationLimit: 14 };
      assert.deepEqual(await call('round-verify', roundProof(measured)), { status: 200, body: expected });
      const portableVerification = cli('round-verify', roundProof(measured));
      assert.equal(portableVerification.status, 0, portableVerification.stderr);
      assert.deepEqual(JSON.parse(portableVerification.stdout), expected);
      const { fingerprint: _, ...substituted } = structuredClone(measured);
      substituted.execution = earlierStudy;
      assert.equal((await call('round-verify', roundProof({ ...substituted, fingerprint: stableHash(substituted, 64) }))).status, 422);

      const noReviewCalls = roleCalls.length, beforeMeasure = dispatched.length;
      // Measurement needs only the original target binding and the independently retained review.
      registry = await loadSystemRegistry(registryFile);
      const measurement = { ...round, review: record, expectedReviewFingerprint: record.fingerprint };
      assert.equal((await call('round-measure', { ...measurement, expectedReviewFingerprint: 'a'.repeat(64) })).status, 422);
      assert.equal(dispatched.length, beforeMeasure);
      const resumed = await call('round-measure', measurement);
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
      assert.equal(resumed.body.review.fingerprint, record.fingerprint);
      assert.deepEqual(resumed.body.selection, measured.selection);
      assert.equal((await call('round-verify', roundProof(resumed.body))).status, 200);
      assert.equal(roleCalls.length, noReviewCalls);
      assert.equal(dispatched.length - beforeMeasure, 12);
      assert.deepEqual(registry.list(), [baseline]);
      const local = cli('round-run', round, ['--registry', roleRegistryFile]);
      assert.equal(local.status, 0, local.stderr);
      assert.equal((await call('round-verify', roundProof(JSON.parse(local.stdout)))).status, 200);

      registry = await loadSystemRegistry(roleRegistryFile);
      const beforeRejected = dispatched.length;
      simulate = 'reject';
      const stopped = await call('round-run', round);
      simulate = undefined;
      assert.equal(stopped.status, 200);
      assert.equal(stopped.body.decision, 'rejected');
      assert.equal(stopped.body.execution, null);
      assert.equal(stopped.body.selection, null);
      assert.equal(stopped.body.invocationLimit, 2);
      assert.equal(dispatched.length, beforeRejected);
      assert.equal((await call('round-verify', roundProof(stopped.body))).status, 200);
      if (process.env.OPEN_EVALS_TEST_PROMPT_ROUND_ARCHIVE) {
        await writeFile(process.env.OPEN_EVALS_TEST_PROMPT_ROUND_ARCHIVE, JSON.stringify(roundProof(measured)) + '\n',
          { flag: 'wx', mode: 0o600 });
      }
    });

    await roleTest.test('carry parallel study approval into only the accepted prompt proposals', async () => {
      const round = { schema: 'open-evals-prompt-optimization-round-plan-v1', proposal: { ...plan, parallelStudies: 2 } };
      const draft = { plan: { schema: 'open-evals-prompt-optimization-campaign-plan-v2',
        maximumRounds: 1, maximumInvocations: 26, round }, diagnostic };
      const sealed = await call('campaign-plan', draft);
      assert.equal(sealed.status, 200, JSON.stringify(sealed.body));
      const approved = { plan: sealed.body.plan, diagnostic, expectedPlanFingerprint: sealed.body.planFingerprint };
      const onlyOne = await call('campaign-run', approved);
      assert.equal(onlyOne.status, 200, JSON.stringify(onlyOne.body));
      assert.equal(onlyOne.body.rounds[0].execution.plan.schema, 'open-evals-prompt-attribution-execution-plan-v1');
      assert.equal(onlyOne.body.invocationLimit, 14);
      simulate = 'parallel_all';
      const both = await call('campaign-run', approved);
      simulate = undefined;
      assert.equal(both.status, 200, JSON.stringify(both.body));
      assert.equal(both.body.rounds[0].execution.plan.schema, 'open-evals-prompt-attribution-execution-plan-v2');
      assert.equal(both.body.rounds[0].execution.plan.parallelStudies, 2);
      assert.equal(both.body.invocationLimit, 26);
      assert.equal(both.body.decision, 'converged');
      assert.equal((await call('campaign-verify', { record: both.body, diagnostic, expectedPlanFingerprint: sealed.body.planFingerprint,
        expectedRecordFingerprint: both.body.fingerprint })).status, 200);
    });

    await roleTest.test('continue from a verified winning baseline with rebased prompt spans and a campaign-wide budget', async campaignTest => {
      const formatting = component(extract, 'formatting', 'Legacy shape');
      const multiCases = cases.map(entry => ({ ...entry, input: { ...entry.input, mode: 'multi-round' } }));
      const ground = await gather(multiCases, { ...diagnostic.plan,
        mutableComponents: [...diagnostic.plan.mutableComponents, formatting] });
      const diagnosed = await call('diagnose', ground);
      assert.equal(diagnosed.status, 200);
      assert.deepEqual(diagnosed.body.failures.map(row => row.checkId), ['ok', 'format']);
      const diagnosticProof = { ...ground, report: diagnosed.body, expectedReportFingerprint: diagnosed.body.fingerprint };
      const round = { schema: 'open-evals-prompt-optimization-round-plan-v1',
        proposal: { ...plan, diagnosticFingerprint: diagnosed.body.fingerprint } };
      const draft = { plan: { schema: 'open-evals-prompt-optimization-campaign-plan-v1',
        round, maximumRounds: 3, maximumInvocations: 40 }, diagnostic: diagnosticProof };
      const sealed = await call('campaign-plan', draft);
      assert.equal(sealed.status, 200);
      const localPlan = cli('campaign-plan', draft, ['--registry', roleRegistryFile]);
      assert.equal(localPlan.status, 0, localPlan.stderr);
      assert.deepEqual(JSON.parse(localPlan.stdout), sealed.body);
      const approved = { plan: sealed.body.plan, diagnostic: diagnosticProof, expectedPlanFingerprint: sealed.body.planFingerprint };
      const proof = record => ({ record, diagnostic: diagnosticProof, expectedPlanFingerprint: approved.expectedPlanFingerprint,
        expectedRecordFingerprint: record.fingerprint });
      const beforeFirst = dispatched.length, beforeFirstRoles = roleCalls.length;
      assert.equal((await call('campaign-plan', { ...draft, plan: { ...draft.plan, maximumInvocations: 25 } })).status, 422);
      assert.equal((await call('campaign-run', { ...approved, expectedPlanFingerprint: sealed.body.firstRoundPlanFingerprint })).status, 422);
      assert.equal((await call('campaign-run', approved, false)).status, 401);
      assert.equal(dispatched.length, beforeFirst);
      assert.equal(roleCalls.length, beforeFirstRoles);

      const first = await call('campaign-step', approved);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(first.body.decision, 'ready');
      assert.equal(first.body.invocationLimit, 14);
      assert.equal(first.body.rounds[0].selection.componentId, 'extraction');
      assert.equal(first.body.rounds[0].planFingerprint, sealed.body.firstRoundPlanFingerprint);
      assert.equal(dispatched.length - beforeFirst, 12);
      assert.equal(roleCalls.length - beforeFirstRoles, 2);
      assert.equal((await call('campaign-verify', proof(first.body))).status, 200);
      const resume = { ...approved, resume: { record: first.body, expectedRecordFingerprint: first.body.fingerprint } };
      assert.equal((await call('campaign-step', { ...resume, resume: { ...resume.resume, expectedRecordFingerprint: 'a'.repeat(64) } })).status, 422);
      assert.equal(dispatched.length - beforeFirst, 12);
      assert.equal(roleCalls.length - beforeFirstRoles, 2);

      const final = await call('campaign-run', resume);
      assert.equal(final.status, 200, JSON.stringify(final.body));
      const completed = final.body;
      assert.equal(completed.decision, 'converged');
      assert.equal(completed.invocationLimit, 28);
      assert.equal(completed.nextRoundPlanFingerprint, null);
      assert.equal(completed.rounds.length, 2);
      assert.deepEqual(completed.rounds[0], first.body.rounds[0]);
      assert.equal(completed.rounds[1].planFingerprint, first.body.nextRoundPlanFingerprint);
      assert.equal(completed.rounds[1].execution.plan.attribution.baselineBindingFingerprint, first.body.incumbent.bindingFingerprint);
      assert.deepEqual(completed.rounds[1].execution.plan.attribution.protectedHoldout, diagnosticProof.plan.protectedHoldout);
      const selected = completed.rounds[1].review.accepted.candidates[0];
      assert.equal(selected.intervention.componentId, 'formatting');
      assert.equal(selected.intervention.start, formatting.start + 'Use complete evidence'.length - 'Only use header'.length);
      assert.equal(selected.plan.nodes[0].instructions, 'Extract | Use complete evidence | Use normalized fields | Stop');
      assert.deepEqual(completed.incumbent, selected.reference);
      assert.equal(dispatched.length - beforeFirst, 24);
      assert.equal(roleCalls.length - beforeFirstRoles, 4);
      assert.ok(dispatched.every(row => row === 1 || row === 2));
      assert.deepEqual(registry.list().map(ref => ref.systemId), [graph.id, proposer.id, reviewer.id]);
      assert.equal((await post('/v1/system-runs', { systemId: graph.id, bindingFingerprint: completed.incumbent.bindingFingerprint,
        ...multiCases[0] })).status, 409);

      const verify = await call('campaign-verify', proof(completed));
      assert.deepEqual(verify, { status: 200, body: { verified: true, fingerprint: completed.fingerprint,
        decision: 'converged', rounds: 2, invocationLimit: 28, incumbent: completed.incumbent } });
      const locallyVerified = cli('campaign-verify', proof(completed));
      assert.equal(locallyVerified.status, 0, locallyVerified.stderr);
      assert.deepEqual(JSON.parse(locallyVerified.stdout), verify.body);
      const localRun = cli('campaign-run', approved, ['--registry', roleRegistryFile]);
      assert.equal(localRun.status, 0, localRun.stderr);
      assert.equal((await call('campaign-verify', proof(JSON.parse(localRun.stdout)))).status, 200);
      const { fingerprint: _, ...fabricated } = structuredClone(completed);
      fabricated.rounds.reverse();
      assert.equal((await call('campaign-verify', proof({ ...fabricated, fingerprint: stableHash(fabricated, 64) }))).status, 422);

      const afterTerminal = await call('campaign-step', { ...approved,
        resume: { record: completed, expectedRecordFingerprint: completed.fingerprint } });
      assert.deepEqual(afterTerminal, final);
      assert.equal(dispatched.length - beforeFirst, 24);
      assert.equal(roleCalls.length - beforeFirstRoles, 4);

      simulate = 'baseline_drift';
      const drift = await call('campaign-run', resume);
      simulate = undefined;
      assert.equal(drift.status, 200);
      assert.equal(drift.body.rounds[1].decision, 'route_ready');
      assert.equal(drift.body.decision, 'baseline_drift');
      assert.deepEqual(drift.body.incumbent, first.body.incumbent);
      assert.equal((await call('campaign-verify', proof(drift.body))).status, 200);

      for (const [policy, expected] of [[{ maximumInvocations: 26 }, 'budget_exhausted'], [{ maximumRounds: 1, maximumInvocations: 26 }, 'round_limit_reached']]) {
        const restricted = await call('campaign-plan', { ...draft, plan: { ...draft.plan, ...policy } });
        assert.equal(restricted.status, 200);
        const stopped = await call('campaign-run', { ...approved, plan: restricted.body.plan, expectedPlanFingerprint: restricted.body.planFingerprint });
        assert.equal(stopped.status, 200);
        assert.equal(stopped.body.decision, expected);
        assert.equal(stopped.body.rounds.length, 1);
        assert.equal(stopped.body.invocationLimit, 14);
      }
      const parallelDraft = { ...draft, plan: { ...draft.plan, maximumInvocations: 28,
        round: { ...round, proposal: { ...round.proposal, parallelStudies: 2 } } } };
      const parallel = await call('campaign-plan', parallelDraft);
      assert.equal(parallel.status, 200, JSON.stringify(parallel.body));
      const constrained = await call('campaign-run', { ...approved, plan: parallel.body.plan,
        expectedPlanFingerprint: parallel.body.planFingerprint });
      assert.equal(constrained.status, 200, JSON.stringify(constrained.body));
      assert.equal(constrained.body.decision, 'converged');
      assert.equal(constrained.body.invocationLimit, 28);
      assert.equal(constrained.body.rounds[1].plan.proposal.maximumProposals, 1);
      assert.equal(Object.hasOwn(constrained.body.rounds[1].plan.proposal, 'parallelStudies'), false);
      if (process.env.OPEN_EVALS_TEST_PROMPT_CAMPAIGN_ARCHIVE) {
        await writeFile(process.env.OPEN_EVALS_TEST_PROMPT_CAMPAIGN_ARCHIVE, JSON.stringify(proof(completed)) + '\n',
          { flag: 'wx', mode: 0o600 });
      }

      await campaignTest.test('qualify the accumulated variant against the pristine binding on the reserved cases', async () => {
        const study = { schema: 'open-evals-system-study-plan-v4', systemId: graph.id,
          baselineBindingFingerprint: baseline.bindingFingerprint, candidateBindingFingerprint: completed.incumbent.bindingFingerprint,
          absoluteThreshold: 100, maximumRegression: 0, maximumInvocations: 11, cases: [reserved],
          repeatability: [{ id: 'format-repeatability', caseId: reserved.caseId,
            policy: { schema: 'open-evals-system-repeatability-plan-v2',
              selection: { kind: 'node_output', nodeId: 'extract', path: ['format'] },
              trials: 5, labels: [false, true], minimumAgreementPercent: 100 } }],
        };
        const draft = { campaign: proof(completed), study, minimumHoldoutRepairs: 1 };
        const before = dispatched.length, beforeRoles = roleCalls.length;
        const planQualification = value => call('campaign-qualify-plan', value);
        for (const changed of [
          { ...draft, campaign: proof(first.body) },
          { ...draft, campaign: proof(drift.body), study: { ...study, candidateBindingFingerprint: first.body.incumbent.bindingFingerprint } },
          { ...draft, study: { ...study, candidateBindingFingerprint: first.body.incumbent.bindingFingerprint } },
          { ...draft, study: { ...study, baselineBindingFingerprint: first.body.incumbent.bindingFingerprint } },
          { ...draft, study: { ...study, cases: [{ ...reserved, input: { ...reserved.input, row: 4 } }] } },
          { ...draft, study: { ...study, maximumInvocations: 10 } },
        ]) assert.equal((await planQualification(changed)).status, 422);
        const planned = await planQualification(draft);
        assert.equal(planned.status, 200, JSON.stringify(planned.body));
        assert.deepEqual(planned.body.plan.repairCheckIds, ['format', 'ok']);
        assert.equal(planned.body.invocationLimit, 11);
        const locallyPlanned = cli('campaign-qualify-plan', draft);
        assert.equal(locallyPlanned.status, 0, locallyPlanned.stderr);
        assert.deepEqual(JSON.parse(locallyPlanned.stdout), planned.body);
        const request = { ...draft, study: planned.body.study, expectedPlanFingerprint: planned.body.planFingerprint };
        assert.equal((await call('campaign-qualify-run', request, false)).status, 401);
        assert.equal((await call('campaign-qualify-run', { ...request, expectedPlanFingerprint: completed.planFingerprint })).status, 422);
        assert.equal(dispatched.length, before);
        assert.equal(roleCalls.length, beforeRoles);

        registry = await loadSystemRegistry(registryFile);
        const result = await call('campaign-qualify-run', request);
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.equal(result.body.decision, 'pass');
        assert.equal(result.body.release.decision, 'pass');
        assert.equal(result.body.release.repeatability[0].decision, 'pass');
        assert.deepEqual(result.body.repaired.map(row => row.checkId), ['ok', 'format']);
        assert.equal(result.body.study.sources.baseline[0].reference.bindingFingerprint, baseline.bindingFingerprint);
        assert.equal(result.body.study.sources.candidate[0].reference.bindingFingerprint, completed.incumbent.bindingFingerprint);
        assert.equal(dispatched.length - before, 11);
        assert.ok(dispatched.slice(before).every(row => row === reserved.input.row));
        assert.equal(roleCalls.length, beforeRoles);
        assert.deepEqual(registry.list(), [baseline]);
        assert.equal((await post('/v1/system-runs', { systemId: graph.id, bindingFingerprint: completed.incumbent.bindingFingerprint,
          ...reserved })).status, 409);

        const qualificationProof = record => ({ campaign: draft.campaign, record, expectedPlanFingerprint: request.expectedPlanFingerprint,
          expectedRecordFingerprint: record.fingerprint });
        const verify = await call('campaign-qualify-verify', qualificationProof(result.body));
        assert.deepEqual(verify, { status: 200, body: { verified: true, fingerprint: result.body.fingerprint,
          planFingerprint: request.expectedPlanFingerprint, decision: 'pass' } });
        const offline = cli('campaign-qualify-verify', qualificationProof(result.body));
        assert.equal(offline.status, 0, offline.stderr);
        assert.deepEqual(JSON.parse(offline.stdout), verify.body);
        const local = cli('campaign-qualify-run', request, ['--registry', registryFile]);
        assert.equal(local.status, 0, local.stderr);
        assert.equal((await call('campaign-qualify-verify', qualificationProof(JSON.parse(local.stdout)))).status, 200);
        const { fingerprint: _, ...fabricated } = structuredClone(result.body);
        fabricated.repaired = [];
        assert.equal((await call('campaign-qualify-verify',
          qualificationProof({ ...fabricated, fingerprint: stableHash(fabricated, 64) }))).status, 422);

        reusedHoldoutReceipt = completed.rounds[0].review.generator.run.events.find(event => event.type === 'completed').receipt.requestId;
        const reused = await call('campaign-qualify-run', request);
        assert.equal(reused.status, 200);
        assert.equal(reused.body.decision, 'fail');
        assert.deepEqual(reused.body.reasons, ['holdout_provider_receipt_reused']);
        assert.equal((await call('campaign-qualify-verify', qualificationProof(reused.body))).status, 200);
        for (const [failure, expected] of [['holdout_regression', 'holdout_review_required'], ['holdout_unavailable', 'holdout_release_failed']]) {
          simulate = failure;
          const failed = await call('campaign-qualify-run', request);
          simulate = undefined;
          assert.equal(failed.status, 200);
          assert.equal(failed.body.decision, 'fail');
          assert.ok(failed.body.reasons.includes(expected));
          assert.equal((await call('campaign-qualify-verify', qualificationProof(failed.body))).status, 200);
        }
        assert.equal(roleCalls.length, beforeRoles);
        if (process.env.OPEN_EVALS_TEST_PROMPT_CAMPAIGN_QUALIFICATION_ARCHIVE) {
          await writeFile(process.env.OPEN_EVALS_TEST_PROMPT_CAMPAIGN_QUALIFICATION_ARCHIVE,
            JSON.stringify(qualificationProof(result.body)) + '\n', { flag: 'wx', mode: 0o600 });
        }
        registry = await loadSystemRegistry(roleRegistryFile);
      });
    });

    await roleTest.test('try fresh component batches after a measured miss and qualify the promoted round', async () => {
      const nextCases = cases.map(entry => ({ ...entry, input: { ...entry.input, mode: 'frontier' } }));
      const holdout = { caseId: 'frontier-holdout', input: { row: 33, mode: 'frontier', notes } };
      const ground = await gather(nextCases, { ...diagnostic.plan, schema: 'open-evals-prompt-diagnostic-plan-v2',
        protectedHoldout: pins([holdout]), continuationFingerprint: stableHash('fixture predecessor', 64) });
      const diagnosed = await call('diagnose', ground);
      assert.equal(diagnosed.status, 200);
      const diagnosticProof = { ...ground, report: diagnosed.body, expectedReportFingerprint: diagnosed.body.fingerprint };
      const round = { schema: 'open-evals-prompt-optimization-round-plan-v1',
        proposal: { ...plan, diagnosticFingerprint: diagnosed.body.fingerprint, maximumProposals: 1, maximumInvocations: 12 } };
      const draft = { plan: { schema: 'open-evals-prompt-optimization-campaign-plan-v2', round,
        maximumRounds: 3, maximumInvocations: 28 }, diagnostic: diagnosticProof };
      const sealed = await call('campaign-plan', draft);
      assert.equal(sealed.status, 200, JSON.stringify(sealed.body));
      assert.deepEqual(sealed.body.plan.round.proposal.componentIds, ['extraction']);
      const localPlan = cli('campaign-plan', draft);
      assert.equal(localPlan.status, 0, localPlan.stderr);
      assert.deepEqual(JSON.parse(localPlan.stdout), sealed.body);
      const request = { plan: sealed.body.plan, diagnostic: diagnosticProof, expectedPlanFingerprint: sealed.body.planFingerprint };
      const before = dispatched.length, rolesBefore = roleCalls.length;
      const proof = record => ({ record, diagnostic: diagnosticProof, expectedPlanFingerprint: request.expectedPlanFingerprint,
        expectedRecordFingerprint: record.fingerprint });
      assert.equal((await call('campaign-plan', { ...draft, plan: { ...sealed.body.plan, round: { ...sealed.body.plan.round,
        proposal: { ...sealed.body.plan.round.proposal, componentIds: ['phrasing'] } } } })).status, 422);
      simulate = 'frontier';
      const first = await call('campaign-step', request);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(first.body.decision, 'ready');
      assert.equal(first.body.rounds[0].decision, 'insufficient_evidence');
      assert.equal(first.body.rounds[0].selection, null);
      assert.deepEqual(first.body.incumbent, baseline);
      assert.equal(first.body.invocationLimit, 14);
      const resumed = await call('campaign-run', { ...request, resume: { record: first.body, expectedRecordFingerprint: first.body.fingerprint } });
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
      const completed = resumed.body;
      assert.equal(completed.decision, 'converged');
      assert.equal(completed.invocationLimit, 28);
      assert.deepEqual(completed.rounds.map(item => item.plan.proposal.componentIds), [['extraction'], ['phrasing']]);
      assert.equal(completed.rounds[1].planFingerprint, first.body.nextRoundPlanFingerprint);
      assert.equal(completed.rounds[1].selection.componentId, 'phrasing');
      assert.equal(dispatched.length - before, 24);
      assert.deepEqual(roleCalls.slice(rolesBefore).filter(item => item.nodeId === 'proposer')
        .map(({ input }) => input.components.map(item => item.componentId)), [['extraction'], ['phrasing']]);
      assert.ok(dispatched.slice(before).every(row => row === 1 || row === 2));
      const offline = cli('campaign-verify', proof(completed));
      assert.equal(offline.status, 0, offline.stderr);
      assert.equal(JSON.parse(offline.stdout).decision, 'converged');

      const qualificationDraft = { campaign: proof(completed), minimumHoldoutRepairs: 1, study: {
        schema: 'open-evals-system-study-plan-v1', systemId: graph.id, baselineBindingFingerprint: baseline.bindingFingerprint,
        candidateBindingFingerprint: completed.incumbent.bindingFingerprint, cases: [holdout], absoluteThreshold: 100,
        maximumRegression: 0, maximumInvocations: 6,
      } };
      const plannedQualification = await call('campaign-qualify-plan', qualificationDraft);
      assert.equal(plannedQualification.status, 200, JSON.stringify(plannedQualification.body));
      assert.deepEqual(plannedQualification.body.plan.repairCheckIds, ['ok']);
      const qualification = await call('campaign-qualify-run', { ...qualificationDraft,
        expectedPlanFingerprint: plannedQualification.body.planFingerprint });
      assert.equal(qualification.status, 200, JSON.stringify(qualification.body));
      assert.equal(qualification.body.decision, 'pass');

      const limited = await call('campaign-plan', { ...draft, plan: { ...draft.plan, maximumInvocations: 27 } });
      const exhausted = await call('campaign-run', { ...request, plan: limited.body.plan, expectedPlanFingerprint: limited.body.planFingerprint });
      assert.equal(exhausted.body.decision, 'budget_exhausted');
      assert.equal(exhausted.body.rounds.length, 1);
      for (const [mode, expected] of [['frontier_empty', 'frontier_exhausted'], ['frontier_out_of_scope', 'generator_invalid'],
        ['frontier_regression', 'review_required'], ['frontier_reuse', 'receipt_reused']]) {
        simulate = mode;
        if (mode === 'frontier_reuse') {
          reusedFrontierReceipt = ground.sources[0].artifact.run.events.find(event => event.type === 'completed').receipt.requestId;
        }
        const denied = await call('campaign-run', request);
        assert.equal(denied.status, 200, JSON.stringify(denied.body));
        assert.equal(denied.body.decision, expected);
        assert.equal(denied.body.rounds.length, mode === 'frontier_empty' ? 2 : 1);
        assert.equal((await call('campaign-verify', proof(denied.body))).status, 200);
        if (mode === 'frontier_out_of_scope') assert.equal(denied.body.rounds[0].review.reviewer, null);
      }
      simulate = undefined;
      const directory = process.env.OPEN_EVALS_TEST_PROMPT_FRONTIER_ARCHIVE;
      if (directory) {
        const qualified = { campaign: proof(completed), expectedPlanFingerprint: plannedQualification.body.planFingerprint,
          record: qualification.body, expectedRecordFingerprint: qualification.body.fingerprint };
        await writeFile(join(directory, 'replay.json'), JSON.stringify(qualified) + '\n', { flag: 'wx', mode: 0o600 });
      }
    });

    await roleTest.test('seal whole-graph A/B from a qualified two-node campaign and replay fresh assigned outcomes', async () => {
      const holdout = { caseId: 'graph-reserve', input: { row: 50, mode: 'graph-campaign', notes } };
      const inputs = cases.map(entry => ({ ...entry, input: { ...entry.input, mode: 'graph-campaign' } }));
      const ground = await gather(inputs, { ...diagnostic.plan, protectedHoldout: pins([holdout]) });
      const diagnosis = await call('diagnose', ground);
      assert.equal(diagnosis.status, 200);
      const diagnosticProof = { ...ground, report: diagnosis.body, expectedReportFingerprint: diagnosis.body.fingerprint };
      const draft = { diagnostic: diagnosticProof, plan: { schema: 'open-evals-prompt-optimization-campaign-plan-v1',
        maximumRounds: 3, maximumInvocations: 40, round: { schema: 'open-evals-prompt-optimization-round-plan-v1',
          proposal: { ...plan, diagnosticFingerprint: diagnosis.body.fingerprint } } } };
      const sealed = await call('campaign-plan', draft);
      assert.equal(sealed.status, 200);
      const ran = await call('campaign-run', { ...draft, expectedPlanFingerprint: sealed.body.planFingerprint });
      assert.equal(ran.status, 200, JSON.stringify(ran.body));
      const campaignRecord = ran.body;
      assert.equal(campaignRecord.decision, 'converged');
      assert.deepEqual(campaignRecord.rounds.map(round => round.selection.nodeId), ['extract', 'answer']);
      const campaign = { diagnostic: diagnosticProof, record: campaignRecord, expectedPlanFingerprint: sealed.body.planFingerprint,
        expectedRecordFingerprint: campaignRecord.fingerprint };
      const study = { schema: 'open-evals-system-study-plan-v1', systemId: graph.id, cases: [holdout],
        baselineBindingFingerprint: baseline.bindingFingerprint, candidateBindingFingerprint: campaignRecord.incumbent.bindingFingerprint,
        absoluteThreshold: 100, maximumRegression: 0, maximumInvocations: 6 };
      const qualificationDraft = { campaign, study, minimumHoldoutRepairs: 1 };
      const qualificationPin = await call('campaign-qualify-plan', qualificationDraft);
      assert.equal(qualificationPin.status, 200);
      const qualificationRequest = { ...qualificationDraft, expectedPlanFingerprint: qualificationPin.body.planFingerprint };
      const qualified = await call('campaign-qualify-run', qualificationRequest);
      assert.equal(qualified.status, 200, JSON.stringify(qualified.body));
      assert.equal(qualified.body.decision, 'pass');
      const qualification = result => ({ campaign, record: result, expectedPlanFingerprint: qualificationPin.body.planFingerprint,
        expectedRecordFingerprint: result.fingerprint });
      const preparation = { qualification: qualification(qualified.body), definitionId: 'support-graph',
        baselineVersionId: 'original-graph', candidateVersionId: 'accumulated-graph', criticalCheckIds: ['guard'],
        design: { id: 'qualified-campaign-graph', startsAt: '2026-11-25T12:00:00.000Z',
          assignmentEndsAt: '2026-11-25T13:00:00.000Z', outcomeEndsAt: '2026-11-25T14:00:00.000Z',
          candidateWeightBps: 5000, minUnitsPerArm: 6, minQualityDeltaBps: 0, alphaBps: 1000,
          maxCostIncreaseBps: 0, maxLatencyIncreaseBps: 0 } };
      const ab = (op, value, authorized) => post('/v1/prompt-experiments/' + op, value, authorized);
      const localExperiment = (operation, value) => spawnSync(process.execPath, [executable, 'system', 'experiment-' + operation, '-'],
        { input: JSON.stringify(value), encoding: 'utf8', timeout: 10000 });
      assert.equal((await ab('campaign-plan', preparation, false)).status, 401);
      assert.equal((await ab('campaign-plan', { ...preparation, criticalCheckIds: [] })).status, 422);
      simulate = 'experiment_critical';
      const failed = await call('campaign-qualify-run', qualificationRequest);
      simulate = undefined;
      assert.equal(failed.body.decision, 'fail');
      assert.equal((await ab('campaign-plan', { ...preparation, qualification: qualification(failed.body) })).status, 422);
      const ready = await ab('campaign-plan', preparation);
      assert.equal(ready.status, 200, JSON.stringify(ready.body));
      const launch = ready.body;
      assert.equal(launch.plan.schema, 'open-evals-prompt-ab-plan-v4');
      assert.deepEqual(launch.plan.design.outcomeEvidence, { kind: 'system_graph', ...launch.graph,
        promptNodeIds: ['answer', 'extract'], criticalCheckIds: ['guard'] });
      assert.equal(launch.graph.candidateBindingFingerprint, campaignRecord.incumbent.bindingFingerprint);
      assert.equal(launch.graph.baselineBindingFingerprint, baseline.bindingFingerprint);
      assert.equal(launch.qualificationFingerprint, qualified.body.fingerprint);
      assert.equal(launch.campaignFingerprint, campaignRecord.fingerprint);
      assert.equal(JSON.stringify(launch).includes(notes), false);
      const localPlan = localExperiment('campaign-plan', preparation);
      assert.equal(localPlan.status, 0, localPlan.stderr);
      assert.deepEqual(JSON.parse(localPlan.stdout), launch);

      const finalPlan = qualified.body.study.sources.candidate[0].plan;
      const withDifferentBinding = { ...finalPlan, concurrency: 1 };
      const experimentRegistry = join(folder, 'whole-graph-experiment-registry.json');
      await writeRegistry(experimentRegistry, [graph, finalPlan, withDifferentBinding]);
      registry = await loadSystemRegistry(experimentRegistry);
      const [, , other] = registry.list();
      const assignment = { plan: launch.plan, planFingerprint: launch.plan.fingerprint };
      const exposures = [], counts = { baseline: 0, candidate: 0 };
      for (let index = 0; index < 200 && exposures.length < 12; index++) {
        const assigned = await ab('assign', { ...assignment, assignmentUnitId: `unit-${index}`, assignedAt: '2026-11-25T12:30:00.000Z' });
        assert.equal(assigned.status, 200);
        if (counts[assigned.body.arm] >= 6) continue;
        counts[assigned.body.arm]++;
        exposures.push({ requestId: `fresh-${index}`, ...assigned.body });
      }
      assert.equal(exposures.length, 12);
      async function observed(exposure, input, bindingFingerprint = launch.graph[`${exposure.arm}BindingFingerprint`], status = 200) {
        const recorded = await post('/v1/system-runs', { systemId: graph.id, bindingFingerprint, caseId: exposure.requestId, input });
        assert.equal(recorded.status, 200);
        const source = { artifact: recorded.body, artifactFingerprint: recorded.body.fingerprint };
        const outcome = await ab('system-outcome', { ...assignment, exposure, ...source,
          recordedAt: '2026-11-25T13:10:00.000Z', costMicrousd: 20, latencyMs: 10 });
        assert.equal(outcome.status, status, JSON.stringify(outcome.body));
        return { outcome: outcome.body, source };
      }
      const candidateIndex = exposures.findIndex(entry => entry.arm === 'candidate');
      const candidateExposure = exposures[candidateIndex];
      const freshInput = index => ({ row: index + 100, mode: 'graph-campaign', notes: 'fresh exposure' });
      await observed(candidateExposure, freshInput(0), launch.graph.baselineBindingFingerprint, 422);
      await observed(candidateExposure, freshInput(0), other.bindingFingerprint, 422);
      const observations = [];
      for (const [index, exposure] of exposures.entries()) observations.push(await observed(exposure, freshInput(index)));
      const sealedCohort = await ab('seal', { ...assignment, exposures, sealedAt: preparation.design.assignmentEndsAt });
      assert.equal(sealedCohort.status, 200);
      async function replay(rows, decision) {
        const result = await ab('analyze', { cohort: sealedCohort.body, cohortFingerprint: sealedCohort.body.fingerprint,
          analyzedAt: preparation.design.outcomeEndsAt, outcomes: rows.map(entry => entry.outcome) });
        assert.equal(result.status, 200);
        assert.equal(result.body.decision, decision);
        return { preparation, expectedLaunchFingerprint: launch.fingerprint, report: result.body,
          reportFingerprint: result.body.fingerprint, sources: rows.map(row => row.source) };
      }
      const measured = await replay(observations, 'candidate_eligible');
      const verified = await ab('campaign-verify', measured);
      assert.equal(verified.status, 200, JSON.stringify(verified.body));
      assert.equal(verified.body.verifiedGraphOutcomes, 12);
      assert.equal(verified.body.qualificationFingerprint, qualified.body.fingerprint);
      const offline = localExperiment('campaign-verify', measured);
      assert.equal(offline.status, 0, offline.stderr);
      assert.deepEqual(JSON.parse(offline.stdout), verified.body);
      assert.equal((await ab('campaign-verify', { ...measured, expectedLaunchFingerprint: 'a'.repeat(64) })).status, 422);
      const replace = row => observations.map((item, index) => index === candidateIndex ? row : item);
      const aliased = await observed(candidateExposure, holdout.input);
      assert.equal((await ab('campaign-verify', await replay(replace(aliased), 'candidate_eligible'))).status, 422);
      reusedHoldoutReceipt = qualified.body.study.sources.candidate[0].run.events.find(event => event.type === 'completed').receipt.requestId;
      simulate = 'experiment_reuse';
      const repeated = await observed(candidateExposure, freshInput(candidateIndex));
      simulate = undefined;
      assert.equal((await ab('campaign-verify', await replay(replace(repeated), 'candidate_eligible'))).status, 422);
      simulate = 'experiment_critical';
      const regression = await observed(candidateExposure, freshInput(candidateIndex));
      simulate = undefined;
      assert.equal((await ab('campaign-verify', await replay(replace(regression), 'no_winner'))).body.decision, 'no_winner');
      const metered = await ab('campaign-plan', { ...preparation, resourceAccounting: {
        schema: 'open-evals-system-ab-resource-accounting-v1', rates: [
          { provider: 'fixture', model: 'fixture-model', inputMicrousdPerMillion: 10, outputMicrousdPerMillion: 25 },
        ],
      } });
      assert.equal(metered.status, 200, JSON.stringify(metered.body));
      const meteredPlan = { plan: metered.body.plan, planFingerprint: metered.body.plan.fingerprint };
      const assigned = await ab('assign', { ...meteredPlan, assignmentUnitId: candidateExposure.assignmentUnitId, assignedAt: candidateExposure.assignedAt });
      assert.equal(assigned.body.arm, 'candidate');
      const source = observations[candidateIndex].source;
      const meteredOutcome = await ab('system-outcome', { ...meteredPlan, ...source,
        exposure: { requestId: candidateExposure.requestId, ...assigned.body }, recordedAt: '2026-11-25T13:10:00.000Z' });
      assert.equal(meteredOutcome.status, 200, JSON.stringify(meteredOutcome.body));
      assert.deepEqual(meteredOutcome.body.resources, { costPicousd: '135', latencyMicros: source.artifact.run.timing.totalMicros });
      if (process.env.OPEN_EVALS_TEST_PROMPT_GRAPH_AB_ARCHIVE) {
        await writeFile(process.env.OPEN_EVALS_TEST_PROMPT_GRAPH_AB_ARCHIVE, JSON.stringify(measured) + '\n', { flag: 'wx', mode: 0o600 });
      }
      registry = await loadSystemRegistry(roleRegistryFile);
    });

    const reviewedRequest = { plan: record.accepted.executionPlan, expectedPlanFingerprint: record.accepted.executionPlanFingerprint };
    assert.equal((await call('execution-run', reviewedRequest)).status, 409);
    const reviewedRegistryFile = join(folder, 'accepted-proposal-registry.json');
    await writeRegistry(reviewedRegistryFile, [graph, ...record.accepted.candidates.map(row => row.plan)]);
    registry = await loadSystemRegistry(reviewedRegistryFile);
    const before = dispatched.length;
    const compared = await call('execution-run', reviewedRequest);
    assert.equal(compared.status, 200, JSON.stringify(compared.body));
    assert.equal(compared.body.invocationLimit, 12);
    assert.equal(compared.body.report.route.interventionId, 'generated-extraction');
    assert.equal(dispatched.length - before, 12);
    const executionProof = { record: compared.body, expectedPlanFingerprint: reviewedRequest.expectedPlanFingerprint,
      expectedRecordFingerprint: compared.body.fingerprint };
    if (process.env.OPEN_EVALS_TEST_PROMPT_PROPOSAL_ARCHIVE) {
      await writeFile(process.env.OPEN_EVALS_TEST_PROMPT_PROPOSAL_ARCHIVE, JSON.stringify({ proof, executionProof }) + '\n',
        { flag: 'wx', mode: 0o600 });
    }
  });
});
