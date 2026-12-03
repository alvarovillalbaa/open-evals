import { isDeepStrictEqual } from 'node:util';
import { stableHash } from '../../../../packages/core/src/hash.ts';
import { createStudyMetricProjector, scenarioEmbeddingMetric, scenarioMetricOutcome, scenarioStudyArms as arms }
  from '../../../../packages/core/src/scenario-study-metrics.mjs';
import { parseSystemJson, runSystemEngine, SystemWorkerError } from './registry.mjs';

const pin = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function evaluator(gate) {
  return { name: gate.id, metric_id: gate.metric, threshold: gate.minimumCandidateScore,
    ...(gate.binding ? { params: { binding: gate.binding } } : {}) };
}

function implementation(gate) {
  return { name: gate.id, metric_id: gate.metric, version: gate.implementationVersion,
    implementation_id: gate.metric === scenarioEmbeddingMetric ? 'core:embedding_cosine_from_receipt' : `core:${gate.metric}` };
}

async function engineCall(command, value, { signal, runEngine = runSystemEngine }, acceptsFailure = false) {
  const { error, output } = await runEngine([command, '-'], JSON.stringify(value), {
    signal, timeout: 15_000, maxBuffer: 512 * 1024,
  });
  if (error && !(acceptsFailure && error.code === 3)) {
    throw new SystemWorkerError(error.code === 2 ? 422 : 503, 'scenario_study_metric_engine_failed');
  }
  try {
    return parseSystemJson(output);
  } catch {
    throw new SystemWorkerError(503, 'scenario_study_metric_engine_response_invalid');
  }
}

export async function checkStudyMetricImplementations(gates, options) {
  const result = await engineCall('validate-evaluators', { evaluators: gates.map(evaluator) }, options);
  if (result?.schema !== 'open-evals-engine-evaluators-v1' ||
      !isDeepStrictEqual(result.implementations, gates.map(implementation))) {
    throw new SystemWorkerError(422, 'scenario_study_metric_implementation_mismatch');
  }
}

export async function scoreStudyMetricGates(plan, archives, evidence, options) {
  const project = createStudyMetricProjector(plan, archives);
  const gates = [];
  for (const gate of plan.metricGates) {
    const receipts = evidence?.[gate.id];
    const rows = project(gate)?.map(({ arm, runId, output, turns }) => ({
      row_id: arm, input: null, output, expected: gate.reference,
      observation_provenance: { sourceFingerprint: archives[arm].fingerprint, runId, turns },
      ...(receipts ? { metadata: { embedding_receipt: receipts[arm] } } : {}),
    }));
    let baseline = null, candidate = null, matrixFingerprint = null;
    if (rows) {
      const implementationPin = implementation(gate);
      const matrix = { schema: 'open-evals-engine-plan-v2', dataset: 'scenario-study-pair', dataset_kind: 'benchmark',
        eval_set: 'scenario-study-metric', threshold: gate.minimumCandidateScore, rows, evaluators: [evaluator(gate)],
        eval_set_version: { set_id: 'scenario-study-metric', version_id: `implementation-${gate.implementationVersion}`,
          fingerprint: stableHash(gate, 64), implementations: [implementationPin] } };
      const result = await engineCall('run', matrix, options, true);
      const values = result?.results;
      if (result?.schema !== 'open-evals-engine-run-v2' || !pin(result.fingerprint) || !result.plan ||
          stableHash(result.plan, 64) !== stableHash(matrix, 64) || !Array.isArray(values) || values.length !== 2 ||
          arms.some((arm, index) => {
            const row = values[index];
            return row?.row_id !== arm || row.evaluator_name !== gate.id || row.metric_id !== gate.metric ||
              row.metric_implementation_id !== implementationPin.implementation_id ||
              row.metric_implementation_version !== gate.implementationVersion ||
              (row.value !== null && (typeof row.value !== 'number' || !(row.value >= 0 && row.value <= 100)));
          })) throw new SystemWorkerError(503, 'scenario_study_metric_engine_response_invalid');
      [baseline, candidate] = values.map(row => row.value);
      matrixFingerprint = result.fingerprint;
    }
    gates.push({ id: gate.id, baseline, candidate, outcome: scenarioMetricOutcome(gate, baseline, candidate), matrixFingerprint });
  }
  return { evidenceFingerprint: evidence === undefined ? null : stableHash(evidence, 64), gates };
}
