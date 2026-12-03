import { isDeepStrictEqual } from 'node:util';
import { stableHash, stableStringify } from '../../../../packages/core/src/hash.ts';
import { compareSystemSuiteCost, compareSystemSuiteLatency, compareSystemSuiteTokenUsage, readSystemSuiteCostPolicy,
  readSystemSuiteLatencyLimits, readSystemSuiteTokenLimits, systemSuiteCostReasons, systemSuiteLatencyReasons,
  systemSuiteTokenUsageReasons }
  from '../../../../packages/core/src/system-suite-batch.ts';
import { pairSystemSuiteGraphs, projectSystemSuiteGraphCase, requiredSystemSuiteGraphRegression } from '../../../../packages/core/src/system-suite-graphs.mjs';
import { readSystemSuiteCalibrationPins, readSystemSuiteCalibrationSources,
  verifySystemReleaseCalibration } from '../../../../packages/core/src/system-run.ts';
import { compareHarborTasks, prepareHarborRun } from './harbor.mjs';
import { fields, SystemWorkerError, verifyLocalCalibration } from './registry.mjs';
import { buildSystemSuiteRecord, checkWorkerSources, pinSystemSuitePolicy, prepareSystemSuite, readSuitePlan, replaySuiteCase } from './suites.mjs';

const planSchema = 'open-evals-system-suite-comparison-plan-v1';
const calibratedPlanSchema = 'open-evals-system-suite-comparison-plan-v2';
const meteredPlanSchema = 'open-evals-system-suite-comparison-plan-v3';
const pricedPlanSchema = 'open-evals-system-suite-comparison-plan-v4';
const timedPlanSchema = 'open-evals-system-suite-comparison-plan-v5';
const recordSchema = 'open-evals-system-suite-comparison-v1';
const calibratedRecordSchema = 'open-evals-system-suite-comparison-v2';
const meteredRecordSchema = 'open-evals-system-suite-comparison-v3';
const pricedRecordSchema = 'open-evals-system-suite-comparison-v4';
const timedRecordSchema = 'open-evals-system-suite-comparison-v5';
const reviewSchema = 'open-evals-system-suite-review-v1';
const caseEvidenceSchema = 'open-evals-system-suite-comparison-case-v1';
const invalid = code => new SystemWorkerError(422, 'system_suite_comparison_' + code);
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);
export const SUITE_COMPARISON_OPERATIONS = ['plan', 'compare', 'verify', 'review', 'review-verify', 'case'];

function datasetCohort({ kind = 'graph', threshold, task_count, task_ids, cases }) {
  if (kind === 'harbor') return { kind, threshold, task_count, ...(task_ids ? { task_ids } : {}) };
  return { kind, threshold, cases: Object.fromEntries(cases.map(sample => [sample.case_id, sample.input_hash])) };
}

function cohort({ agents, policy, aggregation }) {
  const grouped = agents.map(({ id, binding_fingerprint, datasets, ...thresholds }) => [
    id, { ...thresholds, datasets: Object.fromEntries(datasets.map(dataset => [dataset.id, datasetCohort(dataset)])) },
  ]);
  return { policy, ...(aggregation === undefined ? {} : { aggregation }), agents: Object.fromEntries(grouped) };
}

