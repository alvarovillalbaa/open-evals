import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assignExperimentArm } from './experiment.ts';
import { stableHash } from './hash.ts';
import { replayImprovementArtifact } from './improvement-evidence.mjs';
import { replayPinnedImprovementStudy, replayQualifiedImprovementStudy } from './improvement-study.mjs';
import { readSystemCostRates, SYSTEM_COST_RATE_UNITS } from './system-suite-batch.ts';

const planSchema = 'open-evals-prompt-ab-plan-v1';
const studyPlanSchema = 'open-evals-prompt-ab-plan-v2';
const systemPlanSchema = 'open-evals-prompt-ab-plan-v3';
const graphPlanSchema = 'open-evals-prompt-ab-plan-v4';
const structuralPlanSchema = 'open-evals-prompt-ab-plan-v5';
const cohortSchema = 'open-evals-prompt-ab-cohort-v1';
const reportSchema = 'open-evals-prompt-ab-report-v1';
const multiArmPlanSchema = 'open-evals-prompt-multi-arm-plan-v1';
const multiArmStudyPlanSchema = 'open-evals-prompt-multi-arm-study-plan-v1';
const multiArmCohortSchema = 'open-evals-prompt-multi-arm-cohort-v1';
const multiArmReportSchema = 'open-evals-prompt-multi-arm-report-v1';
const maxArms = 8;
const sha = /^[a-f0-9]{64}$/;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
export const PROMPT_EXPERIMENT_MAX_EXPOSURES = 4096;
export const PROMPT_EXPERIMENT_PREPARE_REQUEST_BYTES = 8192;
export const PROMPT_EXPERIMENT_SOURCE_REQUEST_BYTES = 12 * 1024 * 1024 + 256 * 1024;
const bps = 10_000;
const hashText = value => createHash('sha256').update(value).digest('hex');

function fields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new Error('Unexpected experiment artifact fields');
  }
  return value;
}

function pin(value) {
  if (typeof value !== 'string' || !sha.test(value)) throw new Error('Invalid experiment fingerprint');
  return value;
}

function id(value) {
  if (typeof value !== 'string' || !identifier.test(value)) throw new Error('Invalid experiment identity');
  return value;
}

function integer(value, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error('Invalid experiment limits');
  return value;
}

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw new Error('Invalid experiment UTC time');
  return value;
}

function readDesign(raw, readPolicy, multiArm = false) {
  const graph = !multiArm && raw && Object.hasOwn(raw, 'outcomeEvidence');
  const checkRatio = raw && Object.hasOwn(raw, 'sampleRatioAlphaBps');
  const value = fields(raw, ['id', 'startsAt', 'assignmentEndsAt', 'outcomeEndsAt', 'evaluatorFingerprint',
    'minUnitsPerArm', 'minQualityDeltaBps', 'alphaBps', 'maxCostIncreaseBps', 'maxLatencyIncreaseBps',
    ...(multiArm ? [] : ['candidateWeightBps']),
    ...(checkRatio ? ['sampleRatioAlphaBps'] : []),
    ...(graph ? ['outcomeEvidence'] : [])]);
  const startsAt = timestamp(value.startsAt);
  const assignmentEndsAt = timestamp(value.assignmentEndsAt);
  const outcomeEndsAt = timestamp(value.outcomeEndsAt);
  if (startsAt >= assignmentEndsAt || assignmentEndsAt > outcomeEndsAt) throw new Error('Invalid experiment windows');
  return { id: id(value.id), startsAt, assignmentEndsAt, outcomeEndsAt,
    ...(multiArm ? {} : { candidateWeightBps: integer(value.candidateWeightBps, 1, bps - 1) }),
    evaluatorFingerprint: pin(value.evaluatorFingerprint),
    minUnitsPerArm: integer(value.minUnitsPerArm, 2, PROMPT_EXPERIMENT_MAX_EXPOSURES / 2), minQualityDeltaBps: integer(value.minQualityDeltaBps, 0, bps),
    alphaBps: integer(value.alphaBps, 1, 1000), maxCostIncreaseBps: integer(value.maxCostIncreaseBps, 0, bps),
    maxLatencyIncreaseBps: integer(value.maxLatencyIncreaseBps, 0, bps),
    ...(checkRatio ? { sampleRatioAlphaBps: integer(value.sampleRatioAlphaBps, 1, 1000) } : {}),
    ...(graph ? { outcomeEvidence: readPolicy(value.outcomeEvidence) } : {}) };
}

export function readPromptExperimentDesign(raw) {
  return readDesign(raw, readOutcomeEvidence);
}

function readOutcomeEvidence(raw) {
  const { kind, promptNodeId, criticalCheckIds } = fields(raw, ['kind', 'promptNodeId', 'criticalCheckIds']);
  if (kind !== 'system' || !Array.isArray(criticalCheckIds) || criticalCheckIds.length > 128 ||
      new Set(criticalCheckIds).size !== criticalCheckIds.length) throw new Error('Invalid graph outcome policy');
  return { kind, promptNodeId: id(promptNodeId), criticalCheckIds: criticalCheckIds.map(id).sort() };
}

