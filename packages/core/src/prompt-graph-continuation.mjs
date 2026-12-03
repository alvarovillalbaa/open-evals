import { isDeepStrictEqual } from 'node:util';
import { stableHash } from './hash.ts';
import { CONTINUED_DIAGNOSTIC_PLAN_SCHEMA, preparePromptDiagnostic, providerReceiptKey, systemProviderReceipts,
  verifyPromptDiagnosticEvidence } from './prompt-attribution.mjs';
import { graphExperimentInputPins, replayQualifiedGraphExperimentEvidence } from './prompt-campaign-experiment.mjs';

export const GRAPH_CONTINUATION_BYTES = 64 * 1024 * 1024;

const GATED_REQUEST_SCHEMA = 'open-evals-gym-gated-graph-continuation-v1';
const isSha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function fields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error('Invalid graph continuation request');
  }
  return value;
}

function chooseSeed({ launch, verification, report, baseline, candidate }, gym) {
  if (verification.decision !== 'candidate_eligible' &&
      (verification.decision !== 'no_winner' || report.qualityEffect === null)) {
    throw new Error('Graph continuation requires a completed A/B comparison');
  }
  const arm = verification.decision === 'candidate_eligible' && gym?.decision !== 'fail' ? 'candidate' : 'baseline';
  const binding = arm === 'candidate' ? candidate : baseline;
  const body = { schema: gym ? 'open-evals-graph-continuation-seed-v2' : 'open-evals-graph-continuation-seed-v1',
    definitionId: launch.plan.definitionId, arm,
    versionId: launch.plan[arm].versionId, systemId: binding.reference.systemId,
    bindingFingerprint: binding.reference.bindingFingerprint, analyzedAt: report.analyzedAt,
    launchFingerprint: launch.fingerprint, verificationFingerprint: verification.fingerprint, reportFingerprint: report.fingerprint,
    ...(gym && { gym }) };
  return { seed: { ...body, fingerprint: stableHash(body, 64) }, binding };
}

function intersects(left, right) {
  for (const key of left) if (right.has(key)) return true;
  return false;
}

function checkLineage(policy, previous, launch) {
  const { seed, reviewChecks } = previous;
  if (policy.continuationFingerprint !== seed.fingerprint || policy.systemId !== seed.systemId ||
      policy.baselineBindingFingerprint !== seed.bindingFingerprint || !isDeepStrictEqual(policy.reviewChecks, reviewChecks) ||
      (launch && (launch.plan.definitionId !== seed.definitionId || launch.plan.baseline.versionId !== seed.versionId ||
        launch.plan.design.startsAt < seed.analyzedAt))) {
    throw new Error('Graph evidence does not continue the selected experiment arm');
  }
}

async function replayGym(raw, replay, verifyGym) {
  const { evidenceJson, expectedComparisonFingerprint } = fields(raw, ['evidenceJson', 'expectedComparisonFingerprint']);
  if (typeof evidenceJson !== 'string' || !isSha256(expectedComparisonFingerprint) || typeof verifyGym !== 'function') {
    throw new Error('Graph continuation requires retained gym evidence and a configured verifier');
  }
  const { fingerprint, ...proof } = fields(await verifyGym(evidenceJson),
    ['schema', 'verified', 'comparison_fingerprint', 'decision', 'bindings', 'episode_proof_fingerprint', 'fingerprint']);
  if (proof.schema !== 'open-evals-graph-gym-gate-verification-v1' || proof.verified !== true ||
      !['pass', 'fail'].includes(proof.decision) || proof.comparison_fingerprint !== expectedComparisonFingerprint ||
      !isSha256(proof.episode_proof_fingerprint) || stableHash(proof, 64) !== fingerprint) {
    throw new Error('Gym comparison differs from its pinned verification');
  }
  const bindings = fields(proof.bindings, ['baseline', 'candidate']);
  for (const arm of ['baseline', 'candidate']) {
    const { systemId, bindingFingerprint } = replay[arm].reference;
    if (!isDeepStrictEqual(bindings[arm], { system_id: systemId, binding_fingerprint: bindingFingerprint })) {
      throw new Error('Gym policies differ from the A/B graph variants');
    }
  }
  return { decision: proof.decision, comparisonFingerprint: expectedComparisonFingerprint, verificationFingerprint: fingerprint };
}