function readComparison(value, harborEnabled) {
  const timed = value?.schema === timedPlanSchema;
  const priced = value?.schema === pricedPlanSchema || timed && Object.hasOwn(value, 'costPolicy');
  const metered = value?.schema === meteredPlanSchema || (priced || timed) && Object.hasOwn(value, 'tokenLimits');
  const calibrated = value?.schema === calibratedPlanSchema || (metered || priced || timed) && Object.hasOwn(value, 'calibration');
  if (!fields(value, ['schema', 'baseline', 'candidate', 'maximumHarborRegressionRate',
    ...(calibrated ? ['calibration'] : []), ...(metered ? ['tokenLimits'] : []), ...(priced ? ['costPolicy'] : []),
    ...(timed ? ['latencyLimits'] : [])]) ||
      !calibrated && !metered && !priced && !timed && value.schema !== planSchema ||
      typeof value.maximumHarborRegressionRate !== 'number' ||
      !(value.maximumHarborRegressionRate >= 0 && value.maximumHarborRegressionRate <= 100)) throw invalid('plan_invalid');
  const arms = ['baseline', 'candidate'].map(key => {
    const arm = value[key];
    if (!fields(arm, ['plan', 'expectedPlanFingerprint'])) throw invalid('arm_invalid');
    const sealed = readSuitePlan(arm.plan);
    if (arm.expectedPlanFingerprint !== sealed.planFingerprint) throw invalid('arm_pin_mismatch');
    checkWorkerSources(sealed.plan, harborEnabled);
    return sealed;
  });
  if (!isDeepStrictEqual(cohort(arms[0].plan), cohort(arms[1].plan))) throw invalid('cohort_mismatch');
  if (arms[0].planFingerprint === arms[1].planFingerprint ||
      isDeepStrictEqual(arms[0].sourcePins, arms[1].sourcePins)) throw invalid('arms_identical');
  const graphSystems = new Set(arms[0].plan.agents.filter(agent => agent.binding_fingerprint !== null).map(agent => agent.id));
  if (calibrated) {
    try {
      if (readSystemSuiteCalibrationPins(value.calibration).some(pin => !graphSystems.has(pin.systemId))) throw new Error();
    } catch { throw invalid('calibration_plan_invalid'); }
  }
  if (metered) {
    try {
      if (readSystemSuiteTokenLimits(value.tokenLimits).some(limit => !graphSystems.has(limit.systemId))) throw new Error();
    } catch { throw invalid('token_limits_invalid'); }
  }
  let costPolicy;
  if (priced) {
    try {
      costPolicy = readSystemSuiteCostPolicy(value.costPolicy);
      if (costPolicy.limits.some(limit => !graphSystems.has(limit.systemId))) throw new Error();
    } catch { throw invalid('cost_policy_invalid'); }
  }
  let latencyLimits;
  if (timed) {
    try {
      latencyLimits = readSystemSuiteLatencyLimits(value.latencyLimits);
      if (latencyLimits.some(limit => !graphSystems.has(limit.systemId))) throw new Error();
    } catch { throw invalid('latency_limits_invalid'); }
  }
  const plan = JSON.parse(stableStringify(value));
  return { plan, arms, costPolicy, latencyLimits, comparisonFingerprint: stableHash(plan, 64) };
}

function pairedHarborTasks(baseline, candidate) {
  const jobs = new Set(), trials = new Set();
  for (const { archive } of [...baseline.harborRuns.values(), ...candidate.harborRuns.values()]) {
    if (jobs.has(archive.jobId)) throw invalid('harbor_overlap');
    jobs.add(archive.jobId);
    for (const { trial } of archive.trials) {
      if (trials.has(trial.id)) throw invalid('harbor_overlap');
      trials.add(trial.id);
    }
  }
  const key = item => JSON.stringify([item.agent_id, item.dataset_id]);
  const after = new Map(candidate.harbor.map(item => [key(item), item.source_fingerprint]));
  return baseline.harbor.map(item => {
    const left = baseline.harborRuns.get(item.source_fingerprint);
    const right = candidate.harborRuns.get(after.get(key(item)));
    return { agent_id: item.agent_id, dataset_id: item.dataset_id,
      ...compareHarborTasks(left, right, { includeJobConfiguration: true }) };
  });
}

async function pairedCalibration(pins, supplied, baseline, candidate, arms, artifacts, verify) {
  const caseIds = new Set([...baseline.graphs.map(row => row.case_id),
    ...baseline.harbor.flatMap(dataset => dataset.tasks.map(task => task.task_id))]);
  const sourcePins = new Set(arms.flatMap(arm => [...arm.sourcePins]));
  const excluded = { caseIds, sourcePins, artifacts };
  const results = [];
  for (const pin of pins) {
    const raw = supplied?.[pin.qualificationFingerprint];
    try {
      const decision = await verifySystemReleaseCalibration(pin, baseline.bindings.get(pin.systemId),
        candidate.bindings.get(pin.systemId), raw, excluded, verify);
      results.push({ ...pin, decision });
    } catch (error) {
      if (error instanceof SystemWorkerError) throw error;
      throw invalid('calibration_invalid');
    }
  }
  return results;
}

