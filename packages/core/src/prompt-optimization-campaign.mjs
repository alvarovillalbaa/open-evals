import { isDeepStrictEqual } from 'node:util';
import { stableHash } from './hash.ts';
import { diagnosePromptFailures, diagnosticReviewDisposition, preparePromptDiagnostic,
  providerReceiptKey, systemProviderReceipts, systemStudyProviderReceipts } from './prompt-attribution.mjs';
import { preparePromptOptimizationRoundContext, replayPromptOptimizationRound,
  SCOPED_PROMPT_PROPOSAL_SCHEMA } from './prompt-proposal-review.mjs';
import { countSystemJudgments } from './system-run.ts';

const planSchema = 'open-evals-prompt-optimization-campaign-plan-v1';
const frontierSchema = 'open-evals-prompt-optimization-campaign-plan-v2';
const recordSchema = 'open-evals-prompt-optimization-campaign-v1';
const maxRounds = 8;
const maxRoundInvocations = 514;
const fingerprint = value => stableHash(value, 64);

function fields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error('Invalid prompt optimization campaign fields');
  }
  return value;
}

function rankComponents(report, tried = []) {
  const available = new Map();
  const excluded = new Set(tried);
  for (const failure of report.failures) {
    for (const id of failure.componentIds) {
      if (excluded.has(id)) continue;
      if (!available.has(id)) available.set(id, { id, cases: new Set(), observations: 0 });
      const entry = available.get(id);
      for (const { caseId } of failure.cases) entry.cases.add(caseId);
      entry.observations += failure.cases.length;
    }
  }
  return [...available.values()].sort((left, right) =>
    right.cases.size - left.cases.size || right.observations - left.observations ||
    (left.id === right.id ? 0 : left.id < right.id ? -1 : 1))
    .map(({ id }) => id);
}

function scopedRound(round, componentIds) {
  return { ...round, proposal: { ...round.proposal, schema: SCOPED_PROMPT_PROPOSAL_SCHEMA, componentIds } };
}

function prepare(raw, lookupBinding) {
  const { plan: input, diagnostic } = fields(raw, ['plan', 'diagnostic']);
  const { schema, round, maximumRounds, maximumInvocations } =
    fields(input, ['schema', 'round', 'maximumRounds', 'maximumInvocations']);
  if (![planSchema, frontierSchema].includes(schema) || !Number.isSafeInteger(maximumRounds) || maximumRounds < 1 || maximumRounds > maxRounds ||
      !Number.isSafeInteger(maximumInvocations) || maximumInvocations > maxRoundInvocations * maximumRounds) {
    throw new Error('Invalid prompt optimization campaign limits');
  }
  let first = preparePromptOptimizationRoundContext({ plan: round, diagnostic }, lookupBinding);
  const { componentIds, maximumProposals } = first.plan.proposal;
  if (schema === frontierSchema) {
    const batch = rankComponents(first.preparedProposal.diagnosis.report).slice(0, maximumProposals);
    if (componentIds && !isDeepStrictEqual(componentIds, batch)) throw new Error('The initial component batch differs from the campaign policy');
    if (!componentIds) first = preparePromptOptimizationRoundContext({ plan: scopedRound(first.plan, batch), diagnostic });
  } else if (componentIds) throw new Error('Scoped proposal batches require a version 2 campaign');
  if (maximumInvocations < first.plan.proposal.maximumInvocations + 2) {
    throw new Error('Campaign budget must cover the approved first round and both review-stage calls');
  }
  const plan = { schema, round: first.plan, maximumRounds, maximumInvocations };
  return { plan, planFingerprint: fingerprint(plan), first };
}

export function preparePromptOptimizationCampaign(raw, lookupBinding) {
  const { plan, planFingerprint, first } = prepare(raw, lookupBinding);
  return { plan, planFingerprint, firstRoundPlanFingerprint: first.planFingerprint };
}

function requiredOutcomes(artifact) {
  return artifact.run.evaluation?.checks.filter(({ severity }) => severity === 'required')
    .map(({ id, status }) => [id, status]);
}

function baselineMatches(round, artifacts) {
  const reference = artifacts.map(requiredOutcomes);
  return Object.values(round.execution.studies).every(({ record }) =>
    isDeepStrictEqual(record.sources.baseline.map(requiredOutcomes), reference));
}

function rebasedComponents(diagnostic, original, candidate, intervention) {
  const { nodeId, componentId, end } = intervention;
  const previous = original.nodes.find(node => node.id === nodeId).instructions;
  const revised = candidate.nodes.find(node => node.id === nodeId).instructions;
  const shift = revised.length - previous.length;
  return diagnostic.mutableComponents.map(scope => {
    if (scope.nodeId !== nodeId) return scope;
    if (scope.componentId === componentId) return { ...scope, end: scope.end + shift };
    if (scope.start >= end) return { ...scope, start: scope.start + shift, end: scope.end + shift };
    return scope;
  }).filter(scope => scope.start < scope.end);
}