export function readGraphResourceAccounting(raw) {
  const { schema, rates } = fields(raw, ['schema', 'rates']);
  if (schema !== 'open-evals-system-ab-resource-accounting-v1') throw new Error('Invalid graph resource accounting policy');
  return { schema, rates: readSystemCostRates(rates) };
}

function readGraphOutcomeEvidence(raw) {
  const metered = raw && Object.hasOwn(raw, 'resourceAccounting');
  const { kind, systemId, promptNodeIds, criticalCheckIds, baselineBindingFingerprint, candidateBindingFingerprint, resourceAccounting } =
    fields(raw, ['kind', 'systemId', 'promptNodeIds', 'criticalCheckIds', 'baselineBindingFingerprint', 'candidateBindingFingerprint',
      ...(metered ? ['resourceAccounting'] : [])]);
  if (kind !== 'system_graph' || !Array.isArray(promptNodeIds) || promptNodeIds.length < 1 || promptNodeIds.length > 32 ||
      new Set(promptNodeIds).size !== promptNodeIds.length || !Array.isArray(criticalCheckIds) || criticalCheckIds.length > 128 ||
      new Set(criticalCheckIds).size !== criticalCheckIds.length || baselineBindingFingerprint === candidateBindingFingerprint) {
    throw new Error('Invalid whole-graph outcome policy');
  }
  return { kind, systemId: id(systemId), promptNodeIds: promptNodeIds.map(id).sort(), criticalCheckIds: criticalCheckIds.map(id).sort(),
    baselineBindingFingerprint: pin(baselineBindingFingerprint), candidateBindingFingerprint: pin(candidateBindingFingerprint),
    ...(metered ? { resourceAccounting: readGraphResourceAccounting(resourceAccounting) } : {}) };
}

function readStructuralOutcomeEvidence(raw) {
  const metered = raw && Object.hasOwn(raw, 'resourceAccounting');
  const { kind, systemId, criticalCheckIds, resourceAccounting } =
    fields(raw, ['kind', 'systemId', 'criticalCheckIds', ...(metered ? ['resourceAccounting'] : [])]);
  if (kind !== 'system_structural_graph' || !Array.isArray(criticalCheckIds) || criticalCheckIds.length < 1 ||
      criticalCheckIds.length > 128 || new Set(criticalCheckIds).size !== criticalCheckIds.length) {
    throw new Error('Invalid structural outcome policy');
  }
  return { kind, systemId: id(systemId), criticalCheckIds: criticalCheckIds.map(id).sort(),
    ...(metered ? { resourceAccounting: readGraphResourceAccounting(resourceAccounting) } : {}) };
}

function versionPin(raw) {
  const version = fields(raw, ['versionId', 'compiledText']);
  if (typeof version.compiledText !== 'string' || !version.compiledText.trim() || !version.compiledText.isWellFormed() ||
      version.compiledText.includes('\0') || Buffer.byteLength(version.compiledText) > 16 * 1024) {
    throw new Error('Invalid compiled prompt version');
  }
  return { versionId: id(version.versionId), compiledText: version.compiledText, promptSha256: hashText(version.compiledText) };
}

function seal(body) {
  return { ...body, fingerprint: stableHash(body, 64) };
}

function evidenceKeys(value) {
  return value && Object.hasOwn(value, 'study') ? ['study'] : ['artifact', 'artifactFingerprint'];
}

async function replaySource(input) {
  if (Object.hasOwn(input, 'study')) {
    return replayQualifiedImprovementStudy(input.study);
  }
  const artifact = structuredClone(input.artifact);
  if (artifact?.fingerprint !== pin(input.artifactFingerprint)) {
    throw new Error('Improvement artifact differs from the retained fingerprint');
  }
  await replayImprovementArtifact(artifact);
  return { artifact };
}

function readPreparation(input) {
  const design = readPromptExperimentDesign(input.design);
  const definitionId = id(input.definitionId);
  const { compiledText: baselineText, ...baseline } = versionPin(input.baseline);
  const { compiledText: candidateText, ...candidate } = versionPin(input.candidate);
  if (baseline.versionId === candidate.versionId || baseline.promptSha256 === candidate.promptSha256) {
    throw new Error('Experiment arms must pin distinct prompt versions');
  }
  return { design, definitionId, baseline, candidate, baselineText, candidateText };
}

function buildPromptExperiment({ design, definitionId, baseline, candidate, baselineText, candidateText }, { artifact, study }) {
  const { holdoutBaseline, holdoutCandidate } = artifact.result;
  const source = artifact.plan.component?.source ?? artifact.plan.continuation;
  if (!artifact.result.improved || baselineText !== holdoutBaseline.prompt || candidateText !== holdoutCandidate.prompt ||
      (source && (source.definitionId !== definitionId || source.baselineVersionId !== baseline.versionId))) {
    throw new Error('Prompt versions do not match the qualified improvement');
  }
  const schema = design.outcomeEvidence ? systemPlanSchema : study ? studyPlanSchema : planSchema;
  return seal({ schema, definitionId, design, baseline, candidate,
    source: { artifactFingerprint: artifact.fingerprint, campaignId: artifact.reference.campaignId,
      bindingFingerprint: artifact.reference.bindingFingerprint, ...(study ? { study } : {}) } });
}

