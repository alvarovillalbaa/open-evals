import { isDeepStrictEqual } from 'node:util';
import { stableHash, textHash } from '../../../../packages/core/src/hash.ts';
import { SYSTEM_SUITE_HARBOR_EVALUATOR } from '../../../../packages/core/src/system-suite-batch.ts';
import { fields, parseSystemJson, SystemWorkerError } from './registry.mjs';
import { runEngineSuite } from './suite-engine.mjs';

const planSchema = 'open-evals-harbor-plan-v1';
const lockedPlanSchema = 'open-evals-harbor-plan-v2';
const lockDraftSchema = 'open-evals-harbor-lock-draft-v1';
const catalogSchema = 'open-evals-harbor-task-catalog-v1';
const recordSchema = 'open-evals-harbor-run-v1';
const comparisonPlanSchema = 'open-evals-harbor-comparison-plan-v1';
const comparisonSchema = 'open-evals-harbor-comparison-v1';
const trialSchemaByJobSchema = new Map([[2, 1], [3, 2]]);
export const harborTaskMetric = { name: SYSTEM_SUITE_HARBOR_EVALUATOR, metric_id: 'json_path_equals', threshold: 100,
  params: { path: 'passed', expected: true } };
export const HARBOR_OPERATIONS = ['plan', 'source-pin', 'run', 'verify', 'comparison-plan', 'compare', 'comparison-verify', 'lock-plan', 'catalog-pin'];
export const harborInputBytes = operation => (['compare', 'comparison-verify'].includes(operation) ? 24 : 12) * 1024 * 1024;
export const HARBOR_SOURCE_BYTES = 8 * 1024 * 1024;
export const HARBOR_MAX_TRIALS = 128;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const taskDigest = value => typeof value === 'string' && value.startsWith('sha256:') && digest(value.slice(7));
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const number = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e12;
const timestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
const supported = value => value.schema_version === undefined || value.schema_version === 1;
const invalid = code => new SystemWorkerError(422, 'harbor_' + code);

const planFields = ['schema', 'suite_id', 'dataset', 'agent', 'reward', 'task_pass_rate', 'tasks'];

function readPlan(plan) {
  const locked = plan?.schema === lockedPlanSchema;
  if (!fields(plan, locked ? [...planFields, 'job_lock_fingerprint'] : planFields) ||
      (locked ? !digest(plan.job_lock_fingerprint) : plan.schema !== planSchema) ||
      !identifier(plan.suite_id) || !identifier(plan.dataset) || !number(plan.task_pass_rate) ||
      plan.task_pass_rate < 0 || plan.task_pass_rate > 100 ||
      !fields(plan.agent, ['name', 'version', 'model_info']) || !identifier(plan.agent.name) || !identifier(plan.agent.version) ||
      plan.agent.model_info !== null && (!fields(plan.agent.model_info, ['name', 'provider']) ||
        !identifier(plan.agent.model_info.name) || plan.agent.model_info.provider !== null && !identifier(plan.agent.model_info.provider)) ||
      !fields(plan.reward, ['key', 'minimum']) || !identifier(plan.reward.key) || !number(plan.reward.minimum) ||
      !Array.isArray(plan.tasks) || plan.tasks.length < 1 || plan.tasks.length > HARBOR_MAX_TRIALS) throw invalid('plan_invalid');

  const ids = new Set(), names = new Set();
  let count = 0;
  for (const task of plan.tasks) {
    if (!fields(task, ['id', 'task_name', locked ? 'task_digest' : 'task_checksum', 'trials']) ||
        !identifier(task.id) || !identifier(task.task_name) || (locked ? !taskDigest(task.task_digest) : !digest(task.task_checksum)) ||
        ids.has(task.id) || names.has(task.task_name) ||
        !Number.isInteger(task.trials) || task.trials < 1 || (count += task.trials) > HARBOR_MAX_TRIALS) throw invalid('task_pin_invalid');
    ids.add(task.id);
    names.add(task.task_name);
  }
  return { planFingerprint: stableHash(plan, 64), count };
}