async function reviewComparison(operation, value, options) {
  const replaying = operation === 'review-verify';
  if (!fields(value, replaying ? ['comparison', 'record', 'expectedReviewFingerprint'] :
    ['comparison', 'expectedComparisonRecordFingerprint', 'review'])) throw invalid('review_request_invalid');
  if (replaying && (!sha(value.expectedReviewFingerprint) ||
      value.record?.fingerprint !== value.expectedReviewFingerprint)) throw invalid('review_pin_mismatch');
  const expectedFingerprint = replaying ? value.record.comparisonRecordFingerprint : value.expectedComparisonRecordFingerprint;
  const review = replaying ? value.record.review : value.review;
  if (!fields(review, ['reviewerId', 'disposition', 'rationale']) ||
      typeof review.reviewerId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,127}$/.test(review.reviewerId) ||
      !['accept', 'reject', 'investigate'].includes(review.disposition) ||
      typeof review.rationale !== 'string' || !review.rationale.trim() || review.rationale.includes('\0') ||
      Buffer.byteLength(review.rationale) > 4096) throw invalid('review_invalid');
  if (!sha(expectedFingerprint) || value.comparison?.record?.fingerprint !== expectedFingerprint) {
    throw invalid('review_comparison_record_pin_mismatch');
  }
  const compared = await executeSuiteComparison('verify', value.comparison, options);
  const body = { schema: reviewSchema, comparisonPlanFingerprint: value.comparison.expectedComparisonFingerprint,
    comparisonRecordFingerprint: compared.fingerprint, machineDecision: compared.decision,
    review: { reviewerId: review.reviewerId, disposition: review.disposition, rationale: review.rationale } };
  const record = { ...body, fingerprint: stableHash(body, 64) };
  if (!replaying) return record;
  if (!isDeepStrictEqual(record, value.record)) throw invalid('review_replay_mismatch');
  return { verified: true, fingerprint: record.fingerprint,
    machineDecision: record.machineDecision, disposition: record.review.disposition };
}

function comparisonCaseArm({ plan, expectedPlanFingerprint }, sources, selection) {
  const { kind, systemId, datasetId, caseId } = selection;
  const agent = plan.agents.find(item => item.id === systemId);
  const dataset = agent?.datasets.find(item => item.id === datasetId);
  if (!dataset || (dataset.kind ?? 'graph') !== kind) throw invalid('case_not_found');

  if (kind === 'graph') {
    const sample = dataset.cases.find(item => item.case_id === caseId);
    if (!sample) throw invalid('case_not_found');
    const artifact = replaySuiteCase(sources[sample.artifact_fingerprint], agent, sample);
    return projectSystemSuiteGraphCase(artifact, expectedPlanFingerprint);
  }

  const source = sources[dataset.source_fingerprint];
  const run = prepareHarborRun(source.plan, source.sources, {
    expectedPlanFingerprint: dataset.plan_fingerprint, expectedSourceFingerprint: dataset.source_fingerprint,
  });
  const task = run.plan.tasks.find(item => item.id === caseId);
  if (!task) throw invalid('case_not_found');
  const result = run.tasks.find(item => item.task_id === caseId);
  const trialSources = new Map(run.archive.manifest.trials.map(item => [item.trial_id, item]));
  const trials = result.trials.map(({ trial_id, ...verdict }) => ({ ...trialSources.get(trial_id), ...verdict }));
  return { suitePlanFingerprint: expectedPlanFingerprint, harborPlanFingerprint: run.planFingerprint,
    sourceFingerprint: run.archive.sourceFingerprint, jobId: run.archive.jobId, agent: run.plan.agent,
    task, rewardRule: run.plan.reward, passed: trials.some(trial => trial.reward === null) ? null : result.passed, trials };
}

async function comparisonCase(value, options) {
  if (!fields(value, ['comparison', 'expectedComparisonRecordFingerprint', 'case']) ||
      !fields(value.case, ['kind', 'systemId', 'datasetId', 'caseId']) || !['graph', 'harbor'].includes(value.case.kind) ||
      ![value.case.systemId, value.case.datasetId, value.case.caseId].every(id)) throw invalid('case_request_invalid');
  const { comparison, expectedComparisonRecordFingerprint, case: selection } = value;
  if (!sha(expectedComparisonRecordFingerprint) || comparison?.record?.fingerprint !== expectedComparisonRecordFingerprint) {
    throw invalid('case_comparison_record_pin_mismatch');
  }
  await executeSuiteComparison('verify', comparison, options);
  const { plan } = comparison.record;
  const body = { schema: caseEvidenceSchema, comparisonPlanFingerprint: comparison.expectedComparisonFingerprint,
    comparisonRecordFingerprint: expectedComparisonRecordFingerprint, case: selection,
    baseline: comparisonCaseArm(plan.baseline, comparison.sources.baseline, selection),
    candidate: comparisonCaseArm(plan.candidate, comparison.sources.candidate, selection) };
  return { ...body, fingerprint: stableHash(body, 64) };
}

