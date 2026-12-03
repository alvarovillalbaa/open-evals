import { isDeepStrictEqual } from 'node:util';
import { stableHash } from './hash.ts';
import { diagnosticReviewDisposition, providerReceiptKey, systemProviderReceipts, systemStudyProviderReceipts, textInputPins }
  from './prompt-attribution.mjs';
import { promptCampaignReceipts, replayPromptCampaignQualificationEvidence }
  from './prompt-campaign-qualification.mjs';
import { replayStructuralQualificationEvidence, structuralWorkOrderReceipts } from './structural-work-order-qualification.mjs';
import { buildPromptGraphExperimentPlan, buildStructuralGraphExperimentPlan, readGraphResourceAccounting, verifyPromptExperiment }
  from './prompt-experiment.mjs';
import { assertGraphResourceCoverage, promptGraphBundleFingerprint, promptGraphExperimentInstrument, structuralGraphExperimentInstrument,
  verifyPromptExperimentSystemEvidence }
  from './prompt-experiment-system.mjs';

const launchSchema = 'open-evals-qualified-prompt-graph-ab-launch-v1';
const receiptSchema = 'open-evals-qualified-prompt-graph-ab-verification-v1';
const structuralLaunchSchema = 'open-evals-qualified-structural-graph-ab-launch-v1';
const structuralReceiptSchema = 'open-evals-qualified-structural-graph-ab-verification-v1';
const digest = value => stableHash(value, 64);
const seal = body => ({ ...body, fingerprint: digest(body) });

function fields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error('Invalid whole-graph experiment request');
  }
  return value;
}

async function prepare(raw, verifyCalibration, structural) {
  const metered = raw && Object.hasOwn(raw, 'resourceAccounting');
  const { qualification, definitionId, baselineVersionId, candidateVersionId, design, criticalCheckIds, resourceAccounting } =
    fields(raw, ['qualification', 'definitionId', 'baselineVersionId', 'candidateVersionId', 'design', 'criticalCheckIds',
      ...(metered ? ['resourceAccounting'] : [])]);
  const replayQualification = structural ? replayStructuralQualificationEvidence : replayPromptCampaignQualificationEvidence;
  const { prepared, record } = await replayQualification(qualification, verifyCalibration);
  const diagnosis = structural ? prepared.workOrder.prepared : prepared.diagnosis;
  const policy = structural ? diagnosis.diagnosis : diagnosis.plan;
  const { baseline, candidate } = prepared;
  const declared = new Map(policy.reviewChecks.map(({ checkId, disposition }) => [checkId, disposition]));
  const reviewChecks = structural ? baseline.plan.checks
    .filter(check => check.severity === 'required' && diagnosticReviewDisposition(check, declared)).map(check => check.id) :
    policy.reviewChecks.map(({ checkId }) => checkId);
  if (record.decision !== 'pass' || !Array.isArray(criticalCheckIds) ||
      !reviewChecks.every(checkId => criticalCheckIds.includes(checkId))) {
    throw new Error('Whole-graph A/B requires a passing qualification and every review-only check');
  }
  const window = fields(design, ['id', 'startsAt', 'assignmentEndsAt', 'outcomeEndsAt', 'candidateWeightBps',
    'minUnitsPerArm', 'minQualityDeltaBps', 'alphaBps', 'maxCostIncreaseBps', 'maxLatencyIncreaseBps']);
  const graph = { systemId: prepared.study.systemId, baselineBindingFingerprint: baseline.reference.bindingFingerprint,
    candidateBindingFingerprint: candidate.reference.bindingFingerprint };
  let outcomeEvidence = { kind: 'system_structural_graph', systemId: graph.systemId, criticalCheckIds };
  if (!structural) {
    const original = new Map(baseline.plan.nodes.map(({ id, instructions }) => [id, instructions]));
    const promptNodeIds = candidate.plan.nodes.filter(({ id, instructions }) => instructions !== original.get(id)).map(node => node.id).sort();
    outcomeEvidence = { kind: 'system_graph', ...graph, promptNodeIds, criticalCheckIds };
  }
  if (metered) {
    const accounting = readGraphResourceAccounting(resourceAccounting);
    assertGraphResourceCoverage(baseline.plan, accounting);
    assertGraphResourceCoverage(candidate.plan, accounting);
    outcomeEvidence = { ...outcomeEvidence, resourceAccounting: accounting };
  }
  const instrument = structural ? structuralGraphExperimentInstrument : promptGraphExperimentInstrument;
  const evaluatorFingerprint = instrument(baseline.plan, baseline.reference, outcomeEvidence);
  if (evaluatorFingerprint !== instrument(candidate.plan, candidate.reference, outcomeEvidence)) {
    throw new Error('Whole-graph experiment arms differ outside their approved revision scope');
  }
  const lineage = structural ? { workOrderFingerprint: record.plan.workOrderFingerprint } :
    { campaignFingerprint: record.plan.campaignFingerprint };
  const source = { ...lineage, qualificationFingerprint: record.fingerprint };
  const version = ({ plan, reference }, versionId) => ({ versionId, promptSha256: promptGraphBundleFingerprint(plan),
    ...(structural ? { graphBindingFingerprint: reference.bindingFingerprint } : {}) });
  const build = structural ? buildStructuralGraphExperimentPlan : buildPromptGraphExperimentPlan;
  const plan = build({ definitionId, baseline: version(baseline, baselineVersionId), candidate: version(candidate, candidateVersionId),
    design: { ...window, evaluatorFingerprint, outcomeEvidence }, source });
  return { launch: seal({ schema: structural ? structuralLaunchSchema : launchSchema, ...source, graph, plan }),
    lineage, policy, baseline, candidate, diagnosticArtifacts: diagnosis.artifacts, record,
    priorReceipts: structural ? structuralWorkOrderReceipts(prepared.workOrder) : promptCampaignReceipts(prepared),
    calibration: qualification.calibration };
}

