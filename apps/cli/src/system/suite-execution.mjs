import { isDeepStrictEqual } from 'node:util';
import { stableHash, textHash } from '../../../../packages/core/src/hash.ts';
import { countSystemJudgments, readSystemArtifactRequest, verifyPinnedSystemRepeatability } from '../../../../packages/core/src/system-run.ts';
import { maximumSystemDatasetPassRate, systemSuiteTokenBudget } from '../../../../packages/core/src/system-suite-batch.ts';
import { canExecuteSystem, executeSystemArtifact, fields, SYSTEM_ARTIFACT_BYTES, SYSTEM_RELEASE_INPUT_BYTES, SystemWorkerError } from './registry.mjs';
import { boundEngineSuiteDatasets } from './suite-engine.mjs';
import { executeSystemSuite, isScoredSuiteCase, pinSystemSuitePolicy, readSuitePlan, replaySuiteCase,
  SYSTEM_SUITE_EXECUTION_PLAN, SYSTEM_SUITE_BATCH_PLAN, SYSTEM_SUITE_PLAN, SYSTEM_SUITE_QUALIFIED_PLAN,
  SYSTEM_SUITE_POLICY_EXECUTION_PLAN, SYSTEM_SUITE_POLICY_PLAN, suitePolicyManifests } from './suites.mjs';

export const SUITE_EXECUTION_OPERATIONS = ['plan', 'run', 'cancel', 'verify'];
export const suiteExecutionInputBytes = operation => operation === 'plan' ? SYSTEM_ARTIFACT_BYTES : SYSTEM_RELEASE_INPUT_BYTES;
const draftSchemas = new Map([
  ['open-evals-system-suite-execution-draft-v1', SYSTEM_SUITE_EXECUTION_PLAN],
  ['open-evals-system-suite-execution-draft-v2', SYSTEM_SUITE_BATCH_PLAN],
  ['open-evals-system-suite-execution-draft-v3', SYSTEM_SUITE_QUALIFIED_PLAN],
  ['open-evals-system-suite-execution-draft-v4', SYSTEM_SUITE_POLICY_EXECUTION_PLAN],
]);
const recordSchemas = new Map([
  [SYSTEM_SUITE_EXECUTION_PLAN, 'open-evals-system-suite-execution-v1'],
  [SYSTEM_SUITE_BATCH_PLAN, 'open-evals-system-suite-execution-v2'],
  [SYSTEM_SUITE_QUALIFIED_PLAN, 'open-evals-system-suite-execution-v3'],
  [SYSTEM_SUITE_POLICY_EXECUTION_PLAN, 'open-evals-system-suite-execution-v4'],
]);
const reject = code => new SystemWorkerError(422, 'system_suite_execution_' + code);
const steps = (items, maximum) => Array.isArray(items) && items.length >= 1 && items.length <= maximum;
const capacity = plan => plan.nodes.length + countSystemJudgments(plan);

function bounded(value) {
  if (Buffer.byteLength(JSON.stringify(value)) + 1 > SYSTEM_ARTIFACT_BYTES) {
    throw new SystemWorkerError(413, 'system_suite_execution_evidence_too_large');
  }
  return value;
}

function requestFor(agent, caseId, input) {
  try {
    return readSystemArtifactRequest({ systemId: agent.id, bindingFingerprint: agent.binding_fingerprint, caseId, input });
  } catch {
    throw reject('case_input_invalid');
  }
}

function registeredBinding(registry, agent) {
  const binding = registry.get(agent.id, agent.binding_fingerprint);
  if (!binding.plan.checks?.some(check => check.severity === 'required')) throw reject('binding_without_required_check');
  return binding;
}

function registeredReservations(registry, plan) {
  return plan.agents.map(agent => {
    const binding = registeredBinding(registry, agent);
    if (capacity(binding.plan) !== agent.invocations_per_case) throw reject('invocation_reservation_mismatch');
    return binding;
  });
}

