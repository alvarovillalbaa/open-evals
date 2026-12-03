import { isDeepStrictEqual } from 'node:util';
import { stableHash, textHash } from './hash.ts';
import {
  createSystemStudyRelease, readSystemPlan, readSystemStudyPlan, replaySystemArtifact, systemBindingReference, systemStudyInvocationLimit,
  systemStudyPlanFingerprint, verifySystemStudy,
  SYSTEM_RELEASE_INPUT_BYTES, SYSTEM_STUDY_PLAN_BYTES,
} from './system-run.ts';
import { parseJsonWithUniqueKeys } from './strict-json.ts';
import { replayQualifiedImprovementStudy } from './improvement-study.mjs';

export const PROMPT_ATTRIBUTION_PLAN_BYTES = 64 * 1024;
export const PROMPT_ATTRIBUTION_EVIDENCE_BYTES = 24 * 1024 * 1024;
export const PROMPT_ATTRIBUTION_QUALIFICATION_BYTES = PROMPT_ATTRIBUTION_EVIDENCE_BYTES + SYSTEM_RELEASE_INPUT_BYTES + 4096;
export const PROMPT_ATTRIBUTION_EXECUTION_PLAN_BYTES = PROMPT_ATTRIBUTION_PLAN_BYTES + SYSTEM_STUDY_PLAN_BYTES;
const planSchema = 'open-evals-prompt-attribution-plan-v1';
const reportSchema = 'open-evals-prompt-attribution-v1';
const executionPlanSchema = 'open-evals-prompt-attribution-execution-plan-v1';
const parallelExecutionPlanSchema = 'open-evals-prompt-attribution-execution-plan-v2';
const executionSchema = 'open-evals-prompt-attribution-execution-v1';
const diagnosticPlanSchema = 'open-evals-prompt-diagnostic-plan-v1';
export const CONTINUED_DIAGNOSTIC_PLAN_SCHEMA = 'open-evals-prompt-diagnostic-plan-v2';
const diagnosticReportSchema = 'open-evals-prompt-diagnostic-v1';

function fields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error('Invalid prompt attribution fields');
  }
  return value;
}

const isPin = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(value);
const fingerprint = value => stableHash(value, 64);
const unique = values => new Set(values).size === values.length;

function caseManifest(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 32) throw new Error('Provide 1–32 pinned cases per cohort');
  const cases = raw.map(value => {
    const { caseId, inputFingerprint } = fields(value, ['caseId', 'inputFingerprint']);
    if (!isId(caseId) || !isPin(inputFingerprint)) throw new Error('Invalid prompt attribution case pin');
    return { caseId, inputFingerprint };
  });
  if (!unique(cases.map(row => row.caseId)) || !unique(cases.map(row => row.inputFingerprint))) {
    throw new Error('Prompt attribution cases must have distinct IDs and inputs');
  }
  return cases;
}

function readScope({ nodeId, componentId, start, end }) {
  if (!isId(nodeId) || typeof componentId !== 'string' || !/^[\w.-]{1,128}$/.test(componentId) ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
    throw new Error('Invalid prompt intervention scope');
  }
  return { nodeId, componentId, start, end };
}

function readIntervention(raw) {
  const { id, candidateBindingFingerprint, ...scope } =
    fields(raw, ['id', 'nodeId', 'componentId', 'start', 'end', 'candidateBindingFingerprint']);
  if (!isId(id) || !isPin(candidateBindingFingerprint)) throw new Error('Invalid prompt intervention scope');
  return { id, ...readScope(scope), candidateBindingFingerprint };
}

function validateDisjointScopes(scopes) {
  for (const [index, scope] of scopes.entries()) {
    if (scopes.slice(index + 1).some(other => other.nodeId === scope.nodeId &&
      Math.max(scope.start, other.start) < Math.min(scope.end, other.end))) {
      throw new Error('Prompt attribution scopes must be disjoint within one node');
    }
  }
}

function readReviewChecks(raw) {
  if (!Array.isArray(raw) || raw.length > 32) throw new Error('Invalid prompt attribution review checks');
  const checks = raw.map(item => {
    const { checkId, disposition } = fields(item, ['checkId', 'disposition']);
    if (!isId(checkId) || !['safety_review', 'eval_review', 'structural_review'].includes(disposition)) {
      throw new Error('Invalid prompt attribution review disposition');
    }
    return { checkId, disposition };
  });
  if (!unique(checks.map(check => check.checkId))) throw new Error('Duplicate prompt attribution review check');
  return checks;
}

function readAttributionPolicy({ systemId, baselineBindingFingerprint, diagnosticCases, protectedHoldout, reviewChecks }) {
  if (!isId(systemId) || !isPin(baselineBindingFingerprint)) throw new Error('Invalid attribution graph binding');
  const diagnostic = caseManifest(diagnosticCases);
  const holdout = caseManifest(protectedHoldout);
  const cases = [...diagnostic, ...holdout];
  if (!unique(cases.map(row => row.caseId)) || !unique(cases.map(row => row.inputFingerprint))) {
    throw new Error('Protected holdout must remain outside attribution');
  }
  return { systemId, baselineBindingFingerprint, diagnosticCases: diagnostic, protectedHoldout: holdout,
    reviewChecks: readReviewChecks(reviewChecks) };
}

