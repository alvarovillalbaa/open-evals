import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  analyzeMultiArmExperiment, analyzePromptExperiment, prepareMultiArmExperiment, prepareMultiArmExperimentAssignment,
  preparePromptExperimentAssignment, sealMultiArmExperimentCohort, sealPromptExperimentCohort,
  verifyMultiArmExperiment, verifyPromptExperiment,
} from '../../packages/core/src/prompt-experiment.mjs';
import { stableHash } from '../../packages/core/src/hash.ts';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';

const entrypoint = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const startsAt = '2026-11-26T09:00:00.000Z';
const assignedAt = '2026-11-26T10:00:00.000Z';
const assignmentEndsAt = '2026-11-26T11:00:00.000Z';
const outcomeEndsAt = '2026-11-26T12:00:00.000Z';
const evaluatorFingerprint = 'a'.repeat(64);

function preparation() {
  return {
    definitionId: 'refund-routing',
    design: { id: 'refund-trial-1', startsAt, assignmentEndsAt, outcomeEndsAt, evaluatorFingerprint,
      minUnitsPerArm: 16, minQualityDeltaBps: 0, alphaBps: 500, maxCostIncreaseBps: 0, maxLatencyIncreaseBps: 0 },
    controlArm: 'control',
    arms: ['control', 'clear', 'unsafe', 'costly'].map(id => ({
      id, versionId: `prompt-${id}`, weightBps: 2500, compiledText: `Synthetic prompt ${id}`,
    })),
  };
}

function assign(plan, assignmentUnitId, time = assignedAt) {
  return prepareMultiArmExperimentAssignment({
    plan, planFingerprint: plan.fingerprint, assignmentUnitId, assignedAt: time,
  });
}

function balancedFixture(plan, size, assess) {
  return exposureFixture(Object.fromEntries(plan.arms.map(arm => [arm.id, size])),
    unit => assign(plan, unit), (arm, index) => ({ passed: arm !== plan.controlArm, ...assess(arm, index) }));
}

function exposureFixture(sizes, assignUnit, assess) {
  const counts = new Map(Object.keys(sizes).map(arm => [arm, 0]));
  const total = Object.values(sizes).reduce((sum, size) => sum + size, 0);
  const exposures = [];
  const outcomes = [];
  for (let index = 0; exposures.length < total && index < 10_000; index++) {
    const assignment = assignUnit(`unit-${index}`);
    const armCount = counts.get(assignment.arm);
    if (armCount >= sizes[assignment.arm]) continue;
    counts.set(assignment.arm, armCount + 1);
    const requestId = `request-${index}`;
    exposures.push({ requestId, ...assignment });
    outcomes.push({
      requestId, recordedAt: assignmentEndsAt, promptSha256: assignment.promptSha256, evaluatorFingerprint,
      evidenceFingerprint: createHash('sha256').update(requestId).digest('hex'),
      criticalFailure: false,
      costMicrousd: 20, latencyMs: 30, ...assess(assignment.arm, armCount),
    });
  }
  assert.equal(exposures.length, total);
  return { exposures, outcomes };
}

function sealInput(plan, exposures) {
  return { plan, planFingerprint: plan.fingerprint, sealedAt: assignmentEndsAt, exposures };
}

function analysisInput(cohort, outcomes) {
  return { cohort, cohortFingerprint: cohort.fingerprint, analyzedAt: outcomeEndsAt, outcomes };
}

function replayInput(report) {
  return { report, planFingerprint: report.cohort.plan.fingerprint, reportFingerprint: report.fingerprint };
}

test('a frozen multi-arm plan validates identities and weights and keeps a unit in one arm', () => {
  const preparationInput = preparation();
  const plan = prepareMultiArmExperiment(preparationInput);
  assert.equal(plan.arms.length, 4);
  assert.equal(plan.controlArm, 'control');
  assert.ok(plan.arms.every(arm => !Object.hasOwn(arm, 'compiledText')));
  const first = assign(plan, 'stable-unit');
  const later = assign(plan, 'stable-unit', '2026-11-26T10:45:00.000Z');
  assert.equal(first.arm, later.arm);
  assert.equal(first.promptSha256, later.promptSha256);
  assert.throws(() => assign(plan, 'stable-unit', assignmentEndsAt), /outside the exposure window/);
  for (const change of [
    input => { input.arms[1].weightBps--; },
    input => { input.arms[1].compiledText = input.arms[0].compiledText; },
    input => { input.arms[1].id = input.arms[0].id; },
    input => { input.controlArm = 'missing'; },
    input => { input.design.minUnitsPerArm = 1025; },
    input => { input.design.candidateWeightBps = 5000; },
    input => { input.design.sampleRatioAlphaBps = 0; },
    input => { input.design.sampleRatioAlphaBps = 1001; },
    input => { input.design.sampleRatioAlphaBps = '100'; },
  ]) {
    const invalid = structuredClone(preparationInput);
    change(invalid);
    assert.throws(() => prepareMultiArmExperiment(invalid));
  }
  const { exposures } = balancedFixture(plan, 16, () => ({}));
  assert.throws(() => sealMultiArmExperimentCohort(sealInput(plan, [
    ...exposures, { ...exposures[0], requestId: 'wrong-arm', arm: 'wrong' },
  ])), /differs from its experiment assignment/);
  assert.throws(() => sealMultiArmExperimentCohort(sealInput(plan, [...exposures, exposures[0]])), /Duplicate experiment exposure/);
});