function diagnosticProof(plan, artifacts, report) {
  return { plan, expectedPlanFingerprint: report.planFingerprint, report, expectedReportFingerprint: report.fingerprint,
    sources: artifacts.map(artifact => ({ artifact, expectedArtifactFingerprint: artifact.fingerprint })) };
}

function scheduleNext(prepared, state, round, diagnosis, tried) {
  const frontier = prepared.plan.schema === frontierSchema;
  const { plan: diagnosticPlan, artifacts, report } = diagnosis;
  const ranked = rankComponents(report, tried);
  if (frontier && !ranked.length) return { decision: 'frontier_exhausted', next: null };
  if (state.rounds.length + 1 === prepared.plan.maximumRounds) return { decision: 'round_limit_reached', next: null };
  const first = prepared.plan.round.proposal;
  const remaining = prepared.plan.maximumInvocations - state.invocationLimit - round.invocationLimit;
  const maximumInvocations = Math.min(first.maximumInvocations, remaining - 2);
  const graph = artifacts[0].plan;
  const perCandidate = 2 * artifacts.length * (graph.nodes.length + countSystemJudgments(graph));
  const maximumProposals = Math.min(first.maximumProposals, ranked.length, Math.floor(maximumInvocations / perCandidate));
  if (maximumProposals < 1) return { decision: 'budget_exhausted', next: null };
  const { parallelStudies: maximumParallelStudies, ...template } = first;
  const parallelStudies = Math.min(maximumProposals, maximumParallelStudies ?? 1);
  const proposal = { ...template, diagnosticFingerprint: report.fingerprint, maximumInvocations, maximumProposals,
    ...(parallelStudies > 1 ? { parallelStudies } : {}) };
  const plan = { ...prepared.plan.round, proposal };
  const next = preparePromptOptimizationRoundContext({ plan: frontier ? scopedRound(plan, ranked.slice(0, maximumProposals)) : plan,
    diagnostic: diagnosticProof(diagnosticPlan, artifacts, report) });
  return { decision: 'ready', next };
}

function nextRound(prepared, state, round, winner) {
  const priorDiagnosis = state.next.preparedProposal.diagnosis;
  const { plan: diagnosticPlan, artifacts: [previous] } = priorDiagnosis;
  const artifacts = round.execution.studies[winner.intervention.id].record.sources.candidate;
  const mutableComponents = rebasedComponents(diagnosticPlan, previous.plan, winner.plan, winner.intervention);
  if (!mutableComponents.length) {
    const allPassing = artifacts.every(artifact => artifact.run.evaluation.passed);
    return { decision: allPassing ? 'converged' : 'no_prompt_opportunity', next: null };
  }
  const { plan, planFingerprint } = preparePromptDiagnostic({
    ...diagnosticPlan, mutableComponents, baselineBindingFingerprint: winner.reference.bindingFingerprint,
  });
  const evidence = { plan, expectedPlanFingerprint: planFingerprint,
    sources: artifacts.map(artifact => ({ artifact, expectedArtifactFingerprint: artifact.fingerprint })) };
  const report = diagnosePromptFailures(evidence);
  if (report.decision !== 'ready_for_proposals') {
    return { decision: report.failures.length === 0 && report.decision === 'no_prompt_opportunity' ? 'converged' : report.decision, next: null };
  }
  return scheduleNext(prepared, state, round, { plan, artifacts, report }, []);
}

function initialState(prepared) {
  const { plan, reference } = prepared.first.preparedProposal.diagnosis.artifacts[0];
  return { rounds: [], invocationLimit: 0, incumbent: { plan, reference }, visited: [reference.bindingFingerprint], tried: [],
    decision: 'ready', next: prepared.first };
}

export function* promptRoundProviderReceipts(round) {
  yield* systemProviderReceipts(round.review.generator.run);
  if (round.review.reviewer) yield* systemProviderReceipts(round.review.reviewer.run);
  for (const { record } of Object.values(round.execution?.studies ?? {})) yield* systemStudyProviderReceipts(record);
}

function frontierBlock(prepared, state, round, diagnosis) {
  const seen = new Set(prepared.first.preparedProposal.diagnosis.artifacts
    .flatMap(({ run }) => Array.from(systemProviderReceipts(run), providerReceiptKey)));
  for (const earlier of state.rounds) {
    for (const receipt of promptRoundProviderReceipts(earlier)) seen.add(providerReceiptKey(receipt));
  }
  for (const receipt of promptRoundProviderReceipts(round)) {
    const pin = providerReceiptKey(receipt);
    if (seen.has(pin)) return 'receipt_reused';
    seen.add(pin);
  }
  if (round.execution && !baselineMatches(round, diagnosis.artifacts)) return 'baseline_drift';
  const declared = new Map(diagnosis.plan.reviewChecks.map(({ checkId, disposition }) => [checkId, disposition]));
  const blocked = new Set(diagnosis.artifacts[0].plan.checks.filter(check =>
    check.severity === 'required' && diagnosticReviewDisposition(check, declared)).map(check => check.id));
  if (round.execution?.report?.interventions.some(result => result.regressed.some(({ checkId }) => blocked.has(checkId)))) {
    return 'review_required';
  }
  return null;
}