function parseSource(raw) {
  try { return parseSystemJson(Buffer.from(raw)); }
  catch { throw invalid('source_json_invalid'); }
}

function readSources(sources) {
  const locked = object(sources) && (Object.hasOwn(sources, 'jobLock') || Object.hasOwn(sources, 'trialLocks'));
  if (!fields(sources, ['job', 'trials', ...(locked ? ['jobLock', 'trialLocks'] : [])]) || typeof sources.job !== 'string' ||
      !Array.isArray(sources.trials) || sources.trials.length < 1 || sources.trials.length > HARBOR_MAX_TRIALS ||
      sources.trials.some(raw => typeof raw !== 'string')) throw invalid('sources_invalid');
  const locks = locked ? readLockInputs(sources) : [];
  const size = [sources.job, ...sources.trials, ...locks].reduce((sum, raw) => sum + Buffer.byteLength(raw), 0);
  if (size > HARBOR_SOURCE_BYTES) throw new SystemWorkerError(413, 'harbor_sources_too_large');
  const job = parseSource(sources.job);
  if (!object(job) || !supported(job) || !uuid(job.id) || !object(job.stats)) throw invalid('job_invalid');
  const count = sources.trials.length;
  if (!timestamp(job.finished_at) || job.n_total_trials !== count || job.stats.n_completed_trials !== count ||
      job.stats.n_running_trials !== 0 || job.stats.n_pending_trials !== 0) throw invalid('job_incomplete');

  const ids = new Set(), names = new Set();
  const trials = sources.trials.map(raw => {
    const trial = parseSource(raw);
    if (!object(trial) || !supported(trial) || !uuid(trial.id) || !identifier(trial.trial_name) ||
        !identifier(trial.task_name) || !digest(trial.task_checksum) || !timestamp(trial.finished_at) ||
        ids.has(trial.id) || names.has(trial.trial_name)) throw invalid('trial_invalid');
    if ((locked || trial.config?.job_id != null) && trial.config?.job_id !== job.id ||
        locked && trial.config?.trial_name !== trial.trial_name) throw invalid('trial_job_mismatch');
    ids.add(trial.id);
    names.add(trial.trial_name);
    return { trial, sha256: textHash(raw, 64) };
  }).sort((left, right) => left.trial.id.localeCompare(right.trial.id));
  const lockedInputs = locked ? verifyLocks(sources, trials) : undefined;
  const manifest = { job_sha256: textHash(sources.job, 64), ...(locked ? { job_lock_sha256: textHash(sources.jobLock, 64) } : {}),
    trials: trials.map(({ trial, sha256 }) => ({ trial_id: trial.id, sha256,
      ...(locked ? { lock_sha256: textHash(sources.trialLocks[trial.id], 64) } : {}) })) };
  return { jobId: job.id, trials, ...lockedInputs, manifest, sourceFingerprint: stableHash(manifest, 64) };
}

function readLockInputs({ jobLock, trialLocks, trials }) {
  if (typeof jobLock !== 'string' || !object(trialLocks)) throw invalid('lock_inputs_invalid');
  const entries = Object.entries(trialLocks);
  if (entries.length !== trials.length || entries.some(([id, raw]) => !uuid(id) || typeof raw !== 'string')) {
    throw invalid('lock_inputs_invalid');
  }
  return [jobLock, ...entries.map(([, raw]) => raw)];
}

function trialLockFingerprint(lock, schemaVersion) {
  if (!object(lock) || lock.schema_version !== schemaVersion || !object(lock.task) ||
      !identifier(lock.task.name) || !taskDigest(lock.task.digest) ||
      !object(lock.agent) || !object(lock.environment) || !object(lock.verifier)) throw invalid('trial_lock_invalid');
  return stableHash(lock, 64);
}