function readPlan(raw) {
  const { schema, minimumRepairedCases, interventions, ...input } =
    fields(raw, ['schema', 'systemId', 'baselineBindingFingerprint', 'diagnosticCases', 'protectedHoldout',
      'minimumRepairedCases', 'interventions', 'reviewChecks']);
  const { reviewChecks, ...policy } = readAttributionPolicy(input);
  if (schema !== planSchema || !Number.isSafeInteger(minimumRepairedCases) ||
      minimumRepairedCases < 1 || minimumRepairedCases > policy.diagnosticCases.length ||
      !Array.isArray(interventions) || !interventions.length || interventions.length > 4) throw new Error('Invalid prompt attribution plan');
  const scopes = interventions.map(readIntervention);
  if (!unique(scopes.map(scope => scope.id)) || !unique(scopes.map(({ nodeId, componentId }) => JSON.stringify([nodeId, componentId]))) ||
      !unique([policy.baselineBindingFingerprint, ...scopes.map(scope => scope.candidateBindingFingerprint)])) {
    throw new Error('Prompt attribution needs distinct scopes and bindings');
  }
  validateDisjointScopes(scopes);
  return { schema, ...policy, minimumRepairedCases, interventions: scopes, reviewChecks };
}

function requiredCheckIds(graph, reviewChecks) {
  const required = new Set(graph.checks?.filter(check => check.severity === 'required').map(check => check.id));
  if (!required.size || reviewChecks.some(check => !required.has(check.checkId))) {
    throw new Error('Review disposition must name a required check in an evaluated graph');
  }
  return required;
}

export function preparePromptAttribution(raw, lookupBinding) {
  const plan = readPlan(raw);
  if (lookupBinding) {
    const baseline = lookupBinding(plan.systemId, plan.baselineBindingFingerprint);
    requiredCheckIds(baseline.plan, plan.reviewChecks);
    for (const scope of plan.interventions) {
      verifyIntervention(baseline, lookupBinding(plan.systemId, scope.candidateBindingFingerprint), scope);
    }
  }
  return { plan, planFingerprint: fingerprint(plan) };
}

function promptFrame(instructions, { start, end }) {
  if (typeof instructions !== 'string' || end > instructions.length) throw new Error('Scope falls outside the prompt');
  const frame = [instructions.slice(0, start), instructions.slice(start, end), instructions.slice(end)];
  if (frame.some(text => !text.isWellFormed())) throw new Error('Prompt scope splits a Unicode character');
  return frame;
}

function verifyIntervention(left, right, scope) {
  const { nodeId } = scope;
  const before = left.plan.nodes.find(node => node.id === nodeId)?.instructions;
  const after = right.plan.nodes.find(node => node.id === nodeId)?.instructions;
  if (typeof after !== 'string' || before === after ||
      left.reference.driverSha256 !== right.reference.driverSha256 || left.reference.judgeSha256 !== right.reference.judgeSha256) {
    throw new Error('Prompt intervention must use the same runtime and one changed node');
  }
  const [prefix, , suffix] = promptFrame(before, scope);
  if (after.length < prefix.length + suffix.length || !after.startsWith(prefix) || !after.endsWith(suffix)) {
    throw new Error('Prompt intervention changed the protected frame');
  }
  const restored = { ...right.plan, nodes: right.plan.nodes.map(node => node.id === nodeId ? { ...node, instructions: before } : node) };
  if (!isDeepStrictEqual(left.plan, restored)) throw new Error('Prompt intervention changed the graph or evaluator');
  return textHash(before, 64);
}

function requiredOutcomes(artifact) {
  return artifact.run.evaluation.checks.filter(check => check.severity === 'required').map(({ id, status }) => [id, status]);
}

function projectIntervention(plan, scope, raw, baselineOutcomes) {
  const { record, expectedStudyFingerprint, expectedRecordFingerprint } =
    fields(raw, ['record', 'expectedStudyFingerprint', 'expectedRecordFingerprint']);
  if (!isPin(expectedRecordFingerprint) || record?.fingerprint !== expectedRecordFingerprint) {
    throw new Error('Prompt attribution requires an independently pinned study record');
  }
  const verified = verifySystemStudy({ record, expectedStudyFingerprint });
  const { study, sources } = record;
  if (!verified.readyForComparison || study.systemId !== plan.systemId ||
      study.baselineBindingFingerprint !== plan.baselineBindingFingerprint ||
      study.candidateBindingFingerprint !== scope.candidateBindingFingerprint ||
      study.cases.length !== plan.diagnosticCases.length) throw new Error('Study differs from the pinned attribution plan or has incomplete evidence');
  const evidence = arm => new Map(sources[arm].map(artifact => [artifact.request.caseId, artifact]));
  const baseline = evidence('baseline'), candidate = evidence('candidate');
  const baselinePromptSha256 = verifyIntervention(sources.baseline[0], sources.candidate[0], scope);
  const repaired = [], regressed = [], recoveredCases = [];
  for (const { caseId, inputFingerprint } of plan.diagnosticCases) {
    const left = baseline.get(caseId), right = candidate.get(caseId);
    if (!left || !right || fingerprint(left.request.input) !== inputFingerprint ||
        fingerprint(right.request.input) !== inputFingerprint) {
      throw new Error('Study must cover the exact diagnostic cohort');
    }
    const prior = requiredOutcomes(left);
    if (baselineOutcomes.has(caseId) && !isDeepStrictEqual(baselineOutcomes.get(caseId), prior)) {
      throw new Error('Baseline required checks disagree between the studies');
    }
    baselineOutcomes.set(caseId, prior);
    const revised = new Map(requiredOutcomes(right));
    for (const [checkId, status] of prior) {
      if (status === revised.get(checkId)) continue;
      (status === 'failed' ? repaired : regressed).push({ caseId, checkId });
    }
    if (!left.run.evaluation.passed && right.run.evaluation.passed) recoveredCases.push(caseId);
  }
  const repairedCases = new Set(repaired.map(row => row.caseId)).size;
  const eligible = regressed.length === 0 && repairedCases >= plan.minimumRepairedCases;
  return { ...scope, baselinePromptSha256, studyFingerprint: verified.studyFingerprint, studyRecordFingerprint: verified.fingerprint,
    repaired, regressed, repairedCases, recoveredCases, eligible };
}

