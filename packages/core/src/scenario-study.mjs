import { isDeepStrictEqual } from 'node:util';
import { stableHash } from './hash.ts';
import { isScenarioArtifact, isScenarioCampaignId as isId, readScenarioCalibrationStage, readScenarioCampaignRequest }
  from './scenario-campaign-artifact.mjs';
import { checkScenarioComparisonCriteria, checkScenarioComparisonPlans, checkScenarioTrajectoryGates, checkScenarioSliceGates,
  checkScenarioSliceMembership, evaluateScenarioSlices, replayScenarioCampaignComparison, scenarioComparisonOperations, sealScenarioCampaignComparison,
  SCENARIO_COMPARISON_PLAN_BYTES, SCENARIO_COMPARISON_REPLAY_BYTES, SCENARIO_REPEATABILITY_COMPARISON_PLAN_SCHEMA }
  from './scenario-campaign-comparison.mjs';
import { checkScenarioMetricEvidence, checkScenarioMetricGates, checkScenarioMetricReport, createStudyMetricProjector,
  scenarioEmbeddingMetric, scenarioMetricEvidenceIds, scenarioStudyArms as arms, SCENARIO_METRIC_TEXT_BYTES }
  from './scenario-study-metrics.mjs';
import { plannedScenarioTrajectoryNodeIds } from './scenario-trajectory.mjs';

const planSchema = 'open-evals-scenario-study-plan-v1';
const calibratedPlanSchema = 'open-evals-scenario-study-plan-v2';
const trajectoryPlanSchema = 'open-evals-scenario-study-plan-v3';
const metricPlanSchema = 'open-evals-scenario-study-plan-v4';
const slicePlanSchema = 'open-evals-scenario-study-plan-v5';
const repeatabilityPlanSchema = 'open-evals-scenario-study-plan-v6';
export const SCENARIO_STUDY_RECORD_SCHEMA = 'open-evals-scenario-study-v1';
const planFields = ['schema', 'baseline', 'candidate', 'variants', 'minimumCandidatePassRate', 'maximumCaseScoreDrop',
  'maximumStageInvocations', 'maximumExternalInvocations', 'maximumReservationMicrousd'];
export const SCENARIO_STUDY_CALIBRATION_BYTES = 4 * 1024 * 1024;
export const SCENARIO_STUDY_PLAN_BYTES = SCENARIO_COMPARISON_PLAN_BYTES + 1024;
export const SCENARIO_STUDY_RUN_BYTES = SCENARIO_STUDY_PLAN_BYTES + SCENARIO_STUDY_CALIBRATION_BYTES;
export const SCENARIO_STUDY_RECORD_BYTES = SCENARIO_COMPARISON_REPLAY_BYTES;
export const SCENARIO_STUDY_VERIFY_BYTES = SCENARIO_STUDY_RECORD_BYTES + 1024 + SCENARIO_STUDY_CALIBRATION_BYTES;
export const SCENARIO_STUDY_EMBEDDING_INPUTS_BYTES = 1024 * 1024;
const embeddingInputsSchema = 'open-evals-scenario-study-embedding-inputs-v1';

const isPin = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const nonempty = value => typeof value === 'string' && Boolean(value.trim());
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const fields = (value, keys) => isObject(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));

function checkCalibrationPins(pins) {
  if (!Array.isArray(pins) || !pins.length || pins.length > 32) throw new Error('Invalid scenario calibration pins');
  const targets = new Set();
  const policies = new Set(pins.filter(pin => pin && !Object.hasOwn(pin, 'stage')).map(pin => pin.scenarioId));
  for (const pin of pins) {
    const stage = pin && Object.hasOwn(pin, 'stage') ? readScenarioCalibrationStage(pin.stage) : undefined;
    const target = JSON.stringify([pin?.scenarioId, stage?.kind, stage?.memberId]);
    if (!fields(pin, ['scenarioId', 'judge', 'panel', 'qualificationFingerprint', ...(stage ? ['stage'] : [])]) ||
        !nonempty(pin.scenarioId) || !policies.has(pin.scenarioId) || targets.has(target) ||
        !isPin(pin.qualificationFingerprint) ||
        !fields(pin.judge, ['provider', 'model']) || !isId(pin.judge.provider) || !isId(pin.judge.model) ||
        !Array.isArray(pin.panel) || pin.panel.length > 8 ||
        pin.panel.some(member => !fields(member, ['memberId', 'provider', 'model']) ||
          !nonempty(member.memberId) || !nonempty(member.provider) || !nonempty(member.model))) {
      throw new Error('Invalid scenario calibration pin');
    }
    targets.add(target);
  }
}

