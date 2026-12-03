import { isDeepStrictEqual } from 'node:util';
import { stableHash, stableStringify, textHash } from '../../../../packages/core/src/hash.ts';
import { replaySystemArtifact } from '../../../../packages/core/src/system-run.ts';
import { scoredSystemCase, systemSuiteAggregationManifests, SYSTEM_SUITE_GRAPH_EVALUATOR,
  SYSTEM_SUITE_MAX_BATCH } from '../../../../packages/core/src/system-suite-batch.ts';
import { projectSystemSuiteGraph } from '../../../../packages/core/src/system-suite-graphs.mjs';
import { harborTaskMetric, prepareHarborRun } from './harbor.mjs';
import { fields, SYSTEM_RELEASE_INPUT_BYTES, SYSTEM_REQUEST_BYTES, SystemWorkerError } from './registry.mjs';
import { pinEngineSuitePolicy, runEngineSuite } from './suite-engine.mjs';

export const SYSTEM_SUITE_OPERATIONS = ['plan', 'run', 'verify'];
export const systemSuiteInputBytes = operation => operation === 'plan' ? SYSTEM_REQUEST_BYTES : SYSTEM_RELEASE_INPUT_BYTES;

export const SYSTEM_SUITE_PLAN = 'open-evals-system-suite-plan-v1';
const mixedPlanSchema = 'open-evals-system-suite-plan-v2';
export const SYSTEM_SUITE_POLICY_PLAN = 'open-evals-system-suite-plan-v3';
export const SYSTEM_SUITE_EXECUTION_PLAN = 'open-evals-system-suite-execution-plan-v1';
export const SYSTEM_SUITE_BATCH_PLAN = 'open-evals-system-suite-execution-plan-v2';
export const SYSTEM_SUITE_QUALIFIED_PLAN = 'open-evals-system-suite-execution-plan-v3';
export const SYSTEM_SUITE_POLICY_EXECUTION_PLAN = 'open-evals-system-suite-execution-plan-v4';
const recordSchema = 'open-evals-system-suite-run-v1';
const mixedRecordSchema = 'open-evals-system-suite-run-v2';
const policyRecordSchema = 'open-evals-system-suite-run-v3';
const maxDatasets = 16;
const maxCases = 128;
const graphMetric = { name: SYSTEM_SUITE_GRAPH_EVALUATOR, metric_id: 'json_path_equals', threshold: 100,
  params: { path: 'passed', expected: true } };
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const rate = value => typeof value === 'number' && value >= 0 && value <= 100;
const riskProfiles = ['critical_risk', 'high_risk', 'low_medium_risk_default'];
const riskGroups = ['critical', 'high', 'standard'];
const invalid = code => new SystemWorkerError(422, 'system_suite_' + code);