function readRequest(value, keys) {
  return value?.schema === GATED_REQUEST_SCHEMA ? fields(value, [...keys, 'schema']) : fields(value, keys);
}

async function replayHistory(history, verifyCalibration, verifyGym, gated) {
  if (!Array.isArray(history) || history.length < 1 || history.length > 8) {
    throw new Error('Provide one to eight completed whole-graph experiments in order');
  }
  const cohorts = { ids: new Set(), inputs: new Set(), receipts: new Set(), calibrationIds: new Set(), calibrationPins: new Set() };
  let previous;
  for (const entry of history) {
    const source = gated ? fields(entry, ['experiment', 'gym']) : { experiment: entry };
    const replay = await replayQualifiedGraphExperimentEvidence(source.experiment, verifyCalibration);
    if (previous) checkLineage(replay.policy, previous, replay.launch);
    else if (replay.policy.continuationFingerprint) throw new Error('Provide graph history from its first experiment');
    const current = replay.cohorts;
    if (intersects(current.ids, cohorts.ids) || intersects(current.inputs, cohorts.inputs) ||
        intersects(current.receipts, cohorts.receipts) ||
        intersects(current.ids, cohorts.calibrationIds) || intersects(current.inputs, cohorts.calibrationPins) ||
        intersects(current.calibrationIds, cohorts.ids) || intersects(current.calibrationPins, cohorts.inputs)) {
      throw new Error('Graph history reuses case evidence or provider receipts');
    }
    for (const [key, values] of Object.entries(current)) for (const value of values) cohorts[key].add(value);
    const gym = gated ? await replayGym(source.gym, replay, verifyGym) : undefined;
    previous = { ...chooseSeed(replay, gym), reviewChecks: replay.policy.reviewChecks };
  }
  return { ...previous, cohorts };
}

function checkCasePins(plan, cohorts) {
  for (const { caseId, inputFingerprint } of [...plan.diagnosticCases, ...plan.protectedHoldout]) {
    if (cohorts.ids.has(caseId) || cohorts.calibrationIds.has(caseId) ||
        cohorts.inputs.has(inputFingerprint) || cohorts.calibrationPins.has(inputFingerprint)) {
      throw new Error('The next diagnosis requires distinct diagnostic and protected holdout cases');
    }
  }
}

export async function prepareGraphExperimentContinuation(raw, verifyCalibration, verifyGym) {
  const { history, diagnosticCases, protectedHoldout, mutableComponents } =
    readRequest(raw, ['history', 'diagnosticCases', 'protectedHoldout', 'mutableComponents']);
  const { seed, binding, reviewChecks, cohorts } = await replayHistory(history, verifyCalibration, verifyGym, !!raw.schema);
  const diagnostic = preparePromptDiagnostic({ schema: CONTINUED_DIAGNOSTIC_PLAN_SCHEMA,
    systemId: seed.systemId, baselineBindingFingerprint: seed.bindingFingerprint, continuationFingerprint: seed.fingerprint,
    reviewChecks, diagnosticCases, protectedHoldout, mutableComponents }, () => binding);
  checkCasePins(diagnostic.plan, cohorts);
  return { seed, diagnostic };
}

export async function verifyGraphContinuationDiagnosis(raw, verifyCalibration, verifyGym) {
  const { history, diagnostic } = readRequest(raw, ['history', 'diagnostic']);
  const previous = await replayHistory(history, verifyCalibration, verifyGym, !!raw.schema);
  const { seed, binding, cohorts } = previous;
  const { plan, artifacts, report } = verifyPromptDiagnosticEvidence(diagnostic, () => binding);
  checkLineage(plan, previous);
  checkCasePins(plan, cohorts);
  const seen = new Set(cohorts.receipts);
  for (const { request, run } of artifacts) {
    if (graphExperimentInputPins(request.input).some(pin => cohorts.inputs.has(pin) || cohorts.calibrationPins.has(pin))) {
      throw new Error('The next diagnosis reuses prior case content');
    }
    for (const receipt of systemProviderReceipts(run)) {
      const key = providerReceiptKey(receipt);
      if (seen.has(key)) throw new Error('The next diagnosis reuses a provider response');
      seen.add(key);
    }
  }
  return { verified: true, seedFingerprint: seed.fingerprint, planFingerprint: diagnostic.expectedPlanFingerprint,
    reportFingerprint: report.fingerprint, decision: report.decision };
}
