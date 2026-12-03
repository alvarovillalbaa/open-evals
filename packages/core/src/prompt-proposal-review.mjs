import { isDeepStrictEqual } from 'node:util';
import { stableHash } from './hash.ts';
import { materializePromptDiagnosticCandidates, validatePromptStudyConcurrency,
  verifyPromptAttributionExecution, verifyPromptDiagnosticEvidence } from './prompt-attribution.mjs';
import { countSystemJudgments, readSystemArtifactRequest, replaySystemArtifact } from './system-run.ts';

const planSchema = 'open-evals-prompt-proposal-plan-v1';
export const SCOPED_PROMPT_PROPOSAL_SCHEMA = 'open-evals-prompt-proposal-plan-v2';
const recordSchema = 'open-evals-prompt-proposal-review-v1';
const roundPlanSchema = 'open-evals-prompt-optimization-round-plan-v1';
const roundRecordSchema = 'open-evals-prompt-optimization-round-v1';
const fingerprint = value => stableHash(value, 64);
const reviewReasons = ['acceptable', 'unsupported_change', 'instruction_conflict', 'insufficient_evidence'];

function fields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error('Invalid prompt proposal fields');
  }
  return value;
}

function roleRequest(binding, caseId, input) {
  return readSystemArtifactRequest({ ...binding, caseId, input });
}

function readBinding(value) {
  fields(value, ['systemId', 'bindingFingerprint']);
  const { systemId, bindingFingerprint } = roleRequest(value, 'binding', null);
  return { systemId, bindingFingerprint };
}

export function validatePromptProposalRole(graph) {
  const [node] = graph.nodes;
  if (graph.nodes.length !== 1 || graph.outputs.length !== 1 || graph.outputs[0] !== node.id ||
      graph.checks?.length || node.kind !== 'llm' || !node.receiveInput || node.toolEvidence ||
      node.output.type !== 'object') throw new Error('Prompt proposal roles require one unevaluated LLM with an object output');
}

function prepare(raw, lookupBinding) {
  const { plan: input, diagnostic } = fields(raw, ['plan', 'diagnostic']);
  const scoped = input?.schema === SCOPED_PROMPT_PROPOSAL_SCHEMA;
  const parallel = input && Object.hasOwn(input, 'parallelStudies');
  const { schema, diagnosticFingerprint, generator, reviewer, maximumProposals, minimumRepairedCases, maximumInvocations, componentIds,
    parallelStudies } =
    fields(input, ['schema', 'diagnosticFingerprint', 'generator', 'reviewer', 'maximumProposals',
      'minimumRepairedCases', 'maximumInvocations', ...(scoped ? ['componentIds'] : []), ...(parallel ? ['parallelStudies'] : [])]);
  const diagnosis = verifyPromptDiagnosticEvidence(diagnostic, lookupBinding);
  const { plan: diagnosticPlan, artifacts, report } = diagnosis;
  const baseline = artifacts[0].plan;
  const relevant = new Set(report.failures.flatMap(failure => failure.componentIds));
  const cases = diagnosticPlan.diagnosticCases.length;
  const maximumPairedCalls = 2 * cases * (baseline.nodes.length + countSystemJudgments(baseline)) * maximumProposals;
  if ((!scoped && schema !== planSchema) || report.decision !== 'ready_for_proposals' || report.fingerprint !== diagnosticFingerprint ||
      !Number.isSafeInteger(maximumProposals) || maximumProposals < 1 || maximumProposals > Math.min(4, relevant.size) ||
      !Number.isSafeInteger(minimumRepairedCases) || minimumRepairedCases < 1 || minimumRepairedCases > cases ||
      !Number.isSafeInteger(maximumInvocations) || maximumInvocations < maximumPairedCalls || maximumInvocations > 512) {
    throw new Error('Prompt proposal plan differs from the sealed diagnosis or exceeds its budget');
  }
  if (scoped && (!Array.isArray(componentIds) || componentIds.length !== maximumProposals ||
      new Set(componentIds).size !== componentIds.length || !componentIds.every(id => relevant.has(id)))) {
    throw new Error('Prompt proposal component selection differs from the diagnosis');
  }
  if (parallel) validatePromptStudyConcurrency(parallelStudies, maximumProposals);
  const plan = { schema, diagnosticFingerprint, generator: readBinding(generator), reviewer: readBinding(reviewer),
    maximumProposals, minimumRepairedCases, maximumInvocations, ...(scoped ? { componentIds: [...componentIds] } : {}),
    ...(parallel ? { parallelStudies } : {}) };
  if (plan.generator.bindingFingerprint === plan.reviewer.bindingFingerprint) {
    throw new Error('Prompt generation and review require separate bindings');
  }
  if (lookupBinding) {
    for (const { systemId, bindingFingerprint } of [plan.generator, plan.reviewer]) {
      validatePromptProposalRole(lookupBinding(systemId, bindingFingerprint).plan);
    }
  }
  const prompts = new Map(baseline.nodes.map(node => [node.id, node.instructions]));
  const scopes = scoped ? componentIds.map(id => diagnosticPlan.mutableComponents.find(scope => scope.componentId === id)) :
    diagnosticPlan.mutableComponents.filter(scope => relevant.has(scope.componentId));
  const selected = scoped ? new Set(componentIds) : relevant;
  const components = scopes.map(scope => ({
    componentId: scope.componentId, nodeId: scope.nodeId, currentText: prompts.get(scope.nodeId).slice(scope.start, scope.end),
    checkIds: report.failures.filter(failure => failure.componentIds.includes(scope.componentId)).map(failure => failure.checkId),
  }));
  const failures = report.failures.filter(failure => failure.componentIds.some(id => selected.has(id))).map(failure => ({
    checkId: failure.checkId, kind: failure.kind, nodeIds: failure.nodeIds, upstreamNodeIds: failure.upstreamNodeIds,
    failedCases: failure.cases.length,
  }));
  const generatorRequest = roleRequest(plan.generator, 'prompt-proposal', {
    schema: 'open-evals-prompt-proposer-input-v1', maximumProposals, components, failures,
  });
  return { plan, planFingerprint: fingerprint(plan), diagnosis, generatorRequest };
}