function readJobLock(raw) {
  if (typeof raw !== 'string') throw invalid('job_lock_invalid');
  if (Buffer.byteLength(raw) > HARBOR_SOURCE_BYTES) throw new SystemWorkerError(413, 'harbor_sources_too_large');
  const job = parseSource(raw);
  const trialSchema = trialSchemaByJobSchema.get(job?.schema_version);
  if (!object(job) || trialSchema === undefined || !Array.isArray(job.trials) ||
      job.trials.length < 1 || job.trials.length > HARBOR_MAX_TRIALS) throw invalid('job_lock_invalid');
  return { job, trialSchema, trialFingerprints: job.trials.map(trial => trialLockFingerprint(trial, trialSchema)).sort() };
}

const jobLockConfiguration = ({ created_at, trials, ...configuration }) => configuration;
const isVerifierTrial = config => config.source_trial == null && !config.install_only && !config.verifier?.disable;

function approvedJobLockFingerprint({ job, trialFingerprints }, legacy = false) {
  if (!object(job.harbor) || !identifier(job.harbor.version) || !timestamp(job.created_at) ||
      !Number.isSafeInteger(job.n_concurrent_trials) || job.n_concurrent_trials < 1 || !object(job.retry) ||
      !Number.isSafeInteger(job.retry.max_retries) || job.retry.max_retries < 0) throw invalid('job_lock_metadata_invalid');
  if (job.trials.some(lock => !isVerifierTrial(lock))) {
    throw invalid('lock_plan_requires_verifier_trials');
  }
  const configuration = jobLockConfiguration(job);
  return stableHash({ ...(legacy ? configuration : canonicalJobRetry(configuration)), trials: trialFingerprints }, 64);
}

function pinCatalog(value) {
  if (!fields(value, ['schema', 'tasks']) || value.schema !== catalogSchema ||
      !Array.isArray(value.tasks) || value.tasks.length < 1 || value.tasks.length > HARBOR_MAX_TRIALS) {
    throw invalid('catalog_invalid');
  }
  const ids = new Set(), names = new Set();
  const tasks = value.tasks.map(task => {
    if (!fields(task, ['id', 'task_name', 'task_digest']) || !identifier(task.id) ||
        !identifier(task.task_name) || !taskDigest(task.task_digest) ||
        ids.has(task.id) || names.has(task.task_name)) throw invalid('catalog_task_invalid');
    ids.add(task.id);
    names.add(task.task_name);
    return { id: task.id, task_name: task.task_name, task_digest: task.task_digest };
  }).sort((left, right) => left.id < right.id ? -1 : 1);
  const catalog = { schema: catalogSchema, tasks };
  return { catalog, catalogFingerprint: stableHash(catalog, 64) };
}

