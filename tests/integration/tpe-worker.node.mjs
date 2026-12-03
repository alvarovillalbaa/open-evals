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
import { improvementStudyPlanFingerprint } from '../../packages/core/src/improvement-study.mjs';
import { preparePromptExperimentAssignment } from '../../packages/core/src/prompt-experiment.mjs';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const hash = text => createHash('sha256').update(text).digest('hex');
const rows = split => [true, false].map(critical => ({
  id: `${split}-${critical ? 'stable' : 'repair'}`, input: `${split} ${critical ? 'stable' : 'repair'}`,
  expected: { okay: true }, critical,
}));
const plan = {
  version: 14, model: 'fixture-model', budgetMicrousd: 100, rounds: 6, minimumRounds: 6, reflection: false,
  selection: 'strict', tokenCaps: { candidate: 64, reflection: 64 },
  prompts: { baseline: 'Head\nBase\nTail', ruleEdits: [' Repair', ' Unsafe'] },
  component: { id: 'rules', start: 5, end: 9, objective: 'Improve the editable component' },
  search: { algorithm: 'tpe', engineVersion: '4.9.0', seed: 7 },
  datasets: { train: rows('train'), validation: rows('validation'), holdout: rows('holdout') },
};
const fixture = `
  let sequence = 0;
  export function openaiRuntime({ model, append }) {
    let liability = 0;
    return { get liabilityMicrousd() { return liability; }, async call({ role, instructions, input }) {
      if (role !== 'candidate' || input.startsWith('train') || !instructions.startsWith('Head\\nBase') ||
          !instructions.endsWith('\\nTail')) throw Error('Trial crossed its approved boundary');
      const id = String(++sequence), requestId = 'tpe-fixture-' + id;
      liability++;
      await append({ type: 'provider-reservation', id, model, amount: 1, liability });
      await append({ type: 'provider-usage', id, model, responseId: requestId, estimatedMicrousd: 1, liability });
      const okay = input.endsWith('stable') ? !instructions.includes('Unsafe') : instructions.includes('Repair');
      return { text: JSON.stringify({ okay }), requestId };
    } };
  }
`;
const driver = { module: 'driver.mjs', sha256: hash(fixture) };
const reference = improvementBinding('tpe-fixture', plan, driver.sha256);
const pin = { campaignId: reference.campaignId, bindingFingerprint: reference.bindingFingerprint };
const smacPlan = { ...plan, version: 15,
  prompts: { ...plan.prompts, ruleEdits: [...plan.prompts.ruleEdits, ' Format'] },
  search: { algorithm: 'smac', engineVersion: '2.4.1', seed: 7 },
};

test('TPE checks the full trial ceiling and rejects unapproved choices before runtime', async () => {
  assert.equal(reference.maxCalls, 18);
  const invalidPlan = { ...plan, search: { ...plan.search, engineVersion: '5.0.0' } };
  assert.throws(() => improvementBinding('tpe-fixture', invalidPlan, driver.sha256), /TPE requires/);
  for (const action of [{ op: 'score', edits: [9] }, { op: 'score', edits: [0] },
    { op: 'score', edits: [], rowId: 'holdout-repair' }]) {
    await assert.rejects(runImprovementArtifact({
      plan, reference,
      openaiRuntime: () => assert.fail('Unapproved trial called the candidate'),
      tpeEngine: async (config, score) => {
        assert.deepEqual(config, { engineVersion: '4.9.0', seed: 7, editCount: 2, trials: 6 });
        await score(action);
      },
    }, pin), /TPE trial exceeds its plan/);
  }
});

test('SMAC caps the validation budget at distinct combinations and pins the engine version', () => {
  const twoEdits = { ...smacPlan, prompts: plan.prompts };
  assert.equal(improvementBinding('smac-fixture', twoEdits, driver.sha256).maxCalls, 12);
  assert.throws(() => improvementBinding('smac-fixture', {
    ...smacPlan, search: { ...smacPlan.search, engineVersion: '2.4.0' },
  }, driver.sha256), /SMAC requires/);
});