export function preparePromptProposal(raw, lookupBinding) {
  const { plan, planFingerprint } = prepare(raw, lookupBinding);
  return { plan, planFingerprint };
}

export function preparePromptProposalRun(raw, lookupBinding) {
  const { expectedPlanFingerprint, ...input } = fields(raw, ['plan', 'diagnostic', 'expectedPlanFingerprint']);
  const prepared = prepare(input, lookupBinding);
  if (expectedPlanFingerprint !== prepared.planFingerprint) throw new Error('Prompt proposal plan pin mismatch');
  return prepared;
}

function roleOutput(raw, request) {
  const artifact = replaySystemArtifact(raw);
  validatePromptProposalRole(artifact.plan);
  if (!isDeepStrictEqual(artifact.request, request)) throw new Error('Prompt proposal artifact differs from the sealed role input');
  if (artifact.run.status === 'completed') {
    const output = artifact.run.outputs[0].output;
    assertRoleOutput(output, request.caseId);
    return { output };
  }
  return { failure: artifact.run.events.some(event => event.type === 'failed' && event.reason === 'invalid_output')
    ? 'invalid' : 'unavailable' };
}

function assertRoleOutput(output, caseId) {
  const isProposal = caseId === 'prompt-proposal';
  const key = isProposal ? 'proposals' : 'verdicts';
  const rows = fields(output, [key])[key];
  if (!Array.isArray(rows) || rows.length > 4) throw new Error('Invalid prompt role response');
  for (const row of rows) {
    fields(row, isProposal ? ['id', 'componentId', 'replacement'] : ['id', 'bindingFingerprint', 'decision', 'reason']);
    if (typeof row.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(row.id)) {
      throw new Error('Invalid prompt role response ID');
    }
    if (isProposal) {
      if (typeof row.componentId !== 'string' || !/^[\w.-]{1,128}$/.test(row.componentId) ||
          typeof row.replacement !== 'string' || !row.replacement.isWellFormed() || Buffer.byteLength(row.replacement) > 32_000) {
        throw new Error('Invalid prompt proposal response');
      }
    } else if (typeof row.bindingFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(row.bindingFingerprint) ||
        !['accept', 'reject'].includes(row.decision) || !reviewReasons.includes(row.reason)) {
      throw new Error('Invalid prompt review response');
    }
  }
}