export function readSuitePlan(plan, execution = false) {
  const policyPlan = plan?.schema === (execution ? SYSTEM_SUITE_POLICY_EXECUTION_PLAN : SYSTEM_SUITE_POLICY_PLAN);
  const mixed = !execution && (policyPlan || plan?.schema === mixedPlanSchema);
  const qualified = execution && (plan?.schema === SYSTEM_SUITE_QUALIFIED_PLAN ||
    policyPlan && Object.hasOwn(plan, 'repeatability'));
  const batched = execution && (policyPlan || qualified || plan?.schema === SYSTEM_SUITE_BATCH_PLAN);
  const planKeys = ['schema', 'suite_id', 'agents', 'policy', ...(execution ? ['maximum_invocations'] : []),
    ...(batched ? ['stop_policy'] : []), ...(qualified ? ['repeatability'] : []), ...(policyPlan ? ['aggregation'] : [])];
  const agentKeys = ['id', 'binding_fingerprint', 'risk_profile', 'eval_set_threshold', 'dataset_pass_rate_threshold', 'datasets',
    ...(execution ? ['invocations_per_case'] : [])];
  const caseKeys = ['case_id', 'input_hash', ...(execution ? [] : ['artifact_fingerprint'])];
  const positive = value => Number.isSafeInteger(value) && value > 0;
  if (!fields(plan, planKeys) || !mixed && !batched && plan.schema !== (execution ? SYSTEM_SUITE_EXECUTION_PLAN : SYSTEM_SUITE_PLAN) ||
      !id(plan.suite_id) || execution && !positive(plan.maximum_invocations) ||
      !Array.isArray(plan.agents) || plan.agents.length < 1 || plan.agents.length > maxDatasets) throw invalid('plan_invalid');
  const stop = plan.stop_policy;
  const hasTokenLimit = batched && stop && Object.hasOwn(stop, 'max_tokens');
  if (batched && (!fields(stop, ['batch_size', 'stop_on_unreachable_dataset', ...(hasTokenLimit ? ['max_tokens'] : [])]) ||
      !positive(stop.batch_size) || stop.batch_size > SYSTEM_SUITE_MAX_BATCH ||
      typeof stop.stop_on_unreachable_dataset !== 'boolean' ||
      hasTokenLimit && (!Number.isSafeInteger(stop.max_tokens) || stop.max_tokens < 0))) throw invalid('stop_policy_invalid');
  const { policy } = plan;
  if (!fields(policy, ['overall_threshold', 'ci_threshold', 'criticality_thresholds']) ||
      !rate(policy.overall_threshold) || !rate(policy.ci_threshold) ||
      !policy.criticality_thresholds || typeof policy.criticality_thresholds !== 'object' ||
      Array.isArray(policy.criticality_thresholds) ||
      Object.entries(policy.criticality_thresholds).some(([key, value]) => !riskGroups.includes(key) || !rate(value))) {
    throw invalid('policy_invalid');
  }
  const agents = new Set(), sourcePins = new Set();
  let datasetCount = 0, caseCount = 0, reservedInvocations = 0;
  for (const agent of plan.agents) {
    if (!fields(agent, agentKeys) ||
        !id(agent.id) || agents.has(agent.id) ||
        !riskProfiles.includes(agent.risk_profile) || !rate(agent.eval_set_threshold) || !rate(agent.dataset_pass_rate_threshold) ||
        execution && !positive(agent.invocations_per_case) ||
        !Array.isArray(agent.datasets) || agent.datasets.length < 1 || agent.datasets.length > maxDatasets) {
      throw invalid('agent_invalid');
    }
    const harborOnly = mixed && agent.datasets.every(dataset => dataset?.kind === 'harbor');
    if (harborOnly ? agent.binding_fingerprint !== null : !digest(agent.binding_fingerprint)) throw invalid('agent_invalid');
    agents.add(agent.id);
    datasetCount += agent.datasets.length;
    if (datasetCount > maxDatasets) throw invalid('dataset_count_invalid');
    const datasets = new Set(), cases = new Set();
    for (const dataset of agent.datasets) {
      if (!id(dataset?.id) || datasets.has(dataset.id) || !rate(dataset.threshold)) throw invalid('dataset_invalid');
      datasets.add(dataset.id);
      if (mixed && dataset.kind === 'harbor') {
        if (!fields(dataset, ['kind', 'id', 'threshold', 'task_count', 'plan_fingerprint', 'source_fingerprint',
          ...(policyPlan ? ['task_ids'] : [])]) ||
            !digest(dataset.plan_fingerprint) || !digest(dataset.source_fingerprint) || sourcePins.has(dataset.source_fingerprint) ||
            !positive(dataset.task_count)) throw invalid('harbor_dataset_invalid');
        if (policyPlan && (!Array.isArray(dataset.task_ids) || dataset.task_ids.length !== dataset.task_count ||
            dataset.task_ids.some((task, index) => !id(task) || index > 0 && task <= dataset.task_ids[index - 1]))) {
          throw invalid('harbor_tasks_invalid');
        }
        for (const task of dataset.task_ids ?? []) {
          if (cases.has(task)) throw invalid('row_reused');
          cases.add(task);
        }
        sourcePins.add(dataset.source_fingerprint);
        if ((caseCount += dataset.task_count) > maxCases) throw invalid('case_count_invalid');
        continue;
      }
      if (!fields(dataset, ['id', 'threshold', 'cases', ...(mixed ? ['kind'] : [])]) || mixed && dataset.kind !== 'graph' ||
          !Array.isArray(dataset.cases) || dataset.cases.length < 1 || dataset.cases.length > maxCases) {
        throw invalid('dataset_invalid');
      }
      for (const sample of dataset.cases) {
        if (!fields(sample, caseKeys) || !id(sample.case_id) || cases.has(sample.case_id) ||
            !digest(sample.input_hash) || !execution && (!digest(sample.artifact_fingerprint) || sourcePins.has(sample.artifact_fingerprint))) {
          throw invalid('case_invalid');
        }
        cases.add(sample.case_id);
        if (!execution) sourcePins.add(sample.artifact_fingerprint);
        if (++caseCount > maxCases) throw invalid('case_count_invalid');
      }
    }
    if (execution) reservedInvocations += cases.size * agent.invocations_per_case;
  }
  if (execution && (!Number.isSafeInteger(reservedInvocations) || reservedInvocations > plan.maximum_invocations)) {
    throw invalid('invocation_budget_exceeded');
  }
  if (qualified) {
    const pins = new Set();
    if (!Array.isArray(plan.repeatability) || !plan.repeatability.length || plan.repeatability.length > maxDatasets) {
      throw invalid('repeatability_requirements_invalid');
    }
    for (const entry of plan.repeatability) {
      if (!fields(entry, ['system_id', 'plan_fingerprint', 'record_fingerprint']) || !agents.has(entry.system_id) ||
          !digest(entry.plan_fingerprint) || !digest(entry.record_fingerprint) || pins.has(entry.plan_fingerprint)) {
        throw invalid('repeatability_requirements_invalid');
      }
      pins.add(entry.plan_fingerprint);
    }
  }
  const canonical = stableStringify(plan);
  return { plan: JSON.parse(canonical), planFingerprint: textHash(canonical, 64), sourcePins, reservedInvocations };
}

