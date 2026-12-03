import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { loadImprovementRegistry } from '../../apps/cli/src/system/improvement.mjs';
import { loadSystemRegistry } from '../../apps/cli/src/system/registry.mjs';
import { stableHash } from '../../packages/core/src/hash.ts';
import { preparePromptAttribution } from '../../packages/core/src/prompt-attribution.mjs';
import { improvementBinding, runImprovementArtifact } from '../../packages/core/src/improvement-evidence.mjs';
import { collectImprovementStudy } from '../../packages/core/src/improvement-study.mjs';
import { preparePromptExperimentAssignment } from '../../packages/core/src/prompt-experiment.mjs';

const executable = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const secret = 'fixture-source-text-must-stay-in-the-system-archives';
const instructions = 'Protected frame | Rules | Examples | Safeguards | Tail';
const hash = value => createHash('sha256').update(value).digest('hex');
const driverSource = `
  export async function runSystemNode({ node, evidence }) {
    const improved = /Repair|Unsafe/.test(node.instructions);
    return { adapter: node.adapter, provider: node.provider, model: node.model, requestId: crypto.randomUUID(),
      output: { eligible: improved, review: improved && !node.instructions.includes('eligibility only'),
        guard: !node.instructions.includes('Unsafe'), detail: evidence.input.detail } };
  }
`;
const checks = ['eligible', 'review', 'guard'].map(key => ({
  id: key, severity: 'required', kind: 'equals',
  source: { kind: 'node_output', node: 'answer', path: [key] }, expected: true,
}));
const graph = text => ({ schema: 'open-evals-system-plan-v2', id: 'routing-fixture', concurrency: 1, outputs: ['answer'], checks,
  nodes: [{ id: 'answer', kind: 'llm', adapter: 'fixture', provider: 'fixture', model: 'fixture-model',
    instructions: text, dependsOn: [], reads: [], receiveInput: true, output: { type: 'object' } }],
});
const pairs = [1, 2].map(row => ({ caseId: `case-${row}`, input: { row, detail: secret } }));
const manifest = entries => entries.map(({ caseId, input }) => ({ caseId, inputFingerprint: stableHash(input, 64) }));
const holdout = [{ caseId: 'reserved', input: { row: 3, detail: secret } }];
const protectedHoldout = manifest(holdout);
const scope = (componentId, title, reference) => ({
  id: componentId, nodeId: 'answer', componentId, start: instructions.indexOf(title), end: instructions.indexOf(title) + title.length,
  candidateBindingFingerprint: reference.bindingFingerprint,
});
const baselineBindingFingerprint = 'a'.repeat(64);
const basic = {
  schema: 'open-evals-prompt-attribution-plan-v1', systemId: 'routing-fixture', baselineBindingFingerprint,
  diagnosticCases: manifest(pairs), protectedHoldout, minimumRepairedCases: 2,
  reviewChecks: [{ checkId: 'guard', disposition: 'safety_review' }],
  interventions: [scope('rules', 'Rules', { bindingFingerprint: 'b'.repeat(64) })],
};

test('the attribution plan excludes holdout IDs and duplicate inputs under alternate names', () => {
  assert.equal(preparePromptAttribution(basic).planFingerprint.length, 64);
  assert.throws(() => preparePromptAttribution({ ...basic, protectedHoldout: manifest([
    { caseId: 'another-name', input: { detail: secret, row: 1 } },
  ]) }), /Protected holdout/);
  assert.throws(() => preparePromptAttribution({ ...basic, protectedHoldout: [{ ...protectedHoldout[0], caseId: 'case-1' }] }),
    /Protected holdout/);
  const duplicate = { ...basic.interventions[0], id: 'overlap', componentId: 'overlap', candidateBindingFingerprint: 'c'.repeat(64) };
  assert.throws(() => preparePromptAttribution({ ...basic, interventions: [...basic.interventions, duplicate] }), /disjoint/);
});