async function prepareExecution(draft, options) {
  const schema = draftSchemas.get(draft?.schema);
  const policyPlan = schema === SYSTEM_SUITE_POLICY_EXECUTION_PLAN;
  const keys = ['schema', 'suite_id', 'agents', 'policy', 'maximum_invocations'];
  if (schema !== SYSTEM_SUITE_EXECUTION_PLAN) keys.push('stop_policy');
  if (schema === SYSTEM_SUITE_QUALIFIED_PLAN || policyPlan && Object.hasOwn(draft, 'repeatability')) keys.push('repeatability');
  if (policyPlan) keys.push('aggregation');
  if (!schema || !fields(draft, keys) || !steps(draft.agents, 16)) throw reject('draft_invalid');
  const sources = [];
  const agents = draft.agents.map(agent => {
    if (!fields(agent, ['id', 'binding_fingerprint', 'risk_profile', 'eval_set_threshold', 'dataset_pass_rate_threshold', 'datasets']) ||
        !steps(agent.datasets, 16)) throw reject('draft_invalid');
    const cases = [];
    const datasets = agent.datasets.map(dataset => {
      if (!dataset || !steps(dataset.cases, 128)) throw reject('draft_invalid');
      return { ...dataset, cases: dataset.cases.map(sample => {
        if (!fields(sample, ['case_id', 'input'])) throw reject('draft_invalid');
        const request = requestFor(agent, sample.case_id, sample.input);
        cases.push([request.caseId, request.input]);
        return { case_id: request.caseId, input_hash: textHash(JSON.stringify(request.input), 64) };
      }) };
    });
    sources.push([agent.id, Object.fromEntries(cases)]);
    const binding = registeredBinding(options.registry, agent);
    return { ...agent, datasets, invocations_per_case: capacity(binding.plan) };
  });
  const sealed = readSuitePlan({ ...draft, schema, agents }, true);
  await pinSystemSuitePolicy(sealed.plan, options);
  return bounded({ plan: sealed.plan, expectedPlanFingerprint: sealed.planFingerprint, inputs: Object.fromEntries(sources) });
}

function readApproval(plan, pin) {
  const approved = readSuitePlan(plan, true);
  if (pin !== approved.planFingerprint) throw reject('plan_pin_mismatch');
  const size = approved.plan.stop_policy?.batch_size ?? 1;
  const batches = [];
  let caseCount = 0;
  for (const agent of approved.plan.agents) {
    for (const dataset of agent.datasets) {
      for (let start = 0; start < dataset.cases.length; start += size) {
        const samples = dataset.cases.slice(start, start + size);
        batches.push({ agent, dataset, samples, observed: start + samples.length });
        caseCount += samples.length;
      }
    }
  }
  const schema = recordSchemas.get(approved.plan.schema);
  const policyManifests = approved.plan.aggregation && approved.plan.stop_policy?.stop_on_unreachable_dataset
    ? suitePolicyManifests(approved.plan) : undefined;
  return { ...approved, batches, caseCount, schema, policyManifests };
}

function requireRepeatability(plan, evidence) {
  const requirements = plan.repeatability;
  if (!requirements) {
    if (evidence !== undefined) throw reject('repeatability_unexpected');
    return;
  }
  if (evidence === undefined) throw new SystemWorkerError(409, 'system_suite_execution_repeatability_missing');
  if (!fields(evidence, requirements.map(entry => entry.plan_fingerprint))) throw reject('repeatability_evidence_invalid');
  for (const requirement of requirements) {
    const entry = evidence[requirement.plan_fingerprint];
    if (!fields(entry, ['source', 'record'])) throw reject('repeatability_evidence_invalid');
    const agent = plan.agents.find(agent => agent.id === requirement.system_id);
    let verified;
    try {
      verified = verifyPinnedSystemRepeatability(entry.source, entry.record, requirement.plan_fingerprint, requirement.record_fingerprint);
      if (verified.reference.systemId !== agent.id || verified.reference.bindingFingerprint !== agent.binding_fingerprint ||
          agent.datasets.some(dataset => dataset.cases.some(sample =>
            sample.case_id === verified.sourceCaseId || sample.input_hash === verified.sourceInputHash))) {
        throw new Error('Repeatability source does not match the approved suite');
      }
    } catch { throw reject('repeatability_evidence_invalid'); }
    if (!verified.stable) {
      throw new SystemWorkerError(409, 'system_suite_execution_repeatability_not_stable');
    }
  }
}

function tokenBudget(plan) {
  const limit = plan.stop_policy?.max_tokens;
  return limit === undefined ? undefined : systemSuiteTokenBudget(limit);
}