export function requireScenarioStudyLimit(value, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error('Invalid study limit');
}

export function checkScenarioStudyEvidenceSize(calibration, metricEvidence) {
  const bytes = value => value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value));
  if (bytes(calibration) + bytes(metricEvidence) > SCENARIO_STUDY_CALIBRATION_BYTES) {
    throw new Error('Scenario study evidence exceeds its byte limit');
  }
}

export function sealScenarioStudyPlan(value) {
  const schema = value?.schema;
  const repeatability = schema === repeatabilityPlanSchema;
  const sliced = schema === slicePlanSchema || (repeatability && Object.hasOwn(value, 'sliceGates'));
  const metrics = schema === metricPlanSchema || ((sliced || repeatability) && Object.hasOwn(value, 'metricGates'));
  const trajectories = schema === trajectoryPlanSchema || ((metrics || sliced || repeatability) && Object.hasOwn(value, 'trajectoryGates'));
  const calibrated = schema === calibratedPlanSchema ||
    ((metrics || trajectories || sliced || repeatability) && Object.hasOwn(value, 'calibration'));
  const keys = [...planFields, ...(calibrated ? ['calibration'] : []), ...(trajectories ? ['trajectoryGates'] : []),
    ...(metrics ? ['metricGates'] : []), ...(sliced ? ['sliceGates'] : []), ...(repeatability ? ['requireStableJudge'] : [])];
  if (!fields(value, keys) || (!calibrated && !trajectories && !metrics && !sliced && !repeatability && schema !== planSchema) ||
      (repeatability && value.requireStableJudge !== true) ||
      Buffer.byteLength(JSON.stringify(value)) > SCENARIO_COMPARISON_PLAN_BYTES) throw new Error('Invalid study plan');
  const baseline = readScenarioCampaignRequest(value.baseline);
  const candidate = readScenarioCampaignRequest(value.candidate);
  if (!baseline.executionId || !candidate.executionId || baseline.executionId === candidate.executionId ||
      baseline.campaignId !== candidate.campaignId || baseline.bindingFingerprint === candidate.bindingFingerprint) {
    throw new Error('Study requires two registered revisions and distinct executions');
  }
  checkScenarioComparisonCriteria(value);
  requireScenarioStudyLimit(value.maximumStageInvocations, 1, 512);
  requireScenarioStudyLimit(value.maximumExternalInvocations, 0, 512);
  requireScenarioStudyLimit(value.maximumReservationMicrousd, 1);
  if (calibrated) checkCalibrationPins(value.calibration);
  if (trajectories) checkScenarioTrajectoryGates(value);
  if (metrics) checkScenarioMetricGates(value);
  if (sliced) checkScenarioSliceGates(value);
  const plan = { ...structuredClone(value), baseline, candidate };
  return { plan, planFingerprint: stableHash(plan, 64) };
}

export function sealScenarioStudyComparison(plan, baselineFingerprint, candidateFingerprint) {
  return sealScenarioCampaignComparison({
    schema: plan.requireStableJudge ? SCENARIO_REPEATABILITY_COMPARISON_PLAN_SCHEMA
      : plan.sliceGates ? 'open-evals-scenario-campaign-comparison-plan-v3'
      : plan.trajectoryGates ? 'open-evals-scenario-campaign-comparison-plan-v2' : 'open-evals-scenario-campaign-comparison-plan-v1',
    target: plan.baseline.campaignId, baselineFingerprint, candidateFingerprint,
    variants: plan.variants, minimumCandidatePassRate: plan.minimumCandidatePassRate,
    maximumCaseScoreDrop: plan.maximumCaseScoreDrop,
    ...(plan.trajectoryGates ? { trajectoryGates: plan.trajectoryGates } : {}),
    ...(plan.sliceGates ? { sliceGates: plan.sliceGates } : {}),
    ...(plan.requireStableJudge ? { requireStableJudge: true } : {}),
  });
}