test('registered pairs route one verified component, reject regressions and replay the recommendation offline', { timeout: 90000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'open-evals-prompt-attribution-'));
  const registryFile = join(folder, 'registry.json');
  t.after(() => rm(folder, { recursive: true, force: true }));
  const driver = { module: 'driver.mjs', sha256: hash(driverSource) };
  const versions = [instructions, instructions.replace('Rules', 'Repair rules'), instructions.replace('Examples', 'Repair examples'),
    instructions.replace('Safeguards', 'Unsafe'), instructions.replace('Rules', 'Repair route').replace('Tail', 'Drift'),
    instructions.replace('Rules', 'Repair eligibility only'), instructions.replace('Rules', 'Repair refined rules'),
    instructions.replace('Rules', 'Reword rules'), instructions.replace('Rules', 'Unsafe rules')];
  await writeFile(join(folder, driver.module), driverSource);
  await writeFile(registryFile, JSON.stringify({ schema: 'open-evals-system-registry-v1',
    systems: versions.map(text => ({ plan: graph(text), driver })) }));
  const registry = await loadSystemRegistry(registryFile);
  let dispatches = 0;
  let baselineDrift = false;
  let driftAfter = Infinity;
  let unavailable = false;
  let reusedResponse;
  let gate, nonExecutable;
  const observedRows = [];
  const registered = { list: registry.list, get(...args) {
    const resolved = registry.get(...args);
    if (resolved.reference.bindingFingerprint === nonExecutable) return { ...resolved, driver: undefined };
    return { ...resolved, async driver(request) {
      dispatches++;
      observedRows.push(request.evidence.input.row);
      if (gate && request.node.instructions === instructions && request.evidence.input.row === 1) {
        gate.started++;
        if (gate.started === 2) gate.ready.resolve();
        await gate.release.promise;
      }
      if (unavailable && request.node.instructions.includes('Unsafe')) throw new Error('Fixture adapter unavailable');
      const measured = await resolved.driver(request);
      if ((baselineDrift || dispatches > driftAfter) && request.node.instructions === instructions) measured.output.review = true;
      if (reusedResponse) {
        measured.requestId = reusedResponse;
        reusedResponse = undefined;
      }
      return measured;
    } };
  } };
  const token = 'local-prompt-attribution-fixture-token';
  const server = createSystemWorker({ token, registry: registered, experiments: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const attributionPath = '/v1/prompt-improvement/attribution';
  const post = async (path, value, authorized = true) => {
    const response = await fetch(origin + path, { method: 'POST', body: JSON.stringify(value),
      headers: { ...(authorized ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' } });
    return { status: response.status, body: await response.json() };
  };
  const [baseline, fixed, alternative, unsafe, outside, single, optimized, unchangedQuality, unsafeRules] = registry.list();
  const plan = { ...basic, baselineBindingFingerprint: baseline.bindingFingerprint,
    interventions: [scope('rules', 'Rules', fixed), scope('safeguards', 'Safeguards', unsafe)] };
  const local = (operation, value, extra = []) => spawnSync(process.execPath, [executable, 'system', `improvement-attribution-${operation}`, '-', ...extra],
    { input: JSON.stringify(value), encoding: 'utf8', timeout: 10000 });

  assert.equal((await post(attributionPath + '/plan', plan, false)).status, 401);
  const notRegistered = { ...plan, baselineBindingFingerprint: 'd'.repeat(64) };
  assert.equal((await post(attributionPath + '/plan', notRegistered)).status, 409);
  assert.equal((await post(attributionPath + '/plan', { ...plan, interventions: [scope('rules', 'Rules', outside)] })).status, 422);
  assert.equal(dispatches, 0);
  const sealed = await post(attributionPath + '/plan', plan);
  assert.equal(sealed.status, 200);
  const offlinePin = local('plan', plan);
  assert.equal(offlinePin.status, 0, offlinePin.stderr);
  assert.deepEqual(JSON.parse(offlinePin.stdout), sealed.body);

  await t.test('one sealed execution budgets all intervention pairs and retains replayable evidence', async () => {
    const executionPlan = { schema: 'open-evals-prompt-attribution-execution-plan-v1',
      attribution: plan, cases: pairs, maximumInvocations: 8 };
    const prepared = await post(attributionPath + '/execution-plan', executionPlan);
    assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
    const preparedLocally = local('execution-plan', executionPlan, ['--registry', registryFile]);
    assert.equal(preparedLocally.status, 0, preparedLocally.stderr);
    assert.deepEqual(JSON.parse(preparedLocally.stdout), prepared.body);
    const request = { plan: prepared.body.plan, expectedPlanFingerprint: prepared.body.planFingerprint };
    const runPath = attributionPath + '/execution-run';
    const verifyPath = attributionPath + '/execution-verify';
    const budget = { ...executionPlan, maximumInvocations: 7 };
    const sealedBudget = local('execution-plan', budget);
    assert.equal(sealedBudget.status, 0, sealedBudget.stderr);
    assert.equal((await post(runPath, { plan: budget, expectedPlanFingerprint: JSON.parse(sealedBudget.stdout).planFingerprint })).status, 422);
    assert.equal((await post(runPath, { ...request, plan: { ...request.plan, cases: [pairs[0], holdout[0]] } })).status, 422);
    assert.equal((await post(runPath, { ...request, expectedPlanFingerprint: 'a'.repeat(64) })).status, 422);
    assert.equal((await post(runPath, request, false)).status, 401);
    assert.equal(dispatches, 0);

    const executed = await post(runPath, request);
    assert.equal(executed.status, 200, JSON.stringify(executed.body));
    const record = executed.body;
    assert.equal(record.invocationLimit, 8);
    assert.equal(record.decision, 'route_ready');
    assert.equal(record.report.route.interventionId, 'rules');
    assert.equal(record.report.route.optimizer, 'pareto-reflection');
    assert.deepEqual(observedRows, [1, 1, 2, 2, 1, 1, 2, 2]);
    assert.deepEqual(record.unavailableInterventions, []);
    assert.deepEqual(record.conflictingBaselineCases, []);
    const verify = archive => ({ record: archive, expectedPlanFingerprint: request.expectedPlanFingerprint,
      expectedRecordFingerprint: archive.fingerprint });
    const evidence = verify(record);
    const replayed = local('execution-verify', evidence);
    assert.equal(replayed.status, 0, replayed.stderr);
    assert.deepEqual(await post(verifyPath, evidence), { status: 200, body: JSON.parse(replayed.stdout) });
    const attribution = { plan, expectedPlanFingerprint: prepared.body.attributionFingerprint, studies: record.studies,
      report: record.report, expectedReportFingerprint: record.report.fingerprint };
    assert.equal((await post(attributionPath + '/verify', attribution)).status, 200);
    const { fingerprint: _, ...tampered } = structuredClone(record);
    tampered.report.route.componentId = 'safeguards';
    assert.equal((await post(verifyPath, verify({ ...tampered, fingerprint: stableHash(tampered, 64) }))).status, 422);
    assert.equal(dispatches, 8);

    const cliRun = local('execution-run', request, ['--registry', registryFile]);
    assert.equal(cliRun.status, 0, cliRun.stderr);
    assert.equal((await post(verifyPath, verify(JSON.parse(cliRun.stdout)))).status, 200);
    if (process.env.OPEN_EVALS_TEST_ATTRIBUTION_EXECUTION_ARCHIVE) {
      await writeFile(process.env.OPEN_EVALS_TEST_ATTRIBUTION_EXECUTION_ARCHIVE, JSON.stringify(evidence) + '\n',
        { flag: 'wx', mode: 0o600 });
    }

    driftAfter = dispatches + 4;
    const inconsistent = await post(runPath, request);
    driftAfter = Infinity;
    assert.equal(inconsistent.status, 200);
    assert.equal(inconsistent.body.decision, 'incomplete');
    assert.deepEqual(inconsistent.body.conflictingBaselineCases, ['case-1', 'case-2']);
    assert.equal(inconsistent.body.report, null);
    assert.equal((await post(verifyPath, verify(inconsistent.body))).status, 200);

    unavailable = true;
    const failed = await post(runPath, request);
    unavailable = false;
    assert.equal(failed.status, 200);
    assert.equal(failed.body.decision, 'incomplete');
    assert.deepEqual(failed.body.unavailableInterventions, ['safeguards']);
    assert.equal(failed.body.studies.safeguards.record.readyForComparison, false);
    assert.equal((await post(verifyPath, verify(failed.body))).status, 200);
    assert.equal(dispatches, 24);
  });
  await t.test('run two whole paired studies concurrently and preserve sealed order across waves', async () => {
    const draft = { schema: 'open-evals-prompt-attribution-execution-plan-v2', parallelStudies: 2, maximumInvocations: 12,
      attribution: { ...plan, interventions: [...plan.interventions, scope('examples', 'Examples', alternative)] }, cases: pairs };
    const planning = attributionPath + '/execution-plan';
    const runPath = attributionPath + '/execution-run';
    const before = dispatches;
    for (const changed of [
      { ...draft, parallelStudies: 1 }, { ...draft, parallelStudies: 4 }, { ...draft, maximumInvocations: 11 },
      { ...draft, cases: [pairs[0], holdout[0]] },
    ]) assert.equal((await post(planning, changed)).status, 422);
    const prepared = await post(planning, draft);
    assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
    assert.equal(prepared.body.plan.parallelStudies, 2);
    const request = { plan: prepared.body.plan, expectedPlanFingerprint: prepared.body.planFingerprint };
    assert.equal((await post(runPath, { ...request, plan: { ...request.plan, parallelStudies: 3 } })).status, 422);
    nonExecutable = alternative.bindingFingerprint;
    assert.equal((await post(runPath, request)).status, 409);
    nonExecutable = undefined;
    assert.equal(dispatches, before);
    const active = { ready: Promise.withResolvers(), release: Promise.withResolvers(), started: 0 };
    gate = active;
    const executing = post(runPath, request);
    const deadline = AbortSignal.timeout(5000);
    const timedOut = () => active.ready.reject(deadline.reason);
    deadline.addEventListener('abort', timedOut, { once: true });
    try {
      await active.ready.promise;
      assert.equal((await post(runPath, request)).status, 503);
      assert.equal(active.started, 2);
      assert.equal(dispatches - before, 2);
    } finally {
      deadline.removeEventListener('abort', timedOut);
      active.release.resolve();
    }
    const answer = await executing;
    gate = undefined;
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(active.started, 3);
    assert.equal(dispatches - before, 12);
    assert.equal(answer.body.invocationLimit, 12);
    assert.equal(answer.body.decision, 'ambiguous');
    assert.deepEqual(Object.keys(answer.body.studies), ['rules', 'safeguards', 'examples']);
    assert.ok(observedRows.slice(before).every(row => row === 1 || row === 2));
    const proof = record => ({ record, expectedPlanFingerprint: request.expectedPlanFingerprint,
      expectedRecordFingerprint: record.fingerprint });
    const archive = proof(answer.body);
    const offline = local('execution-verify', archive);
    assert.equal(offline.status, 0, offline.stderr);
    assert.equal(JSON.parse(offline.stdout).decision, 'ambiguous');
    unavailable = true;
    const incomplete = await post(runPath, request);
    unavailable = false;
    assert.equal(incomplete.status, 200, JSON.stringify(incomplete.body));
    assert.equal(incomplete.body.decision, 'incomplete');
    assert.deepEqual(incomplete.body.unavailableInterventions, ['safeguards']);
    assert.equal((await post(attributionPath + '/execution-verify', proof(incomplete.body))).status, 200);
    driftAfter = dispatches + 8;
    const conflict = await post(runPath, request);
    driftAfter = Infinity;
    assert.equal(conflict.status, 200, JSON.stringify(conflict.body));
    assert.equal(conflict.body.decision, 'incomplete');
    assert.deepEqual(conflict.body.conflictingBaselineCases, ['case-1', 'case-2']);
    assert.equal((await post(attributionPath + '/execution-verify', proof(conflict.body))).status, 200);
    const directory = process.env.OPEN_EVALS_TEST_PARALLEL_ATTRIBUTION_ARCHIVE;
    if (directory) {
      for (const [name, replay] of [['replay', archive], ['incomplete', proof(incomplete.body)], ['drift', proof(conflict.body)]]) {
        await writeFile(join(directory, name + '.json'), JSON.stringify(replay) + '\n', { flag: 'wx', mode: 0o600 });
      }
    }
  });
  const previouslyDispatched = dispatches;

  async function gather(candidate) {
    const study = {
      schema: 'open-evals-system-study-plan-v1', systemId: plan.systemId,
      baselineBindingFingerprint: baseline.bindingFingerprint, candidateBindingFingerprint: candidate.bindingFingerprint,
      absoluteThreshold: 100, maximumRegression: 0, maximumInvocations: 4, cases: pairs,
    };
    const review = await post('/v1/system-runs/study/plan', study);
    assert.equal(review.status, 200);
    const expectedStudyFingerprint = review.body.studyFingerprint;
    const evidence = await post('/v1/system-runs/study/run', { plan: study, expectedStudyFingerprint });
    assert.equal(evidence.status, 200, JSON.stringify(evidence.body));
    return { record: evidence.body, expectedStudyFingerprint, expectedRecordFingerprint: evidence.body.fingerprint };
  }
  const rules = await gather(fixed);
  const safeguards = await gather(unsafe);
  const examples = await gather(alternative);
  const drift = await gather(outside);
  const oneCheck = await gather(single);
  baselineDrift = true;
  const changedBaseline = await gather(unsafe);
  baselineDrift = false;
  const before = dispatches;
  assert.equal(before - previouslyDispatched, 24);
  const input = { plan, expectedPlanFingerprint: sealed.body.planFingerprint, studies: { rules, safeguards } };
  const analyzed = await post(attributionPath + '/analyze', input);
  assert.equal(analyzed.status, 200);
  const report = analyzed.body;
  assert.equal(report.decision, 'route_ready');
  assert.deepEqual(report.route, { interventionId: 'rules', nodeId: 'answer', componentId: 'rules',
    start: plan.interventions[0].start, end: plan.interventions[0].end, baselinePromptSha256: hash(instructions),
    checkIds: ['eligible', 'review'], optimizer: 'pareto-reflection' });
  assert.equal(report.interventions[0].repairedCases, 2);
  assert.deepEqual(report.interventions[0].recoveredCases, ['case-1', 'case-2']);
  assert.equal(report.interventions[1].repairedCases, 2);
  assert.equal(report.interventions[1].eligible, false);
  assert.deepEqual(report.interventions[1].regressed, pairs.map(({ caseId }) => ({ caseId, checkId: 'guard' })));
  assert.equal(JSON.stringify(report).includes(secret), false);
  assert.equal(JSON.stringify(report).includes(instructions), false);

  const analyzedLocally = local('analyze', input);
  assert.equal(analyzedLocally.status, 0, analyzedLocally.stderr);
  assert.deepEqual(JSON.parse(analyzedLocally.stdout), report);
  const proof = { ...input, report, expectedReportFingerprint: report.fingerprint };
  assert.deepEqual(await post(attributionPath + '/verify', proof), { status: 200, body: {
    verified: true, fingerprint: report.fingerprint, decision: 'route_ready',
  } });
  const replayed = local('verify', proof);
  assert.equal(replayed.status, 0, replayed.stderr);
  assert.equal(JSON.parse(replayed.stdout).fingerprint, report.fingerprint);

  const { fingerprint: _, ...altered } = structuredClone(report);
  altered.route.componentId = 'safeguards';
  const falsePin = stableHash(altered, 64);
  assert.equal((await post(attributionPath + '/verify', { ...proof, report: { ...altered, fingerprint: falsePin },
    expectedReportFingerprint: falsePin })).status, 422);
  assert.equal((await post(attributionPath + '/analyze', { ...input, studies: { rules: { ...rules, expectedRecordFingerprint: 'f'.repeat(64) }, safeguards } })).status, 422);
  assert.equal((await post(attributionPath + '/analyze', { ...input, studies: { rules } })).status, 422);
  assert.equal((await post(attributionPath + '/analyze', { ...input, studies: { rules, safeguards: changedBaseline } })).status, 422);

  const forScopes = (interventions, studies) => {
    const replacement = { ...plan, interventions };
    return { plan: replacement, expectedPlanFingerprint: preparePromptAttribution(replacement).planFingerprint, studies };
  };
  const tied = forScopes([plan.interventions[0], scope('examples', 'Examples', alternative)], { rules, examples });
  const ambiguous = local('analyze', tied);
  assert.equal(ambiguous.status, 3, ambiguous.stderr);
  assert.equal(JSON.parse(ambiguous.stdout).decision, 'ambiguous');
  assert.equal(JSON.parse(ambiguous.stdout).route, null);
  const regressed = await post(attributionPath + '/analyze', forScopes([plan.interventions[1]], { safeguards }));
  assert.equal(regressed.body.decision, 'insufficient_evidence');
  assert.equal(regressed.body.route, null);
  const scoped = await post(attributionPath + '/analyze', forScopes([scope('rules', 'Rules', single)], { rules: oneCheck }));
  assert.equal(scoped.status, 200);
  assert.equal(scoped.body.route.optimizer, 'hill-climb');
  assert.deepEqual(scoped.body.route.checkIds, ['eligible']);
  const reviewPlan = { ...plan, reviewChecks: [
    { checkId: 'eligible', disposition: 'safety_review' }, { checkId: 'review', disposition: 'eval_review' },
  ] };
  const reviewRequest = { ...input, plan: reviewPlan, expectedPlanFingerprint: preparePromptAttribution(reviewPlan).planFingerprint };
  const blocked = await post(attributionPath + '/analyze', reviewRequest);
  assert.equal(blocked.status, 200);
  assert.equal(blocked.body.decision, 'review_required');
  assert.equal(blocked.body.route, null);
  assert.deepEqual(blocked.body.review, reviewPlan.reviewChecks.map(selection => ({ ...selection, failedCases: ['case-1', 'case-2'] })));
  const outsideScope = forScopes([scope('rules', 'Rules', outside)], { rules: drift });
  assert.equal((await post(attributionPath + '/analyze', outsideScope)).status, 422);
  assert.equal(local('analyze', outsideScope).status, 2);
  assert.equal(dispatches, before);

  await t.test('qualification replays the chosen prompt on the original holdout and rejects substituted evidence', async qualificationTest => {
    const attribution = { ...input, report, expectedReportFingerprint: report.fingerprint };
    const holdoutStudy = candidate => ({
      schema: 'open-evals-system-study-plan-v1', systemId: plan.systemId,
      baselineBindingFingerprint: baseline.bindingFingerprint, candidateBindingFingerprint: candidate.bindingFingerprint,
      absoluteThreshold: 100, maximumRegression: 0, maximumInvocations: 2, cases: holdout,
    });
    const draft = { attribution, study: holdoutStudy(optimized), minimumHoldoutRepairs: 1 };
    const rejected = await post(attributionPath + '/qualify-plan', {
      ...draft, study: { ...draft.study, cases: [{ caseId: holdout[0].caseId, input: pairs[0].input }] },
    });
    assert.equal(rejected.status, 422);
    assert.equal((await post(attributionPath + '/qualify-plan', { ...draft, study: holdoutStudy(alternative) })).status, 422);
    assert.equal(local('qualify-plan', { ...draft, study: holdoutStudy(alternative) }, ['--registry', registryFile]).status, 2);
    assert.equal((await post(attributionPath + '/qualify-plan', {
      ...draft, attribution: { ...reviewRequest, report: blocked.body, expectedReportFingerprint: blocked.body.fingerprint },
    })).status, 422);
    assert.equal(dispatches, before);

    async function measure(candidate, studyOverrides = {}, optimizerStudy) {
      const proof = optimizerStudy ? { optimizerStudy } : {};
      const request = { ...draft, study: { ...holdoutStudy(candidate), ...studyOverrides }, ...proof };
      const prepared = await post(attributionPath + '/qualify-plan', request);
      assert.equal(prepared.status, 200);
      const localPlan = local('qualify-plan', request, ['--registry', registryFile]);
      assert.equal(localPlan.status, 0, localPlan.stderr);
      assert.deepEqual(JSON.parse(localPlan.stdout), prepared.body);
      const { study, plan, planFingerprint } = prepared.body;
      const measured = await post('/v1/system-runs/study/run', { plan: study, expectedStudyFingerprint: plan.studyFingerprint });
      assert.equal(measured.status, 200);
      return { attribution: request.attribution, minimumHoldoutRepairs: request.minimumHoldoutRepairs,
        expectedPlanFingerprint: planFingerprint, study: { record: measured.body, expectedRecordFingerprint: measured.body.fingerprint },
        ...proof };
    }

    const qualified = await measure(optimized);
    const accepted = await post(attributionPath + '/qualify', qualified);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.decision, 'pass');
    assert.deepEqual(accepted.body.repaired, [{ caseId: 'reserved', checkId: 'eligible' }, { caseId: 'reserved', checkId: 'review' }]);
    assert.doesNotMatch(JSON.stringify(accepted.body), new RegExp(secret));
    const replay = { input: qualified, report: accepted.body, expectedReportFingerprint: accepted.body.fingerprint };
    const verified = local('qualify-verify', replay);
    assert.equal(verified.status, 0, verified.stderr);
    assert.deepEqual(JSON.parse(verified.stdout), { verified: true, planFingerprint: qualified.expectedPlanFingerprint,
      fingerprint: accepted.body.fingerprint, decision: 'pass' });
    assert.equal((await post(attributionPath + '/qualify-verify', {
      ...replay, report: { ...replay.report, decision: 'fail' },
    })).status, 422);
    assert.equal((await post(attributionPath + '/qualify', {
      ...qualified, study: { ...qualified.study, expectedRecordFingerprint: 'f'.repeat(64) },
    })).status, 422);

    const incomplete = await measure(single);
    const failed = local('qualify', incomplete);
    assert.equal(failed.status, 3, failed.stderr);
    const failure = JSON.parse(failed.stdout);
    assert.equal(failure.decision, 'fail');
    assert.deepEqual(failure.reasons, ['holdout_release_failed']);
    assert.equal(local('qualify-verify', { input: incomplete, report: failure, expectedReportFingerprint: failure.fingerprint }).status, 0);
    assert.equal((await post(attributionPath + '/qualify', incomplete)).body.fingerprint, failure.fingerprint);

    const noRepair = await measure(unchangedQuality, { absoluteThreshold: 0 });
    assert.deepEqual((await post(attributionPath + '/qualify', noRepair)).body.reasons, ['insufficient_holdout_repairs']);
    const reviewNeeded = await measure(unsafeRules);
    const reviewGate = await post(attributionPath + '/qualify', reviewNeeded);
    assert.equal(reviewGate.body.decision, 'fail');
    assert.deepEqual(reviewGate.body.review, [{ caseId: 'reserved', checkId: 'guard', disposition: 'safety_review' }]);

    reusedResponse = rules.record.sources.baseline[0].run.events.find(event => event.type === 'completed').receipt.requestId;
    const reused = await measure(fixed);
    reusedResponse = undefined;
    assert.equal((await post(attributionPath + '/qualify', reused)).status, 422);
    assert.equal(dispatches, before + 10);
    t.diagnostic(`Independently measured holdout ${qualified.study.expectedRecordFingerprint}; pass ${accepted.body.fingerprint}; blocked ${failure.fingerprint}`);

    await qualificationTest.test('derive the graph from a verified optimizer winner and pin the exact prompt through qualification', async task => {
      const row = (id, text = id) => ({ id, input: text, expected: { ok: true }, critical: false });
      const { componentId: id, start, end } = report.route;
      const base = { version: 7, model: 'fixture-model', budgetMicrousd: 200, rounds: 1, minimumRounds: 1,
        reflection: false, selection: 'strict', tokenCaps: { candidate: 32, reflection: 32 },
        prompts: { baseline: instructions, ruleEdits: [' eligibility only'] },
        component: { id, start, end, objective: 'Reply correctly to the full case cohort.' },
        datasets: { train: [row('train')], validation: [row('validation-easy'), row('validation-hard')],
          holdout: [row('optimizer-easy'), row('optimizer-hard')] } };
      async function optimizerStudy(control) {
        const treatment = { ...control, version: 11, reflection: true,
          search: { algorithm: 'pareto-reflection', parents: 1, seed: 7 } };
        const sources = {};
        const requests = {};
        for (const [policy, plan] of [['control', control], ['treatment', treatment]]) {
          const reference = improvementBinding(policy, plan, 'c'.repeat(64));
          const request = { campaignId: reference.campaignId, bindingFingerprint: reference.bindingFingerprint };
          requests[policy] = request;
          sources[policy] = await runImprovementArtifact({ plan, reference, openaiRuntime({ model, append }) {
            let liability = 0;
            return { get liabilityMicrousd() { return liability; }, async call({ role, instructions, input }) {
              const id = crypto.randomUUID(), requestId = crypto.randomUUID();
              await append({ type: 'provider-reservation', id, model, amount: 2, liability: liability += 2 });
              const text = role === 'optimizer' ? 'Repair refined rules'
                : JSON.stringify({ ok: instructions.includes('Repair refined rules') ||
                  instructions.includes('eligibility only') && input.endsWith('-easy') });
              await append({ type: 'provider-usage', id, model, responseId: requestId, estimatedMicrousd: 1, liability: liability -= 1 });
              return { text, requestId };
            } };
          } }, request);
        }
        const record = await collectImprovementStudy({ schema: 'open-evals-improvement-study-plan-v1', ...requests,
          maximumInvocations: 40, maximumBudgetMicrousd: 400 }, sources);
        return { record, expectedStudyFingerprint: record.studyFingerprint, expectedRecordFingerprint: record.fingerprint };
      }
      const proof = await optimizerStudy(base);
      assert.equal(proof.record.report.decision, 'treatment');
      const request = { attribution, optimizerStudy: proof };
      const projected = await post(attributionPath + '/candidate', request);
      assert.equal(projected.status, 200);
      assert.deepEqual(projected.body.optimizer, {
        studyFingerprint: proof.expectedStudyFingerprint, recordFingerprint: proof.expectedRecordFingerprint,
        winner: 'treatment', artifactFingerprint: proof.record.sources.treatment.fingerprint,
        promptSha256: hash(versions[6]),
      });
      assert.deepEqual(projected.body.candidate, { plan: registry.get(plan.systemId, optimized.bindingFingerprint).plan,
        reference: optimized });
      const localCandidate = local('candidate', request, ['--registry', registryFile]);
      assert.equal(localCandidate.status, 0, localCandidate.stderr);
      assert.deepEqual(JSON.parse(localCandidate.stdout), projected.body);

      const beforeRejected = dispatches;
      const change = structuredClone(proof);
      change.record.report.decision = 'control';
      assert.equal((await post(attributionPath + '/candidate', { attribution, optimizerStudy: change })).status, 422);
      const withLeak = await optimizerStudy({ ...base, datasets: { ...base.datasets,
        train: [row('different-alias', JSON.stringify(holdout[0].input))] } });
      assert.equal((await post(attributionPath + '/candidate', { attribution, optimizerStudy: withLeak })).status, 422);
      assert.equal((await post(attributionPath + '/qualify-plan', { ...draft, study: holdoutStudy(fixed), optimizerStudy: proof })).status, 422);
      assert.equal(dispatches, beforeRejected);

      const candidateStudy = await measure(optimized, {}, proof);
      const result = await post(attributionPath + '/qualify', candidateStudy);
      assert.equal(result.status, 200);
      assert.equal(result.body.schema, 'open-evals-prompt-attribution-qualification-v2');
      assert.equal(result.body.decision, 'pass');
      assert.deepEqual(result.body.plan.optimizer, projected.body.optimizer);
      const verification = local('qualify-verify', {
        input: candidateStudy, report: result.body, expectedReportFingerprint: result.body.fingerprint,
      });
      assert.equal(verification.status, 0, verification.stderr);
      assert.equal(JSON.parse(verification.stdout).fingerprint, result.body.fingerprint);
      const { optimizerStudy: _omitted, ...weakened } = candidateStudy;
      assert.equal((await post(attributionPath + '/qualify', weakened)).status, 422);

      reusedResponse = proof.record.sources.treatment.calls[0].requestId;
      const reusedOptimizer = await measure(optimized, {}, proof);
      assert.equal((await post(attributionPath + '/qualify', reusedOptimizer)).status, 422);
      assert.equal(dispatches, beforeRejected + 4);
      task.diagnostic(`Optimizer study ${proof.expectedRecordFingerprint}; graph candidate ${projected.body.candidate.reference.bindingFingerprint}; qualification ${result.body.fingerprint}`);

      await task.test('launch A/B from the qualified graph and require fresh evidence before continuing', async experimentTest => {
        const qualification = { input: candidateStudy, report: result.body, expectedReportFingerprint: result.body.fingerprint };
        const experimentPath = '/v1/prompt-experiments';
        const experiment = (operation, value) => post(experimentPath + '/' + operation, value);
        const localExperiment = (operation, value) => spawnSync(process.execPath, [executable, 'system', 'experiment-' + operation, '-'],
          { input: JSON.stringify(value), encoding: 'utf8', timeout: 10000 });
        const preparation = { qualification, definitionId: 'support', baselineVersionId: 'before', candidateVersionId: 'after',
          criticalCheckIds: ['guard'], design: { id: 'qualified-support', startsAt: '2026-11-25T12:00:00.000Z',
            assignmentEndsAt: '2026-11-25T13:00:00.000Z', outcomeEndsAt: '2026-11-25T14:00:00.000Z',
            candidateWeightBps: 5000, minUnitsPerArm: 8, minQualityDeltaBps: 0, alphaBps: 1000,
            maxCostIncreaseBps: 0, maxLatencyIncreaseBps: 0 } };
        const start = dispatches;
        const denied = await experiment('qualified-plan', { ...preparation, criticalCheckIds: [] });
        assert.equal(denied.status, 422);
        assert.equal((await experiment('qualified-plan', { ...preparation, qualification: replay })).status, 422);
        const ready = await experiment('qualified-plan', preparation);
        assert.equal(ready.status, 200);
        const launch = ready.body;
        assert.equal(launch.qualificationFingerprint, result.body.fingerprint);
        assert.equal(launch.graph.candidateBindingFingerprint, optimized.bindingFingerprint);
        assert.equal(launch.graph.baselineBindingFingerprint, baseline.bindingFingerprint);
        const ab = launch.plan;
        assert.equal(ab.schema, 'open-evals-prompt-ab-plan-v3');
        assert.deepEqual(ab.design.outcomeEvidence, { kind: 'system', promptNodeId: 'answer', criticalCheckIds: ['guard'] });
        const ordinary = await experiment('plan', { study: proof, definitionId: ab.definitionId, design: ab.design,
          baseline: { versionId: ab.baseline.versionId, compiledText: instructions },
          candidate: { versionId: ab.candidate.versionId, compiledText: versions[6] } });
        assert.equal(ordinary.status, 200);
        assert.deepEqual(ordinary.body, ab);
        const localLaunch = localExperiment('qualified-plan', preparation);
        assert.equal(localLaunch.status, 0, localLaunch.stderr);
        assert.deepEqual(JSON.parse(localLaunch.stdout), launch);
        assert.doesNotMatch(JSON.stringify(launch), new RegExp(secret));
        assert.equal(dispatches, start);

        const exposures = [], counts = { baseline: 0, candidate: 0 };
        for (let index = 0; index < 200 && exposures.length < 20; index++) {
          const assigned = preparePromptExperimentAssignment({ plan: ab, planFingerprint: ab.fingerprint,
            assignmentUnitId: 'unit-' + index, assignedAt: '2026-11-25T12:10:00.000Z' });
          if (counts[assigned.arm] >= 10) continue;
          counts[assigned.arm]++;
          exposures.push({ requestId: 'exposure-' + index, ...assigned });
        }
        assert.equal(exposures.length, 20);
        async function observe(exposure, input) {
          const recorded = await post('/v1/system-runs', { systemId: plan.systemId, caseId: exposure.requestId, input,
            bindingFingerprint: exposure.arm === 'baseline' ? baseline.bindingFingerprint : optimized.bindingFingerprint });
          assert.equal(recorded.status, 200);
          const artifact = recorded.body;
          const source = { artifact, artifactFingerprint: artifact.fingerprint };
          const outcome = await experiment('system-outcome', { plan: ab, planFingerprint: ab.fingerprint, exposure, ...source,
            promptNodeId: 'answer', criticalCheckIds: ['guard'], recordedAt: '2026-11-25T12:20:00.000Z', costMicrousd: 20, latencyMs: 20 });
          assert.equal(outcome.status, 200, JSON.stringify(outcome.body));
          return { outcome: outcome.body, source };
        }
        const observations = [];
        for (const [index, exposure] of exposures.entries()) {
          observations.push(await observe(exposure, { row: 100 + index, detail: 'fresh-exposure' }));
        }
        const cohort = await experiment('seal', { plan: ab, planFingerprint: ab.fingerprint, exposures, sealedAt: preparation.design.assignmentEndsAt });
        assert.equal(cohort.status, 200);
        async function evidence(rows, decision = 'candidate_eligible') {
          const report = await experiment('analyze', { cohort: cohort.body, cohortFingerprint: cohort.body.fingerprint,
            analyzedAt: preparation.design.outcomeEndsAt, outcomes: rows.map(entry => entry.outcome) });
          assert.equal(report.status, 200);
          assert.equal(report.body.decision, decision);
          return { preparation, expectedLaunchFingerprint: launch.fingerprint, report: report.body,
            reportFingerprint: report.body.fingerprint, sources: rows.map(item => item.source) };
        }
        const measured = await evidence(observations);
        const verified = await experiment('qualified-verify', measured);
        assert.equal(verified.status, 200);
        assert.equal(verified.body.verifiedGraphOutcomes, 20);
        assert.equal(verified.body.decision, 'candidate_eligible');
        const replayedExperiment = localExperiment('qualified-verify', measured);
        assert.equal(replayedExperiment.status, 0, replayedExperiment.stderr);
        assert.deepEqual(JSON.parse(replayedExperiment.stdout), verified.body);
        assert.equal((await experiment('qualified-verify', { ...measured, expectedLaunchFingerprint: '0'.repeat(64) })).status, 422);
        assert.equal(dispatches, start + 20);

        const leaked = await observe(exposures[0], holdout[0].input);
        const reusedCase = await evidence([leaked, ...observations.slice(1)]);
        assert.equal((await experiment('qualified-verify', reusedCase)).status, 422);
        reusedResponse = proof.record.sources.treatment.calls[0].requestId;
        const reused = await observe(exposures[0], { row: 100, detail: 'fresh-exposure' });
        assert.equal((await experiment('qualified-verify', await evidence([reused, ...observations.slice(1)]))).status, 422);

        const qualifiedLaunch = { preparation, expectedLaunchFingerprint: launch.fingerprint };
        const next = { ...base, prompts: { ...base.prompts, baseline: versions[6] },
          component: { ...base.component, end: base.component.start + 'Repair refined rules'.length },
          datasets: { train: [row('next-train')], validation: [row('next-validation')], holdout: [row('next-holdout')] } };
        const nextRuntime = 'export function openaiRuntime() { throw new Error("unexpected runtime use"); }';
        const continuationDraft = { campaignId: 'next-qualified', driverSha256: hash(nextRuntime), plan: next,
          history: [{ study: proof, report: measured.report, reportFingerprint: measured.reportFingerprint, qualifiedLaunch,
            systemEvidence: { promptNodeId: 'answer', criticalCheckIds: ['guard'], sources: measured.sources } }] };
        const successor = await experiment('continue', continuationDraft);
        assert.equal(successor.status, 200);
        assert.equal(successor.body.plan.continuation.history[0].qualifiedExperimentFingerprint, verified.body.fingerprint);
        assert.equal(successor.body.plan.prompts.baseline, versions[6]);
        const proofBytes = JSON.stringify(continuationDraft);
        const nextRegistry = join(folder, 'next.json');
        await writeFile(join(folder, 'next-driver.mjs'), nextRuntime);
        await writeFile(join(folder, 'next-proof.json'), proofBytes);
        await writeFile(nextRegistry, JSON.stringify({ schema: 'open-evals-improvement-registry-v1', campaigns: [{
          campaignId: continuationDraft.campaignId, plan: successor.body.plan,
          driver: { module: 'next-driver.mjs', sha256: continuationDraft.driverSha256 },
          continuation: { file: 'next-proof.json', sha256: hash(proofBytes) },
        }] }));
        assert.deepEqual((await loadImprovementRegistry(nextRegistry)).list(), [successor.body.reference]);
        const stripped = structuredClone(continuationDraft);
        delete stripped.history[0].qualifiedLaunch;
        const plain = await experiment('continue', stripped);
        assert.equal(plain.status, 200);
        assert.notEqual(plain.body.reference.bindingFingerprint, successor.body.reference.bindingFingerprint);
        const polluted = structuredClone(continuationDraft);
        polluted.plan.datasets.train[0].input = JSON.stringify(holdout[0].input);
        assert.equal((await experiment('continue', polluted)).status, 422);
        assert.equal(dispatches, start + 22);
        experimentTest.diagnostic(`Qualified A/B launch ${launch.fingerprint}; decision ${verified.body.fingerprint}; successor ${successor.body.reference.bindingFingerprint}`);

        let releaseEvidence = measured;
        if (process.env.OPEN_EVALS_TEST_QUALIFIED_WORKSPACE === '1') {
          await experimentTest.test('export the archived workspace runs and continue the qualified experiment', async workspaceTest => {
            const archive = join(folder, 'qualified-workspace.json');
            await writeFile(archive, JSON.stringify({ measured, verification: verified.body, continuationDraft, successor: successor.body }),
              { mode: 0o600 });
            const script = fileURLToPath(new URL('./workspace-prompt-experiments.node.mjs', import.meta.url));
            const env = { ...process.env, OPEN_EVALS_TEST_QUALIFIED_WORKSPACE_ARCHIVE: archive };
            delete env.NODE_TEST_CONTEXT;
            const child = spawnSync(process.execPath, ['--test', '--test-name-pattern=^a workspace exports qualified', script], {
              env,
              encoding: 'utf8', timeout: 20000,
            });
            assert.equal(child.status, 0, child.error?.message ?? (child.stdout + child.stderr));
            assert.match(child.stdout, /pass 1/);
            const comparison = JSON.parse(await readFile(archive + '.comparison.json', 'utf8'));
            releaseEvidence = { preparation: comparison.preparation, expectedLaunchFingerprint: comparison.expected_plan_fingerprint,
              report: comparison.record, reportFingerprint: comparison.expected_record_fingerprint, sources: comparison.sources };
            workspaceTest.diagnostic(child.stdout.trim());
          });
        }

        if (process.env.OPEN_EVALS_TEST_QUALIFIED_RELEASE === '1') {
          await experimentTest.test('admit qualified evidence to the release journal and preserve budget alerts', async releaseTest => {
            const expensive = observations.map((entry, index) => exposures[index].arm === 'candidate'
              ? { ...entry, outcome: { ...entry.outcome, costMicrousd: 40 } }
              : entry);
            const cost = await evidence(expensive, 'no_winner');
            assert.deepEqual(cost.report.reasons, ['cost_guardrail_exceeded']);
            const unmeasured = await evidence([], 'inconclusive');
            const engine = fileURLToPath(new URL('../../python/open_evals_engine/', import.meta.url));
            const fixtures = process.env.OPEN_EVALS_TEST_RELEASE_FIXTURES ?? join(engine, 'tests');
            const engineImport = process.env.OPEN_EVALS_TEST_RELEASE_ENGINE ?? join(engine, 'src');
            const worker = spawnSync(process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12',
              ['-B', join(fixtures, 'check_prompt_experiment_release.py')], {
                input: JSON.stringify({ qualified: { pass: releaseEvidence, reused: reusedCase, cost, unmeasured } }),
                encoding: 'utf8', timeout: 55000,
                env: { ...process.env, OPEN_EVALS_TEST_SYSTEM_VERIFIER: process.env.OPEN_EVALS_TEST_SYSTEM_VERIFIER ?? executable,
                  PYTHONPATH: [engineImport, fixtures].join(delimiter) },
              });
            assert.equal(worker.status, 0, worker.error?.message ?? worker.stderr);
            const result = JSON.parse(worker.stdout);
            assert.equal(result.qualifiedLaunch, launch.fingerprint);
            assert.equal(result.trigger, 'experiment_budget_exceeded');
            releaseTest.diagnostic(worker.stdout.trim());
            assert.equal(dispatches, start + 22);
          });
        }
      });
    });
  });
});