[
  { plan, algorithm: 'tpe', label: 'TPE', pythonEnv: 'OPEN_EVALS_TPE_PYTHON' },
  { plan: smacPlan, algorithm: 'smac', label: 'SMAC', pythonEnv: 'OPEN_EVALS_SMAC_PYTHON' },
].forEach(({ plan, algorithm, label, pythonEnv }) => test(`official ${label} selects on validation, qualifies on holdout, replays offline and feeds A/B`, {
  skip: !process.env[pythonEnv], timeout: 45_000,
}, async t => {
  const reference = improvementBinding(`${algorithm}-fixture`, plan, driver.sha256);
  const pin = { campaignId: reference.campaignId, bindingFingerprint: reference.bindingFingerprint };
  const controlPlan = { ...plan, version: 9, search: { algorithm: 'beam', width: 2 } };
  const control = improvementBinding('beam-control', controlPlan, driver.sha256);
  const directory = await mkdtemp(join(tmpdir(), `open-evals-${algorithm}-worker-`));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, driver.module), fixture);
  const registry = join(directory, 'registry.json');
  await writeFile(registry, JSON.stringify({
    schema: 'open-evals-improvement-registry-v1', campaigns: [
      { campaignId: pin.campaignId, plan, driver },
      { campaignId: control.campaignId, plan: controlPlan, driver },
    ],
  }));
  const run = spawnSync(process.execPath, [cli, 'system', 'improve', '-', '--improvement-registry', registry],
    { input: JSON.stringify(pin), encoding: 'utf8', timeout: 14_000 });
  assert.equal(run.status, 0, run.stderr);
  const cliArtifact = JSON.parse(run.stdout);
  assert.equal(cliArtifact.result.improved, true);

  const token = `${algorithm}-local-test-worker-token-not-a-credential`;
  const worker = createSystemWorker({ token, improvementRegistry: await loadImprovementRegistry(registry), experiments: true });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => new Promise(resolve => worker.close(resolve)));
  const post = async (path, body, expected = 200) => {
    const response = await fetch(`http://127.0.0.1:${worker.address().port}/v1/${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(14_000), body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  };
  const runs = 'prompt-improvement/runs';
  const artifact = await post(runs, pin);
  const { result } = artifact;
  const evidence = result[algorithm];
  assert.deepEqual(evidence, cliArtifact.result[algorithm]);
  assert.deepEqual(evidence.trace.trials.slice(0, 2), [[], [0]]);
  assert.equal(evidence.trials.length, 7);
  assert.ok(evidence.trials.some(trial => trial.criticalRegressions.includes('validation-stable')));
  assert.deepEqual(evidence.trace.winner, [0]);
  assert.equal(result.holdoutBaseline.passes, 1);
  assert.equal(result.holdoutCandidate.passes, 2);
  assert.equal(result.holdoutCandidate.prompt, 'Head\nBase Repair\nTail');
  const distinctTrials = new Set(evidence.trials.map(trial => trial.promptSha256)).size;
  if (algorithm === 'smac') assert.equal(distinctTrials, 7);
  assert.equal(artifact.calls.length, 2 * distinctTrials + 4);
  assert.ok(artifact.calls.length <= reference.maxCalls);

  const studies = 'prompt-improvement/studies';
  const studyPlan = { schema: 'open-evals-improvement-study-plan-v2',
    arms: { control: { campaignId: control.campaignId, bindingFingerprint: control.bindingFingerprint }, [algorithm]: pin },
    maximumInvocations: reference.maxCalls + control.maxCalls,
    maximumBudgetMicrousd: reference.budgetMicrousd + control.budgetMicrousd };
  const expectedStudyFingerprint = improvementStudyPlanFingerprint(studyPlan);
  const checkpoint = await post(`${studies}/select`, { plan: studyPlan, expectedStudyFingerprint });
  assert.deepEqual(checkpoint.sources[algorithm].result[algorithm].trace, evidence.trace);
  assert.equal(checkpoint.sources[algorithm].calls.length, 2 * distinctTrials);

  const python = process.env[pythonEnv];
  delete process.env[pythonEnv];
  t.after(() => { process.env[pythonEnv] = python; });
  const replay = spawnSync(process.execPath, [cli, 'system', 'verify', '-'],
    { input: JSON.stringify(artifact), encoding: 'utf8', timeout: 6000 });
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).fingerprint, artifact.fingerprint);
  const { fingerprint: _, ...changed } = structuredClone(artifact);
  changed.result[algorithm].trace.winner = [0, 1];
  await post(`${runs}/verify`, { ...changed, fingerprint: hash(JSON.stringify(changed)) }, 422);
  assert.equal((await post(`${runs}/verify`, artifact)).fingerprint, artifact.fingerprint);
  if (algorithm === 'smac') {
    const { fingerprint: _, ...duplicate } = structuredClone(artifact);
    duplicate.result.smac.trace.trials[2] = [0];
    await post(`${runs}/verify`, { ...duplicate, fingerprint: hash(JSON.stringify(duplicate)) }, 422);
  }

  const frozen = { checkpoint, expectedStudyFingerprint, expectedCheckpointFingerprint: checkpoint.fingerprint };
  let progress = null;
  for (let step = 0; step < 4; step++) {
    const resumed = await post(`${studies}/step`, { ...frozen, arm: algorithm, progress,
      expectedProgressFingerprint: progress?.fingerprint ?? null });
    if (step < 3) {
      assert.equal(resumed.status, 'pending');
      progress = resumed.progress;
    } else {
      assert.equal(resumed.status, 'complete');
      assert.equal(resumed.artifact.result.improved, true);
      assert.deepEqual(resumed.artifact.result[algorithm].trace, evidence.trace);
    }
  }

  const experiments = 'prompt-experiments';
  const design = { id: `${algorithm}-ab`, startsAt: '2026-11-25T00:00:00.000Z', assignmentEndsAt: '2026-11-26T00:00:00.000Z',
    outcomeEndsAt: '2026-11-27T00:00:00.000Z', evaluatorFingerprint: 'a'.repeat(64), candidateWeightBps: 5000,
    minUnitsPerArm: 16, minQualityDeltaBps: 100, alphaBps: 500, maxCostIncreaseBps: 0, maxLatencyIncreaseBps: 0 };
  const experiment = await post(`${experiments}/plan`, {
    artifact, artifactFingerprint: artifact.fingerprint, definitionId: `${algorithm}-fixture`,
    baseline: { versionId: 'before', compiledText: plan.prompts.baseline },
    candidate: { versionId: 'after', compiledText: result.holdoutCandidate.prompt }, design,
  });
  const experimentPin = { plan: experiment, planFingerprint: experiment.fingerprint };
  const counts = { baseline: 0, candidate: 0 };
  const exposures = [];
  for (let index = 0; index < 128 && exposures.length < 32; index++) {
    const assignment = preparePromptExperimentAssignment({ ...experimentPin, assignmentUnitId: `${algorithm}-unit-${index}`,
      assignedAt: design.startsAt });
    if (counts[assignment.arm] >= 16) continue;
    counts[assignment.arm]++;
    exposures.push({ ...assignment, requestId: `${algorithm}-ab-${index}` });
  }
  assert.deepEqual(counts, { baseline: 16, candidate: 16 });
  const cohort = await post(`${experiments}/seal`, { ...experimentPin, exposures, sealedAt: design.assignmentEndsAt });
  const report = await post(`${experiments}/analyze`, { cohort, cohortFingerprint: cohort.fingerprint,
    analyzedAt: design.outcomeEndsAt, outcomes: exposures.map(({ arm, requestId, promptSha256 }) => ({
      requestId, promptSha256, recordedAt: design.assignmentEndsAt, evaluatorFingerprint: design.evaluatorFingerprint,
      evidenceFingerprint: hash(requestId), passed: arm === 'candidate', criticalFailure: false, costMicrousd: 1, latencyMs: 1,
    })) });
  assert.equal(report.decision, 'candidate_eligible');
  const nextPlan = {
    ...plan, component: { ...plan.component, end: plan.component.start + result.component.candidate.length },
    prompts: { baseline: result.holdoutCandidate.prompt, ruleEdits: [' Refine'] },
    datasets: { train: rows('next-train'), validation: rows('next-validation'), holdout: rows('next-holdout') },
  };
  const continuation = { campaignId: `${algorithm}-next`, driverSha256: driver.sha256,
    history: [{ artifact, artifactFingerprint: artifact.fingerprint, report, reportFingerprint: report.fingerprint }],
    plan: nextPlan };
  const next = await post(`${experiments}/continue`, continuation);
  assert.equal(next.plan.version, plan.version);
  assert.equal(next.plan.continuation.baselineVersionId, 'after');
  await post(`${experiments}/continue`, { ...continuation, plan: { ...nextPlan,
    datasets: { ...nextPlan.datasets, holdout: plan.datasets.holdout } } }, 422);
  t.diagnostic(JSON.stringify({ algorithm, artifactFingerprint: artifact.fingerprint, trials: evidence.trials.length,
    distinctTrials, calls: artifact.calls.length, validation: [1, 2],
    holdout: [result.holdoutBaseline.passes, result.holdoutCandidate.passes],
    abPlanFingerprint: experiment.fingerprint, abReportFingerprint: report.fingerprint, exposures: counts,
    decision: report.decision, nextBindingFingerprint: next.reference.bindingFingerprint,
    checkpointFingerprint: checkpoint.fingerprint }));
}));