const compare = (a, b) => b.recoveredCases.length - a.recoveredCases.length || b.repairedCases - a.repairedCases ||
  b.repaired.length - a.repaired.length;

export function analyzePromptAttribution(raw) {
  const { plan: input, expectedPlanFingerprint, studies } = fields(raw, ['plan', 'expectedPlanFingerprint', 'studies']);
  const { plan, planFingerprint } = preparePromptAttribution(input);
  if (expectedPlanFingerprint !== planFingerprint) throw new Error('Attribution plan differs from its retained fingerprint');
  fields(studies, plan.interventions.map(scope => scope.id));
  const baselineOutcomes = new Map();
  const interventions = plan.interventions.map(scope => projectIntervention(plan, scope, studies[scope.id], baselineOutcomes));
  const review = plan.reviewChecks.map(selection => {
    const failedCases = [];
    for (const [caseId, outcomes] of baselineOutcomes) {
      const match = outcomes.find(([id]) => id === selection.checkId);
      if (!match) throw new Error('Review disposition must name a required check');
      if (match[1] === 'failed') failedCases.push(caseId);
    }
    return { ...selection, failedCases };
  }).filter(check => check.failedCases.length);
  const ranked = interventions.filter(result => result.eligible).sort(compare);
  const [first, second] = ranked;
  const tied = first && second && compare(first, second) === 0;
  const decision = review.length ? 'review_required' : !first ? 'insufficient_evidence' : tied ? 'ambiguous' : 'route_ready';
  const checkIds = first ? [...new Set(first.repaired.map(row => row.checkId))].sort() : [];
  const route = decision === 'route_ready' ? {
    interventionId: first.id, nodeId: first.nodeId, componentId: first.componentId, start: first.start, end: first.end,
    baselinePromptSha256: first.baselinePromptSha256,
    checkIds, optimizer: checkIds.length > 1 ? 'pareto-reflection' : 'hill-climb',
  } : null;
  const body = { schema: reportSchema, planFingerprint, decision, interventions, review, route };
  return { ...body, fingerprint: fingerprint(body) };
}

export function verifyPromptAttribution(raw) {
  const { report, expectedReportFingerprint, ...inputs } =
    fields(raw, ['report', 'expectedReportFingerprint', 'plan', 'expectedPlanFingerprint', 'studies']);
  const reconstructed = analyzePromptAttribution(inputs);
  if (expectedReportFingerprint !== reconstructed.fingerprint || !isDeepStrictEqual(report, reconstructed)) {
    throw new Error('Prompt attribution report differs from replay');
  }
  return { verified: true, fingerprint: reconstructed.fingerprint, decision: reconstructed.decision };
}

export function validatePromptStudyConcurrency(parallelStudies, maximum) {
  if (!Number.isSafeInteger(parallelStudies) || parallelStudies < 2 || parallelStudies > Math.min(4, maximum)) {
    throw new Error('Parallel studies must be between two and the number of eligible interventions');
  }
}