export function scenarioStudyBounds(plan, baseline, candidate) {
  const { baseline: scenarios } = checkScenarioComparisonPlans(baseline, candidate, plan.variants);
  if (plan.requireStableJudge && (!baseline.calibrationSettings || !candidate.calibrationSettings)) {
    throw new Error('Both study arms require sealed judge repeatability settings');
  }
  checkScenarioSliceMembership(plan, scenarios);
  for (const gate of plan.trajectoryGates ?? []) {
    const scenario = scenarios.get(gate.scenarioId);
    if (!scenario) throw new Error('Unknown scenario in paired trajectory gate');
    const left = plannedScenarioTrajectoryNodeIds(baseline, scenario, gate);
    const right = plannedScenarioTrajectoryNodeIds(candidate, scenario, gate);
    if (gate.span.includeDescendants && !isDeepStrictEqual(left, right)) {
      throw new Error('Paired trajectory scope differs between registered campaign plans');
    }
  }
  for (const gate of plan.metricGates ?? []) {
    const scenario = scenarios.get(gate.scenarioId);
    if (!scenario || gate.span.lastTurn > scenario.execution.max_user_turns) {
      throw new Error('Metric gate span exceeds the planned target turns');
    }
  }
  const sum = measure => measure(baseline) + measure(candidate);
  const bounds = {
    stageInvocations: sum(campaign => campaign.maxStageInvocations),
    externalInvocations: sum(campaign => campaign.maxExternalNodeCalls === undefined
      ? campaign.maxExternalTargetTurns ?? 0 : campaign.maxExternalNodeCalls + (campaign.maxExternalJudgeCalls ?? 0)),
    reservationMicrousd: sum(campaign => campaign.reservationBudgetMicrousd),
  };
  requireScenarioStudyLimit(bounds.stageInvocations, 1, plan.maximumStageInvocations);
  requireScenarioStudyLimit(bounds.externalInvocations, 0, plan.maximumExternalInvocations);
  requireScenarioStudyLimit(bounds.reservationMicrousd, 1, plan.maximumReservationMicrousd);
  return bounds;
}

export async function replayScenarioStudySources(plan, sources, expectedPins) {
  if (!fields(sources, arms) || arms.some(arm => !isScenarioArtifact(sources[arm]) ||
      !isDeepStrictEqual(sources[arm].request, plan[arm]) ||
      (expectedPins && sources[arm].fingerprint !== expectedPins[arm]))) {
    throw new Error('Study source does not match the approved arm');
  }
  const bounds = scenarioStudyBounds(plan, sources.baseline.plan, sources.candidate.plan);
  const { plan: comparisonPlan, planFingerprint } = sealScenarioStudyComparison(plan,
    sources.baseline.fingerprint, sources.candidate.fingerprint);
  const { record: comparison, ...cohort } = await replayScenarioCampaignComparison({
    plan: comparisonPlan, expectedPlanFingerprint: planFingerprint, sources,
  });
  return { bounds, comparison, ...cohort };
}

export function readScenarioStudyEmbeddingRequest(value) {
  if (!fields(value, ['plan', 'expectedPlanFingerprint', 'expectedSourceFingerprints']) ||
      !fields(value.expectedSourceFingerprints, arms) ||
      !arms.every(arm => isPin(value.expectedSourceFingerprints[arm])) ||
      value.expectedSourceFingerprints.baseline === value.expectedSourceFingerprints.candidate) {
    throw new Error('Invalid study embedding selection');
  }
  const { plan, planFingerprint } = sealScenarioStudyPlan(value.plan);
  if (!scenarioMetricEvidenceIds(plan).length || value.expectedPlanFingerprint !== planFingerprint) {
    throw new Error('Study embedding selection differs from approval');
  }
  return { plan, expectedPlanFingerprint: planFingerprint, expectedSourceFingerprints: value.expectedSourceFingerprints };
}

export async function prepareScenarioStudyEmbeddingInputs(value, sources) {
  const { plan, expectedPlanFingerprint, expectedSourceFingerprints } = readScenarioStudyEmbeddingRequest(value);
  await replayScenarioStudySources(plan, sources, expectedSourceFingerprints);
  const project = createStudyMetricProjector(plan, sources);
  const gates = plan.metricGates.filter(gate => gate.metric === scenarioEmbeddingMetric).map(gate => {
    const replies = project(gate);
    if (!replies) throw new Error('Selected metric reply span is unavailable');
    return { id: gate.id, ...Object.fromEntries(replies.map(({ arm, runId, output, turns }) =>
      [arm, { runId, turns, capture: { schema: 'open-evals-embedding-capture-v1',
        binding: gate.binding, output, reference: gate.reference } }])) };
  });
  const body = { schema: embeddingInputsSchema, planFingerprint: expectedPlanFingerprint,
    sourceFingerprints: expectedSourceFingerprints, gates };
  const projected = { ...body, fingerprint: stableHash(body, 64) };
  if (Buffer.byteLength(JSON.stringify(projected)) + 1 > SCENARIO_STUDY_EMBEDDING_INPUTS_BYTES) {
    throw new Error('Study embedding inputs exceed their byte limit');
  }
  return projected;
}

