import { isDeepStrictEqual } from 'node:util';
import { SYSTEM_WORKER_MAX_RUN_TIMEOUT_MS } from '../../../../packages/core/src/system-run.ts';
import { readSystemSuiteDatasetBound } from '../../../../packages/core/src/system-suite-batch.ts';
import { parseSystemJson, runSystemEngine, SystemWorkerError } from './registry.mjs';

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export async function runEngineSuite(plan, signal, runEngine = runSystemEngine) {
  const { error, output } = await runEngine(['suite-run', '-'], JSON.stringify(plan),
    { timeout: SYSTEM_WORKER_MAX_RUN_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, signal });
  if (error && error.code !== 3) throw new SystemWorkerError(
    error.code === 2 ? 422 : 503, 'system_suite_engine_failed');
  try {
    const result = parseSystemJson(output);
    const policy = plan.schema === 'open-evals-suite-plan-v3';
    const schema = policy ? 'open-evals-suite-run-v3' : 'open-evals-suite-run-v1';
    if (result?.schema !== schema || !digest(result.fingerprint) || !digest(result.plan_fingerprint) ||
        policy && !digest(result.aggregation_fingerprint) ||
        !['pass', 'soft_fail', 'hard_fail'].includes(result.decision) || (result.decision === 'pass') !== !error ||
        !isDeepStrictEqual(result.plan, plan)) throw new Error();
    return result;
  } catch {
    throw new SystemWorkerError(503, 'system_suite_engine_response_invalid');
  }
}

export async function pinEngineSuitePolicy(aggregation, matrices, signal, runEngine = runSystemEngine) {
  const { error, output } = await runEngine(['suite-aggregation-plan', '-'], JSON.stringify({ aggregation, matrices }),
    { timeout: 15_000, maxBuffer: 8192, signal });
  if (error) throw new SystemWorkerError(
    error.code === 2 ? 422 : 503, 'system_suite_aggregation_invalid');
  try {
    const result = parseSystemJson(output);
    if (!digest(result?.aggregation_fingerprint)) throw new Error();
    return result.aggregation_fingerprint;
  } catch {
    throw new SystemWorkerError(503, 'system_suite_engine_response_invalid');
  }
}

export async function boundEngineSuiteDatasets(request, signal, runEngine = runSystemEngine) {
  const { error, output } = await runEngine(['suite-aggregation-bound', '-'], JSON.stringify(request),
    { timeout: 15_000, maxBuffer: 8192, signal });
  if (error) throw new SystemWorkerError(
    error.code === 2 ? 422 : 503, 'system_suite_aggregation_bound_failed');
  try {
    const result = parseSystemJson(output);
    readSystemSuiteDatasetBound(result, request.checks.length);
    return result;
  } catch {
    throw new SystemWorkerError(503, 'system_suite_engine_response_invalid');
  }
}