function stopAfterBatch(approved, { agent, dataset, samples, observed }, artifacts, budget) {
  const scope = { system_id: agent.id, dataset_id: dataset.id };
  const unavailable = artifacts.slice(-samples.length).findIndex(artifact => !isScoredSuiteCase(artifact));
  if (unavailable >= 0) {
    return { ...scope, case_id: samples[unavailable].case_id, reason: 'required_result_unavailable' };
  }
  const reason = budget?.stopReason(approved.caseCount - artifacts.length);
  if (reason) return { ...scope, case_id: samples.at(-1).case_id, reason };
  if (!approved.plan.stop_policy?.stop_on_unreachable_dataset || approved.policyManifests ||
      artifacts.length === approved.caseCount) return null;
  const total = dataset.cases.length;
  const passed = artifacts.slice(-observed).filter(artifact => artifact.run.evaluation.passed).length;
  const maximum = maximumSystemDatasetPassRate(passed, observed, total);
  return maximum < dataset.threshold ? { ...scope, case_id: samples.at(-1).case_id, reason: 'dataset_pass_impossible',
    observed_cases: observed, passed_cases: passed, total_cases: total, max_possible_pass_rate: maximum, threshold: dataset.threshold } : null;
}

function policyCheckpoint(approved, { agent, dataset, samples, observed }, artifacts) {
  if (!approved.policyManifests || artifacts.length === approved.caseCount) return undefined;
  return {
    check: {
      system_id: agent.id, dataset_id: dataset.id, threshold: dataset.threshold,
      outcomes: artifacts.slice(-observed).map(artifact => artifact.run.evaluation.passed),
    },
    caseId: samples.at(-1).case_id,
    total: dataset.cases.length,
    position: artifacts.length,
  };
}

async function stopFromPolicy(approved, checkpoints, { signal, runEngine }) {
  if (!checkpoints.length) return null;
  const { stop } = await boundEngineSuiteDatasets({
    aggregation: approved.plan.aggregation,
    matrices: approved.policyManifests,
    checks: checkpoints.map(item => item.check),
  }, signal, runEngine);
  if (!stop) return null;
  const { check, caseId, total, position } = checkpoints[stop.check_index];
  return { position, stop: {
    system_id: check.system_id, dataset_id: check.dataset_id, case_id: caseId,
    reason: 'dataset_aggregation_impossible', observed_cases: check.outcomes.length,
    passed_cases: check.outcomes.filter(Boolean).length, total_cases: total,
    max_possible_score: stop.max_possible_score, threshold: stop.threshold, bound_reasons: stop.reasons,
  } };
}