export function readScenarioStudyEmbeddingInputs(value, approval) {
  if (!fields(value, ['schema', 'planFingerprint', 'sourceFingerprints', 'gates', 'fingerprint']) ||
      value.schema !== embeddingInputsSchema || value.planFingerprint !== approval.expectedPlanFingerprint ||
      !isDeepStrictEqual(value.sourceFingerprints, approval.expectedSourceFingerprints) ||
      !Array.isArray(value.gates)) throw new Error('Invalid study embedding inputs');
  const gates = approval.plan.metricGates.filter(gate => gate.metric === scenarioEmbeddingMetric);
  if (value.gates.length !== gates.length) throw new Error('Study embedding gate coverage changed');
  for (const [index, gate] of gates.entries()) {
    const row = value.gates[index];
    if (!fields(row, ['id', ...arms]) || row.id !== gate.id) throw new Error('Invalid study embedding gate');
    for (const arm of arms) {
      if (!fields(row[arm], ['runId', 'turns', 'capture'])) throw new Error('Invalid study embedding arm');
      const { runId, turns, capture } = row[arm];
      if (!isId(runId) || !Array.isArray(turns) || turns.length !== gate.span.lastTurn - gate.span.firstTurn + 1 ||
          !fields(capture, ['schema', 'binding', 'output', 'reference']) || capture.schema !== 'open-evals-embedding-capture-v1' ||
          capture.reference !== gate.reference || !isDeepStrictEqual(capture.binding, gate.binding) ||
          typeof capture.output !== 'string' || !capture.output.trim() || !capture.output.isWellFormed() ||
          Buffer.byteLength(capture.output) > SCENARIO_METRIC_TEXT_BYTES) throw new Error('Invalid study embedding capture');
      let sequence = 0;
      for (const [offset, turn] of turns.entries()) {
        if (!fields(turn, ['turn', 'targetSequence', ...(turn?.graphFingerprint === undefined ? [] : ['graphFingerprint'])]) ||
            turn.turn !== gate.span.firstTurn + offset || !Number.isSafeInteger(turn.targetSequence) || turn.targetSequence <= sequence ||
            (turn.graphFingerprint !== undefined && !isPin(turn.graphFingerprint))) throw new Error('Invalid study embedding turn');
        sequence = turn.targetSequence;
      }
    }
  }
  const { fingerprint, ...body } = value;
  if (stableHash(body, 64) !== fingerprint) throw new Error('Study embedding inputs differ from fingerprint');
  return value;
}

export function readWorkspaceScenarioStudyCollect(value) {
  const { plan, planFingerprint } = sealScenarioStudyPlan(value?.plan);
  const semantic = scenarioMetricEvidenceIds(plan).length > 0;
  const keys = ['plan', 'expectedPlanFingerprint', ...(plan.calibration ? ['calibration'] : []),
    ...(semantic ? ['metricEvidence'] : [])];
  if (!fields(value, keys) || value.expectedPlanFingerprint !== planFingerprint) throw new Error('Invalid study collection request');
  const { calibration, metricEvidence } = value;
  checkScenarioMetricEvidence(plan, metricEvidence);
  checkScenarioStudyEvidenceSize(calibration, metricEvidence);
  if (plan.calibration && (!fields(calibration, [...new Set(plan.calibration.map(pin => pin.qualificationFingerprint))]) ||
      !Object.values(calibration).every(nonempty))) {
    throw new Error('Invalid study collection calibration');
  }
  return { plan, expectedPlanFingerprint: planFingerprint, ...(plan.calibration ? { calibration } : {}),
    ...(semantic ? { metricEvidence } : {}) };
}