export function projectPromptProposalReceipt(receipt, caseId) {
  try {
    assertRoleOutput(receipt?.output, caseId);
    return receipt;
  } catch {
    return { ...receipt, output: null };
  }
}

export function evaluatePromptProposalGeneration(prepared, generator) {
  const { output, failure } = roleOutput(generator, prepared.generatorRequest);
  if (failure) return { decision: `generator_${failure}` };
  let proposals, candidates;
  try {
    ({ proposals } = output);
    if (proposals.length > prepared.plan.maximumProposals || (prepared.plan.componentIds &&
        proposals.some(proposal => !prepared.plan.componentIds.includes(proposal.componentId)))) {
      throw new Error('Invalid proposal count or component scope');
    }
    if (proposals.length === 0) return { decision: 'no_proposals' };
    ({ candidates } = materializePromptDiagnosticCandidates(prepared.diagnosis, proposals, prepared.plan));
  } catch {
    return { decision: 'generator_invalid' };
  }
  const originals = new Map(prepared.generatorRequest.input.components.map(component => [component.componentId, component.currentText]));
  const reviewerRequest = roleRequest(prepared.plan.reviewer, 'prompt-review', {
    schema: 'open-evals-prompt-reviewer-input-v1', generatorArtifactFingerprint: generator.fingerprint,
    failures: prepared.generatorRequest.input.failures,
    candidates: candidates.map(({ intervention, checkIds }, index) => ({
      id: intervention.id, componentId: intervention.componentId, checkIds,
      bindingFingerprint: intervention.candidateBindingFingerprint, currentText: originals.get(intervention.componentId),
      replacement: proposals[index].replacement,
    })),
  });
  return { reviewerRequest, proposals };
}

function readVerdicts(output, request) {
  const { verdicts } = output;
  const expected = new Map(request.input.candidates.map(candidate => [candidate.id, candidate.bindingFingerprint]));
  if (verdicts.length !== expected.size) throw new Error('Incomplete prompt proposal review');
  return verdicts.map(({ id, bindingFingerprint, decision, reason }) => {
    if (!expected.has(id) || bindingFingerprint !== expected.get(id) || (decision === 'accept') !== (reason === 'acceptable')) {
      throw new Error('Invalid prompt proposal verdict');
    }
    expected.delete(id);
    return { id, bindingFingerprint, decision, reason };
  });
}

function completedReceipt(artifact) {
  return artifact.run.events.find(event => event.type === 'completed')?.receipt;
}

export function collectPromptProposalReview(prepared, generator, reviewer, generation) {
  const { plan, planFingerprint } = prepared;
  let { decision, reviewerRequest, proposals } = generation;
  let verdicts = [], accepted = null;
  if (reviewerRequest) {
    const { output, failure } = roleOutput(reviewer, reviewerRequest);
    if (failure) decision = `reviewer_${failure}`;
    else {
      try {
        const proposalReceipt = completedReceipt(generator);
        const reviewReceipt = completedReceipt(reviewer);
        if (proposalReceipt.provider === reviewReceipt.provider && proposalReceipt.requestId === reviewReceipt.requestId) {
          throw new Error('Reviewer reused the proposer response ID');
        }
        verdicts = readVerdicts(output, reviewerRequest);
      } catch {
        decision = 'reviewer_invalid';
      }
      if (!decision) {
        const approved = new Set(verdicts.filter(verdict => verdict.decision === 'accept').map(verdict => verdict.id));
        const selected = proposals.filter(proposal => approved.has(proposal.id));
        if (selected.length) accepted = materializePromptDiagnosticCandidates(prepared.diagnosis, selected, plan);
        decision = accepted ? 'ready_for_execution' : 'rejected';
      }
    }
  } else if (reviewer !== null) {
    throw new Error('Unexpected review artifact without valid proposals');
  }
  const body = { schema: recordSchema, plan, planFingerprint, generator, reviewer, verdicts, decision, accepted };
  return { ...body, fingerprint: fingerprint(body) };
}

export function verifyPromptProposalReview(raw) {
  const { record, diagnostic, expectedPlanFingerprint, expectedRecordFingerprint } =
    fields(raw, ['record', 'diagnostic', 'expectedPlanFingerprint', 'expectedRecordFingerprint']);
  const prepared = preparePromptProposalRun({ plan: record?.plan, diagnostic, expectedPlanFingerprint });
  const reconstructed = replayPromptProposalReview(prepared, record, expectedRecordFingerprint);
  return { verified: true, fingerprint: reconstructed.fingerprint, decision: reconstructed.decision };
}