export function preparePromptAttributionExecution(raw, lookupBinding) {
  const parallel = raw?.schema === parallelExecutionPlanSchema;
  const { schema, attribution: input, cases, maximumInvocations, parallelStudies } = fields(raw,
    ['schema', 'attribution', 'cases', 'maximumInvocations', ...(parallel ? ['parallelStudies'] : [])]);
  if ((!parallel && schema !== executionPlanSchema) || Buffer.byteLength(JSON.stringify(raw)) > PROMPT_ATTRIBUTION_EXECUTION_PLAN_BYTES) {
    throw new Error('Invalid prompt attribution execution plan');
  }
  const { plan: attribution, planFingerprint: attributionFingerprint } = preparePromptAttribution(input, lookupBinding);
  if (parallel) validatePromptStudyConcurrency(parallelStudies, attribution.interventions.length);
  const { systemId, baselineBindingFingerprint } = attribution;
  const baseline = lookupBinding?.(systemId, baselineBindingFingerprint);
  let invocationLimit = 0;
  const studies = Object.fromEntries(attribution.interventions.map(({ id, candidateBindingFingerprint }) => {
    const plan = readSystemStudyPlan({ schema: 'open-evals-system-study-plan-v1', systemId, baselineBindingFingerprint,
      candidateBindingFingerprint, cases, maximumInvocations, absoluteThreshold: 0, maximumRegression: 100 });
    if (lookupBinding) invocationLimit += systemStudyInvocationLimit(plan, baseline, lookupBinding(systemId, candidateBindingFingerprint));
    return [id, { plan, expectedStudyFingerprint: systemStudyPlanFingerprint(plan) }];
  }));
  const diagnostics = studies[attribution.interventions[0].id].plan.cases;
  const manifest = diagnostics.map(({ caseId, input }) => ({ caseId, inputFingerprint: fingerprint(input) }));
  if (!isDeepStrictEqual(manifest, attribution.diagnosticCases)) throw new Error('Execution must use the exact diagnostic cohort');
  if (invocationLimit > maximumInvocations) throw new Error('Prompt attribution exceeds the shared invocation budget');
  const plan = { schema, attribution, cases: diagnostics, maximumInvocations, ...(parallel ? { parallelStudies } : {}) };
  return { plan, planFingerprint: fingerprint(plan), attributionFingerprint, studies };
}

export function collectPromptAttributionExecution(prepared, records) {
  const { plan, planFingerprint, attributionFingerprint, studies: requests } = prepared;
  const { attribution, maximumInvocations } = plan;
  fields(records, attribution.interventions.map(({ id }) => id));
  const baselineOutcomes = new Map();
  const conflicts = new Set();
  const unavailableInterventions = [];
  let invocationLimit = 0;
  const studies = Object.fromEntries(attribution.interventions.map(scope => {
    const record = records[scope.id];
    const { expectedStudyFingerprint } = requests[scope.id];
    const verified = verifySystemStudy({ record, expectedStudyFingerprint });
    verifyIntervention(record.sources.baseline[0], record.sources.candidate[0], scope);
    invocationLimit += record.invocationLimit;
    if (!verified.readyForComparison) unavailableInterventions.push(scope.id);
    else {
      for (const artifact of record.sources.baseline) {
        const { caseId } = artifact.request;
        const outcomes = requiredOutcomes(artifact);
        if (!baselineOutcomes.has(caseId)) baselineOutcomes.set(caseId, outcomes);
        else if (!isDeepStrictEqual(baselineOutcomes.get(caseId), outcomes)) conflicts.add(caseId);
      }
    }
    return [scope.id, { record, expectedStudyFingerprint, expectedRecordFingerprint: verified.fingerprint }];
  }));
  if (invocationLimit > maximumInvocations) throw new Error('Prompt attribution exceeds the shared invocation budget');
  const conflictingBaselineCases = plan.cases.map(({ caseId }) => caseId).filter(caseId => conflicts.has(caseId));
  const report = unavailableInterventions.length || conflicts.size ? null :
    analyzePromptAttribution({ plan: attribution, expectedPlanFingerprint: attributionFingerprint, studies });
  const body = { schema: executionSchema, plan, planFingerprint, invocationLimit, studies,
    decision: report?.decision ?? 'incomplete', unavailableInterventions, conflictingBaselineCases, report };
  return { ...body, fingerprint: fingerprint(body) };
}

export function verifyPromptAttributionExecution(raw) {
  const { record, expectedPlanFingerprint, expectedRecordFingerprint } =
    fields(raw, ['record', 'expectedPlanFingerprint', 'expectedRecordFingerprint']);
  const prepared = preparePromptAttributionExecution(record?.plan);
  if (expectedPlanFingerprint !== prepared.planFingerprint) throw new Error('Execution plan differs from its retained fingerprint');
  fields(record.studies, prepared.plan.attribution.interventions.map(({ id }) => id));
  const reconstructed = collectPromptAttributionExecution(prepared, Object.fromEntries(
    Object.entries(record.studies).map(([id, study]) => [id, study?.record])));
  if (expectedRecordFingerprint !== reconstructed.fingerprint || !isDeepStrictEqual(record, reconstructed)) {
    throw new Error('Prompt attribution execution differs from replay');
  }
  return { verified: true, fingerprint: reconstructed.fingerprint, decision: reconstructed.decision };
}

function validateDiagnosticBinding(plan, graph) {
  const required = requiredCheckIds(graph, plan.reviewChecks);
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  for (const scope of plan.mutableComponents) promptFrame(nodes.get(scope.nodeId)?.instructions, scope);
  return { required, nodes };
}

