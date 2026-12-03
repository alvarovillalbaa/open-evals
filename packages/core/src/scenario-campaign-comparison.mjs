import { isDeepStrictEqual } from 'node:util';
import { stableHash } from './hash.ts';
import { caseKey } from './scenario-campaign-replay.mjs';
import { isScenarioCampaignId, replayPinnedScenarioArchive, scenarioCalibrationIdentity,
  SCENARIO_CAMPAIGN_ARTIFACT_BYTES } from './scenario-campaign-artifact.mjs';
import { scenarioCouncilHandoffType, scenarioDecisionsFallbackType, scenarioDecisionsReceiptType } from './scenario-runtime.mjs';
import { passesScenario } from './scenario-run.ts';
import { projectVerifiedScenarioTrajectory, validateScenarioTrajectoryPolicy } from './scenario-trajectory.mjs';

const planSchema = 'open-evals-scenario-campaign-comparison-plan-v1';
const trajectoryPlanSchema = 'open-evals-scenario-campaign-comparison-plan-v2';
const slicePlanSchema = 'open-evals-scenario-campaign-comparison-plan-v3';
export const SCENARIO_REPEATABILITY_COMPARISON_PLAN_SCHEMA = 'open-evals-scenario-campaign-comparison-plan-v4';
export const SCENARIO_COMPARISON_PLAN_BYTES = 128 * 1024;
export const SCENARIO_COMPARISON_REPLAY_BYTES = 2 * SCENARIO_CAMPAIGN_ARTIFACT_BYTES + 2 * 1024 * 1024;
const maximumCases = 512;
const hash = value => stableHash(value, 64);
const isSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isRate = value => typeof value === 'number' && value >= 0 && value <= 100;
const nonempty = value => typeof value === 'string' && Boolean(value.trim());