test('simultaneous bounds withhold a marginal winner, a tie, and an incomplete cohort', () => {
  const plan = prepareMultiArmExperiment(preparation());
  const marginal = balancedFixture(plan, 16, (arm, index) => ({ passed: arm !== 'control' && index < 8 }));
  const cohort = sealMultiArmExperimentCohort(sealInput(plan, marginal.exposures));
  const report = analyzeMultiArmExperiment(analysisInput(cohort, marginal.outcomes));
  // At family alpha 0.05 the uncorrected lower bound would be positive.
  assert.ok(0.5 - Math.sqrt(Math.log(2 / 0.05) / 16) > 0);
  assert.equal(report.comparisonCount, 3);
  assert.equal(Object.hasOwn(report, 'sampleRatio'), false);
  assert.ok(report.comparisons.every(comparison => comparison.qualityEffect.lower < 0));
  assert.equal(report.decision, 'no_winner');

  const tied = marginal.outcomes.map(outcome => ({
    ...outcome, passed: marginal.exposures.find(exposure => exposure.requestId === outcome.requestId).arm !== 'control',
  }));
  const tie = analyzeMultiArmExperiment(analysisInput(cohort, tied));
  assert.equal(tie.decision, 'no_winner');
  assert.deepEqual(tie.reasons, ['tied_eligible_variants']);
  assert.equal(tie.selectedArm, null);

  const incomplete = analyzeMultiArmExperiment(analysisInput(cohort, tied.slice(1)));
  assert.equal(incomplete.decision, 'inconclusive');
  assert.equal(incomplete.selectedArm, null);
  assert.deepEqual(incomplete.reasons, ['missing_outcomes']);
  assert.equal(incomplete.summaries.reduce((sum, arm) => sum + arm.exposures, 0), 64);
  const duplicate = [{ ...tied[0] }, { ...tied[1], evidenceFingerprint: tied[0].evidenceFingerprint }];
  assert.throws(() => analyzeMultiArmExperiment(analysisInput(cohort, duplicate)), /Duplicate experiment outcome evidence/);
});

test('two-arm allocation uses the exact two-tailed probability of distinct units', () => {
  function twoArm(sizes, alpha) {
    const body = { schema: 'open-evals-prompt-ab-plan-v1', definitionId: 'fixture', design: {
      ...preparation().design, candidateWeightBps: 5000, minUnitsPerArm: 2, sampleRatioAlphaBps: alpha,
    }, baseline: { versionId: 'baseline', promptSha256: 'b'.repeat(64) },
    candidate: { versionId: 'candidate', promptSha256: 'c'.repeat(64) },
    source: { artifactFingerprint: 'd'.repeat(64), campaignId: 'fixture', bindingFingerprint: 'e'.repeat(64) } };
    const plan = { ...body, fingerprint: stableHash(body, 64) };
    const fixture = exposureFixture(sizes, assignmentUnitId => preparePromptExperimentAssignment({
      plan, planFingerprint: plan.fingerprint, assignmentUnitId, assignedAt,
    }), arm => ({ passed: arm === 'candidate' }));
    const cohort = sealPromptExperimentCohort(sealInput(plan, fixture.exposures));
    const report = analyzePromptExperiment(analysisInput(cohort, fixture.outcomes));
    assert.equal(verifyPromptExperiment(report).fingerprint, report.fingerprint);
    return report;
  }
  const small = twoArm({ baseline: 2, candidate: 8 }, 500);
  assert.deepEqual(small.sampleRatio.arms.map(arm => arm.adjustedPValueUpperBound), [0.109375, 0.109375]);
  assert.equal(small.sampleRatio.decision, 'pass');
  const balanced = twoArm({ baseline: 32, candidate: 32 }, 100);
  assert.equal(balanced.decision, 'candidate_eligible');
  const mismatch = twoArm({ baseline: 16, candidate: 96 }, 100);
  assert.equal(mismatch.sampleRatio.decision, 'mismatch');
  assert.equal(mismatch.decision, 'inconclusive');
  assert.equal(mismatch.qualityEffect, null);
  assert.deepEqual(mismatch.reasons, ['sample_ratio_mismatch']);
  const empty = twoArm({ baseline: 0, candidate: 0 }, 100);
  assert.equal(empty.sampleRatio.decision, 'inconclusive');
  assert.deepEqual(empty.sampleRatio.arms.map(arm => arm.adjustedPValueUpperBound), [null, null]);
});