export async function preparePromptExperiment(raw) {
  const input = fields(raw, [...evidenceKeys(raw), 'definitionId', 'baseline', 'candidate', 'design']);
  return buildPromptExperiment(readPreparation(input), await replaySource(input));
}

export async function replayPromptExperimentPreparation(plan, evidence) {
  const proof = await replaySource(fields(evidence, evidenceKeys(evidence)));
  const { holdoutBaseline, holdoutCandidate } = proof.artifact.result;
  const rebuilt = buildPromptExperiment(readPreparation({
    definitionId: plan.definitionId, design: plan.design,
    baseline: { versionId: plan.baseline.versionId, compiledText: holdoutBaseline.prompt },
    candidate: { versionId: plan.candidate.versionId, compiledText: holdoutCandidate.prompt },
  }), proof);
  if (!isDeepStrictEqual(rebuilt, plan)) throw new Error('A/B plan belongs to a different improvement');
  return proof.artifact;
}

export function buildPromptGraphExperimentPlan(raw) {
  const { definitionId, design, baseline, candidate, source } = fields(raw, ['definitionId', 'design', 'baseline', 'candidate', 'source']);
  const plan = seal({ schema: graphPlanSchema, definitionId, design: readDesign(design, readGraphOutcomeEvidence),
    baseline, candidate, source });
  return readAnyPromptExperimentPlan(plan, plan.fingerprint);
}

export function buildStructuralGraphExperimentPlan(raw) {
  const { definitionId, design, baseline, candidate, source } = fields(raw, ['definitionId', 'design', 'baseline', 'candidate', 'source']);
  const plan = seal({ schema: structuralPlanSchema, definitionId, design: readDesign(design, readStructuralOutcomeEvidence),
    baseline, candidate, source });
  return readAnyPromptExperimentPlan(plan, plan.fingerprint);
}

export function readAnyPromptExperimentPlan(raw, expected) {
  const plan = fields(raw, ['schema', 'definitionId', 'design', 'baseline', 'candidate', 'source', 'fingerprint']);
  const wholeGraph = plan.schema === graphPlanSchema;
  const structural = plan.schema === structuralPlanSchema;
  const graph = structural || wholeGraph || plan.schema === systemPlanSchema;
  if (![planSchema, studyPlanSchema, systemPlanSchema, graphPlanSchema, structuralPlanSchema].includes(plan.schema) ||
      plan.fingerprint !== pin(expected)) throw new Error('Experiment plan differs from its pin');
  id(plan.definitionId);
  const readPolicy = structural ? readStructuralOutcomeEvidence : wholeGraph ? readGraphOutcomeEvidence : readOutcomeEvidence;
  const design = readDesign(plan.design, readPolicy);
  if (graph !== Boolean(design.outcomeEvidence) || !isDeepStrictEqual(design, plan.design)) {
    throw new Error('Experiment outcome policy differs from its schema');
  }
  for (const arm of [plan.baseline, plan.candidate]) {
    fields(arm, ['versionId', 'promptSha256', ...(structural ? ['graphBindingFingerprint'] : [])]);
    id(arm.versionId);
    pin(arm.promptSha256);
    if (structural) pin(arm.graphBindingFingerprint);
  }
  const samePrompts = plan.baseline.promptSha256 === plan.candidate.promptSha256;
  if (plan.baseline.versionId === plan.candidate.versionId || samePrompts !== structural ||
      (structural && plan.baseline.graphBindingFingerprint === plan.candidate.graphBindingFingerprint)) {
    throw new Error('Experiment arms differ from the required revision scope');
  }
  if (structural) {
    const source = fields(plan.source, ['workOrderFingerprint', 'qualificationFingerprint']);
    pin(source.workOrderFingerprint);
    pin(source.qualificationFingerprint);
  } else if (wholeGraph) {
    const source = fields(plan.source, ['campaignFingerprint', 'qualificationFingerprint']);
    pin(source.campaignFingerprint);
    pin(source.qualificationFingerprint);
  } else {
    const study = plan.schema === studyPlanSchema || graph && plan.source && Object.hasOwn(plan.source, 'study');
    const source = fields(plan.source, ['artifactFingerprint', 'campaignId', 'bindingFingerprint', ...(study ? ['study'] : [])]);
    pin(source.artifactFingerprint);
    id(source.campaignId);
    pin(source.bindingFingerprint);
    if (study) {
      const provenance = fields(source.study, ['studyFingerprint', 'recordFingerprint', 'winner']);
      pin(provenance.studyFingerprint);
      pin(provenance.recordFingerprint);
      if (typeof provenance.winner !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(provenance.winner)) {
        throw new Error('Invalid optimizer study winner');
      }
    }
  }
  const { fingerprint, ...body } = plan;
  if (stableHash(body, 64) !== fingerprint) throw new Error('Experiment plan fingerprint differs');
  return { ...plan, design };
}