async function collectExecution(approved, sources, options, targetStatus = 'completed') {
  const { plan, planFingerprint, batches, caseCount, reservedInvocations, schema } = approved;
  const budget = tokenBudget(plan);
  const zeroBudget = plan.stop_policy?.max_tokens === 0;
  if (!Array.isArray(sources) || sources.length < (targetStatus === 'cancelled' || zeroBudget ? 0 : 1) || sources.length > caseCount) {
    throw reject('source_count_invalid');
  }
  if (zeroBudget && sources.length) throw reject('source_after_stop');
  const artifacts = [];
  const checkpoints = [];
  let stop = zeroBudget ? { reason: 'zero_budget' } : null;
  for (const batch of batches) {
    if (artifacts.length === sources.length) break;
    const { agent, samples } = batch;
    if (artifacts.length + samples.length > sources.length) throw reject('checkpoint_not_at_batch_boundary');
    for (const sample of samples) {
      const artifact = replaySuiteCase(sources[artifacts.length], agent, sample);
      if (capacity(artifact.plan) !== agent.invocations_per_case) throw reject('invocation_reservation_mismatch');
      artifacts.push(artifact);
      budget?.record(artifact);
    }
    stop = stopAfterBatch(approved, batch, artifacts, budget);
    if (stop && artifacts.length !== sources.length) throw reject('source_after_stop');
    const checkpoint = !stop && policyCheckpoint(approved, batch, artifacts);
    if (checkpoint) checkpoints.push(checkpoint);
  }
  const policyStop = await stopFromPolicy(approved, checkpoints, options);
  if (policyStop) {
    if (policyStop.position !== artifacts.length) throw reject('source_after_stop');
    stop = policyStop.stop;
  }
  let status = stop ? 'stopped' : artifacts.length === caseCount ? 'ready' : 'pending';
  let suite = null;
  if (status === 'ready' && targetStatus === 'completed') {
    let index = 0;
    const policyPlan = plan.schema === SYSTEM_SUITE_POLICY_EXECUTION_PLAN;
    const archive = { schema: policyPlan ? SYSTEM_SUITE_POLICY_PLAN : SYSTEM_SUITE_PLAN,
      suite_id: plan.suite_id, policy: plan.policy, ...(policyPlan ? { aggregation: plan.aggregation } : {}),
      agents: plan.agents.map(({ datasets, invocations_per_case, ...agent }) => ({
        ...agent, datasets: datasets.map(dataset => ({ ...dataset,
          ...(policyPlan ? { kind: 'graph' } : {}),
          cases: dataset.cases.map(sample => ({ ...sample, artifact_fingerprint: artifacts[index++].fingerprint })) })),
      })) };
    const { planFingerprint: archivePin } = readSuitePlan(archive);
    try {
      suite = await executeSystemSuite('run', { plan: archive, expectedPlanFingerprint: archivePin,
        sources: Object.fromEntries(artifacts.map(artifact => [artifact.fingerprint, artifact])) }, options);
      status = 'completed';
    } catch (error) {
      if (!options.retainOnEngineFailure || !(error instanceof SystemWorkerError) || error.status !== 503) throw error;
    }
  }
  let body = { schema, plan, plan_fingerprint: planFingerprint,
    reserved_invocations: reservedInvocations, status, stop, sources: artifacts, suite,
    ...(budget ? { usage: budget.summary() } : {}) };
  bounded(body);
  if (targetStatus === 'cancelled') {
    if (status !== 'pending') throw new SystemWorkerError(409, 'system_suite_execution_not_cancellable');
    body = { ...body, status: 'cancelled', cancellation: { checkpoint_fingerprint: stableHash(body, 64) } };
  }
  return bounded({ ...body, fingerprint: stableHash(body, 64) });
}

async function replayExecution(record, approved, options) {
  if (record?.schema !== approved.schema || record.plan_fingerprint !== approved.planFingerprint) throw reject('record_invalid');
  const restored = await collectExecution(approved, record.sources, options, record.status);
  if (!isDeepStrictEqual(record, restored)) throw reject('record_replay_mismatch');
  return restored;
}

function readResume(resume) {
  if (!fields(resume, ['record', 'expectedFingerprint']) || typeof resume.expectedFingerprint !== 'string' ||
      resume.expectedFingerprint !== resume.record?.fingerprint) throw reject('checkpoint_pin_mismatch');
  return resume.record;
}

async function cancelExecution(value, options) {
  const keys = ['plan', 'expectedPlanFingerprint'];
  if (value && Object.hasOwn(value, 'resume')) keys.push('resume');
  if (value && Object.hasOwn(value, 'repeatability')) keys.push('repeatability');
  if (!fields(value, keys)) throw reject('request_invalid');
  const approved = readApproval(value.plan, value.expectedPlanFingerprint);
  requireRepeatability(approved.plan, value.repeatability);
  await pinSystemSuitePolicy(approved.plan, options);
  if (!Object.hasOwn(value, 'resume')) return collectExecution(approved, [], options, 'cancelled');
  const previous = readResume(value.resume);
  if (previous.status !== 'pending' && previous.status !== 'cancelled') {
    throw new SystemWorkerError(409, 'system_suite_execution_not_cancellable');
  }
  const record = await replayExecution(previous, approved, options);
  return record.status === 'cancelled' ? record : collectExecution(approved, record.sources, options, 'cancelled');
}