export function replayPromptProposalReview(prepared, record, expectedRecordFingerprint) {
  const { generator, reviewer } = record;
  const generation = evaluatePromptProposalGeneration(prepared, generator);
  const reconstructed = collectPromptProposalReview(prepared, generator, reviewer, generation);
  if (expectedRecordFingerprint !== reconstructed.fingerprint || !isDeepStrictEqual(record, reconstructed)) {
    throw new Error('Prompt proposal review differs from replay');
  }
  return reconstructed;
}

export function preparePromptOptimizationRoundContext(raw, lookupBinding) {
  const { plan: input, diagnostic } = fields(raw, ['plan', 'diagnostic']);
  const { schema, proposal } = fields(input, ['schema', 'proposal']);
  if (schema !== roundPlanSchema) throw new Error('Expected a sealed prompt optimization round plan');
  const preparedProposal = prepare({ plan: proposal, diagnostic }, lookupBinding);
  const plan = { schema, proposal: preparedProposal.plan };
  return { plan, planFingerprint: fingerprint(plan), preparedProposal };
}

export function preparePromptOptimizationRound(raw, lookupBinding) {
  const { plan, planFingerprint, preparedProposal } = preparePromptOptimizationRoundContext(raw, lookupBinding);
  return { plan, planFingerprint, proposalPlanFingerprint: preparedProposal.planFingerprint };
}

export function preparePromptOptimizationRoundRun(raw, lookupBinding) {
  const { expectedPlanFingerprint, ...input } = fields(raw, ['plan', 'diagnostic', 'expectedPlanFingerprint']);
  const prepared = preparePromptOptimizationRoundContext(input, lookupBinding);
  if (expectedPlanFingerprint !== prepared.planFingerprint) throw new Error('Prompt optimization round plan pin mismatch');
  return prepared;
}

export function collectPromptOptimizationRound({ plan, planFingerprint }, review, execution) {
  let decision = review.decision, selection = null;
  if (review.accepted) {
    const { executionPlanFingerprint } = review.accepted;
    const verified = verifyPromptAttributionExecution({
      record: execution, expectedPlanFingerprint: executionPlanFingerprint,
      expectedRecordFingerprint: execution?.fingerprint,
    });
    decision = verified.decision;
    if (decision === 'route_ready') {
      const { interventionId, nodeId, componentId } = execution.report.route;
      const { candidateBindingFingerprint } = review.accepted.candidates.find(row => row.intervention.id === interventionId).intervention;
      selection = { interventionId, nodeId, componentId, bindingFingerprint: candidateBindingFingerprint };
    }
  } else if (execution !== null) {
    throw new Error('Prompt optimization round contains measurements without approved variants');
  }
  const invocationLimit = 1 + Number(review.reviewer !== null) + (execution?.invocationLimit ?? 0);
  const body = { schema: roundRecordSchema, plan, planFingerprint, review, execution, decision, selection, invocationLimit };
  return { ...body, fingerprint: fingerprint(body) };
}

export function verifyPromptOptimizationRound(raw) {
  const { record, diagnostic, expectedPlanFingerprint, expectedRecordFingerprint } =
    fields(raw, ['record', 'diagnostic', 'expectedPlanFingerprint', 'expectedRecordFingerprint']);
  const prepared = preparePromptOptimizationRoundRun({ plan: record?.plan, diagnostic, expectedPlanFingerprint });
  const reconstructed = replayPromptOptimizationRound(prepared, record, expectedRecordFingerprint);
  return { verified: true, fingerprint: reconstructed.fingerprint, decision: reconstructed.decision,
    invocationLimit: reconstructed.invocationLimit };
}

export function replayPromptOptimizationRound(prepared, record, expectedRecordFingerprint) {
  const review = replayPromptProposalReview(prepared.preparedProposal, record.review, record.review?.fingerprint);
  const reconstructed = collectPromptOptimizationRound(prepared, review, record.execution);
  if (expectedRecordFingerprint !== reconstructed.fingerprint || !isDeepStrictEqual(record, reconstructed)) {
    throw new Error('Prompt optimization round differs from replay');
  }
  return reconstructed;
}