export function readWorkspaceScenarioStudyResult(value, approval) {
  const { plan, expectedPlanFingerprint } = approval;
  if (!fields(value, ['schema', 'plan', 'planFingerprint', 'bounds', 'comparison', 'decision', 'fingerprint',
    ...(plan.calibration ? ['calibration'] : []), ...(plan.metricGates ? ['metricReport'] : [])]) ||
      value.schema !== SCENARIO_STUDY_RECORD_SCHEMA ||
      value.planFingerprint !== expectedPlanFingerprint || !isDeepStrictEqual(value.plan, plan) ||
      !isPin(value.fingerprint) || !['pass', 'fail'].includes(value.decision) ||
      !fields(value.bounds, ['stageInvocations', 'externalInvocations', 'reservationMicrousd'])) {
    throw new Error('Study result differs from approval');
  }
  requireScenarioStudyLimit(value.bounds.stageInvocations, 1, plan.maximumStageInvocations);
  requireScenarioStudyLimit(value.bounds.externalInvocations, 0, plan.maximumExternalInvocations);
  requireScenarioStudyLimit(value.bounds.reservationMicrousd, 1, plan.maximumReservationMicrousd);
  const { comparison } = value;
  if (!fields(comparison, ['schema', 'plan', 'planFingerprint', 'decision', 'report', 'fingerprint']) ||
      !['pass', 'fail'].includes(comparison.decision) || !isObject(comparison.report) || !isPin(comparison.fingerprint)) {
    throw new Error('Invalid study comparison');
  }
  if (plan.metricGates) checkScenarioMetricReport(plan, approval.metricEvidence, value.metricReport);
  if (plan.sliceGates) {
    const { cases, slices, reasons } = comparison.report;
    const expectedSlices = evaluateScenarioSlices(plan, cases);
    if (!isDeepStrictEqual(slices, expectedSlices) || !Array.isArray(reasons) ||
        reasons.includes('scenario_slice_gate_failed') !== slices.some(slice => slice.decision === 'fail') ||
        comparison.decision !== (reasons.length ? 'fail' : 'pass')) throw new Error('Invalid study slice report');
  }
  if (plan.requireStableJudge) {
    const { cases, judgeRepeatability, reasons } = comparison.report;
    const statuses = ['stable', 'unstable', 'unavailable'];
    if (!Array.isArray(cases) || !cases.length || !Array.isArray(judgeRepeatability) ||
        judgeRepeatability.length !== cases.length || !Array.isArray(reasons) ||
        judgeRepeatability.some((row, index) =>
          !fields(row, ['variantId', 'scenarioId', 'baseline', 'candidate']) ||
          row.variantId !== cases[index]?.variantId || row.scenarioId !== cases[index]?.scenarioId ||
          !statuses.includes(row.baseline) || !statuses.includes(row.candidate)) ||
        reasons.includes('required_judge_repeatability_not_passed') !==
          judgeRepeatability.some(row => row.baseline !== 'stable' || row.candidate !== 'stable') ||
        comparison.decision !== (reasons.length ? 'fail' : 'pass')) throw new Error('Invalid study judge repeatability report');
  }
  const passed = comparison.decision === 'pass' && (value.metricReport?.gates.every(row => row.outcome === 'pass') ?? true);
  if ((value.decision === 'pass') !== passed) throw new Error('Invalid study decision');
  const expected = sealScenarioStudyComparison(plan, comparison.plan?.baselineFingerprint, comparison.plan?.candidateFingerprint);
  const schema = expected.plan.schema.replace('-plan-', '-');
  const { fingerprint, ...body } = comparison;
  if (body.schema !== schema || body.planFingerprint !== expected.planFingerprint ||
      !isDeepStrictEqual(body.plan, expected.plan) || stableHash(body, 64) !== fingerprint ||
      (plan.calibration && !isDeepStrictEqual(value.calibration, plan.calibration.map(
        ({ scenarioId, qualificationFingerprint, stage }) => ({
          scenarioId, qualificationFingerprint, ...(stage ? { stage } : {}), decision: 'pass',
        }))))) {
    throw new Error('Study comparison differs from approval');
  }
  return { fingerprint: value.fingerprint, planFingerprint: expectedPlanFingerprint, decision: value.decision };
}

export async function projectWorkspaceScenarioStudyResult(value, approval, sources) {
  if (!isObject(value)) throw new Error('Invalid stored study result');
  const { sources: retained, fingerprint, ...body } = value;
  if (!isDeepStrictEqual(retained, sources) || stableHash({ ...body, sources }, 64) !== fingerprint) {
    throw new Error('Study result differs from its source archives');
  }
  const projected = { ...body, fingerprint };
  readWorkspaceScenarioStudyResult(projected, approval);
  if (body.comparison.plan.baselineFingerprint !== sources.baseline.fingerprint ||
      body.comparison.plan.candidateFingerprint !== sources.candidate.fingerprint) throw new Error('Study comparison pins differ');
  if (approval.plan.sliceGates || approval.plan.requireStableJudge) {
    await scenarioComparisonOperations.verify({ record: body.comparison,
      expectedPlanFingerprint: body.comparison.planFingerprint, sources });
  }
  return projected;
}