export function advancePromptOptimizationCampaign(prepared, state, round) {
  if (!state.next || state.next.planFingerprint !== round.planFingerprint ||
      state.invocationLimit + round.invocationLimit > prepared.plan.maximumInvocations) {
    throw new Error('Round differs from the campaign continuation or exceeds the invocation budget');
  }
  const diagnosis = state.next.preparedProposal.diagnosis;
  const frontier = prepared.plan.schema === frontierSchema;
  let incumbent = state.incumbent, visited = state.visited, tried = state.tried;
  let decision = round.decision, next = null;
  const blocked = frontier ? frontierBlock(prepared, state, round, diagnosis) : null;
  if (blocked) decision = blocked;
  else if (round.selection) {
    const winner = round.review.accepted.candidates.find(row => row.intervention.id === round.selection.interventionId);
    if (!frontier && !baselineMatches(round, diagnosis.artifacts)) decision = 'baseline_drift';
    else if (visited.includes(winner.reference.bindingFingerprint)) decision = 'cycle_detected';
    else {
      ({ decision, next } = nextRound(prepared, state, round, winner));
      incumbent = { plan: winner.plan, reference: winner.reference };
      visited = [...visited, incumbent.reference.bindingFingerprint];
      tried = [];
    }
  } else if (frontier && ['no_proposals', 'rejected', 'insufficient_evidence'].includes(decision)) {
    tried = [...tried, ...round.plan.proposal.componentIds];
    ({ decision, next } = scheduleNext(prepared, state, round, diagnosis, tried));
  }
  return { rounds: [...state.rounds, round], invocationLimit: state.invocationLimit + round.invocationLimit,
    incumbent, visited, tried, decision, next };
}

export function snapshotPromptOptimizationCampaign({ plan, planFingerprint }, state) {
  const { rounds, invocationLimit, incumbent, decision, next } = state;
  const body = { schema: recordSchema, plan, planFingerprint, rounds, invocationLimit,
    incumbent: incumbent.reference, decision, nextRoundPlanFingerprint: next?.planFingerprint ?? null };
  return { ...body, fingerprint: fingerprint(body) };
}

function replay(prepared, record, expectedRecordFingerprint) {
  if (!Array.isArray(record?.rounds) || record.rounds.length < 1 || record.rounds.length > prepared.plan.maximumRounds) {
    throw new Error('Invalid prompt campaign archive coverage');
  }
  let state = initialState(prepared);
  for (const archived of record.rounds) {
    if (!state.next) throw new Error('A finished prompt campaign contains an extra round');
    const verified = replayPromptOptimizationRound(state.next, archived, archived?.fingerprint);
    state = advancePromptOptimizationCampaign(prepared, state, verified);
  }
  const reconstructed = snapshotPromptOptimizationCampaign(prepared, state);
  if (expectedRecordFingerprint !== reconstructed.fingerprint || !isDeepStrictEqual(record, reconstructed)) {
    throw new Error('Prompt optimization campaign differs from replay');
  }
  return state;
}

export function preparePromptOptimizationCampaignRun(raw, lookupBinding) {
  const keys = ['plan', 'diagnostic', 'expectedPlanFingerprint'];
  if (raw && Object.hasOwn(raw, 'resume')) keys.push('resume');
  const { expectedPlanFingerprint, resume, ...input } = fields(raw, keys);
  const prepared = prepare(input, lookupBinding);
  if (expectedPlanFingerprint !== prepared.planFingerprint) throw new Error('Prompt campaign plan pin mismatch');
  let state = initialState(prepared);
  if (resume !== undefined) {
    const { record, expectedRecordFingerprint } = fields(resume, ['record', 'expectedRecordFingerprint']);
    state = replay(prepared, record, expectedRecordFingerprint);
  }
  return { prepared, state };
}

export function replayPromptOptimizationCampaignEvidence(raw) {
  const { record, diagnostic, expectedPlanFingerprint, expectedRecordFingerprint } =
    fields(raw, ['record', 'diagnostic', 'expectedPlanFingerprint', 'expectedRecordFingerprint']);
  return preparePromptOptimizationCampaignRun({ plan: record?.plan, diagnostic, expectedPlanFingerprint,
    resume: { record, expectedRecordFingerprint } });
}

export function verifyPromptOptimizationCampaign(raw) {
  const { state } = replayPromptOptimizationCampaignEvidence(raw);
  return { verified: true, fingerprint: raw.record.fingerprint, decision: state.decision, rounds: state.rounds.length,
    invocationLimit: state.invocationLimit, incumbent: state.incumbent.reference };
}