export function readPromptExperimentPlan(raw, expected) {
  const plan = readAnyPromptExperimentPlan(raw, expected);
  if ([graphPlanSchema, structuralPlanSchema].includes(plan.schema)) throw new Error('Whole-graph plans use a qualified graph workflow');
  return plan;
}

function assignment(plan, unit, at) {
  const { id: experimentId, candidateWeightBps, startsAt, assignmentEndsAt } = plan.design;
  const assignedAt = timestamp(at);
  const assignmentUnitId = id(unit);
  if (assignedAt < startsAt || assignedAt >= assignmentEndsAt) throw new Error('Assignment is outside the exposure window');
  const { id: arm } = assignExperimentArm(experimentId, assignmentUnitId, [
    { id: 'baseline', promptVersionId: plan.baseline.versionId, weight: bps - candidateWeightBps },
    { id: 'candidate', promptVersionId: plan.candidate.versionId, weight: candidateWeightBps },
  ]);
  return { experimentFingerprint: plan.fingerprint, assignmentUnitId, assignedAt, arm, ...plan[arm] };
}

export function preparePromptExperimentAssignment(raw) {
  const value = fields(raw, ['plan', 'planFingerprint', 'assignmentUnitId', 'assignedAt']);
  return assignment(readAnyPromptExperimentPlan(value.plan, value.planFingerprint), value.assignmentUnitId, value.assignedAt);
}

function byRequest(a, b) {
  return a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0;
}

export function sealPromptExperimentCohort(raw) {
  return sealExperimentCohort(raw, readAnyPromptExperimentPlan, assignment, cohortSchema);
}

function sealExperimentCohort(raw, readPlan, assign, schema) {
  const value = fields(raw, ['plan', 'planFingerprint', 'sealedAt', 'exposures']);
  const plan = readPlan(value.plan, value.planFingerprint);
  const sealedAt = timestamp(value.sealedAt);
  if (sealedAt < plan.design.assignmentEndsAt || !Array.isArray(value.exposures) || value.exposures.length > PROMPT_EXPERIMENT_MAX_EXPOSURES) {
    throw new Error('Experiment exposure window is open or exposure limit exceeded');
  }
  const seen = new Set();
  const exposures = value.exposures.map(exposure => {
    const requestId = id(exposure?.requestId);
    if (seen.has(requestId)) throw new Error('Duplicate experiment exposure request');
    seen.add(requestId);
    const expected = { requestId, ...assign(plan, exposure?.assignmentUnitId, exposure?.assignedAt) };
    if (!isDeepStrictEqual(exposure, expected)) throw new Error('Exposure differs from its experiment assignment');
    return expected;
  }).sort(byRequest);
  return seal({ schema, plan, sealedAt, exposures });
}

function readCohort(raw, expected, sealCohort = sealPromptExperimentCohort) {
  const { plan, sealedAt, exposures, fingerprint } = fields(raw, ['schema', 'plan', 'sealedAt', 'exposures', 'fingerprint']);
  const rebuilt = sealCohort({ plan, planFingerprint: plan?.fingerprint, sealedAt, exposures });
  if (fingerprint !== pin(expected) || !isDeepStrictEqual(rebuilt, raw)) throw new Error('Experiment cohort differs from replay');
  return rebuilt;
}

function readOutcomes(raw, cohort) {
  if (!Array.isArray(raw) || raw.length > cohort.exposures.length) throw new Error('Invalid experiment outcomes');
  const exposures = new Map(cohort.exposures.map(item => [item.requestId, item]));
  const seen = new Set();
  const evidence = new Set();
  return raw.map(item => {
    const outcome = readPromptExperimentOutcome(cohort.plan, exposures.get(item?.requestId), item);
    if (seen.has(outcome.requestId) || evidence.has(outcome.evidenceFingerprint)) throw new Error('Duplicate experiment outcome evidence');
    seen.add(outcome.requestId);
    evidence.add(outcome.evidenceFingerprint);
    return outcome;
  }).sort(byRequest);
}