function suiteRecordSchema(plan) {
  if (plan.schema === SYSTEM_SUITE_POLICY_PLAN) return policyRecordSchema;
  return plan.schema === mixedPlanSchema ? mixedRecordSchema : recordSchema;
}

export function suitePolicyManifests(plan) {
  return systemSuiteAggregationManifests(plan.agents.map(agent => ({
    id: agent.id,
    datasets: agent.datasets.map(dataset => ({
      id: dataset.id,
      kind: dataset.kind ?? 'graph',
      rowIds: dataset.kind === 'harbor' ? dataset.task_ids : dataset.cases.map(sample => sample.case_id),
    })),
  })));
}

export async function pinSystemSuitePolicy(plan, { signal, runEngine } = {}) {
  if (!Object.hasOwn(plan, 'aggregation')) return undefined;
  return pinEngineSuitePolicy(plan.aggregation, suitePolicyManifests(plan), signal, runEngine);
}

export function replaySuiteCase(raw, agent, { case_id, input_hash, artifact_fingerprint }) {
  let artifact;
  try { artifact = replaySystemArtifact(raw); }
  catch { throw invalid('artifact_invalid'); }
  if ((artifact_fingerprint !== undefined && artifact.fingerprint !== artifact_fingerprint) ||
      artifact.request.caseId !== case_id || artifact.run.inputHash !== input_hash ||
      artifact.reference.systemId !== agent.id || artifact.reference.bindingFingerprint !== agent.binding_fingerprint) {
    throw invalid('case_pin_mismatch');
  }
  return artifact;
}

export function isScoredSuiteCase(artifact) {
  return scoredSystemCase(artifact) !== undefined;
}

function projectHarbor(agent, dataset, source, seenJobs, seenRows) {
  if (!fields(source, ['plan', 'sources'])) throw invalid('harbor_source_invalid');
  const run = prepareHarborRun(source.plan, source.sources, {
    expectedPlanFingerprint: dataset.plan_fingerprint,
    expectedSourceFingerprint: dataset.source_fingerprint,
  });
  const { plan, archive, tasks } = run;
  if (plan.dataset !== dataset.id || plan.task_pass_rate !== dataset.threshold || tasks.length !== dataset.task_count) {
    throw invalid('harbor_dataset_pin_mismatch');
  }
  if (dataset.task_ids && !isDeepStrictEqual(dataset.task_ids, tasks.map(task => task.task_id).sort())) {
    throw invalid('harbor_task_manifest_mismatch');
  }
  if (seenJobs.has(archive.jobId)) throw invalid('harbor_job_reused');
  seenJobs.add(archive.jobId);
  const rows = tasks.map(task => {
    if (seenRows.has(task.task_id)) throw invalid('row_reused');
    seenRows.add(task.task_id);
    // The engine hard-fails uncovered rows while preserving measured failures.
    const measured = task.trials.every(trial => trial.reward !== null);
    return { row_id: task.task_id, input: task.task_id, output: measured ? { passed: task.passed } : {} };
  });
  return { run, rows, summary: { agent_id: agent.id, dataset_id: dataset.id, job_id: archive.jobId,
    plan_fingerprint: dataset.plan_fingerprint, source_fingerprint: dataset.source_fingerprint, tasks } };
}