async function runExecution(value, options) {
  const { registry, signal, invoke, runEngine } = options;
  const keys = ['plan', 'expectedPlanFingerprint', 'inputs'];
  if (value && Object.hasOwn(value, 'resume')) keys.push('resume');
  if (value && Object.hasOwn(value, 'maxCases')) keys.push('maxCases');
  if (value && Object.hasOwn(value, 'repeatability')) keys.push('repeatability');
  if (!fields(value, keys) || Object.hasOwn(value, 'maxCases') &&
      (!Number.isInteger(value.maxCases) || value.maxCases < 1 || value.maxCases > 128)) throw reject('request_invalid');
  const approved = readApproval(value.plan, value.expectedPlanFingerprint);
  const { plan, batches } = approved;
  requireRepeatability(plan, value.repeatability);
  if (!fields(value.inputs, plan.agents.map(agent => agent.id))) throw reject('input_coverage_mismatch');
  for (const agent of plan.agents) {
    if (!fields(value.inputs[agent.id], agent.datasets.flatMap(dataset => dataset.cases.map(sample => sample.case_id)))) {
      throw reject('input_coverage_mismatch');
    }
  }
  const requests = batches.map(({ agent, samples }) => samples.map(sample => {
    const request = requestFor(agent, sample.case_id, value.inputs[agent.id][sample.case_id]);
    if (textHash(JSON.stringify(request.input), 64) !== sample.input_hash) throw reject('input_pin_mismatch');
    return request;
  }));
  const bindings = registeredReservations(registry, plan);
  await pinSystemSuitePolicy(plan, options);
  const aggregation = { signal, runEngine, retainOnEngineFailure: true };

  let sources = [];
  if (Object.hasOwn(value, 'resume')) {
    const previous = await replayExecution(readResume(value.resume), approved, { signal, runEngine });
    if (previous.status === 'ready') return collectExecution(approved, previous.sources, aggregation);
    if (previous.status !== 'pending') return previous;
    sources = previous.sources;
  }
  const budget = tokenBudget(plan);
  if (plan.stop_policy?.max_tokens === 0) return collectExecution(approved, sources, aggregation);
  for (const source of sources) budget?.record(source);
  if (bindings.some(binding => !canExecuteSystem(binding))) throw new SystemWorkerError(503, 'system_suite_execution_driver_unavailable');
  try {
    for (const binding of bindings) await binding.checkDriverFiles?.(signal);
  } catch {
    signal?.throwIfAborted();
    throw new SystemWorkerError(409, 'system_driver_files_changed');
  }

  const start = sources.length;
  const limit = start + (value.maxCases ?? 128);
  let bytes = sources.reduce((total, artifact) => total + Buffer.byteLength(JSON.stringify(artifact)), 0);
  let end = 0;
  for (const [index, batch] of batches.entries()) {
    end += batch.samples.length;
    if (end <= start) continue;
    if (end > limit) {
      if (sources.length === start) throw reject('slice_smaller_than_next_batch');
      break;
    }
    signal?.throwIfAborted();
    const completed = await Promise.all(requests[index].map(request => {
      let calls = 0;
      return executeSystemArtifact(registry, request, { signal, runtimeIdentity: options.runtimeIdentity, invoke: (driver, input) => {
        if (++calls > batch.agent.invocations_per_case) throw reject('invocation_budget_exceeded');
        return invoke ? invoke(driver, input) : driver(input);
      } });
    }));
    for (const artifact of completed) {
      bytes += Buffer.byteLength(JSON.stringify(artifact));
      if (bytes >= SYSTEM_ARTIFACT_BYTES) throw new SystemWorkerError(413, 'system_suite_execution_evidence_too_large');
      budget?.record(artifact);
    }
    sources.push(...completed);
    if (stopAfterBatch(approved, batch, sources, budget)) break;
    const checkpoint = policyCheckpoint(approved, batch, sources);
    if (checkpoint && await stopFromPolicy(approved, [checkpoint], options)) break;
  }
  return collectExecution(approved, sources, aggregation);
}

export async function executeSuiteExecution(operation, value, options = {}) {
  if (operation === 'plan') return prepareExecution(value, options);
  if (operation === 'run') return runExecution(value, options);
  if (operation === 'cancel') return cancelExecution(value, options);
  const keys = ['record', 'expectedPlanFingerprint'];
  if (value && Object.hasOwn(value, 'repeatability')) keys.push('repeatability');
  if (!fields(value, keys)) throw reject('request_invalid');
  const approved = readApproval(value.record?.plan, value.expectedPlanFingerprint);
  requireRepeatability(approved.plan, value.repeatability);
  await pinSystemSuitePolicy(approved.plan, options);
  if (options.registry) registeredReservations(options.registry, approved.plan);
  const result = await replayExecution(value.record, approved, options);
  return { verified: true, fingerprint: result.fingerprint, status: result.status, decision: result.suite?.decision ?? null };
}
