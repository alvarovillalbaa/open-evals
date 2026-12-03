import { isScenarioCampaignId as isId } from './scenario-campaign-artifact.mjs';
import { caseKey } from './scenario-campaign-replay.mjs';
import { stableHash } from './hash.ts';
import { isScenarioReplySpan, projectVerifiedScenarioReplies, UnavailableTrajectory } from './scenario-trajectory.mjs';

export const SCENARIO_METRIC_TEXT_BYTES = 4096;
const deterministic = new Set(['rouge_l', 'rouge_n', 'bleu', 'chrf', 'levenshtein_similarity',
  'jaro_winkler_similarity', 'token_sort_ratio', 'token_set_ratio', 'text_equals', 'text_contains']);
export const scenarioEmbeddingMetric = 'embedding_cosine_from_vectors';
export const scenarioStudyArms = ['baseline', 'candidate'];
const pin = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const score = value => typeof value === 'number' && value >= 0 && value <= 100;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const fields = (value, keys) => object(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));

function embeddingBinding(binding) {
  return fields(binding, ['provider', 'model', 'dimensions', 'revision_sha256']) &&
    isId(binding.provider) && isId(binding.model) && Number.isSafeInteger(binding.dimensions) &&
    binding.dimensions >= 1 && binding.dimensions <= 4096 && pin(binding.revision_sha256);
}

function validReference({ metric, reference }) {
  if (typeof reference !== 'string' || !reference.isWellFormed() ||
      Buffer.byteLength(reference) > SCENARIO_METRIC_TEXT_BYTES) return false;
  if (metric === 'text_equals') return true;
  return (metric === 'text_contains' ? reference : reference.trim()).length > 0;
}

export function checkScenarioMetricGates({ metricGates, variants }) {
  if (!Array.isArray(metricGates) || !metricGates.length || metricGates.length > 8) throw new Error('Invalid metric gates');
  const ids = new Set();
  const variantIds = new Set(variants.map(({ id }) => id));
  for (const gate of metricGates) {
    const semantic = gate?.metric === scenarioEmbeddingMetric;
    if (!fields(gate, ['id', 'scenarioId', 'variantId', 'span', 'reference', 'metric', 'implementationVersion',
      'minimumCandidateScore', 'maximumScoreDrop', ...(semantic ? ['binding'] : [])]) ||
      !isId(gate.id) || ids.has(gate.id) || !variantIds.has(gate.variantId) ||
      typeof gate.scenarioId !== 'string' || !gate.scenarioId.trim() || !isScenarioReplySpan(gate.span) ||
      !validReference(gate) || !score(gate.minimumCandidateScore) ||
      !score(gate.maximumScoreDrop) || !Number.isSafeInteger(gate.implementationVersion) ||
      gate.implementationVersion < 1 || (semantic ? !embeddingBinding(gate.binding) : !deterministic.has(gate.metric))) {
      throw new Error('Invalid scenario metric gate');
    }
    ids.add(gate.id);
  }
}

export function scenarioMetricEvidenceIds(plan) {
  return (plan.metricGates ?? []).filter(({ metric }) => metric === scenarioEmbeddingMetric).map(({ id }) => id);
}

export function checkScenarioMetricEvidence(plan, evidence) {
  const ids = scenarioMetricEvidenceIds(plan);
  if (!ids.length ? evidence !== undefined : !fields(evidence, ids) || ids.some(id =>
    !fields(evidence[id], ['baseline', 'candidate']) ||
    !object(evidence[id].baseline) || !object(evidence[id].candidate))) {
    throw new Error('Invalid scenario metric evidence');
  }
}

export function scenarioMetricOutcome(gate, baseline, candidate) {
  if (baseline === null || candidate === null) return 'unavailable';
  if (candidate < gate.minimumCandidateScore) return 'threshold_failed';
  return baseline - candidate > gate.maximumScoreDrop ? 'score_drop_exceeded' : 'pass';
}

export function checkScenarioMetricReport(plan, evidence, report) {
  if (!fields(report, ['evidenceFingerprint', 'gates']) ||
      report.evidenceFingerprint !== (evidence === undefined ? null : stableHash(evidence, 64)) ||
      !Array.isArray(report.gates) || report.gates.length !== plan.metricGates.length) throw new Error('Invalid metric report');
  for (const [index, gate] of plan.metricGates.entries()) {
    const row = report.gates[index];
    if (!fields(row, ['id', 'baseline', 'candidate', 'outcome', 'matrixFingerprint']) || row.id !== gate.id ||
        ![row.baseline, row.candidate].every(value => value === null || score(value)) ||
        (row.matrixFingerprint === null
          ? row.baseline !== null || row.candidate !== null
          : !pin(row.matrixFingerprint)) ||
        row.outcome !== scenarioMetricOutcome(gate, row.baseline, row.candidate)) throw new Error('Invalid metric outcome');
  }
}

/** Select the same verified replies for embedding capture and for metric replay. */
export function createStudyMetricProjector(plan, archives) {
  const variants = new Map(plan.variants.map(variant => [variant.id, variant]));
  const runs = Object.fromEntries(scenarioStudyArms.map(arm => [arm, new Map(
    archives[arm].results.map(row => [caseKey(row.model, row.scenarioId), row.runId]),
  )]));
  return gate => {
    const variant = variants.get(gate.variantId);
    try {
      const rows = scenarioStudyArms.map(arm => {
        const runId = runs[arm].get(caseKey(variant[arm], gate.scenarioId));
        const { output, turns } = projectVerifiedScenarioReplies(archives[arm], runId, gate.span);
        return { arm, runId, output, turns };
      });
      return rows.every(row => row.output.isWellFormed() && Buffer.byteLength(row.output) <= SCENARIO_METRIC_TEXT_BYTES) ? rows : null;
    } catch (error) {
      if (!(error instanceof UnavailableTrajectory)) throw error;
      return null;
    }
  };
}