function projectCases(plan, sources, registry, onGraphCase) {
  const graphs = [], harbor = [], seenJobs = new Set();
  const bindings = new Map(), harborRuns = new Map();
  const agents = plan.agents.map(({ binding_fingerprint, datasets, ...agent }) => {
    if (binding_fingerprint !== null) registry?.get(agent.id, binding_fingerprint);
    const seenRows = new Set(datasets.flatMap(dataset => dataset.cases?.map(sample => sample.case_id) ?? []));
    return { ...agent, datasets: datasets.map(dataset => {
      const matrix = { schema: 'open-evals-engine-plan-v1', dataset: dataset.id, dataset_kind: 'benchmark',
        eval_set: agent.id, threshold: dataset.threshold };
      if (dataset.kind === 'harbor') {
        const { run, rows, summary } = projectHarbor(agent, dataset, sources[dataset.source_fingerprint], seenJobs, seenRows);
        harborRuns.set(dataset.source_fingerprint, run);
        harbor.push(summary);
        return { ...matrix, evaluators: [{ ...harborTaskMetric, applies_when: ['output.passed'] }], rows };
      }
      const rows = dataset.cases.map(sample => {
        const { case_id, artifact_fingerprint } = sample;
        const artifact = replaySuiteCase(sources[artifact_fingerprint], { id: agent.id, binding_fingerprint }, sample);
        if (!isScoredSuiteCase(artifact)) throw invalid('case_incomplete');
        onGraphCase?.(artifact);
        if (!bindings.has(agent.id)) bindings.set(agent.id, { plan: artifact.plan, reference: artifact.reference });
        const graph = projectSystemSuiteGraph(artifact, dataset.id);
        graphs.push(graph);
        return { row_id: case_id, input: case_id, output: { passed: graph.passed } };
      });
      return { ...matrix, evaluators: [graphMetric], rows };
    }) };
  });
  return { graphs, harbor, bindings, harborRuns,
    enginePlan: { schema: plan.schema === SYSTEM_SUITE_POLICY_PLAN ? 'open-evals-suite-plan-v3' : 'open-evals-suite-plan-v1',
      suite_id: plan.suite_id, agents, policy: plan.policy,
      ...(plan.schema === SYSTEM_SUITE_POLICY_PLAN ? { aggregation: plan.aggregation } : {}) } };
}

export function checkWorkerSources(plan, harborEnabled) {
  if (!harborEnabled && plan.agents.some(agent => agent.datasets.some(dataset => dataset.kind === 'harbor'))) {
    throw invalid('harbor_disabled');
  }
}

export function prepareSystemSuite({ plan, planFingerprint, sourcePins }, sources, { registry, harborEnabled = true, onGraphCase } = {}) {
  checkWorkerSources(plan, harborEnabled);
  if (!fields(sources, [...sourcePins])) throw invalid('source_coverage_mismatch');
  return { plan, planFingerprint, ...projectCases(plan, sources, registry, onGraphCase) };
}

export async function buildSystemSuiteRecord({ plan, planFingerprint, enginePlan, graphs, harbor }, signal, runEngine) {
  const schema = suiteRecordSchema(plan);
  const engineSuite = await runEngineSuite(enginePlan, signal, runEngine);
  const body = { schema, plan, plan_fingerprint: planFingerprint,
    graphs, ...(schema !== recordSchema ? { harbor } : {}), engine_suite: engineSuite, decision: engineSuite.decision };
  return { ...body, fingerprint: stableHash(body, 64) };
}

export async function executeSystemSuite(operation, value, { registry, signal, runEngine, harborEnabled = true } = {}) {
  if (operation === 'plan') {
    const { plan, planFingerprint } = readSuitePlan(value);
    checkWorkerSources(plan, harborEnabled);
    const aggregationFingerprint = await pinSystemSuitePolicy(plan, { signal, runEngine });
    return { planFingerprint, ...(aggregationFingerprint === undefined ? {} : { aggregationFingerprint }) };
  }
  const verifying = operation === 'verify';
  if (!fields(value, [verifying ? 'record' : 'plan', 'expectedPlanFingerprint', 'sources'])) throw invalid('request_invalid');
  const sealed = readSuitePlan(verifying ? value.record?.plan : value.plan);
  const { plan, planFingerprint } = sealed;
  const schema = suiteRecordSchema(plan);
  if (value.expectedPlanFingerprint !== planFingerprint) throw invalid('plan_pin_mismatch');
  if (verifying && (!fields(value.record, ['schema', 'plan', 'plan_fingerprint', 'graphs', 'engine_suite', 'decision', 'fingerprint',
    ...(schema !== recordSchema ? ['harbor'] : [])]) || value.record.schema !== schema || value.record.plan_fingerprint !== planFingerprint)) {
    throw invalid('record_invalid');
  }
  const record = await buildSystemSuiteRecord(prepareSystemSuite(sealed, value.sources, { registry, harborEnabled }), signal, runEngine);
  if (!verifying) return record;
  if (!isDeepStrictEqual(record, value.record)) throw invalid('record_replay_mismatch');
  return { verified: true, fingerprint: record.fingerprint, decision: record.decision };
}
