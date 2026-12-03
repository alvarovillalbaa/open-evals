import { isDeepStrictEqual } from 'node:util';
import { stableHash, stableStringify } from '../../../../packages/core/src/hash.ts';
import { compareSystemSuiteCost, compareSystemSuiteLatency, formatSystemCostMicrousd, readSystemSuiteCostPolicy,
  readSystemSuiteLatencyLimits, SYSTEM_COST_RATE_UNITS } from '../../../../packages/core/src/system-suite-batch.ts';
import { fields, SystemWorkerError } from './registry.mjs';
import { executeSuiteComparison } from './suite-comparison.mjs';
import { buildSystemSuiteRecord, prepareSystemSuite, readSuitePlan } from './suites.mjs';

const planSchema = 'open-evals-system-suite-frontier-plan-v1';
const recordSchema = 'open-evals-system-suite-frontier-v1';
const invalid = code => new SystemWorkerError(422, 'system_suite_frontier_' + code);
const armId = value => /^[a-z][a-z0-9-]{0,31}$/.test(value) && value !== 'baseline';
export const SUITE_FRONTIER_OPERATIONS = ['plan', 'compare', 'verify'];

function graphArm(value) {
  if (!fields(value, ['plan', 'expectedPlanFingerprint'])) throw invalid('arm_invalid');
  const sealed = readSuitePlan(value.plan);
  if (value.expectedPlanFingerprint !== sealed.planFingerprint) throw invalid('arm_pin_mismatch');
  if (sealed.plan.agents.some(agent => agent.datasets.some(dataset => dataset.kind === 'harbor'))) {
    throw invalid('graph_suites_required');
  }
  return sealed;
}

function readFrontier(value) {
  const required = ['schema', 'baseline', 'candidates', 'costPolicy', 'latencyLimits'];
  const extra = ['tokenLimits', 'calibration'].filter(key => value && Object.hasOwn(value, key));
  if (!fields(value, [...required, ...extra]) || value.schema !== planSchema ||
      !value.candidates || typeof value.candidates !== 'object' || Array.isArray(value.candidates)) throw invalid('plan_invalid');
  const ids = Object.keys(value.candidates).sort();
  if (!ids.length || ids.length > 5 || ids.some(id => !armId(id))) throw invalid('candidates_invalid');
  const baseline = graphArm(value.baseline);
  const bindings = new Set();
  for (const { plan } of [baseline, ...ids.map(id => graphArm(value.candidates[id]))]) {
    const fingerprint = stableHash(Object.fromEntries(plan.agents.map(agent => [agent.id, agent.binding_fingerprint])), 64);
    if (bindings.has(fingerprint)) throw invalid('duplicate_bindings');
    bindings.add(fingerprint);
  }
  let costPolicy, latencyLimits;
  try {
    costPolicy = readSystemSuiteCostPolicy(value.costPolicy);
    latencyLimits = readSystemSuiteLatencyLimits(value.latencyLimits);
  } catch {
    throw invalid('resource_policy_invalid');
  }
  const systems = baseline.plan.agents.map(agent => agent.id).sort();
  const covers = (limits, scope) => limits.every(limit => limit.scope === scope) &&
    isDeepStrictEqual(limits.map(limit => limit.systemId).sort(), systems);
  if (!covers(costPolicy.limits, 'combined') || !covers(latencyLimits, 'full_case')) throw invalid('resource_coverage_required');
  const plan = JSON.parse(stableStringify(value));
  return { plan, baseline, ids, costPolicy, latencyLimits, planFingerprint: stableHash(plan, 64) };
}

function comparisonPlan({ baseline, candidates, schema: _, ...policy }, id) {
  return { schema: 'open-evals-system-suite-comparison-plan-v5', baseline,
    candidate: candidates[id], maximumHarborRegressionRate: 0, ...policy };
}

function costUnits(decimal) {
  const [whole, fraction = ''] = decimal.split('.');
  return BigInt(whole) * SYSTEM_COST_RATE_UNITS + BigInt(fraction.padEnd(6, '0'));
}

function measure(verdicts, costs, times) {
  const cost = costs.some(item => item.missingRates || item.missingUsage) ? null
    : costs.reduce((total, item) => total + costUnits(item.knownMicrousd), 0n);
  const latency = times.includes(null) ? null : Math.max(...times);
  return { passedCases: verdicts.filter(Boolean).length, caseCount: verdicts.length, costUnits: cost, worstSystemP95Micros: latency };
}