function fields(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function sealScenarioCampaignComparison(plan) {
  const keys = ['schema', 'target', 'baselineFingerprint', 'candidateFingerprint', 'variants',
    'minimumCandidatePassRate', 'maximumCaseScoreDrop'];
  const repeatability = plan?.schema === SCENARIO_REPEATABILITY_COMPARISON_PLAN_SCHEMA;
  const sliced = plan?.schema === slicePlanSchema || (repeatability && Object.hasOwn(plan, 'sliceGates'));
  const withTrajectories = plan?.schema === trajectoryPlanSchema ||
    ((sliced || repeatability) && Object.hasOwn(plan, 'trajectoryGates'));
  if (withTrajectories) keys.push('trajectoryGates');
  if (sliced) keys.push('sliceGates');
  if (repeatability) keys.push('requireStableJudge');
  if (!fields(plan, keys) || (!sliced && !withTrajectories && !repeatability && plan.schema !== planSchema) ||
    (repeatability && plan.requireStableJudge !== true) ||
    !isScenarioCampaignId(plan.target) || !isSha(plan.baselineFingerprint) || !isSha(plan.candidateFingerprint) ||
    plan.baselineFingerprint === plan.candidateFingerprint) throw new Error('Invalid campaign comparison plan');
  checkScenarioComparisonCriteria(plan);
  if (withTrajectories) checkScenarioTrajectoryGates(plan);
  if (sliced) checkScenarioSliceGates(plan);
  const approved = structuredClone(plan);
  if (Buffer.byteLength(JSON.stringify(approved)) > SCENARIO_COMPARISON_PLAN_BYTES) {
    throw new Error('Campaign comparison plan exceeds its byte limit');
  }
  return { plan: approved, planFingerprint: hash(approved) };
}

export function checkScenarioSliceGates({ variants, sliceGates }) {
  if (!Array.isArray(sliceGates) || !sliceGates.length || sliceGates.length > 32) {
    throw new Error('Provide one to thirty-two scenario slice gates');
  }
  const variantIds = new Set(variants.map(variant => variant.id));
  const ids = new Set();
  const selection = (values, accepts) => Array.isArray(values) && values.length > 0 && values.length <= maximumCases &&
    values.every(accepts) && new Set(values).size === values.length;
  for (const gate of sliceGates) {
    const perVariant = gate && Object.hasOwn(gate, 'variantIds');
    if (!fields(gate, ['id', 'scenarioIds', 'minimumCandidatePassRate', 'maximumPassRateDrop',
      ...(perVariant ? ['variantIds'] : [])]) || !isScenarioCampaignId(gate.id) || ids.has(gate.id) ||
        !selection(gate.scenarioIds, nonempty) ||
        (perVariant && !selection(gate.variantIds, id => variantIds.has(id))) ||
        !isRate(gate.minimumCandidatePassRate) || !isRate(gate.maximumPassRateDrop)) {
      throw new Error('Invalid scenario slice gate');
    }
    ids.add(gate.id);
  }
}

export function checkScenarioSliceMembership(plan, scenarios) {
  if (plan.sliceGates?.some(slice => slice.scenarioIds.some(id => !scenarios.has(id)))) {
    throw new Error('Unknown scenario in slice gate');
  }
}

export function checkScenarioTrajectoryGates({ variants, trajectoryGates }) {
  if (!Array.isArray(trajectoryGates) || !trajectoryGates.length || trajectoryGates.length > 16) {
    throw new Error('Provide one to sixteen paired trajectory gates');
  }
  const ids = new Set(), variantIds = new Set(variants.map(variant => variant.id));
  for (const gate of trajectoryGates) {
    if (!fields(gate, ['id', 'variantId', 'scenarioId', 'span', 'checks']) || !isScenarioCampaignId(gate.id) ||
        ids.has(gate.id) || !variantIds.has(gate.variantId) || !nonempty(gate.scenarioId)) {
      throw new Error('Invalid paired trajectory gate');
    }
    validateScenarioTrajectoryPolicy(gate.span, gate.checks);
    ids.add(gate.id);
  }
}

export function checkScenarioComparisonCriteria({ variants, minimumCandidatePassRate, maximumCaseScoreDrop }) {
  if (!isRate(minimumCandidatePassRate) || !isRate(maximumCaseScoreDrop) || !Array.isArray(variants) ||
    !variants.length || variants.length > maximumCases) throw new Error('Invalid campaign comparison criteria');
  for (const variant of variants) {
    if (!fields(variant, ['id', 'baseline', 'candidate']) || !isScenarioCampaignId(variant.id) ||
      !nonempty(variant.baseline) || !nonempty(variant.candidate)) {
      throw new Error('Invalid campaign comparison variant');
    }
  }
  if (['id', 'baseline', 'candidate'].some(key => new Set(variants.map(item => item[key])).size !== variants.length)) {
    throw new Error('Each campaign target must pair with exactly one variant');
  }
}

function instrument(plan) {
  return {
    replayProtocol: plan.seal.version, runtime: plan.runtime, runtimePin: plan.seal.runtimeModuleSha256 ?? null,
    stageModels: plan.stageModels ?? { planner: plan.judgeModel, navigator: plan.judgeModel },
    judge: plan.judgeModel, judgeMode: plan.judgeMode, rubricProtocol: plan.judgeProtocol ?? null,
    ...(plan.seal.decisionsJudge ? { decisionsJudge: plan.seal.decisionsJudge } : {}),
    council: plan.council ?? [], calibrate: plan.seal.calibrate, calibrationPolicy: plan.seal.calibrationPolicy ?? null,
    ...(plan.calibrationSettings ? { calibrationSettings: plan.calibrationSettings } : {}),
  };
}

function campaignCohort(plan, variants, arm) {
  const models = new Set(variants.map(item => item[arm]));
  const scenarios = new Map(plan.scenarios.map(scenario => [scenario.id, scenario]));
  if (models.size !== plan.targetModels.length || plan.targetModels.some(model => !models.has(model)) ||
    !scenarios.size || scenarios.size !== plan.scenarios.length || ![...scenarios.keys()].every(nonempty) ||
    models.size * scenarios.size > maximumCases) {
    throw new Error('Campaign comparison does not cover the planned cohort');
  }
  return scenarios;
}

export function checkScenarioComparisonPlans(baseline, candidate, variants) {
  if (!isDeepStrictEqual(instrument(baseline), instrument(candidate))) {
    throw new Error('Campaign planner, navigator or judge instrument differs between arms');
  }
  const left = campaignCohort(baseline, variants, 'baseline');
  const right = campaignCohort(candidate, variants, 'candidate');
  if (!isDeepStrictEqual(left, right)) throw new Error('Campaign scenario definitions differ');
  return { baseline: left, candidate: right };
}

function judgeReceiptKey({ provider, requestId }) {
  if (!nonempty(provider) || !nonempty(requestId)) throw new Error('Campaign judge receipt is absent or reused');
  return JSON.stringify([provider, requestId]);
}

function recordedJudgeStageReceipts(event, hasDecisions, scoredFinalIds) {
  if (hasDecisions) {
    if (event.type === scenarioDecisionsReceiptType) {
      return [{ provider: 'openai-decisions', requestId: event.receipt.requestId }];
    }
    if (event.type === scenarioDecisionsFallbackType) return [event.reply];
    if (event.type === scenarioCouncilHandoffType) return event.votes;
  }
  if (event.type === 'judge-calibration' && event.status === 'completed' && scoredFinalIds.has(event.runId)) {
    return event.calibration.trials.flatMap(trial => [trial, ...(trial.council?.votes ?? [])]);
  }
  return [];
}

function judgeRepeatability(result, calibration, scenario) {
  if (!calibration || result.status !== 'scored' || result.verdict.inputMissing ||
      calibration.trials.some(trial => trial.verdict.inputMissing)) return 'unavailable';
  const threshold = scenario.evaluation.threshold ?? 0;
  const statuses = result.verdict.criteria?.map(criterion => criterion.status);
  const aligns = calibration.trials.every(({ verdict }) =>
    passesScenario(verdict, threshold) === result.passed &&
    isDeepStrictEqual(verdict.criteria?.map(criterion => criterion.status), statuses));
  return calibration.stable && aligns ? 'stable' : 'unstable';
}

function campaignRows(archive, variants, arm, scenarios, requireStableJudge) {
  const { plan, events, results } = archive;
  if (results.length !== variants.length * scenarios.size) {
    throw new Error('Campaign comparison does not cover the planned cohort');
  }
  const finalIds = new Set(results.map(item => item.runId));
  const scoredFinalIds = new Set(results.filter(item => item.status === 'scored').map(item => item.runId));
  const hasDecisions = Boolean(plan.seal.decisionsJudge);
  const runIds = new Set(), receipts = new Set(), judges = new Map();
  const stageReceipts = new Set();
  const calibrations = new Map();
  const fallbackProviders = new Set();
  const caseIds = new Set(), sourceFingerprints = new Set([archive.fingerprint]);
  const roles = [null, ...(archive.plan.council ?? []).map(vote => vote.id)];
  for (const { runId } of results) {
    for (const member of roles) {
      const { id, source_sha256 } = scenarioCalibrationIdentity(archive.fingerprint, runId, member);
      caseIds.add(id);
      sourceFingerprints.add(source_sha256);
    }
  }
  function recordJudgment(receipt) {
    const key = judgeReceiptKey(receipt);
    if (receipts.has(key)) throw new Error('Campaign judge receipt is absent or reused');
    receipts.add(key);
  }
  for (const event of events) {
    if (event.type === 'case-started') runIds.add(event.runId);
    if (hasDecisions && event.type === scenarioDecisionsFallbackType) fallbackProviders.add(event.reply.provider);
    for (const receipt of recordedJudgeStageReceipts(event, hasDecisions, scoredFinalIds)) {
      stageReceipts.add(judgeReceiptKey(receipt));
    }
    if (requireStableJudge && plan.calibrationSettings && event.type === 'judge-calibration' &&
        event.status === 'completed' && scoredFinalIds.has(event.runId)) {
      calibrations.set(event.runId, event.calibration);
      for (const trial of event.calibration.trials) {
        recordJudgment(trial);
        for (const vote of trial.council?.votes ?? []) recordJudgment(vote);
      }
    }
    if (event.type !== 'completed' || event.stage !== 'judge' || !finalIds.has(event.runId)) continue;
    const panel = event.council?.votes ?? [];
    const judge = { provider: event.provider, model: event.model,
      panel: panel.map(({ memberId, provider, model }) => ({ memberId, provider, model })) };
    judges.set(event.runId, judge);
    for (const receipt of [event, ...panel]) recordJudgment(receipt);
  }
  const rows = new Map(results.map(result => {
    const measured = result.status === 'scored' && !result.verdict.inputMissing;
    return [caseKey(result.model, result.scenarioId), {
      runId: result.runId,
      outcome: measured ? { passed: result.passed, score: result.verdict.score } : null,
      judge: judges.get(result.runId),
      ...(requireStableJudge ? {
        repeatability: judgeRepeatability(result, calibrations.get(result.runId), scenarios.get(result.scenarioId)),
      } : {}),
    }];
  }));
  // A retained handoff or Decisions receipt can also appear in a completed judgment.
  for (const key of stageReceipts) receipts.add(key);
  return { scenarios, rows, runIds, receipts, fallbackProviders, caseIds, sourceFingerprints };
}

function pairedCases(left, right, variants) {
  if ([...left.runIds].some(id => right.runIds.has(id)) || [...left.receipts].some(id => right.receipts.has(id))) {
    throw new Error('Campaign comparison reuses execution or judge receipts across arms');
  }
  if (new Set([...left.fallbackProviders, ...right.fallbackProviders]).size > 1) {
    throw new Error('Campaign Decisions fallback provider differs across observed judgments');
  }
  const scenarioIds = [...left.scenarios.keys()].sort();
  return variants.flatMap(variant => scenarioIds.map(scenarioId => {
    const before = left.rows.get(caseKey(variant.baseline, scenarioId));
    const after = right.rows.get(caseKey(variant.candidate, scenarioId));
    if (!before || !after) throw new Error('Campaign comparison is missing a paired case');
    if (before.outcome && after.outcome && (!before.judge || !isDeepStrictEqual(before.judge, after.judge))) {
      throw new Error('Campaign judge provider or panel differs between arms');
    }
    return { variantId: variant.id, scenarioId, baseline: before.outcome, candidate: after.outcome };
  }));
}

function pairedTrajectories(plan, archives, cohorts) {
  const variants = new Map(plan.variants.map(variant => [variant.id, variant]));
  return plan.trajectoryGates.map(gate => {
    const { id, variantId, scenarioId } = gate;
    if (!cohorts.baseline.scenarios.has(scenarioId)) throw new Error('Unknown scenario in paired trajectory gate');
    const variant = variants.get(variantId);
    const entries = ['baseline', 'candidate'].map(arm => {
      const row = cohorts[arm].rows.get(caseKey(variant[arm], scenarioId));
      return [arm, projectVerifiedScenarioTrajectory(archives[arm], row.runId, gate)];
    });
    return { id, variantId, scenarioId, ...Object.fromEntries(entries) };
  });
}

function missingTrajectoryEvidence(arm) {
  return arm.status === 'unavailable' || arm.report.checks.some(check =>
    check.severity === 'required' && check.status === 'unavailable');
}

function armPassRate(cases, arm) {
  return cases.some(item => item[arm] === null) ? null : cases.filter(item => item[arm].passed).length / cases.length * 100;
}

export function evaluateScenarioSlices(plan, cases) {
  if (!Array.isArray(cases) || !cases.length || cases.length > maximumCases || cases.some(row =>
    !fields(row, ['variantId', 'scenarioId', 'baseline', 'candidate']) ||
    !isScenarioCampaignId(row.variantId) || !nonempty(row.scenarioId) ||
    [row.baseline, row.candidate].some(outcome => outcome !== null &&
      (!fields(outcome, ['passed', 'score']) || typeof outcome.passed !== 'boolean' || !isRate(outcome.score))))) {
    throw new Error('Invalid paired scenario cases');
  }
  return plan.sliceGates.map(gate => {
    const scenarios = new Set(gate.scenarioIds);
    const variants = new Set(gate.variantIds ?? plan.variants.map(variant => variant.id));
    const selected = cases.filter(({ variantId, scenarioId }) => variants.has(variantId) && scenarios.has(scenarioId));
    if (selected.length !== variants.size * scenarios.size ||
        new Set(selected.map(item => caseKey(item.variantId, item.scenarioId))).size !== selected.length) {
      throw new Error('Scenario slice is missing paired cases');
    }
    const baselinePassRate = armPassRate(selected, 'baseline'), candidatePassRate = armPassRate(selected, 'candidate');
    const passRateDrop = baselinePassRate === null || candidatePassRate === null ? null : baselinePassRate - candidatePassRate;
    const reasons = [];
    if (passRateDrop === null) reasons.push('unscored_cases');
    if (candidatePassRate !== null && candidatePassRate < gate.minimumCandidatePassRate) reasons.push('candidate_pass_rate_below_minimum');
    if (passRateDrop !== null && passRateDrop > gate.maximumPassRateDrop) reasons.push('pass_rate_drop_exceeded');
    return { id: gate.id, caseCount: selected.length, baselinePassRate, candidatePassRate, passRateDrop,
      decision: reasons.length ? 'fail' : 'pass', reasons };
  }).sort((left, right) => (left.candidatePassRate ?? -1) - (right.candidatePassRate ?? -1) || (left.id < right.id ? -1 : 1));
}

async function buildComparison(plan, planFingerprint, sources) {
  if (!fields(sources, ['baseline', 'candidate'])) throw new Error('Provide both original campaign archives');
  const baseline = await replayPinnedScenarioArchive(sources.baseline, plan.baselineFingerprint);
  const candidate = await replayPinnedScenarioArchive(sources.candidate, plan.candidateFingerprint);
  const cohorts = checkScenarioComparisonPlans(baseline.plan, candidate.plan, plan.variants);
  checkScenarioSliceMembership(plan, cohorts.baseline);
  const left = campaignRows(baseline, plan.variants, 'baseline', cohorts.baseline, plan.requireStableJudge);
  const right = campaignRows(candidate, plan.variants, 'candidate', cohorts.candidate, plan.requireStableJudge);
  const cases = pairedCases(left, right, plan.variants);
  const baselinePassRate = armPassRate(cases, 'baseline'), candidatePassRate = armPassRate(cases, 'candidate');
  const reasons = [];
  if (baselinePassRate === null || candidatePassRate === null) reasons.push('unscored_scenario_cases');
  if (candidatePassRate !== null && candidatePassRate < plan.minimumCandidatePassRate) reasons.push('absolute_threshold_failed');
  if (cases.some(item => item.baseline?.passed && item.candidate?.passed === false)) reasons.push('required_case_regression');
  if (cases.some(({ baseline, candidate }) => baseline && candidate && baseline.score - candidate.score > plan.maximumCaseScoreDrop)) {
    reasons.push('maximum_case_score_drop_exceeded');
  }
  const report = { baselinePassRate, candidatePassRate, cases, reasons };
  if (plan.trajectoryGates) {
    report.trajectories = pairedTrajectories(plan, { baseline, candidate }, { baseline: left, candidate: right });
    if (report.trajectories.some(item => missingTrajectoryEvidence(item.baseline) || missingTrajectoryEvidence(item.candidate))) {
      reasons.push('unavailable_trajectory_evidence');
    }
    if (report.trajectories.some(({ baseline, candidate }, index) =>
      plan.trajectoryGates[index].span.includeDescendants && baseline.report && candidate.report &&
      !isDeepStrictEqual([...baseline.report.nodeIds].sort(), [...candidate.report.nodeIds].sort()))) {
      reasons.push('trajectory_scope_changed');
    }
    if (report.trajectories.some(({ candidate }) => candidate.report?.checks.some(check =>
      check.severity === 'required' && check.status === 'failed'))) reasons.push('required_trajectory_check_failed');
  }
  if (plan.sliceGates) {
    report.slices = evaluateScenarioSlices(plan, cases);
    if (report.slices.some(slice => slice.decision === 'fail')) reasons.push('scenario_slice_gate_failed');
  }
  if (plan.requireStableJudge) {
    const variants = new Map(plan.variants.map(variant => [variant.id, variant]));
    report.judgeRepeatability = cases.map(({ variantId, scenarioId }) => {
      const variant = variants.get(variantId);
      return { variantId, scenarioId,
        baseline: left.rows.get(caseKey(variant.baseline, scenarioId)).repeatability,
        candidate: right.rows.get(caseKey(variant.candidate, scenarioId)).repeatability };
    });
    if (report.judgeRepeatability.some(row => row.baseline !== 'stable' || row.candidate !== 'stable')) {
      reasons.push('required_judge_repeatability_not_passed');
    }
  }
  const body = { schema: plan.schema.replace('-plan-', '-'),
    plan, planFingerprint, decision: reasons.length ? 'fail' : 'pass', report };
  const record = { ...body, fingerprint: hash(body) };
  return { record,
    caseIds: [...new Set([...left.caseIds, ...right.caseIds])].sort(),
    sourceFingerprints: [...new Set([...left.sourceFingerprints, ...right.sourceFingerprints])].sort() };
}

export async function replayScenarioCampaignComparison(value) {
  if (!fields(value, ['plan', 'expectedPlanFingerprint', 'sources'])) throw new Error('Invalid campaign comparison request');
  const { plan, planFingerprint } = sealScenarioCampaignComparison(value.plan);
  if (planFingerprint !== value.expectedPlanFingerprint) throw new Error('Campaign comparison plan pin mismatch');
  return buildComparison(plan, planFingerprint, value.sources);
}

async function verifyScenarioCampaignComparison(value) {
  if (!fields(value, ['record', 'expectedPlanFingerprint', 'sources'])) {
    throw new Error('Invalid campaign comparison request');
  }
  const { record, ...cohort } = await replayScenarioCampaignComparison({ plan: value.record?.plan,
    expectedPlanFingerprint: value.expectedPlanFingerprint, sources: value.sources });
  if (!isDeepStrictEqual(record, value.record)) throw new Error('Campaign comparison differs from replay');
  const { planFingerprint, fingerprint, decision } = record;
  return { verified: true, planFingerprint, fingerprint, decision, ...cohort };
}

export const scenarioComparisonOperations = {
  plan: sealScenarioCampaignComparison,
  compare: async value => (await replayScenarioCampaignComparison(value)).record,
  verify: verifyScenarioCampaignComparison,
};