function prepareLockedPlan(value) {
  const catalogued = Object.hasOwn(value ?? {}, 'catalog') || Object.hasOwn(value ?? {}, 'expectedCatalogFingerprint');
  const keys = catalogued ? ['draft', 'jobLock', 'catalog', 'expectedCatalogFingerprint'] : ['draft', 'jobLock'];
  if (!fields(value, keys) || !fields(value.draft, planFields) ||
      value.draft.schema !== lockDraftSchema || !Array.isArray(value.draft.tasks) ||
      value.draft.tasks.length < 1 || value.draft.tasks.length > HARBOR_MAX_TRIALS) throw invalid('lock_plan_draft_invalid');
  const approved = catalogued ? pinCatalog(value.catalog) : undefined;
  if (approved && approved.catalogFingerprint !== value.expectedCatalogFingerprint) throw invalid('catalog_pin_mismatch');
  const locked = readJobLock(value.jobLock);
  const jobLockFingerprint = approvedJobLockFingerprint(locked);
  const taskPins = new Map();
  for (const { task } of locked.job.trials) {
    const existing = taskPins.get(task.name);
    if (existing && existing.task_digest !== task.digest) throw invalid('lock_task_name_ambiguous');
    taskPins.set(task.name, { task_digest: task.digest, trials: (existing?.trials ?? 0) + 1 });
  }
  if (taskPins.size !== value.draft.tasks.length) throw invalid('lock_task_coverage_mismatch');
  const tasks = value.draft.tasks.map(task => {
    if (!fields(task, ['id', 'task_name']) || !taskPins.has(task.task_name)) throw invalid('lock_task_coverage_mismatch');
    return { ...task, ...taskPins.get(task.task_name) };
  });
  const plan = { ...value.draft, schema: lockedPlanSchema, tasks, job_lock_fingerprint: jobLockFingerprint };
  const { planFingerprint } = readPlan(plan);
  if (!approved) return { plan, planFingerprint };
  const catalogTasks = new Map(approved.catalog.tasks.map(task => [task.id, task]));
  if (tasks.length !== catalogTasks.size || tasks.some(({ trials, ...task }) => !isDeepStrictEqual(task, catalogTasks.get(task.id)))) {
    throw invalid('catalog_lock_task_mismatch');
  }
  return { plan, planFingerprint, catalogFingerprint: approved.catalogFingerprint };
}

function verifyLocks({ jobLock, trialLocks }, trials) {
  const resolvedJob = readJobLock(jobLock);
  if (resolvedJob.job.trials.length !== trials.length ||
      !fields(trialLocks, trials.map(({ trial }) => trial.id))) throw invalid('job_lock_invalid');
  const byTrial = new Map();
  const recorded = trials.map(({ trial }) => {
    const lock = parseSource(trialLocks[trial.id]);
    const fingerprint = trialLockFingerprint(lock, resolvedJob.trialSchema);
    const task = trial.config.task;
    if (!object(task) || ['path', 'git_url', 'source'].some(key => (task[key] ?? null) !== (lock.task[key] ?? null)) ||
        task.name != null && task.name !== lock.task.name) throw invalid('trial_lock_task_mismatch');
    byTrial.set(trial.id, lock);
    return fingerprint;
  }).sort();
  if (!isDeepStrictEqual(resolvedJob.trialFingerprints, recorded)) throw invalid('trial_lock_mismatch');
  return { trialLocks: byTrial, resolvedJob };
}

function normalizeTrial(trial, reward) {
  if (Object.hasOwn(trial, 'reward_valid') && typeof trial.reward_valid !== 'boolean') throw invalid('trial_invalid');
  if (trial.step_results != null && (!Array.isArray(trial.step_results) ||
      trial.step_results.some(step => !object(step)))) throw invalid('trial_invalid');
  if (trial.exception_info != null || trial.step_results?.some(step => step.exception_info != null)) {
    return { status: 'exception', reward: null };
  }
  const rewards = trial.verifier_result?.rewards;
  if (trial.reward_valid === false || !object(rewards) || !Object.hasOwn(rewards, reward.key) || !number(rewards[reward.key])) {
    return { status: 'reward_unavailable', reward: null };
  }
  const value = rewards[reward.key];
  return { status: value >= reward.minimum ? 'pass' : 'fail', reward: value };
}

function projectTasks(plan, { trials: entries, trialLocks }) {
  const locked = plan.schema === lockedPlanSchema;
  const pinned = new Map(plan.tasks.map(task => [task.task_name, { task, trials: [] }]));
  for (const { trial } of entries) {
    const taskLock = locked ? trialLocks.get(trial.id).task : undefined;
    const target = pinned.get(taskLock?.name ?? trial.task_name);
    if (!target || (locked ? taskLock.digest !== target.task.task_digest : trial.task_checksum !== target.task.task_checksum)) {
      throw invalid('task_pin_mismatch');
    }
    const info = trial.agent_info;
    const model = info?.model_info == null ? null : { name: info.model_info.name, provider: info.model_info.provider ?? null };
    if (!info || info.name !== plan.agent.name || info.version !== plan.agent.version ||
        !isDeepStrictEqual(model, plan.agent.model_info)) throw invalid('agent_pin_mismatch');
    target.trials.push({ trial_id: trial.id, ...normalizeTrial(trial, plan.reward) });
  }
  return [...pinned.values()].map(({ task, trials }) => {
    if (task.trials !== trials.length) throw invalid('trial_coverage_mismatch');
    return { task_id: task.id, trials, passed: trials.every(trial => trial.status === 'pass') };
  });
}