async function baselineArm(draft, sources, options) {
  const cases = [];
  const prepared = prepareSystemSuite(draft.baseline, sources, { ...options, harborEnabled: false,
    onGraphCase: artifact => cases.push(artifact) });
  const suite = await buildSystemSuiteRecord(prepared, options.signal, options.runEngine);
  const metrics = measure(prepared.graphs.map(row => row.passed),
    compareSystemSuiteCost(draft.costPolicy, cases, cases).map(row => row.baseline),
    compareSystemSuiteLatency(draft.latencyLimits, cases, cases).map(row => row.baselineP95Micros));
  const reasons = [];
  if (suite.decision !== 'pass') reasons.push('baseline_suite_blocked');
  if (metrics.costUnits === null) reasons.push('graph_cost_evidence_incomplete');
  if (metrics.worstSystemP95Micros === null) reasons.push('graph_latency_evidence_incomplete');
  return { id: 'baseline', suiteFingerprint: suite.fingerprint, comparisonRecordFingerprint: null, reasons, ...metrics };
}

function candidateArm(id, report) {
  return { id, suiteFingerprint: report.candidate.fingerprint, comparisonRecordFingerprint: report.fingerprint,
    reasons: report.report.reasons, ...measure(report.report.graphs.cases.map(row => row.candidate_passed),
      report.estimatedCost.map(row => row.candidate), report.latency.map(row => row.candidateP95Micros)) };
}

function dominates(left, right) {
  return left.passedCases >= right.passedCases && left.costUnits <= right.costUnits &&
    left.worstSystemP95Micros <= right.worstSystemP95Micros &&
    (left.passedCases > right.passedCases || left.costUnits < right.costUnits ||
      left.worstSystemP95Micros < right.worstSystemP95Micros);
}

export async function executeSuiteFrontier(action, value, options = {}) {
  const verifying = action === 'verify';
  const draft = readFrontier(action === 'plan' ? value : verifying ? value?.record?.plan : value?.plan);
  const { plan, ids, planFingerprint } = draft;
  const pairs = ids.map(id => [id, comparisonPlan(plan, id)]);
  if (action === 'plan') {
    for (const [, pair] of pairs) await executeSuiteComparison('plan', pair, { ...options, harborEnabled: false });
    return { plan, planFingerprint };
  }
  if (!fields(value, [verifying ? 'record' : 'plan', 'expectedPlanFingerprint', 'sources',
    ...(verifying ? ['expectedRecordFingerprint'] : []), ...(plan.calibration ? ['calibration'] : [])]) ||
    value.expectedPlanFingerprint !== planFingerprint || (verifying && value.expectedRecordFingerprint !== value.record.fingerprint)) {
    throw invalid('request_or_pin_invalid');
  }
  if (!fields(value.sources, ['baseline', 'candidates']) || !fields(value.sources.candidates, ids)) throw invalid('sources_invalid');
  const all = [await baselineArm(draft, value.sources.baseline, options)];
  for (const [id, pair] of pairs) {
    options.signal?.throwIfAborted();
    const comparison = await executeSuiteComparison('compare', {
      plan: pair, expectedComparisonFingerprint: stableHash(pair, 64),
      sources: { baseline: value.sources.baseline, candidate: value.sources.candidates[id] },
      ...(plan.calibration ? { calibration: value.calibration } : {}),
    }, { ...options, harborEnabled: false });
    if (comparison.baseline.fingerprint !== all[0].suiteFingerprint) throw invalid('baseline_replay_mismatch');
    if (comparison.report.reasons.includes('required_calibration_not_passed') &&
        !all[0].reasons.includes('required_calibration_not_passed')) all[0].reasons.push('required_calibration_not_passed');
    all.push(candidateArm(id, comparison));
  }
  const eligible = all.filter(arm => !arm.reasons.length);
  const frontier = [];
  const arms = all.map(({ costUnits, ...arm }, index) => {
    const qualified = !arm.reasons.length;
    const dominatedBy = qualified ? eligible.filter(other => dominates(other, all[index])).map(other => other.id) : [];
    if (qualified && !dominatedBy.length) frontier.push(arm.id);
    return { ...arm, estimatedMicrousd: costUnits === null ? null : formatSystemCostMicrousd(costUnits), qualified, dominatedBy };
  });
  const decision = frontier.some(id => id !== 'baseline') ? 'candidate_on_frontier' : 'no_candidate_on_frontier';
  const body = { schema: recordSchema, plan, planFingerprint, decision, arms, frontier };
  const record = { ...body, fingerprint: stableHash(body, 64) };
  if (!verifying) return record;
  if (!isDeepStrictEqual(record, value.record)) throw invalid('record_replay_mismatch');
  return { verified: true, fingerprint: record.fingerprint, decision };
}