export function preparePromptDiagnostic(raw, lookupBinding) {
  const continued = raw?.schema === CONTINUED_DIAGNOSTIC_PLAN_SCHEMA;
  const { schema, mutableComponents, continuationFingerprint, ...input } = fields(raw, ['schema', 'systemId', 'baselineBindingFingerprint',
    'diagnosticCases', 'protectedHoldout', 'reviewChecks', 'mutableComponents', ...(continued ? ['continuationFingerprint'] : [])]);
  if ((continued ? !isPin(continuationFingerprint) : schema !== diagnosticPlanSchema) || !Array.isArray(mutableComponents) ||
      mutableComponents.length > 32) throw new Error('Invalid prompt diagnostic plan');
  const components = mutableComponents.map(scope => readScope(fields(scope, ['nodeId', 'componentId', 'start', 'end'])));
  if (!unique(components.map(({ componentId }) => componentId))) throw new Error('Duplicate diagnostic component');
  validateDisjointScopes(components);
  const plan = { schema, ...readAttributionPolicy(input), mutableComponents: components,
    ...(continued ? { continuationFingerprint } : {}) };
  if (lookupBinding) validateDiagnosticBinding(plan, lookupBinding(plan.systemId, plan.baselineBindingFingerprint).plan);
  return { plan, planFingerprint: fingerprint(plan) };
}

function diagnosticCheckNodes(check) {
  if (check.kind === 'parallel_overlap') return check.nodes;
  if (check.kind === 'tool_count' || check.kind === 'tool_sequence') return [check.node];
  const sources = check.kind === 'semantic' ? check.evidence.map(({ source }) => source) :
    check.kind === 'same_value' ? [check.source, check.reference] : [check.source];
  return [...new Set(sources.flatMap(source => source.kind === 'handoff' ? [source.from] : source.node ? [source.node] : []))];
}

export function diagnosticReviewDisposition(check, declared, nodeIds = diagnosticCheckNodes(check)) {
  return declared.get(check.id) ??
    (check.kind === 'parallel_overlap' ? 'structural_review' : !nodeIds.length ? 'eval_review' : null);
}

function upstreamReads(direct, nodes) {
  const visited = new Set(direct);
  for (const id of visited) for (const read of nodes.get(id).reads) visited.add(read);
  return [...visited].filter(id => !direct.includes(id));
}

function replayPromptDiagnostic(raw, lookupBinding) {
  const { plan: input, expectedPlanFingerprint, sources } = fields(raw, ['plan', 'expectedPlanFingerprint', 'sources']);
  if (Buffer.byteLength(JSON.stringify(raw)) > PROMPT_ATTRIBUTION_EVIDENCE_BYTES) throw new Error('Diagnostic evidence too large');
  const { plan, planFingerprint } = preparePromptDiagnostic(input, lookupBinding);
  if (expectedPlanFingerprint !== planFingerprint || !Array.isArray(sources) || sources.length !== plan.diagnosticCases.length) {
    throw new Error('Prompt diagnostic plan or case coverage mismatch');
  }
  const artifacts = sources.map((source, index) => {
    const { artifact, expectedArtifactFingerprint } = fields(source, ['artifact', 'expectedArtifactFingerprint']);
    const replay = replaySystemArtifact(artifact);
    const { caseId, inputFingerprint } = plan.diagnosticCases[index];
    if (replay.fingerprint !== expectedArtifactFingerprint || replay.reference.systemId !== plan.systemId ||
        replay.reference.bindingFingerprint !== plan.baselineBindingFingerprint || replay.request.caseId !== caseId ||
        fingerprint(replay.request.input) !== inputFingerprint) throw new Error('Diagnostic artifact differs from its pinned case or binding');
    return replay;
  });
  const baseline = artifacts[0];
  const { required, nodes } = validateDiagnosticBinding(plan, baseline.plan);
  const reviewRules = new Map(plan.reviewChecks.map(({ checkId, disposition }) => [checkId, disposition]));
  const failedNodes = [];
  const observations = new Map();
  for (const { request: { caseId }, run } of artifacts) {
    for (const [eventIndex, event] of run.events.entries()) {
      if (event.type === 'failed') failedNodes.push({ caseId, nodeId: event.nodeId, reason: event.reason, eventIndex });
    }
    for (const { id, status, eventIndices } of run.evaluation?.checks ?? []) {
      if (!required.has(id) || status === 'passed') continue;
      const key = JSON.stringify([id, status]);
      if (!observations.has(key)) observations.set(key, []);
      const judge = run.judgments?.find(judgment => judgment.checkId === id);
      observations.get(key).push({ caseId, eventIndices, ...(judge?.status === 'unavailable' ? { judgeReason: judge.reason } : {}) });
    }
  }

  const failures = baseline.plan.checks.filter(check => required.has(check.id)).flatMap(check => {
    const nodeIds = diagnosticCheckNodes(check);
    const upstreamNodeIds = upstreamReads(nodeIds, nodes);
    const disposition = diagnosticReviewDisposition(check, reviewRules, nodeIds);
    const relevant = new Set([...nodeIds, ...upstreamNodeIds]);
    return ['failed', 'unavailable'].flatMap(status => {
      const cases = observations.get(JSON.stringify([check.id, status]));
      if (!cases) return [];
      const componentIds = status === 'failed' && !disposition
        ? plan.mutableComponents.filter(scope => relevant.has(scope.nodeId)).map(scope => scope.componentId) : [];
      return [{ checkId: check.id, kind: check.kind, status, nodeIds, upstreamNodeIds, cases, componentIds, disposition }];
    });
  });
  const decision = failedNodes.length || failures.some(entry => entry.status === 'unavailable') ? 'incomplete' :
    failures.some(entry => entry.disposition) ? 'review_required' :
    failures.some(entry => entry.componentIds.length) ? 'ready_for_proposals' : 'no_prompt_opportunity';
  const body = { schema: diagnosticReportSchema, planFingerprint, decision, failedNodes, failures,
    sources: artifacts.map(({ request: { caseId }, fingerprint }) => ({ caseId, fingerprint })) };
  return { plan, artifacts, report: { ...body, fingerprint: fingerprint(body) } };
}

