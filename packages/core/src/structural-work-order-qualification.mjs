import { isDeepStrictEqual } from 'node:util';
import { stableHash } from './hash.ts';
import { diagnosticReviewDisposition, providerReceiptKey, systemProviderReceipts, systemStudyProviderReceipts }
  from './prompt-attribution.mjs';
import { replayStructuralWorkOrderEvidence } from './structural-work-order.mjs';
import { createSystemStudyRelease, readSystemStudyPlan, systemStudyInvocationLimit, systemStudyPlanFingerprint }
  from './system-run.ts';

const fingerprint = value => stableHash(value, 64);

function fields(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !required.every(key => Object.hasOwn(value, key)) ||
      Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new Error('Invalid structural qualification fields');
  }
  return value;
}

async function prepare(raw) {
  const { workOrder, study: input, minimumHoldoutRepairs } = fields(raw, ['workOrder', 'study', 'minimumHoldoutRepairs']);
  const { prepared, record } = await replayStructuralWorkOrderEvidence(workOrder);
  if (record.decision !== 'pass') throw new Error('Structural qualification requires a passing diagnostic comparison');
  const study = readSystemStudyPlan(input);
  const { baseline, candidate, diagnosis } = prepared;
  const { systemId, baselineBindingFingerprint, protectedHoldout } = diagnosis;
  const cases = study.cases.map(({ caseId, input }) => ({ caseId, inputFingerprint: fingerprint(input) }));
  if (study.systemId !== systemId || study.baselineBindingFingerprint !== baselineBindingFingerprint ||
      study.candidateBindingFingerprint !== candidate.reference.bindingFingerprint || !isDeepStrictEqual(cases, protectedHoldout) ||
      !Number.isSafeInteger(minimumHoldoutRepairs) || minimumHoldoutRepairs < 1 || minimumHoldoutRepairs > cases.length) {
    throw new Error('Structural qualification requires the original and repaired bindings on the exact reserved holdout');
  }
  const invocationLimit = systemStudyInvocationLimit(study, baseline, candidate);
  const plan = { schema: 'open-evals-structural-qualification-plan-v1', workOrderFingerprint: record.fingerprint,
    workOrderPlanFingerprint: record.planFingerprint, studyFingerprint: systemStudyPlanFingerprint(study),
    repairCheckIds: record.plan.structuralCheckIds, minimumHoldoutRepairs, invocationLimit };
  return { plan, planFingerprint: fingerprint(plan), study, baseline, candidate, diagnosis, workOrder: { prepared, record } };
}

export async function prepareStructuralQualification(raw) {
  const { plan, planFingerprint, study } = await prepare(raw);
  return { plan, planFingerprint, study };
}

export async function prepareStructuralQualificationRun(raw) {
  const { expectedPlanFingerprint, calibration, ...draft } = fields(raw,
    ['workOrder', 'study', 'minimumHoldoutRepairs', 'expectedPlanFingerprint'], ['calibration']);
  const prepared = await prepare(draft);
  if (expectedPlanFingerprint !== prepared.planFingerprint) throw new Error('Structural qualification approval pin mismatch');
  return { ...prepared, calibration };
}

export function* structuralWorkOrderReceipts({ prepared, record }) {
  for (const artifact of prepared.artifacts) yield* systemProviderReceipts(artifact.run);
  yield* systemStudyProviderReceipts(record.study);
}

function hasReusedReceipt(workOrder, study) {
  const seen = new Set(Array.from(structuralWorkOrderReceipts(workOrder), providerReceiptKey));
  for (const receipt of systemStudyProviderReceipts(study)) {
    const key = providerReceiptKey(receipt);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

export async function collectStructuralQualification(prepared, study, verifyCalibration) {
  const { plan, planFingerprint, baseline, diagnosis, calibration, workOrder } = prepared;
  const release = await createSystemStudyRelease({ record: study, expectedStudyFingerprint: plan.studyFingerprint,
    expectedRecordFingerprint: study?.fingerprint, ...(calibration === undefined ? {} : { calibration }) }, verifyCalibration);
  const targets = new Set(plan.repairCheckIds);
  const declared = new Map(diagnosis.reviewChecks.map(({ checkId, disposition }) => [checkId, disposition]));
  const checks = baseline.plan.checks.filter(check => check.severity === 'required')
    .map(check => ({ checkId: check.id, disposition: diagnosticReviewDisposition(check, declared) }));
  const outcomes = artifact => new Map((artifact.run.evaluation?.checks ?? []).map(check => [check.id, check.status]));
  const repaired = [], review = [];
  for (const [index, { caseId }] of study.study.cases.entries()) {
    const before = outcomes(study.sources.baseline[index]);
    const after = outcomes(study.sources.candidate[index]);
    for (const { checkId, disposition } of checks) {
      const left = before.get(checkId), right = after.get(checkId);
      const targeted = targets.has(checkId);
      if (targeted && left === 'failed' && right === 'passed') repaired.push({ caseId, checkId });
      if (disposition && (right !== 'passed' || (left !== 'passed' && !(targeted && left === 'failed')))) {
        review.push({ caseId, checkId, disposition, baseline: left ?? 'unavailable', candidate: right ?? 'unavailable' });
      }
    }
  }
  const reasons = [
    ...(release.decision === 'fail' ? ['holdout_release_failed'] : []),
    ...(new Set(repaired.map(row => row.caseId)).size < plan.minimumHoldoutRepairs ? ['insufficient_holdout_repairs'] : []),
    ...(review.length ? ['holdout_review_required'] : []),
    ...(hasReusedReceipt(workOrder, study) ? ['holdout_provider_receipt_reused'] : []),
  ];
  const body = { schema: 'open-evals-structural-qualification-v1', plan, planFingerprint, study, release, repaired, review, reasons,
    decision: reasons.length ? 'fail' : 'pass' };
  return { ...body, fingerprint: fingerprint(body) };
}

export async function replayStructuralQualificationEvidence(raw, verifyCalibration) {
  const { workOrder, record, expectedPlanFingerprint, expectedRecordFingerprint, calibration } =
    fields(raw, ['workOrder', 'record', 'expectedPlanFingerprint', 'expectedRecordFingerprint'], ['calibration']);
  const prepared = await prepareStructuralQualificationRun({ workOrder, study: record?.study?.study, expectedPlanFingerprint,
    minimumHoldoutRepairs: record?.plan?.minimumHoldoutRepairs, ...(calibration === undefined ? {} : { calibration }) });
  const replayed = await collectStructuralQualification(prepared, record.study, verifyCalibration);
  if (expectedRecordFingerprint !== replayed.fingerprint || !isDeepStrictEqual(record, replayed)) {
    throw new Error('Structural qualification differs from replay');
  }
  return { prepared, record: replayed };
}

export async function verifyStructuralQualification(raw, verifyCalibration) {
  const { record } = await replayStructuralQualificationEvidence(raw, verifyCalibration);
  return { verified: true, fingerprint: record.fingerprint, planFingerprint: record.planFingerprint, decision: record.decision };
}
