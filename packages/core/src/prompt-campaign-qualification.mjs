import { isDeepStrictEqual } from 'node:util';
import { stableHash } from './hash.ts';
import { providerReceiptKey, systemProviderReceipts, systemStudyProviderReceipts } from './prompt-attribution.mjs';
import { promptRoundProviderReceipts, replayPromptOptimizationCampaignEvidence } from './prompt-optimization-campaign.mjs';
import {
  createSystemStudyRelease, readSystemStudyPlan, systemStudyInvocationLimit, systemStudyPlanFingerprint,
} from './system-run.ts';

const planSchema = 'open-evals-prompt-campaign-qualification-plan-v1';
const recordSchema = 'open-evals-prompt-campaign-qualification-v1';
const fingerprint = value => stableHash(value, 64);

function fields(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !required.every(key => Object.hasOwn(value, key)) ||
      Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new Error('Invalid prompt campaign qualification fields');
  }
  return value;
}

function prepare(raw) {
  const { campaign, study: input, minimumHoldoutRepairs } = fields(raw, ['campaign', 'study', 'minimumHoldoutRepairs']);
  const { prepared, state } = replayPromptOptimizationCampaignEvidence(campaign);
  const diagnosis = prepared.first.preparedProposal.diagnosis;
  const baseline = diagnosis.artifacts[0];
  const candidate = state.incumbent;
  if (state.next || state.visited.length < 2 || ['baseline_drift', 'cycle_detected', 'review_required', 'receipt_reused'].includes(state.decision)) {
    throw new Error('Campaign qualification requires a stable selected variant from a terminal campaign');
  }
  const study = readSystemStudyPlan(input);
  const { systemId, baselineBindingFingerprint, protectedHoldout } = diagnosis.plan;
  const supplied = study.cases.map(({ caseId, input }) => ({ caseId, inputFingerprint: fingerprint(input) }));
  if (study.systemId !== systemId || study.baselineBindingFingerprint !== baselineBindingFingerprint ||
      study.candidateBindingFingerprint !== candidate.reference.bindingFingerprint || !isDeepStrictEqual(supplied, protectedHoldout) ||
      !Number.isSafeInteger(minimumHoldoutRepairs) || minimumHoldoutRepairs < 1 || minimumHoldoutRepairs > protectedHoldout.length) {
    throw new Error('Qualification must compare the original and final campaign binding on the exact reserved holdout');
  }
  const invocationLimit = systemStudyInvocationLimit(study, baseline, candidate);
  const promotedRounds = state.rounds.filter(round => round.selection).slice(0, state.visited.length - 1);
  const repairCheckIds = [...new Set(promotedRounds.flatMap(round => round.execution.report.route.checkIds))].sort();
  const plan = { schema: planSchema, campaignFingerprint: campaign.record.fingerprint, studyFingerprint: systemStudyPlanFingerprint(study),
    minimumHoldoutRepairs, repairCheckIds };
  return { plan, planFingerprint: fingerprint(plan), study, invocationLimit, baseline, candidate, diagnosis, rounds: state.rounds };
}

export function preparePromptCampaignQualification(raw) {
  const { plan, planFingerprint, study, invocationLimit } = prepare(raw);
  return { plan, planFingerprint, study, invocationLimit };
}

export function preparePromptCampaignQualificationRun(raw) {
  const { expectedPlanFingerprint, calibration, ...input } = fields(raw,
    ['campaign', 'study', 'minimumHoldoutRepairs', 'expectedPlanFingerprint'], ['calibration']);
  const prepared = prepare(input);
  if (expectedPlanFingerprint !== prepared.planFingerprint) throw new Error('Campaign qualification plan pin mismatch');
  return { ...prepared, calibration };
}

export function* promptCampaignReceipts(prepared) {
  for (const artifact of prepared.diagnosis.artifacts) yield* systemProviderReceipts(artifact.run);
  for (const round of prepared.rounds) yield* promptRoundProviderReceipts(round);
}

function hasReusedReceipt(prepared, holdout) {
  const seen = new Set(Array.from(promptCampaignReceipts(prepared), providerReceiptKey));
  for (const receipt of systemStudyProviderReceipts(holdout)) {
    const key = providerReceiptKey(receipt);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

export async function collectPromptCampaignQualification(prepared, study, verifyCalibration) {
  const { plan, planFingerprint, diagnosis, calibration } = prepared;
  const release = await createSystemStudyRelease({ record: study, expectedStudyFingerprint: plan.studyFingerprint,
    expectedRecordFingerprint: study?.fingerprint, ...(calibration === undefined ? {} : { calibration }) }, verifyCalibration);
  const repaired = [], review = [];
  const targeted = new Set(plan.repairCheckIds);
  const reviewChecks = new Map(diagnosis.plan.reviewChecks.map(({ checkId, disposition }) => [checkId, disposition]));
  const required = prepared.baseline.plan.checks.filter(check => check.severity === 'required').map(check => check.id);
  const outcomes = artifact => new Map((artifact.run.evaluation?.checks ?? []).map(check => [check.id, check.status]));
  for (const [index, { caseId }] of study.study.cases.entries()) {
    const left = outcomes(study.sources.baseline[index]);
    const right = outcomes(study.sources.candidate[index]);
    for (const checkId of required) {
      const status = left.get(checkId);
      const after = right.get(checkId);
      if (targeted.has(checkId) && status === 'failed' && after === 'passed') repaired.push({ caseId, checkId });
      if (reviewChecks.has(checkId) && (status === 'failed' || after === 'failed')) {
        review.push({ caseId, checkId, disposition: reviewChecks.get(checkId) });
      }
    }
  }
  const repairedCases = new Set(repaired.map(item => item.caseId)).size;
  const reasons = [
    ...(release.decision === 'fail' ? ['holdout_release_failed'] : []),
    ...(repairedCases < plan.minimumHoldoutRepairs ? ['insufficient_holdout_repairs'] : []),
    ...(review.length ? ['holdout_review_required'] : []),
    ...(hasReusedReceipt(prepared, study) ? ['holdout_provider_receipt_reused'] : []),
  ];
  const body = { schema: recordSchema, plan, planFingerprint, study, release,
    decision: reasons.length ? 'fail' : 'pass', reasons, repaired, review };
  return { ...body, fingerprint: fingerprint(body) };
}

export async function replayPromptCampaignQualificationEvidence(raw, verifyCalibration) {
  const { campaign, record, expectedPlanFingerprint, expectedRecordFingerprint, calibration } = fields(raw,
    ['campaign', 'record', 'expectedPlanFingerprint', 'expectedRecordFingerprint'], ['calibration']);
  const prepared = preparePromptCampaignQualificationRun({ campaign, study: record?.study?.study, expectedPlanFingerprint,
    minimumHoldoutRepairs: record?.plan?.minimumHoldoutRepairs, ...(calibration === undefined ? {} : { calibration }) });
  const replayed = await collectPromptCampaignQualification(prepared, record.study, verifyCalibration);
  if (expectedRecordFingerprint !== replayed.fingerprint || !isDeepStrictEqual(record, replayed)) {
    throw new Error('Prompt campaign qualification differs from replay');
  }
  return { prepared, record: replayed };
}

export async function verifyPromptCampaignQualification(raw, verifyCalibration) {
  const { record: replayed } = await replayPromptCampaignQualificationEvidence(raw, verifyCalibration);
  return { verified: true, fingerprint: replayed.fingerprint, planFingerprint: replayed.planFingerprint, decision: replayed.decision };
}