export function diagnosePromptFailures(raw, lookupBinding) {
  return replayPromptDiagnostic(raw, lookupBinding).report;
}

export function verifyPromptDiagnosticEvidence(raw, lookupBinding) {
  const { report, expectedReportFingerprint, ...evidence } =
    fields(raw, ['plan', 'expectedPlanFingerprint', 'sources', 'report', 'expectedReportFingerprint']);
  const replay = replayPromptDiagnostic(evidence, lookupBinding);
  if (expectedReportFingerprint !== replay.report.fingerprint || !isDeepStrictEqual(report, replay.report)) {
    throw new Error('Prompt diagnosis differs from replay');
  }
  return replay;
}

export function verifyPromptDiagnostic(raw, lookupBinding) {
  const { report: { fingerprint, decision } } = verifyPromptDiagnosticEvidence(raw, lookupBinding);
  return { verified: true, fingerprint, decision };
}

export function preparePromptDiagnosticCandidates(raw, lookupBinding) {
  const parallel = raw && Object.hasOwn(raw, 'parallelStudies');
  const { diagnostic, proposals, minimumRepairedCases, maximumInvocations, parallelStudies } =
    fields(raw, ['diagnostic', 'proposals', 'minimumRepairedCases', 'maximumInvocations', ...(parallel ? ['parallelStudies'] : [])]);
  if (parallel) validatePromptStudyConcurrency(parallelStudies, Array.isArray(proposals) ? proposals.length : 0);
  return materializePromptDiagnosticCandidates(verifyPromptDiagnosticEvidence(diagnostic, lookupBinding), proposals,
    { minimumRepairedCases, maximumInvocations, parallelStudies });
}

export function materializePromptDiagnosticCandidates({ plan, artifacts, report }, proposals,
  { minimumRepairedCases, maximumInvocations, parallelStudies }) {
  if (report.decision !== 'ready_for_proposals' || !Array.isArray(proposals) || !proposals.length || proposals.length > 4) {
    throw new Error('Prompt proposals require actionable diagnostics and one to four scoped edits');
  }
  const { mutableComponents, schema: _schema, continuationFingerprint: _continuationFingerprint, ...policy } = plan;
  const baseline = artifacts[0];
  const byBinding = new Map([[policy.baselineBindingFingerprint, baseline]]);
  const candidates = proposals.map(raw => {
    const { id, componentId, replacement } = fields(raw, ['id', 'componentId', 'replacement']);
    const scope = mutableComponents.find(component => component.componentId === componentId);
    const checkIds = report.failures.filter(check => check.componentIds.includes(componentId)).map(check => check.checkId);
    if (!scope || !checkIds.length || typeof replacement !== 'string' || !replacement.isWellFormed() ||
        Buffer.byteLength(replacement) > 32_000) throw new Error('Prompt proposal must edit a component implicated by the diagnosis');
    const candidatePlan = readSystemPlan({ ...baseline.plan, nodes: baseline.plan.nodes.map(node => {
      if (node.id !== scope.nodeId) return node;
      const [prefix, , suffix] = promptFrame(node.instructions, scope);
      return { ...node, instructions: prefix + replacement + suffix };
    }) });
    const reference = systemBindingReference(candidatePlan, baseline.reference.driverSha256, baseline.reference.judgeSha256);
    const candidate = { plan: candidatePlan, reference };
    byBinding.set(reference.bindingFingerprint, candidate);
    return { intervention: { id, ...scope, candidateBindingFingerprint: reference.bindingFingerprint }, checkIds, ...candidate };
  });
  const cases = artifacts.map(({ request: { caseId, input } }) => ({ caseId, input }));
  const attribution = { schema: planSchema, ...policy, minimumRepairedCases, interventions: candidates.map(row => row.intervention) };
  const activeStudies = Math.min(parallelStudies ?? 1, candidates.length);
  const concurrency = activeStudies > 1 ? { schema: parallelExecutionPlanSchema, parallelStudies: activeStudies } :
    { schema: executionPlanSchema };
  const { plan: executionPlan, planFingerprint: executionPlanFingerprint } = preparePromptAttributionExecution({
    ...concurrency, attribution, cases, maximumInvocations,
  }, (_id, binding) => byBinding.get(binding));
  const body = { schema: 'open-evals-prompt-diagnostic-candidates-v1', diagnosticFingerprint: report.fingerprint,
    candidates, executionPlan, executionPlanFingerprint };
  return { ...body, fingerprint: fingerprint(body) };
}

export function textInputPins(text) {
  const pins = [fingerprint(text), fingerprint(text.trim())];
  try { pins.push(fingerprint(parseJsonWithUniqueKeys(text))); } catch { /* Plain text also has a pin. */ }
  return pins;
}

