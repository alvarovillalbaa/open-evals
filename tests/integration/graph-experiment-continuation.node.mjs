import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runSystemEngine, SystemWorkerError } from '../../apps/cli/src/system/registry.mjs';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { stableHash } from '../../packages/core/src/hash.ts';

const evidenceRoot = new URL('../../docs/results/2026/11-25/', import.meta.url);
const readEvidence = async name => JSON.parse(await readFile(new URL(name, evidenceRoot), 'utf8'));
const cli = (command, request) => spawnSync(process.execPath, [
  fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url)), 'system', command, '-',
], { input: JSON.stringify(request), encoding: 'utf8', timeout: 15000 });
const pin = value => stableHash(value, 64);
const rows = (prefix, first) => [0, 1].map(offset => ({ caseId: `${prefix}-${offset}`, input: { row: first + offset } }));
const pins = cases => cases.map(({ caseId, input }) => ({ caseId, inputFingerprint: pin(input) }));
const draft = (history, cases, reserved, mutableComponents = []) => ({
  history, diagnosticCases: pins(cases), protectedHoldout: pins(reserved), mutableComponents,
});

test('verified graph A/B decisions seed two successive cycles with pinned bindings and disjoint evidence', async t => {
  const [veto, passing, promptCampaign] = await Promise.all([
    readEvidence('qualified-structural-graph-ab/veto.json'),
    readEvidence('qualified-structural-graph-ab/replay.json'),
    readEvidence('prompt-campaign-graph-ab/replay.json'),
  ]);
  const old = veto.preparation.qualification;
  const bindings = new Map(['baseline', 'candidate'].map(arm => {
    const { plan, reference } = old.record.study.sources[arm][0];
    return [reference.bindingFingerprint, { plan, reference }];
  }));
  let reusableReceipt;
  const approvals = new Set();
  const calls = [];
  const gymJson = '{"wire_numeric_type":1.0}';
  const gym = { registry: 'fixture.environment', systemVerifier: '/fixture/open-evals' };
  let gymProof;
  const token = 'local-graph-continuation-fixture-token';
  const server = createSystemWorker({ token, experiments: true, gym, engine: { async runEngine(args, raw, limits) {
    if (args[0] !== 'gym-graph-gate-verify') return runSystemEngine(args, raw, limits);
    assert.deepEqual(args, ['gym-graph-gate-verify', '-', '--gym-registry', gym.registry, '--system-verifier', gym.systemVerifier]);
    assert.equal(raw, gymJson);
    assert.ok(limits.signal);
    return { output: Buffer.from(JSON.stringify({ ...gymProof, fingerprint: pin(gymProof) })) };
  } }, registry: {
    list: () => [...bindings.values()].map(binding => binding.reference),
    approvesStructuralWorkOrder: fingerprint => approvals.has(fingerprint),
    get(systemId, fingerprint) {
      const binding = bindings.get(fingerprint);
      if (binding?.reference.systemId !== systemId) throw new SystemWorkerError(409, 'fixture_unknown_binding');
      return { ...binding, async driver({ node, evidence }) {
        calls.push(evidence.input);
        await new Promise(resolve => setTimeout(resolve, 3));
        const requestId = reusableReceipt ?? randomUUID();
        reusableReceipt = undefined;
        return { adapter: node.adapter, provider: node.provider, model: node.model, requestId,
          output: { label: node.id, guard: true } };
      } };
    },
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function request(path, value, expected = 200, authorized = true) {
    const response = await fetch(origin + path, { method: 'POST', body: JSON.stringify(value),
      headers: { ...(authorized ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' } });
    const body = await response.json();
    assert.equal(response.status, expected, JSON.stringify(body));
    return body;
  }
  const ab = (operation, ...args) => request('/v1/prompt-experiments/' + operation, ...args);
  const attribution = (operation, ...args) => request('/v1/prompt-improvement/attribution/' + operation, ...args);
  const execute = (systemId, bindingFingerprint, entry) => request('/v1/system-runs', { systemId, bindingFingerprint, ...entry });
  async function measure({ plan, planFingerprint }, cases) {
    const sources = [];
    for (const entry of cases) {
      const artifact = await execute(plan.systemId, plan.baselineBindingFingerprint, entry);
      sources.push({ artifact, expectedArtifactFingerprint: artifact.fingerprint });
    }
    const input = { plan, expectedPlanFingerprint: planFingerprint, sources };
    const report = await attribution('diagnose', input);
    return { ...input, report, expectedReportFingerprint: report.fingerprint };
  }

  const diagnosticCases = rows('restart', 201);
  const reserved = rows('restart-reserved', 211);
  const restart = draft([veto], diagnosticCases, reserved);
  await ab('graph-continue', restart, 401, false);
  const start = await ab('graph-continue', restart);
  assert.equal(start.seed.arm, 'baseline');
  assert.equal(start.seed.bindingFingerprint, veto.report.cohort.plan.baseline.graphBindingFingerprint);
  assert.equal(start.seed.versionId, veto.report.cohort.plan.baseline.versionId);
  assert.equal(start.diagnostic.plan.continuationFingerprint, start.seed.fingerprint);
  assert.equal(start.diagnostic.plan.schema, 'open-evals-prompt-diagnostic-plan-v2');
  const local = cli('experiment-graph-continue', restart);
  assert.equal(local.status, 0, local.stderr);
  assert.deepEqual(JSON.parse(local.stdout), start);
  const winner = await ab('graph-continue', { ...restart, history: [passing] });
  assert.equal(winner.seed.bindingFingerprint, passing.report.cohort.plan.candidate.graphBindingFingerprint);
  const promptWinner = await ab('graph-continue', { ...restart, history: [promptCampaign] });
  assert.equal(promptWinner.seed.bindingFingerprint, promptCampaign.report.cohort.plan.design.outcomeEvidence.candidateBindingFingerprint);
  const missingOutcomes = await ab('analyze', { cohort: veto.report.cohort, cohortFingerprint: veto.report.cohort.fingerprint,
    outcomes: [], analyzedAt: veto.report.analyzedAt });
  assert.equal(missingOutcomes.decision, 'inconclusive');
  await ab('graph-continue', { ...restart, history: [
    { ...veto, report: missingOutcomes, reportFingerprint: missingOutcomes.fingerprint, sources: [] },
  ] }, 422);
  await ab('graph-continue', { ...restart, history: [veto, passing] }, 422);
  await ab('graph-continue', { ...restart, diagnosticCases: [{ caseId: 'case-1', inputFingerprint: pin('new') }] }, 422);
  await ab('graph-continue', { ...restart, protectedHoldout: [{ caseId: 'other', inputFingerprint: pin({ row: 4 }) }] }, 422);
  await ab('graph-continue', { ...restart, mutableComponents: [{ nodeId: 'right', componentId: 'guard', start: 0, end: 200 }] }, 422);
  assert.equal(calls.length, 0);

  const alias = [{ caseId: 'disguised', input: '{"row":1}' }];
  const aliasedPlan = await ab('graph-continue', draft([veto], alias, reserved));
  await ab('graph-diagnosis-verify', { history: [veto], diagnostic: await measure(aliasedPlan.diagnostic, alias) }, 422);
  reusableReceipt = veto.sources[0].artifact.run.events.find(event => event.type === 'completed').receipt.requestId;
  await ab('graph-diagnosis-verify', { history: [veto], diagnostic: await measure(start.diagnostic, diagnosticCases) }, 422);
  const diagnostic = await measure(start.diagnostic, diagnosticCases);
  const confirmed = await ab('graph-diagnosis-verify', { history: [veto], diagnostic });
  assert.equal(confirmed.seedFingerprint, start.seed.fingerprint);
  assert.equal(confirmed.decision, 'review_required');
  assert.equal(confirmed.reportFingerprint, diagnostic.report.fingerprint);
  await ab('graph-diagnosis-verify', { history: [passing], diagnostic }, 422);

  const workDraft = { ...old.workOrder.draft, diagnostic };
  const planned = await attribution('structural-plan', workDraft);
  approvals.add(planned.planFingerprint);
  const order = { draft: workDraft, expectedPlanFingerprint: planned.planFingerprint };
  const measured = await attribution('structural-run', order);
  assert.equal(measured.decision, 'pass');
  const workOrder = { ...order, record: measured, expectedRecordFingerprint: measured.fingerprint };
  const qualificationDraft = { workOrder, minimumHoldoutRepairs: 2,
    study: { ...planned.study, cases: reserved, absoluteThreshold: 100 } };
  const qualifiedPlan = await attribution('structural-qualify-plan', qualificationDraft);
  approvals.add(qualifiedPlan.planFingerprint);
  const qualified = await attribution('structural-qualify-run', {
    ...qualificationDraft, expectedPlanFingerprint: qualifiedPlan.planFingerprint,
  });
  assert.equal(qualified.decision, 'pass');
  const preparation = { ...veto.preparation, baselineVersionId: start.seed.versionId, candidateVersionId: 'parallel-second-attempt',
    qualification: { workOrder, expectedPlanFingerprint: qualifiedPlan.planFingerprint, record: qualified, expectedRecordFingerprint: qualified.fingerprint },
    design: { ...veto.preparation.design, id: 'structural-ab-second-attempt', startsAt: '2026-11-26T12:00:00.000Z',
      assignmentEndsAt: '2026-11-26T13:00:00.000Z', outcomeEndsAt: '2026-11-26T14:00:00.000Z' } };
  const launch = await ab('structural-plan', preparation);
  const assignment = { plan: launch.plan, planFingerprint: launch.plan.fingerprint };
  const counts = { baseline: 0, candidate: 0 }, exposures = [], outcomes = [], sources = [];
  for (let i = 0; i < 100 && exposures.length < 12; i++) {
    const assigned = await ab('assign', { ...assignment, assignmentUnitId: `second-unit-${i}`, assignedAt: '2026-11-26T12:40:00.000Z' });
    if (counts[assigned.arm]++ >= 6) continue;
    const exposure = { requestId: `second-ab-${i}`, ...assigned };
    const artifact = await execute(launch.graph.systemId, exposure.graphBindingFingerprint,
      { caseId: exposure.requestId, input: { row: 300 + i } });
    const source = { artifact, artifactFingerprint: artifact.fingerprint };
    const outcome = await ab('system-outcome', { ...assignment, ...source, exposure,
      recordedAt: '2026-11-26T13:10:00.000Z', costMicrousd: 20, latencyMs: 10 });
    exposures.push(exposure);
    outcomes.push(outcome);
    sources.push(source);
  }
  assert.equal(outcomes.length, 12);
  const cohort = await ab('seal', { ...assignment, exposures, sealedAt: preparation.design.assignmentEndsAt });
  const report = await ab('analyze', { cohort, cohortFingerprint: cohort.fingerprint, outcomes, analyzedAt: preparation.design.outcomeEndsAt });
  assert.equal(report.decision, 'candidate_eligible');
  const retry = { preparation, expectedLaunchFingerprint: launch.fingerprint, report, reportFingerprint: report.fingerprint, sources };
  const history = [veto, retry], nextCases = rows('next', 550), nextReserved = rows('next-reserved', 560);
  await ab('graph-continue', draft([retry], nextCases, nextReserved), 422);
  await ab('graph-continue', draft([passing, retry], nextCases, nextReserved), 422);
  await ab('graph-continue', draft(history, nextCases, [{ caseId: 'renamed', input: { row: 201 } }]), 422);
  const repeatedId = { ...exposures[0], requestId: veto.report.cohort.exposures[0].requestId };
  const repeatedArtifact = await execute(launch.graph.systemId, repeatedId.graphBindingFingerprint,
    { caseId: repeatedId.requestId, input: sources[0].artifact.request.input });
  const repeatedSource = { artifact: repeatedArtifact, artifactFingerprint: repeatedArtifact.fingerprint };
  const repeatedOutcome = await ab('system-outcome', { ...assignment, ...repeatedSource, exposure: repeatedId,
    recordedAt: '2026-11-26T13:10:00.000Z', costMicrousd: 20, latencyMs: 10 });
  const contaminatedCohort = await ab('seal', { ...assignment, exposures: [repeatedId, ...exposures.slice(1)],
    sealedAt: preparation.design.assignmentEndsAt });
  const contaminated = await ab('analyze', { cohort: contaminatedCohort, cohortFingerprint: contaminatedCohort.fingerprint,
    outcomes: [repeatedOutcome, ...outcomes.slice(1)], analyzedAt: preparation.design.outcomeEndsAt });
  const isolated = { ...retry, report: contaminated, reportFingerprint: contaminated.fingerprint,
    sources: [repeatedSource, ...sources.slice(1)] };
  assert.equal((await ab('structural-verify', isolated)).verified, true);
  await ab('graph-continue', draft([veto, isolated], nextCases, nextReserved), 422);
  const next = await ab('graph-continue', draft(history, nextCases, nextReserved));
  assert.equal(next.seed.arm, 'candidate');
  assert.equal(next.seed.bindingFingerprint, retry.report.cohort.plan.candidate.graphBindingFingerprint);
  const handoff = { history, diagnostic: await measure(next.diagnostic, nextCases) };
  const received = await ab('graph-diagnosis-verify', handoff);
  assert.equal(received.seedFingerprint, next.seed.fingerprint);
  assert.equal(received.decision, 'no_prompt_opportunity');
  const portable = cli('experiment-graph-diagnosis-verify', handoff);
  assert.equal(portable.status, 0, portable.stderr);
  assert.deepEqual(JSON.parse(portable.stdout), received);
  const destination = process.env.OPEN_EVALS_TEST_GRAPH_CONTINUATION_EVIDENCE;
  if (destination) {
    await writeFile(join(destination, 'replay.json'), JSON.stringify(handoff) + '\n', { flag: 'wx', mode: 0o600 });
  }

  const schema = 'open-evals-gym-gated-graph-continuation-v1';
  const expectedComparisonFingerprint = 'a'.repeat(64);
  const evidence = [{ experiment: passing, gym: { evidenceJson: gymJson, expectedComparisonFingerprint } }];
  const winningGraph = passing.report.cohort.plan;
  gymProof = {
    schema: 'open-evals-graph-gym-gate-verification-v1',
    verified: true,
    comparison_fingerprint: expectedComparisonFingerprint,
    decision: 'pass',
    bindings: Object.fromEntries(['baseline', 'candidate'].map(arm => [arm, {
      system_id: winner.seed.systemId, binding_fingerprint: winningGraph[arm].graphBindingFingerprint,
    }])),
    episode_proof_fingerprint: 'b'.repeat(64),
  };
  const gated = { schema, ...draft(evidence, diagnosticCases, reserved) };
  const advanced = await ab('graph-continue', gated);
  assert.equal(advanced.seed.schema, 'open-evals-graph-continuation-seed-v2');
  assert.equal(advanced.seed.arm, 'candidate');
  assert.equal(advanced.seed.gym.verificationFingerprint, pin(gymProof));
  gymProof.decision = 'fail';
  const restrained = await ab('graph-continue', gated);
  assert.equal(restrained.seed.arm, 'baseline');
  assert.equal(restrained.seed.gym.decision, 'fail');
  const gatedDiagnostic = await measure(restrained.diagnostic, diagnosticCases);
  assert.equal((await ab('graph-diagnosis-verify', { schema, history: evidence, diagnostic: gatedDiagnostic })).seedFingerprint,
    restrained.seed.fingerprint);
  await ab('graph-diagnosis-verify', { history: [passing], diagnostic: gatedDiagnostic }, 422);
  await ab('graph-continue', { ...gated, history: [passing] }, 422);
  await ab('graph-continue', { ...gated, history: [{ ...evidence[0], gym: {
    ...evidence[0].gym, expectedComparisonFingerprint: 'e'.repeat(64),
  } }] }, 422);
  gymProof.bindings.candidate = gymProof.bindings.baseline;
  await ab('graph-continue', gated, 422);
  const unconfigured = cli('experiment-graph-continue', gated);
  assert.equal(unconfigured.status, 1, unconfigured.stderr);
  assert.match(unconfigured.stderr, /system_graph_gym_verifier_unconfigured/);
});