test('the CLI and authenticated worker replay a guarded four-arm selection', async t => {
  const token = 'fixture-token-for-multi-arm-prompt-experiment';
  const server = createSystemWorker({ token, experiments: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (operation, value, authenticated = true) => fetch(
    `${origin}/v1/prompt-experiments/multi-arm-${operation}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(authenticated ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(value),
    });
  const cli = (operation, value) => {
    const call = spawnSync(process.execPath, [entrypoint, 'system', `experiment-multi-arm-${operation}`, '-'],
      { input: JSON.stringify(value), encoding: 'utf8', timeout: 20_000 });
    assert.equal(call.status, 0, call.stderr);
    return JSON.parse(call.stdout);
  };
  const same = async (operation, value) => {
    const response = await post(operation, value);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(cli(operation, value), result);
    return result;
  };
  const draft = preparation();
  draft.design.sampleRatioAlphaBps = 100;
  const plan = await same('plan', draft);
  await same('assign', { plan, planFingerprint: plan.fingerprint, assignmentUnitId: 'test-user', assignedAt });
  const fixture = balancedFixture(plan, 24, (arm, index) => ({
    criticalFailure: arm === 'unsafe' && index === 0,
    costMicrousd: arm === 'costly' ? 21 : 20,
    latencyMs: arm === 'costly' ? 31 : 30,
  }));
  const cohort = await same('seal', sealInput(plan, fixture.exposures));
  const report = await same('analyze', analysisInput(cohort, fixture.outcomes));
  assert.equal(report.decision, 'variant_eligible');
  assert.equal(report.selectedArm, 'clear');
  assert.equal(report.sampleRatio.decision, 'pass');
  assert.deepEqual(report.comparisons.map(arm => arm.reasons), [
    [], ['candidate_critical_failure'], ['cost_guardrail_exceeded', 'latency_guardrail_exceeded'],
  ]);
  const replay = replayInput(report);
  assert.equal((await same('verify', replay)).selectedArm, 'clear');
  assert.equal(verifyMultiArmExperiment(replay).verified, true);
  assert.equal((await post('verify', replay, false)).status, 401);
  const { fingerprint, ...body } = report;
  const edited = { ...body, selectedArm: 'unsafe' };
  const modifiedReport = { ...edited, fingerprint: stableHash(edited, 64) };
  assert.equal((await post('verify', { ...replay, report: modifiedReport })).status, 422);
  assert.equal((await post('verify', { ...replay, report: modifiedReport, reportFingerprint: modifiedReport.fingerprint })).status, 422);
  assert.equal((await post('verify', { ...replay, planFingerprint: '0'.repeat(64) })).status, 422);
  assert.equal(fingerprint, replay.reportFingerprint);

  const control = fixture.exposures.find(exposure => exposure.arm === 'control');
  const controlOutcome = fixture.outcomes.find(outcome => outcome.requestId === control.requestId);
  const repeated = { ...control, requestId: 'repeated-control-request' };
  const newOutcome = { ...controlOutcome, requestId: repeated.requestId,
    evidenceFingerprint: createHash('sha256').update(repeated.requestId).digest('hex') };
  const repeatedCohort = await same('seal', sealInput(plan, [...fixture.exposures, repeated]));
  const repeatedReport = await same('analyze', analysisInput(repeatedCohort, [...fixture.outcomes, newOutcome]));
  assert.equal(repeatedReport.summaries[0].exposures, 25);
  assert.deepEqual(repeatedReport.sampleRatio, report.sampleRatio);

  const skewed = exposureFixture({ control: 24, clear: 96, unsafe: 24, costly: 24 },
    unit => assign(plan, unit), arm => ({ passed: arm === 'clear' }));
  const skewedCohort = await same('seal', sealInput(plan, skewed.exposures));
  const blocked = await same('analyze', analysisInput(skewedCohort, skewed.outcomes));
  assert.equal(blocked.sampleRatio.totalUnits, 168);
  assert.equal(blocked.sampleRatio.decision, 'mismatch');
  assert.equal(blocked.sampleRatio.arms.find(arm => arm.arm === 'clear').expectedUnits, 42);
  assert.equal(blocked.decision, 'inconclusive');
  assert.equal(blocked.selectedArm, null);
  assert.deepEqual(blocked.comparisons, []);
  assert.deepEqual(blocked.reasons, ['sample_ratio_mismatch']);
  assert.equal((await same('verify', replayInput(blocked))).decision, 'inconclusive');
  const { fingerprint: blockedPin, ...editedBlock } = structuredClone(blocked);
  editedBlock.sampleRatio.decision = 'pass';
  const reportFingerprint = stableHash(editedBlock, 64);
  assert.notEqual(reportFingerprint, blockedPin);
  assert.equal((await post('verify', { ...replayInput(blocked),
    report: { ...editedBlock, fingerprint: reportFingerprint }, reportFingerprint,
  })).status, 422);
  if (process.env.OPEN_EVALS_TEST_ALLOCATION_EVIDENCE) {
    await writeFile(process.env.OPEN_EVALS_TEST_ALLOCATION_EVIDENCE, JSON.stringify(replayInput(blocked)) + '\n',
      { flag: 'wx', mode: 0o600 });
  }
});