/** Validate a receipt against an already checked plan and its recorded exposure. */
export function readPromptExperimentOutcome(plan, exposure, raw) {
  const structural = plan.schema === structuralPlanSchema;
  const metered = Boolean(plan.design.outcomeEvidence?.resourceAccounting);
  const outcome = fields(raw, ['requestId', 'recordedAt', 'promptSha256', 'evaluatorFingerprint', 'evidenceFingerprint',
    'passed', 'criticalFailure', 'costMicrousd', 'latencyMs', ...(structural ? ['graphBindingFingerprint'] : []),
    ...(metered ? ['resources'] : [])]);
  const requestId = id(outcome.requestId);
  const recordedAt = timestamp(outcome.recordedAt);
  const evidenceFingerprint = pin(outcome.evidenceFingerprint);
  if (!exposure || requestId !== exposure.requestId || exposure.experimentFingerprint !== plan.fingerprint ||
      recordedAt < exposure.assignedAt || recordedAt >= plan.design.outcomeEndsAt || outcome.promptSha256 !== exposure.promptSha256 ||
      (structural && outcome.graphBindingFingerprint !== exposure.graphBindingFingerprint) ||
      outcome.evaluatorFingerprint !== plan.design.evaluatorFingerprint || typeof outcome.passed !== 'boolean' ||
      typeof outcome.criticalFailure !== 'boolean') throw new Error('Outcome differs from its exposure, evaluator or observation window');
  const amounts = { costMicrousd: integer(outcome.costMicrousd, 0, 1e9), latencyMs: integer(outcome.latencyMs, 0, 1e9) };
  if (metered) {
    const { costPicousd, latencyMicros } = fields(outcome.resources, ['costPicousd', 'latencyMicros']);
    const projection = archivedGraphOutcomeResources(costPicousd, latencyMicros);
    if (amounts.costMicrousd !== projection.costMicrousd || amounts.latencyMs !== projection.latencyMs) {
      throw new Error('Rounded resources differ from graph accounting');
    }
    amounts.resources = projection.resources;
  }
  return { requestId, recordedAt, promptSha256: outcome.promptSha256, evaluatorFingerprint: outcome.evaluatorFingerprint,
    ...(structural ? { graphBindingFingerprint: pin(outcome.graphBindingFingerprint) } : {}),
    evidenceFingerprint, passed: outcome.passed, criticalFailure: outcome.criticalFailure,
    ...amounts };
}

export function archivedGraphOutcomeResources(costPicousd, latencyMicros) {
  if (typeof costPicousd !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(costPicousd)) {
    throw new Error('Invalid exact graph cost');
  }
  const roundedCost = (BigInt(costPicousd) + SYSTEM_COST_RATE_UNITS - 1n) / SYSTEM_COST_RATE_UNITS;
  return { costMicrousd: integer(Number(roundedCost), 0, 1e9),
    latencyMs: Math.ceil(integer(latencyMicros, 0, 1e12) / 1000), resources: { costPicousd, latencyMicros } };
}

function armSummary(exposures, outcomes, metered) {
  const units = new Map();
  let measured = 0, criticalFailures = 0, costMicrousd = 0, latencyMs = 0;
  let costPicousd = 0n, latencyMicros = 0;
  for (const exposure of exposures) {
    const { assignmentUnitId, requestId } = exposure;
    if (!units.has(assignmentUnitId)) units.set(assignmentUnitId, { passed: 0, count: 0 });
    const unit = units.get(assignmentUnitId);
    const outcome = outcomes.get(requestId);
    if (!outcome) continue;
    unit.count++;
    unit.passed += Number(outcome.passed);
    measured++;
    criticalFailures += Number(outcome.criticalFailure);
    costMicrousd += outcome.costMicrousd;
    latencyMs += outcome.latencyMs;
    if (metered) {
      costPicousd += BigInt(outcome.resources.costPicousd);
      latencyMicros += outcome.resources.latencyMicros;
    }
  }
  const complete = measured === exposures.length && measured > 0;
  const meanQuality = complete ? [...units.values()].reduce((sum, unit) => sum + unit.passed / unit.count, 0) / units.size : null;
  return { units: units.size, exposures: exposures.length, measured, criticalFailures, meanQuality, costMicrousd, latencyMs,
    ...(metered ? { resources: { costPicousd: costPicousd.toString(), latencyMicros } } : {}) };
}

function exceedsIncrease(metric, exactMetric, baseline, candidate, limit) {
  return BigInt(candidate.resources?.[exactMetric] ?? candidate[metric]) * BigInt(baseline.measured) * BigInt(bps) >
    BigInt(baseline.resources?.[exactMetric] ?? baseline[metric]) * BigInt(candidate.measured) * BigInt(bps + limit);
}

function qualityBounds(baseline, candidate, alphaBps, comparisons = 1) {
  const delta = candidate.meanQuality - baseline.meanQuality;
  // Hoeffding for independent bounded unit means, with a union bound over contrasts.
  const radius = Math.sqrt(Math.log(2 * comparisons * bps / alphaBps) * (1 / baseline.units + 1 / candidate.units) / 2);
  return { delta, lower: Math.max(-1, delta - radius), upper: Math.min(1, delta + radius) };
}

function binomialLowerTail(total, observed, weightBps) {
  // Each term is the probability mass times 10,000 to the power of total.
  const weight = BigInt(weightBps), complement = BigInt(bps - weightBps);
  let term = complement ** BigInt(total);
  let sum = term;
  for (let k = 0; k < observed; k++) {
    term = term * BigInt(total - k) * weight / (BigInt(k + 1) * complement);
    sum += term;
  }
  return sum;
}