async function optimizedCandidate(attribution, optimizerProof, holdout = []) {
  const { route } = attribution.report;
  const baseline = attribution.studies[route.interventionId].record.sources.baseline[0];
  const { artifact, study } = await replayQualifiedImprovementStudy(optimizerProof);
  const { component, datasets, prompts } = artifact.plan;
  const baselineNode = baseline.plan.nodes.find(node => node.id === route.nodeId);
  if (!component || component.id !== route.componentId || component.start !== route.start || component.end !== route.end ||
      prompts.baseline !== baselineNode.instructions || textHash(prompts.baseline, 64) !== route.baselinePromptSha256) {
    throw new Error('Optimizer winner belongs to a different component or baseline');
  }
  const excludedIds = new Set(attribution.plan.protectedHoldout.map(row => row.caseId));
  const excludedInputs = new Set(attribution.plan.protectedHoldout.map(row => row.inputFingerprint));
  for (const { input } of holdout) {
    if (typeof input === 'string') for (const pin of textInputPins(input)) excludedInputs.add(pin);
  }
  for (const row of Object.values(datasets).flat()) {
    if (excludedIds.has(row.id) || textInputPins(row.input).some(pin => excludedInputs.has(pin))) {
      throw new Error('Optimizer study used a protected graph holdout case');
    }
  }

  const instructions = artifact.result.holdoutCandidate.prompt;
  const plan = readSystemPlan({ ...baseline.plan, nodes: baseline.plan.nodes.map(node => node.id === route.nodeId
    ? { ...node, instructions } : node) });
  const reference = systemBindingReference(plan, baseline.reference.driverSha256, baseline.reference.judgeSha256);
  const candidate = { plan, reference };
  verifyIntervention(baseline, candidate, route);
  const optimizer = { ...study, artifactFingerprint: artifact.fingerprint, promptSha256: textHash(instructions, 64) };
  return { candidate, optimizer };
}

export async function preparePromptAttributionCandidate(raw, lookupBinding) {
  const { attribution, optimizerStudy } = fields(raw, ['attribution', 'optimizerStudy']);
  const verified = verifyPromptAttribution(attribution);
  if (verified.decision !== 'route_ready') throw new Error('An attributed candidate requires one verified route');
  if (lookupBinding) preparePromptAttribution(attribution.plan, lookupBinding);
  const { candidate, optimizer } = await optimizedCandidate(attribution, optimizerStudy);
  const body = { schema: 'open-evals-prompt-attribution-candidate-v1', attributionReportFingerprint: verified.fingerprint,
    optimizer, candidate };
  return { ...body, fingerprint: fingerprint(body) };
}

export async function preparePromptAttributionQualification(raw, lookupBinding) {
  const hasOptimizer = Boolean(raw && Object.hasOwn(raw, 'optimizerStudy'));
  const { attribution, study: input, minimumHoldoutRepairs, optimizerStudy } =
    fields(raw, ['attribution', 'study', 'minimumHoldoutRepairs', ...(hasOptimizer ? ['optimizerStudy'] : [])]);
  const verified = verifyPromptAttribution(attribution);
  const study = readSystemStudyPlan(input);
  const { systemId, baselineBindingFingerprint, protectedHoldout } = attribution.plan;
  if (verified.decision !== 'route_ready' || study.systemId !== systemId ||
      study.baselineBindingFingerprint !== baselineBindingFingerprint ||
      !Number.isSafeInteger(minimumHoldoutRepairs) || minimumHoldoutRepairs < 1 || minimumHoldoutRepairs > protectedHoldout.length) {
    throw new Error('Qualification requires a verified route, the original graph and a valid repair minimum');
  }
  const holdout = study.cases.map(({ caseId, input }) => ({ caseId, inputFingerprint: fingerprint(input) }));
  if (!isDeepStrictEqual(holdout, protectedHoldout)) throw new Error('Qualification requires the original protected holdout');
  const route = attribution.report.route;
  let optimizer;
  if (hasOptimizer) {
    const projected = await optimizedCandidate(attribution, optimizerStudy, study.cases);
    if (study.candidateBindingFingerprint !== projected.candidate.reference.bindingFingerprint) {
      throw new Error('Qualification candidate differs from the verified optimizer winner');
    }
    optimizer = projected.optimizer;
  }
  if (lookupBinding) {
    preparePromptAttribution(attribution.plan, lookupBinding);
    const baseline = lookupBinding(systemId, baselineBindingFingerprint);
    const candidate = lookupBinding(systemId, study.candidateBindingFingerprint);
    verifyIntervention(baseline, candidate, route);
    systemStudyInvocationLimit(study, baseline, candidate);
  }
  const plan = {
    schema: hasOptimizer ? 'open-evals-prompt-attribution-qualification-plan-v2' : 'open-evals-prompt-attribution-qualification-plan-v1',
    attributionReportFingerprint: verified.fingerprint,
    studyFingerprint: systemStudyPlanFingerprint(study),
    minimumHoldoutRepairs,
    ...(optimizer ? { optimizer } : {}),
  };
  return { plan, planFingerprint: fingerprint(plan), study };
}

