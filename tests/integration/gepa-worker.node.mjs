import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadImprovementRegistry } from '../../apps/cli/src/system/improvement.mjs';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { improvementBinding, runImprovementArtifact } from '../../packages/core/src/improvement-evidence.mjs';
import { improvementStudyPlanFingerprint, verifyImprovementStudy } from '../../packages/core/src/improvement-study.mjs';
import { preparePromptExperimentAssignment } from '../../packages/core/src/prompt-experiment.mjs';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const hash = text => createHash('sha256').update(text).digest('hex');
const rows = (name, count) => Array.from({ length: count }, (_, i) => ({
  id: `${name}-${i}`, input: `${name} input ${i}`, expected: { okay: true }, critical: false,
}));
const plan = {
  version: 13, model: 'fixture-model', budgetMicrousd: 100, rounds: 1, minimumRounds: 1, reflection: true,
  selection: 'strict', tokenCaps: { candidate: 64, reflection: 64 },
  prompts: { baseline: 'Pinned head\nBase\nPinned tail', ruleEdits: [] },
  component: { id: 'rules', start: 12, end: 16, objective: 'Improve the marked component' },
  search: { algorithm: 'gepa', engineVersion: '0.0.27', maxMetricCalls: 8, seed: 7 },
  datasets: { train: rows('train', 4), validation: rows('validation', 1), holdout: rows('holdout', 1) },
};
const fixture = `
  let sequence = 0;
  export function openaiRuntime({ model, append }) {
    let liability = 0;
    return { get liabilityMicrousd() { return liability; }, async call({ role, instructions, input }) {
      if (role === 'optimizer' && input.lessons.some(lesson => !lesson.example.startsWith('train '))) {
        throw Error('Reflection received evidence outside training');
      }
      if (role === 'candidate' && (!instructions.startsWith('Pinned head\\n') || !instructions.endsWith('\\nPinned tail'))) {
        throw Error('Candidate changed the protected frame');
      }
      const id = String(++sequence), requestId = 'gepa-fixture-' + id;
      liability++;
      await append({ type: 'provider-reservation', id, model, amount: 1, liability });
      await append({ type: 'provider-usage', id, model, responseId: requestId, estimatedMicrousd: 1, liability });
      const text = role === 'optimizer' ? (input.lessons.length === 3 ? 'Repaired' : 'Base')
        : JSON.stringify({ okay: instructions.includes('Repaired') });
      return { text, requestId };
    } };
  }
`;
const driver = { module: 'driver.mjs', sha256: hash(fixture) };
const pin = ({ campaignId, bindingFingerprint }) => ({ campaignId, bindingFingerprint });
const reference = improvementBinding('gepa-fixture', plan, driver.sha256);

test('a registered GEPA plan bounds its full cost and refuses unapproved inputs before dispatch', async () => {
  assert.equal(reference.maxCalls, 11);
  assert.throws(() => improvementBinding('gepa-fixture', { ...plan, search: { ...plan.search, maxMetricCalls: 7 } }, driver.sha256),
    /funded search round/);
  assert.throws(() => improvementBinding('gepa-fixture', { ...plan, search: { ...plan.search, maxMetricCalls: 256 } }, driver.sha256),
    /256 logical calls/);
  assert.throws(() => improvementBinding('gepa-fixture', { ...plan, search: { ...plan.search, engineVersion: 'wrong' } }, driver.sha256),
    /pinned engine/);
  const openaiRuntime = () => assert.fail('GEPA callback crossed the dispatch boundary');
  for (const action of [{ op: 'score', text: 'Base', rowId: 'holdout-0' },
    { op: 'score', text: 'Forged text', rowId: 'validation-0' },
    { op: 'propose', text: 'Base', rowIds: ['validation-0', 'validation-0', 'validation-0'] }]) {
    await assert.rejects(runImprovementArtifact({ plan, reference, openaiRuntime,
      gepaEngine: async (config, callback) => {
        assert.deepEqual(config.trainIds, plan.datasets.train.map(row => row.id));
        assert.deepEqual(config.validationIds, ['validation-0']);
        assert.equal(JSON.stringify(config).includes('holdout'), false);
        await callback(action);
      } }, pin(reference)), /GEPA.*(callback|proposal)/);
  }
  await assert.rejects(runImprovementArtifact({ plan, reference, openaiRuntime }, pin(reference)), /registered worker runtime/);
});