function sampleRatioCheck(alphaBps, arms) {
  if (alphaBps === undefined) return undefined;
  const totalUnits = arms.reduce((sum, arm) => sum + arm.units, 0);
  const denominator = BigInt(bps) ** BigInt(totalUnits);
  // The two marginal contrasts of a two-arm experiment are identical.
  const contrasts = BigInt(arms.length === 2 ? 1 : arms.length);
  const displayScale = 1_000_000_000_000n;
  const results = arms.map(({ arm, units, weightBps }) => {
    const expectedUnits = totalUnits * weightBps / bps;
    if (!totalUnits) return { arm, units, expectedUnits, adjustedPValueUpperBound: null, mismatch: false };
    const lower = binomialLowerTail(totalUnits, units, weightBps);
    const upper = binomialLowerTail(totalUnits, totalUnits - units, bps - weightBps);
    const adjusted = 2n * contrasts * (lower < upper ? lower : upper);
    const mismatch = adjusted * BigInt(bps) <= BigInt(alphaBps) * denominator;
    const adjustedPValueUpperBound = adjusted >= denominator ? 1
      : Number((adjusted * displayScale + denominator - 1n) / denominator) / Number(displayScale);
    return { arm, units, expectedUnits, adjustedPValueUpperBound, mismatch };
  });
  const decision = totalUnits === 0 ? 'inconclusive' : results.some(arm => arm.mismatch) ? 'mismatch' : 'pass';
  return { method: 'exact-binomial-bonferroni-v1', alphaBps, totalUnits, decision, arms: results };
}

export function analyzePromptExperiment(raw) {
  const value = fields(raw, ['cohort', 'cohortFingerprint', 'analyzedAt', 'outcomes']);
  const cohort = readCohort(value.cohort, value.cohortFingerprint);
  const analyzedAt = timestamp(value.analyzedAt);
  const { design } = cohort.plan;
  if (analyzedAt < design.outcomeEndsAt || analyzedAt < cohort.sealedAt) throw new Error('Experiment outcome window is open');
  const outcomes = readOutcomes(value.outcomes, cohort);
  const byId = new Map(outcomes.map(item => [item.requestId, item]));
  const metered = Boolean(design.outcomeEvidence?.resourceAccounting);
  const baseline = armSummary(cohort.exposures.filter(item => item.arm === 'baseline'), byId, metered);
  const candidate = armSummary(cohort.exposures.filter(item => item.arm === 'candidate'), byId, metered);
  const sampleRatio = sampleRatioCheck(design.sampleRatioAlphaBps, [
    { arm: 'baseline', units: baseline.units, weightBps: bps - design.candidateWeightBps },
    { arm: 'candidate', units: candidate.units, weightBps: design.candidateWeightBps },
  ]);
  const incomplete = [];
  const vetoes = [];
  if (baseline.measured !== baseline.exposures || candidate.measured !== candidate.exposures) incomplete.push('missing_outcomes');
  if (Math.min(baseline.units, candidate.units) < design.minUnitsPerArm) incomplete.push('insufficient_assignment_units');
  if (sampleRatio?.decision === 'mismatch') incomplete.push('sample_ratio_mismatch');
  if (candidate.criticalFailures > 0) vetoes.push('candidate_critical_failure');
  let qualityEffect = null;
  if (!incomplete.length) {
    qualityEffect = { method: 'hoeffding-two-sample-v1', ...qualityBounds(baseline, candidate, design.alphaBps) };
    if (qualityEffect.lower <= design.minQualityDeltaBps / bps) vetoes.push('quality_lower_bound_below_minimum');
    if (exceedsIncrease('costMicrousd', 'costPicousd', baseline, candidate, design.maxCostIncreaseBps)) vetoes.push('cost_guardrail_exceeded');
    if (exceedsIncrease('latencyMs', 'latencyMicros', baseline, candidate, design.maxLatencyIncreaseBps)) vetoes.push('latency_guardrail_exceeded');
  }
  const decision = vetoes.length ? 'no_winner' : incomplete.length ? 'inconclusive' : 'candidate_eligible';
  return seal({ schema: reportSchema, cohort, analyzedAt, outcomes, baseline, candidate, qualityEffect,
    ...(sampleRatio ? { sampleRatio } : {}),
    decision, reasons: [...vetoes, ...incomplete] });
}

export function verifyPromptExperiment(raw) {
  if (raw?.schema !== reportSchema) throw new Error('Unsupported prompt experiment report');
  const report = analyzePromptExperiment({ cohort: raw.cohort, cohortFingerprint: raw.cohort?.fingerprint,
    analyzedAt: raw.analyzedAt, outcomes: raw.outcomes });
  if (!isDeepStrictEqual(report, raw)) throw new Error('Prompt experiment report differs from replay');
  return { verified: true, fingerprint: report.fingerprint, decision: report.decision };
}

function readArmList(arms) {
  if (!Array.isArray(arms) || arms.length < 3 || arms.length > maxArms) {
    throw new Error('A multi-arm experiment requires 3–8 arms');
  }
  return arms;
}