export function* systemProviderReceipts(run) {
  for (const event of run.events) {
    if (event.type === 'completed') yield event.receipt;
  }
  for (const judgment of run.judgments ?? []) {
    const receipts = [judgment.receipt, judgment.fallback?.primaryReceipt,
      ...(judgment.council?.votes ?? []).map(vote => vote.receipt)];
    for (const receipt of receipts) {
      if (receipt) yield receipt;
    }
  }
}

export function* systemStudyProviderReceipts(record) {
  for (const arm of Object.values(record.sources)) {
    for (const { run } of arm) yield* systemProviderReceipts(run);
  }
  for (const repeatability of Object.values(record.repeatability ?? {})) {
    for (const trial of repeatability?.trials ?? []) if (trial.outcome === 'receipt') yield trial.receipt;
  }
}

export const providerReceiptKey = ({ provider, requestId }) => JSON.stringify([provider, requestId]);

export async function qualifyPromptAttribution(raw, lookupBinding) {
  const hasOptimizer = Boolean(raw && Object.hasOwn(raw, 'optimizerStudy'));
  const { attribution, expectedPlanFingerprint, minimumHoldoutRepairs, study, optimizerStudy } =
    fields(raw, ['attribution', 'expectedPlanFingerprint', 'minimumHoldoutRepairs', 'study', ...(hasOptimizer ? ['optimizerStudy'] : [])]);
  const { record, expectedRecordFingerprint } = fields(study, ['record', 'expectedRecordFingerprint']);
  const { plan, planFingerprint } = await preparePromptAttributionQualification({ attribution, study: record?.study,
    minimumHoldoutRepairs, ...(hasOptimizer ? { optimizerStudy } : {}) }, lookupBinding);
  if (expectedPlanFingerprint !== planFingerprint) throw new Error('Qualification plan differs from its retained fingerprint');
  const release = await createSystemStudyRelease({ record, expectedStudyFingerprint: plan.studyFingerprint, expectedRecordFingerprint });
  const { baseline, candidate } = record.sources;
  const { route } = attribution.report;
  if (verifyIntervention(baseline[0], candidate[0], route) !== route.baselinePromptSha256) {
    throw new Error('Qualified candidate differs from the selected prompt scope');
  }
  const used = new Set(Object.values(attribution.studies).flatMap(({ record }) => Array.from(systemStudyProviderReceipts(record), providerReceiptKey)));
  const optimizerResponses = new Set(hasOptimizer ? Object.values(optimizerStudy.record.sources).flatMap(artifact =>
    artifact.accounting.filter(event => event.type === 'provider-usage').map(event => event.responseId)) : []);
  for (const receipt of systemStudyProviderReceipts(record)) {
    const key = providerReceiptKey(receipt);
    if (used.has(key) || optimizerResponses.has(receipt.requestId)) throw new Error('Qualification reuses a provider response');
    used.add(key);
  }

  const repaired = [];
  const review = [];
  const dispositions = new Map(attribution.plan.reviewChecks.map(check => [check.checkId, check.disposition]));
  const targeted = new Set(route.checkIds);
  for (const [index, { caseId }] of record.study.cases.entries()) {
    const oldChecks = baseline[index].run.evaluation ? requiredOutcomes(baseline[index]) : [];
    const newChecks = new Map(candidate[index].run.evaluation ? requiredOutcomes(candidate[index]) : []);
    for (const [checkId, status] of oldChecks) {
      const revised = newChecks.get(checkId);
      if (targeted.has(checkId) && status === 'failed' && revised === 'passed') repaired.push({ caseId, checkId });
      if (dispositions.has(checkId) && (status === 'failed' || revised === 'failed')) {
        review.push({ caseId, checkId, disposition: dispositions.get(checkId) });
      }
    }
  }
  const repairedCases = new Set(repaired.map(item => item.caseId)).size;
  const reasons = [
    ...(release.decision === 'fail' ? ['holdout_release_failed'] : []),
    ...(repairedCases < minimumHoldoutRepairs ? ['insufficient_holdout_repairs'] : []),
    ...(review.length ? ['holdout_review_required'] : []),
  ];
  const report = {
    schema: hasOptimizer ? 'open-evals-prompt-attribution-qualification-v2' : 'open-evals-prompt-attribution-qualification-v1', plan, planFingerprint,
    holdoutRecordFingerprint: release.studyRecordFingerprint, releaseFingerprint: release.fingerprint,
    decision: reasons.length ? 'fail' : 'pass', reasons, repaired, review,
  };
  return { ...report, fingerprint: fingerprint(report) };
}

export async function verifyPromptAttributionQualification(raw, lookupBinding) {
  const { input, report, expectedReportFingerprint } = fields(raw, ['input', 'report', 'expectedReportFingerprint']);
  const reconstructed = await qualifyPromptAttribution(input, lookupBinding);
  if (expectedReportFingerprint !== reconstructed.fingerprint || !isDeepStrictEqual(report, reconstructed)) {
    throw new Error('Prompt attribution qualification differs from replay');
  }
  return { verified: true, fingerprint: reconstructed.fingerprint, planFingerprint: reconstructed.planFingerprint,
    decision: reconstructed.decision };
}