test('official GEPA runs from a registered CLI and HTTP plan, replays offline and shares a study budget', {
  skip: !process.env.OPEN_EVALS_GEPA_PYTHON, timeout: 20000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-gepa-worker-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, driver.module), fixture);
  const registryFile = join(directory, 'registry.json');
  const controlPlan = { ...plan, version: 11, search: { algorithm: 'pareto-reflection', parents: 1, seed: 7 } };
  await writeFile(registryFile, JSON.stringify({ schema: 'open-evals-improvement-registry-v1', campaigns: [
    { campaignId: reference.campaignId, plan, driver }, { campaignId: 'control-fixture', plan: controlPlan, driver },
  ] }));
  const cliResult = spawnSync(process.execPath, [cli, 'system', 'improve', '-', '--improvement-registry', registryFile],
    { input: JSON.stringify(pin(reference)), encoding: 'utf8', timeout: 6000 });
  assert.equal(cliResult.status, 0, cliResult.stderr);
  const local = JSON.parse(cliResult.stdout);
  assert.equal(local.result.improved, true);
  assert.equal(local.calls.length, reference.maxCalls);

  const token = 'gepa-local-fixture-token-for-testing-only';
  const improvementRegistry = await loadImprovementRegistry(registryFile);
  const worker = createSystemWorker({ token, improvementRegistry, experiments: true });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => new Promise(resolve => worker.close(resolve)));
  const post = async (path, value) => {
    const response = await fetch(`http://127.0.0.1:${worker.address().port}${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(value), signal: AbortSignal.timeout(6000),
    });
    return { status: response.status, body: await response.json() };
  };
  const runPath = '/v1/prompt-improvement/runs';
  const executed = await post(runPath, pin(reference));
  assert.equal(executed.status, 200, JSON.stringify(executed.body));
  const artifact = executed.body;
  assert.equal(artifact.result.holdoutCandidate.prompt, 'Pinned head\nRepaired\nPinned tail');
  assert.equal(artifact.result.holdoutBaseline.passes, 0);
  assert.equal(artifact.result.holdoutCandidate.passes, 1);
  assert.deepEqual(artifact.result.gepa.validation, {
    baselinePasses: 0, candidatePasses: 1, criticalRegressions: [], decision: 'selected',
  });
  assert.equal(artifact.result.gepa.metricCalls, 8);
  assert.equal(artifact.result.gepa.proposalCalls, 1);
  assert.equal(artifact.result.liabilityMicrousd, 11);

  const [gepa, control] = improvementRegistry.list();
  const studyPlan = { schema: 'open-evals-improvement-study-plan-v2', arms: { control: pin(control), gepa: pin(gepa) },
    maximumInvocations: gepa.maxCalls + control.maxCalls, maximumBudgetMicrousd: gepa.budgetMicrousd + control.budgetMicrousd };
  const expectedStudyFingerprint = improvementStudyPlanFingerprint(studyPlan);
  const studyPath = '/v1/prompt-improvement/studies';
  const selected = await post(`${studyPath}/select`, { plan: studyPlan, expectedStudyFingerprint });
  assert.equal(selected.status, 200, JSON.stringify(selected.body));
  const checkpoint = selected.body;
  assert.equal(checkpoint.sources.gepa.calls.length, 9);

  const python = process.env.OPEN_EVALS_GEPA_PYTHON;
  delete process.env.OPEN_EVALS_GEPA_PYTHON;
  t.after(() => { process.env.OPEN_EVALS_GEPA_PYTHON = python; });
  const replay = spawnSync(process.execPath, [cli, 'system', 'verify', '-'],
    { input: JSON.stringify(artifact), encoding: 'utf8', timeout: 5000 });
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).fingerprint, artifact.fingerprint);

  const { fingerprint: _, ...changed } = structuredClone(artifact);
  changed.result.gepa.trace.actions[0].rowId = 'holdout-0';
  const rejected = await post(runPath + '/verify', { ...changed, fingerprint: hash(JSON.stringify(changed)) });
  assert.equal(rejected.status, 422);

  const frozen = { checkpoint, expectedStudyFingerprint, expectedCheckpointFingerprint: checkpoint.fingerprint };
  const arms = {};
  for (const [arm, count] of [['control', 1], ['gepa', 2]]) {
    let progress = null;
    for (let step = 0; step < count; step++) {
      const response = await post(`${studyPath}/step`, { ...frozen, arm, progress, expectedProgressFingerprint: progress?.fingerprint ?? null });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      if (step < count - 1) {
        assert.equal(response.body.status, 'pending');
        progress = response.body.progress;
      } else {
        assert.equal(response.body.status, 'complete');
        arms[arm] = { artifact: response.body.artifact, expectedFingerprint: response.body.artifact.fingerprint };
      }
    }
  }
  const collected = await post(`${studyPath}/collect`, { ...frozen, arms });
  assert.equal(collected.status, 200, JSON.stringify(collected.body));
  const record = collected.body;
  assert.equal(record.report.winner, 'gepa');
  assert.equal(record.report.arms.gepa.logicalCalls, 11);
  await verifyImprovementStudy({ ...frozen, record });
  const prepared = await post('/v1/prompt-experiments/plan', {
    study: { record, expectedStudyFingerprint, expectedRecordFingerprint: record.fingerprint }, definitionId: 'prompt-fixture',
    baseline: { versionId: 'v1', compiledText: 'Pinned head\nBase\nPinned tail' },
    candidate: { versionId: 'v2', compiledText: 'Pinned head\nRepaired\nPinned tail' },
    design: { id: 'gepa-ab', startsAt: '2026-11-25T00:00:00.000Z', assignmentEndsAt: '2026-11-26T00:00:00.000Z',
      outcomeEndsAt: '2026-11-27T00:00:00.000Z', evaluatorFingerprint: 'a'.repeat(64), candidateWeightBps: 5000,
      minUnitsPerArm: 16, minQualityDeltaBps: 100, alphaBps: 500, maxCostIncreaseBps: 0, maxLatencyIncreaseBps: 0 },
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  assert.equal(prepared.body.source.study.winner, 'gepa');
  const experiment = prepared.body;
  const design = experiment.design;
  const exposures = [];
  const counts = { baseline: 0, candidate: 0 };
  const experimentPin = { plan: experiment, planFingerprint: experiment.fingerprint };
  for (let i = 0; i < 128 && exposures.length < 32; i++) {
    const assigned = preparePromptExperimentAssignment({ ...experimentPin, assignmentUnitId: `unit-${i}`, assignedAt: design.startsAt });
    if (counts[assigned.arm] >= 16) continue;
    counts[assigned.arm]++;
    exposures.push({ ...assigned, requestId: `ab-request-${i}` });
  }
  assert.deepEqual(counts, { baseline: 16, candidate: 16 });
  const outcome = path => '/v1/prompt-experiments/' + path;
  const sealed = await post(outcome('seal'), { ...experimentPin, exposures, sealedAt: design.assignmentEndsAt });
  assert.equal(sealed.status, 200, JSON.stringify(sealed.body));
  const analyzed = await post(outcome('analyze'), { cohort: sealed.body, cohortFingerprint: sealed.body.fingerprint,
    analyzedAt: design.outcomeEndsAt, outcomes: exposures.map(({ arm, requestId, promptSha256 }) => ({
      requestId, promptSha256, recordedAt: design.assignmentEndsAt, evaluatorFingerprint: design.evaluatorFingerprint,
      evidenceFingerprint: hash(requestId), passed: arm === 'candidate', criticalFailure: false, costMicrousd: 1, latencyMs: 1,
    })) });
  assert.equal(analyzed.status, 200, JSON.stringify(analyzed.body));
  assert.equal(analyzed.body.decision, 'candidate_eligible');
  const winner = artifact.result.holdoutCandidate.prompt;
  const continued = await post(outcome('continue'), {
    campaignId: 'next-gepa-fixture', driverSha256: driver.sha256,
    history: [{ study: { record, expectedStudyFingerprint, expectedRecordFingerprint: record.fingerprint },
      report: analyzed.body, reportFingerprint: analyzed.body.fingerprint }],
    plan: { ...plan, prompts: { ...plan.prompts, baseline: winner }, component: { ...plan.component, end: 20 },
      datasets: { train: rows('next-train', 4), validation: rows('next-validation', 1), holdout: rows('next-holdout', 1) } },
  });
  assert.equal(continued.status, 200, JSON.stringify(continued.body));
  assert.equal(continued.body.plan.version, 13);
  assert.equal(continued.body.plan.continuation.baselineVersionId, 'v2');
  t.diagnostic(`Artifact ${artifact.fingerprint}, study ${record.fingerprint}, A/B plan ${experiment.fingerprint}, next binding ${continued.body.reference.bindingFingerprint}`);
});