function enginePlan(plan, tasks) {
  const threshold = plan.task_pass_rate;
  const rows = tasks.map(task => ({ row_id: task.task_id, input: task.task_id, output: { passed: task.passed } }));
  const evaluators = [harborTaskMetric];
  return { schema: 'open-evals-suite-plan-v1', suite_id: plan.suite_id,
    agents: [{ id: plan.agent.name, risk_profile: 'low_medium_risk_default', eval_set_threshold: threshold,
      dataset_pass_rate_threshold: threshold, datasets: [{ schema: 'open-evals-engine-plan-v1',
        dataset: plan.dataset, dataset_kind: 'benchmark', eval_set: plan.agent.name, threshold, rows, evaluators }] }],
    policy: { overall_threshold: threshold, ci_threshold: threshold, criticality_thresholds: {} } };
}

export function prepareHarborRun(plan, sources, { expectedPlanFingerprint, expectedSourceFingerprint }) {
  const { planFingerprint, count } = readPlan(plan);
  if (planFingerprint !== expectedPlanFingerprint) throw invalid('plan_pin_mismatch');
  const archive = readSources(sources);
  if (archive.sourceFingerprint !== expectedSourceFingerprint) throw invalid('source_pin_mismatch');
  if (count !== archive.trials.length) throw invalid('trial_coverage_mismatch');
  if (plan.schema === lockedPlanSchema) {
    if (!archive.resolvedJob) throw invalid('locked_plan_requires_locks');
    if (plan.job_lock_fingerprint !== approvedJobLockFingerprint(archive.resolvedJob) &&
        plan.job_lock_fingerprint !== approvedJobLockFingerprint(archive.resolvedJob, true)) {
      throw invalid('job_lock_pin_mismatch');
    }
    if (archive.trials.some(({ trial }) => !isVerifierTrial(trial.config))) throw invalid('lock_plan_requires_verifier_trials');
  }
  return { plan, planFingerprint, archive, tasks: projectTasks(plan, archive) };
}

async function buildRun({ plan, planFingerprint, archive, tasks }, signal, runEngine) {
  const incomplete = tasks.some(task => task.trials.some(trial => trial.reward === null));
  const suite = await runEngineSuite(enginePlan(plan, tasks), signal, runEngine);
  const body = { schema: recordSchema, plan, plan_fingerprint: planFingerprint, source_fingerprint: archive.sourceFingerprint,
    source_manifest: archive.manifest, job_id: archive.jobId, tasks, engine_suite: suite,
    decision: incomplete ? 'hard_fail' : suite.decision };
  return { ...body, fingerprint: stableHash(body, 64) };
}

function comparisonPlanFingerprint(plan) {
  const arm = value => fields(value, ['expectedPlanFingerprint', 'expectedSourceFingerprint']) &&
    digest(value.expectedPlanFingerprint) && digest(value.expectedSourceFingerprint);
  if (!fields(plan, ['schema', 'baseline', 'candidate', 'maximumRegressionRate']) || plan.schema !== comparisonPlanSchema ||
      !arm(plan.baseline) || !arm(plan.candidate) || plan.baseline.expectedSourceFingerprint === plan.candidate.expectedSourceFingerprint ||
      !number(plan.maximumRegressionRate) || plan.maximumRegressionRate < 0 || plan.maximumRegressionRate > 100) {
    throw invalid('comparison_plan_invalid');
  }
  return stableHash(plan, 64);
}