export function readMultiArmExperimentPlan(raw, expected) {
  const studied = raw?.schema === multiArmStudyPlanSchema;
  const plan = fields(raw, ['schema', 'definitionId', 'design', 'controlArm', 'arms', 'fingerprint', ...(studied ? ['source'] : [])]);
  if (!isMultiArmExperimentPlan(plan) || plan.fingerprint !== pin(expected)) {
    throw new Error('Unexpected multi-arm experiment plan or fingerprint');
  }
  const design = readDesign(plan.design, null, true);
  const controlArm = id(plan.controlArm);
  const arms = readArmList(plan.arms).map(rawArm => {
    const arm = fields(rawArm, ['id', 'versionId', 'promptSha256', 'weightBps']);
    return { id: id(arm.id), versionId: id(arm.versionId), promptSha256: pin(arm.promptSha256),
      weightBps: integer(arm.weightBps, 1, bps - 1) };
  });
  for (const key of ['id', 'versionId', 'promptSha256']) {
    if (new Set(arms.map(arm => arm[key])).size !== arms.length) {
      throw new Error('Experiment arms must pin distinct identities and prompts');
    }
  }
  if (!arms.some(arm => arm.id === controlArm) || arms.reduce((sum, arm) => sum + arm.weightBps, 0) !== bps ||
      arms.length * design.minUnitsPerArm > PROMPT_EXPERIMENT_MAX_EXPOSURES) {
    throw new Error('Invalid multi-arm control, allocation, or cohort limit');
  }
  const source = studied ? fields(plan.source, ['studyFingerprint', 'recordFingerprint']) : undefined;
  if (source) {
    pin(source.studyFingerprint);
    pin(source.recordFingerprint);
  }
  const rebuilt = seal({ schema: plan.schema, definitionId: id(plan.definitionId), design, controlArm, arms, ...(source ? { source } : {}) });
  if (!isDeepStrictEqual(rebuilt, plan)) throw new Error('Multi-arm plan fingerprint differs');
  return rebuilt;
}

export const isMultiArmExperimentPlan = value => value?.schema === multiArmPlanSchema || value?.schema === multiArmStudyPlanSchema;

function buildMultiArmExperiment(value, source) {
  const design = readDesign(value.design, null, true);
  const arms = readArmList(value.arms).map(rawArm => {
    const { id, weightBps, versionId, compiledText } =
      fields(rawArm, ['id', 'weightBps', 'versionId', 'compiledText']);
    const prompt = versionPin({ versionId, compiledText });
    return { id, weightBps, versionId: prompt.versionId, promptSha256: prompt.promptSha256 };
  });
  const plan = seal({ schema: source ? multiArmStudyPlanSchema : multiArmPlanSchema, definitionId: value.definitionId, design,
    controlArm: value.controlArm, arms, ...(source ? { source } : {}) });
  return readMultiArmExperimentPlan(plan, plan.fingerprint);
}

export function prepareMultiArmExperiment(raw) {
  return buildMultiArmExperiment(fields(raw, ['definitionId', 'design', 'controlArm', 'arms']));
}

function matchMultiArmStudy(plan, record) {
  if (record.schema !== 'open-evals-improvement-study-v2' || record.report.baselineDisagreements.length ||
      plan.source.studyFingerprint !== record.studyFingerprint || plan.source.recordFingerprint !== record.fingerprint) {
    throw new Error('Multi-arm experiment requires the pinned study with a stable shared baseline');
  }
  const control = plan.arms.find(arm => arm.id === plan.controlArm);
  for (const arm of plan.arms) {
    const baseline = arm === control;
    const artifact = baseline ? record.sources.control : Object.hasOwn(record.sources, arm.id) && record.sources[arm.id];
    if (!artifact || (!baseline && !artifact.result.improved)) throw new Error('Experiment variant lacks a qualified study arm');
    const source = artifact.plan.component?.source ?? artifact.plan.continuation;
    const prompt = baseline ? artifact.result.holdoutBaseline.prompt : artifact.result.holdoutCandidate.prompt;
    if (arm.promptSha256 !== hashText(prompt) ||
        (source && (source.definitionId !== plan.definitionId || source.baselineVersionId !== control.versionId))) {
      throw new Error('Prompt versions do not match the pinned optimizer study');
    }
  }
}

export async function prepareMultiArmStudyExperiment(raw) {
  const { study, ...value } = fields(raw, ['study', 'definitionId', 'design', 'controlArm', 'arms']);
  const record = await replayPinnedImprovementStudy(study);
  const plan = buildMultiArmExperiment(value, { studyFingerprint: record.studyFingerprint, recordFingerprint: record.fingerprint });
  matchMultiArmStudy(plan, record);
  return plan;
}

export async function replayMultiArmStudyExperimentPreparation(plan, planFingerprint, study) {
  const checked = readMultiArmExperimentPlan(plan, planFingerprint);
  if (!checked.source) throw new Error('Multi-arm plan must pin its optimizer study');
  const record = await replayPinnedImprovementStudy(study);
  matchMultiArmStudy(checked, record);
  return record;
}

function multiArmAssignment(plan, unit, at) {
  const assignmentUnitId = id(unit);
  const assignedAt = timestamp(at);
  if (assignedAt < plan.design.startsAt || assignedAt >= plan.design.assignmentEndsAt) {
    throw new Error('Assignment is outside the exposure window');
  }
  const arm = assignExperimentArm(plan.fingerprint, assignmentUnitId,
    plan.arms.map(arm => ({ id: arm.id, promptVersionId: arm.versionId, weight: arm.weightBps })));
  const prompt = plan.arms.find(candidate => candidate.id === arm.id);
  return { experimentFingerprint: plan.fingerprint, assignmentUnitId, assignedAt, arm: arm.id,
    versionId: prompt.versionId, promptSha256: prompt.promptSha256 };
}