export async function preparePromptCampaignExperiment(raw, verifyCalibration) {
  const { launch } = await prepare(raw, verifyCalibration, false);
  return launch;
}

export async function prepareStructuralGraphExperiment(raw, verifyCalibration) {
  const { launch } = await prepare(raw, verifyCalibration, true);
  return launch;
}

export function graphExperimentInputPins(input) {
  return typeof input === 'string' ? textInputPins(input) : [digest(input)];
}

function verifiedExperimentCohorts(report, sources, { policy, diagnosticArtifacts, record, priorReceipts, calibration }) {
  const { diagnosticCases, protectedHoldout } = policy;
  const previous = [...diagnosticCases, ...protectedHoldout];
  const ids = new Set(previous.map(row => row.caseId));
  const usedInputs = new Set(previous.map(row => row.inputFingerprint));
  for (const { request } of [...diagnosticArtifacts, ...record.study.sources.baseline]) {
    for (const pin of graphExperimentInputPins(request.input)) usedInputs.add(pin);
  }
  const calibrationIds = new Set(), calibrationPins = new Set();
  for (const raw of Object.values(calibration ?? {})) {
    const evidence = JSON.parse(raw);
    for (const row of [...evidence.fit.plan.calibration_rows, ...evidence.holdout_rows]) {
      calibrationIds.add(row.id);
      calibrationPins.add(row.source_sha256);
    }
  }
  for (const { requestId } of report.cohort.exposures) {
    if (ids.has(requestId) || calibrationIds.has(requestId)) throw new Error('Experiment reuses a prior case ID');
  }
  const receipts = new Set(Array.from(priorReceipts, providerReceiptKey));
  for (const receipt of systemStudyProviderReceipts(record.study)) receipts.add(providerReceiptKey(receipt));
  const observedInputs = new Set();
  for (const { artifact } of sources) {
    for (const pin of graphExperimentInputPins(artifact.request.input)) {
      if (usedInputs.has(pin) || calibrationPins.has(pin)) throw new Error('Experiment reuses a prior case input');
      observedInputs.add(pin);
    }
    for (const receipt of systemProviderReceipts(artifact.run)) {
      const key = providerReceiptKey(receipt);
      if (receipts.has(key)) throw new Error('Experiment reuses a provider response');
      receipts.add(key);
    }
  }
  for (const { requestId } of report.cohort.exposures) ids.add(requestId);
  for (const pin of observedInputs) usedInputs.add(pin);
  return { ids, inputs: usedInputs, receipts, calibrationIds, calibrationPins };
}

async function verifyExperiment(raw, verifyCalibration, structural) {
  const { preparation, expectedLaunchFingerprint, report, reportFingerprint, sources } =
    fields(raw, ['preparation', 'expectedLaunchFingerprint', 'report', 'reportFingerprint', 'sources']);
  const replay = await prepare(preparation, verifyCalibration, structural);
  const { launch, lineage } = replay;
  if (launch.fingerprint !== expectedLaunchFingerprint || !isDeepStrictEqual(report?.cohort?.plan, launch.plan)) {
    throw new Error('Report differs from the qualified whole-graph launch');
  }
  if (Array.isArray(report.outcomes) && report.outcomes.length === 0) {
    const verified = verifyPromptExperiment(report);
    if (verified.fingerprint !== reportFingerprint || !Array.isArray(sources) || sources.length) {
      throw new Error('Unmeasured whole-graph report differs from its retained evidence');
    }
  } else {
    verifyPromptExperimentSystemEvidence({ report, reportFingerprint, sources });
  }
  const cohorts = verifiedExperimentCohorts(report, sources, replay);
  const verification = seal({ schema: structural ? structuralReceiptSchema : receiptSchema, verified: true,
    decision: report.decision, launchFingerprint: launch.fingerprint, planFingerprint: launch.plan.fingerprint, ...lineage,
    qualificationFingerprint: launch.qualificationFingerprint, reportFingerprint, verifiedGraphOutcomes: sources.length });
  return { launch, verification, report, cohorts, policy: replay.policy, baseline: replay.baseline, candidate: replay.candidate };
}

export function replayQualifiedGraphExperimentEvidence(raw, verifyCalibration) {
  return verifyExperiment(raw, verifyCalibration, raw?.report?.cohort?.plan?.schema === 'open-evals-prompt-ab-plan-v5');
}

export const verifyPromptCampaignExperiment = async (raw, verifyCalibration) => (await verifyExperiment(raw, verifyCalibration, false)).verification;
export const verifyStructuralGraphExperiment = async (raw, verifyCalibration) => (await verifyExperiment(raw, verifyCalibration, true)).verification;