function workload({ plan, archive }, includeJobConfiguration) {
  if (!archive.trialLocks) throw invalid('comparison_requires_locks');
  const locksByTask = new Map(plan.tasks.map(({ task_name }) => [task_name, []]));
  for (const { trial } of archive.trials) {
    const { agent, task, ...instrument } = archive.trialLocks.get(trial.id);
    if (instrument.source_trial != null || instrument.install_only || trial.config.source_trial != null || trial.config.install_only) {
      throw invalid('comparison_requires_agent_trials');
    }
    // The agent config is the treatment. The local task directory is a locator.
    const { path, ...taskPin } = task;
    const taskName = plan.schema === lockedPlanSchema ? task.name : trial.task_name;
    locksByTask.get(taskName).push(stableHash({ task: taskPin, ...instrument }, 64));
  }
  if (includeJobConfiguration && plan.schema !== lockedPlanSchema) approvedJobLockFingerprint(archive.resolvedJob);
  return {
    dataset: plan.dataset, reward: plan.reward, task_pass_rate: plan.task_pass_rate,
    ...(includeJobConfiguration || plan.schema === lockedPlanSchema ? { job: jobLockConfiguration(archive.resolvedJob.job) } : {}),
    tasks: Object.fromEntries(plan.tasks.map(({ id, ...task }) =>
      [id, { ...task, locks: locksByTask.get(task.task_name).sort() }])),
  };
}

function canonicalJobRetry(job) {
  if (job.schema_version !== 3) return job;
  const retry = { ...job.retry };
  for (const key of ['include_exceptions', 'exclude_exceptions']) {
    const exceptions = retry[key];
    if (Array.isArray(exceptions) && exceptions.every(identifier) &&
        new Set(exceptions).size === exceptions.length) retry[key] = [...exceptions].sort();
  }
  return { ...job, retry };
}

function canonicalRetrySets(workload) {
  return workload.job ? { ...workload, job: canonicalJobRetry(workload.job) } : workload;
}

function taskVerdict(task) {
  return task.trials.some(trial => trial.reward === null) ? null : task.passed;
}

export function compareHarborTasks(baseline, candidate, { includeJobConfiguration = false } = {}) {
  const baselineIds = new Set(baseline.archive.trials.map(({ trial }) => trial.id));
  if (baseline.archive.jobId === candidate.archive.jobId || candidate.archive.trials.some(({ trial }) => baselineIds.has(trial.id))) {
    throw invalid('comparison_overlapping_jobs');
  }
  const baselineWork = workload(baseline, includeJobConfiguration);
  const candidateWork = workload(candidate, includeJobConfiguration);
  let workloadFingerprint = stableHash(baselineWork, 64);
  if (stableHash(candidateWork, 64) !== workloadFingerprint) {
    // Harbor serializes its retry sets as lists. Retain existing exact-match
    // fingerprints and compare their members when the raw order differs.
    workloadFingerprint = stableHash(canonicalRetrySets(baselineWork), 64);
    if (stableHash(canonicalRetrySets(candidateWork), 64) !== workloadFingerprint) {
      throw invalid('comparison_workload_mismatch');
    }
  }

  const before = new Map(baseline.tasks.map(task => [task.task_id, taskVerdict(task)]));
  const after = new Map(candidate.tasks.map(task => [task.task_id, taskVerdict(task)]));
  const cases = [...before.keys()].sort().map(taskId => ({ taskId, baseline: before.get(taskId), candidate: after.get(taskId) }));
  const missing = cases.filter(task => task.baseline === null || task.candidate === null).map(task => task.taskId);
  const regressions = cases.filter(task => task.baseline === true && task.candidate === false).map(task => task.taskId);
  const improvements = cases.filter(task => task.baseline === false && task.candidate === true).map(task => task.taskId);
  const baselinePassed = cases.filter(task => task.baseline === true).length;
  const candidatePassed = cases.filter(task => task.candidate === true).length;
  const regressionRate = !missing.length && baselinePassed ? regressions.length / baselinePassed * 100 : null;
  return { workloadFingerprint, baselinePassed, candidatePassed, cases, missing, regressions, improvements, regressionRate };
}