export async function executeSuiteComparison(operation, value, options = {}) {
  if (operation === 'review' || operation === 'review-verify') return reviewComparison(operation, value, options);
  if (operation === 'case') return comparisonCase(value, options);
  const { harborEnabled = true, registry, signal, runEngine } = options;
  const verifying = operation === 'verify';
  const hasCalibration = value && Object.hasOwn(value, 'calibration');
  if (operation !== 'plan' && !fields(value, [verifying ? 'record' : 'plan', 'expectedComparisonFingerprint', 'sources',
    ...(hasCalibration ? ['calibration'] : [])])) {
    throw invalid('request_invalid');
  }
  const { plan, arms, costPolicy, latencyLimits, comparisonFingerprint } = readComparison(
    operation === 'plan' ? value : verifying ? value.record?.plan : value.plan, harborEnabled);
  if (operation === 'plan') {
    const aggregationFingerprint = await pinSystemSuitePolicy(arms[0].plan, { signal, runEngine });
    return { comparisonFingerprint, ...(aggregationFingerprint === undefined ? {} : { aggregationFingerprint }) };
  }
  if (value.expectedComparisonFingerprint !== comparisonFingerprint) throw invalid('pin_mismatch');
  if (!fields(value.sources, ['baseline', 'candidate'])) throw invalid('sources_invalid');
  let supplied;
  try { supplied = readSystemSuiteCalibrationSources(plan.calibration, value.calibration); }
  catch { throw invalid('calibration_sources_invalid'); }
  const beforeCases = [], afterCases = [];
  const measureResources = plan.tokenLimits || costPolicy || latencyLimits;
  const baseline = prepareSystemSuite(arms[0], value.sources.baseline, { registry, harborEnabled,
    onGraphCase: measureResources || plan.calibration ? artifact => beforeCases.push(artifact) : undefined });
  const candidate = prepareSystemSuite(arms[1], value.sources.candidate, { registry, harborEnabled,
    onGraphCase: measureResources || plan.calibration ? artifact => afterCases.push(artifact) : undefined });
  let graphs;
  try { graphs = pairSystemSuiteGraphs(baseline, candidate); }
  catch { throw invalid('graph_instrument_mismatch'); }
  const harbor = pairedHarborTasks(baseline, candidate);
  const calibration = plan.calibration ? await pairedCalibration(plan.calibration, supplied, baseline, candidate, arms,
    [...beforeCases, ...afterCases], evidence => verifyLocalCalibration(evidence, signal, runEngine)) : undefined;
  const tokenUsage = plan.tokenLimits && compareSystemSuiteTokenUsage(plan.tokenLimits, beforeCases, afterCases);
  const estimatedCost = costPolicy && compareSystemSuiteCost(costPolicy, beforeCases, afterCases);
  const latency = latencyLimits && compareSystemSuiteLatency(latencyLimits, beforeCases, afterCases);
  const before = await buildSystemSuiteRecord(baseline, signal, runEngine);
  const after = await buildSystemSuiteRecord(candidate, signal, runEngine);
  const aggregationFingerprint = after.engine_suite.aggregation_fingerprint;
  if (aggregationFingerprint !== before.engine_suite.aggregation_fingerprint) throw invalid('aggregation_mismatch');
  const reasons = [];
  if (after.decision !== 'pass') reasons.push('candidate_suite_blocked');
  if (graphs.regressions.length) reasons.push(requiredSystemSuiteGraphRegression);
  if (harbor.some(dataset => dataset.missing.length)) reasons.push('unscored_harbor_tasks');
  if (harbor.some(dataset => dataset.regressionRate !== null && dataset.regressionRate > plan.maximumHarborRegressionRate)) {
    reasons.push('maximum_harbor_regression_rate_exceeded');
  }
  if (calibration?.some(result => result.decision !== 'pass')) reasons.push('required_calibration_not_passed');
  if (tokenUsage) reasons.push(...systemSuiteTokenUsageReasons(tokenUsage));
  if (estimatedCost) reasons.push(...systemSuiteCostReasons(estimatedCost));
  if (latency) reasons.push(...systemSuiteLatencyReasons(latency));
  const summary = suite => ({ fingerprint: suite.fingerprint, decision: suite.decision, gates: suite.engine_suite.gates,
    ...(aggregationFingerprint === undefined ? {} : { aggregationFingerprint }) });
  const schema = latency ? timedRecordSchema : estimatedCost ? pricedRecordSchema :
    tokenUsage ? meteredRecordSchema : calibration ? calibratedRecordSchema : recordSchema;
  const body = { schema, plan, comparisonFingerprint,
    baseline: summary(before), candidate: summary(after), ...(calibration ? { calibration } : {}),
    ...(tokenUsage ? { tokenUsage } : {}), ...(estimatedCost ? { estimatedCost } : {}), ...(latency ? { latency } : {}),
    decision: reasons.length ? 'fail' : 'pass', report: { graphs, harbor, reasons } };
  const record = { ...body, fingerprint: stableHash(body, 64) };
  if (!verifying) return record;
  if (!isDeepStrictEqual(record, value.record)) throw invalid('record_replay_mismatch');
  return { verified: true, fingerprint: record.fingerprint, decision: record.decision };
}