export function prepareMultiArmExperimentAssignment(raw) {
  const value = fields(raw, ['plan', 'planFingerprint', 'assignmentUnitId', 'assignedAt']);
  return multiArmAssignment(readMultiArmExperimentPlan(value.plan, value.planFingerprint), value.assignmentUnitId, value.assignedAt);
}

export function sealMultiArmExperimentCohort(raw) {
  return sealExperimentCohort(raw, readMultiArmExperimentPlan, multiArmAssignment, multiArmCohortSchema);
}

function compareVariant(control, variant, design, comparisons) {
  const reasons = [];
  if (variant.criticalFailures) reasons.push('candidate_critical_failure');
  const qualityEffect = qualityBounds(control, variant, design.alphaBps, comparisons);
  if (qualityEffect.lower <= design.minQualityDeltaBps / bps) reasons.push('quality_lower_bound_below_minimum');
  if (exceedsIncrease('costMicrousd', 'costPicousd', control, variant, design.maxCostIncreaseBps)) {
    reasons.push('cost_guardrail_exceeded');
  }
  if (exceedsIncrease('latencyMs', 'latencyMicros', control, variant, design.maxLatencyIncreaseBps)) {
    reasons.push('latency_guardrail_exceeded');
  }
  return { qualityEffect, reasons, eligible: reasons.length === 0 };
}

export function analyzeMultiArmExperiment(raw) {
  const value = fields(raw, ['cohort', 'cohortFingerprint', 'analyzedAt', 'outcomes']);
  const cohort = readCohort(value.cohort, value.cohortFingerprint, sealMultiArmExperimentCohort);
  const analyzedAt = timestamp(value.analyzedAt);
  const { design, controlArm, arms } = cohort.plan;
  if (analyzedAt < design.outcomeEndsAt || analyzedAt < cohort.sealedAt) throw new Error('Experiment outcome window is open');
  const outcomes = readOutcomes(value.outcomes, cohort);
  const byId = new Map(outcomes.map(outcome => [outcome.requestId, outcome]));
  const summaries = arms.map(arm => ({
    arm: arm.id,
    ...armSummary(cohort.exposures.filter(exposure => exposure.arm === arm.id), byId, false),
  }));
  const sampleRatio = sampleRatioCheck(design.sampleRatioAlphaBps, summaries.map(({ arm, units }, index) => ({
    arm, units, weightBps: arms[index].weightBps,
  })));
  const reasons = [];
  if (summaries.some(arm => arm.exposures !== arm.measured)) reasons.push('missing_outcomes');
  if (summaries.some(arm => arm.units < design.minUnitsPerArm)) reasons.push('insufficient_assignment_units');
  if (sampleRatio?.decision === 'mismatch') reasons.push('sample_ratio_mismatch');
  const complete = reasons.length === 0;
  const control = summaries.find(summary => summary.arm === controlArm);
  const comparisonCount = arms.length - 1;
  const comparisons = complete ? summaries.filter(summary => summary.arm !== controlArm).map(summary => ({
    arm: summary.arm,
    ...compareVariant(control, summary, design, comparisonCount),
  })) : [];
  const eligible = comparisons.filter(comparison => comparison.eligible)
    .sort((left, right) => right.qualityEffect.lower - left.qualityEffect.lower);
  const tied = eligible.length > 1 && eligible[0].qualityEffect.lower === eligible[1].qualityEffect.lower;
  if (tied) reasons.push('tied_eligible_variants');
  else if (complete && !eligible.length) reasons.push('no_eligible_variants');
  const selectedArm = tied ? null : eligible[0]?.arm ?? null;
  const decision = complete ? (selectedArm === null ? 'no_winner' : 'variant_eligible') : 'inconclusive';
  return seal({ schema: multiArmReportSchema, cohort, analyzedAt, outcomes, summaries,
    ...(sampleRatio ? { sampleRatio } : {}),
    qualityMethod: 'hoeffding-bonferroni-v1', comparisonCount, comparisons, selectedArm, decision, reasons });
}

export function verifyMultiArmExperiment(raw) {
  const value = fields(raw, ['report', 'planFingerprint', 'reportFingerprint']);
  const saved = value.report;
  if (saved?.schema !== multiArmReportSchema || saved.fingerprint !== pin(value.reportFingerprint) ||
      saved.cohort?.plan?.fingerprint !== pin(value.planFingerprint)) {
    throw new Error('Multi-arm report or plan differs from the retained fingerprint');
  }
  const report = analyzeMultiArmExperiment({ cohort: saved.cohort, cohortFingerprint: saved.cohort?.fingerprint,
    analyzedAt: saved.analyzedAt, outcomes: saved.outcomes });
  if (!isDeepStrictEqual(report, saved)) throw new Error('Multi-arm report differs from replay');
  return { verified: true, fingerprint: report.fingerprint, decision: report.decision, selectedArm: report.selectedArm };
}