async function buildComparison(plan, comparisonFingerprint, sources, signal, runEngine) {
  if (!fields(sources, ['baseline', 'candidate']) || !fields(sources.baseline, ['plan', 'sources']) ||
      !fields(sources.candidate, ['plan', 'sources'])) throw invalid('comparison_sources_invalid');
  const baseline = prepareHarborRun(sources.baseline.plan, sources.baseline.sources, plan.baseline);
  const candidate = prepareHarborRun(sources.candidate.plan, sources.candidate.sources, plan.candidate);
  const { workloadFingerprint, ...report } = compareHarborTasks(baseline, candidate);
  const baselineRun = await buildRun(baseline, signal, runEngine);
  const candidateRun = await buildRun(candidate, signal, runEngine);
  const reasons = [];
  if (report.missing.length) reasons.push('unscored_tasks');
  if (candidateRun.decision !== 'pass') reasons.push('candidate_gate_failed');
  if (report.regressionRate !== null && report.regressionRate > plan.maximumRegressionRate) reasons.push('maximum_regression_rate_exceeded');
  const armSummary = run => ({ jobId: run.job_id, runFingerprint: run.fingerprint, decision: run.decision });
  const body = { schema: comparisonSchema, plan, comparisonFingerprint, workloadFingerprint,
    baseline: armSummary(baselineRun), candidate: armSummary(candidateRun), decision: reasons.length ? 'fail' : 'pass',
    report: { ...report, reasons } };
  return { ...body, fingerprint: stableHash(body, 64) };
}

function reportVerification(record, supplied) {
  if (!isDeepStrictEqual(record, supplied)) throw invalid('record_replay_mismatch');
  return { verified: true, fingerprint: record.fingerprint, decision: record.decision };
}

export async function executeHarbor(operation, value, { signal, runEngine } = {}) {
  if (operation === 'plan') return { planFingerprint: readPlan(value).planFingerprint };
  if (operation === 'catalog-pin') return pinCatalog(value);
  if (operation === 'lock-plan') return prepareLockedPlan(value);
  if (operation === 'source-pin') {
    const { manifest, sourceFingerprint } = readSources(value);
    return { manifest, sourceFingerprint };
  }
  if (operation === 'comparison-plan') return { comparisonFingerprint: comparisonPlanFingerprint(value) };
  if (operation === 'compare' || operation === 'comparison-verify') {
    const verifying = operation === 'comparison-verify';
    if (!fields(value, [verifying ? 'record' : 'plan', 'expectedComparisonFingerprint', 'sources'])) {
      throw invalid('comparison_request_invalid');
    }
    const plan = verifying ? value.record?.plan : value.plan;
    const fingerprint = comparisonPlanFingerprint(plan);
    if (fingerprint !== value.expectedComparisonFingerprint) throw invalid('comparison_pin_mismatch');
    const record = await buildComparison(plan, fingerprint, value.sources, signal, runEngine);
    return verifying ? reportVerification(record, value.record) : record;
  }
  const verifying = operation === 'verify';
  if (!fields(value, [verifying ? 'record' : 'plan', 'expectedPlanFingerprint', 'sources', 'expectedSourceFingerprint'])) {
    throw invalid('request_invalid');
  }
  const record = await buildRun(prepareHarborRun(verifying ? value.record?.plan : value.plan, value.sources, value), signal, runEngine);
  return verifying ? reportVerification(record, value.record) : record;
}
