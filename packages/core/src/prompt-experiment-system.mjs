import { isDeepStrictEqual } from 'node:util';
import { stableHash, textHash } from './hash.ts';
import { archivedGraphOutcomeResources, preparePromptExperimentAssignment, readAnyPromptExperimentPlan,
  readPromptExperimentOutcome, verifyPromptExperiment }
  from './prompt-experiment.mjs';
import { isTimedSystemPlan, readSystemPlan, replaySystemArtifact, systemBindingReference } from './system-run.ts';
import { systemCaseCostPricer } from './system-suite-batch.ts';

function fields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error('Invalid graph experiment request');
  }
  return value;
}

function instrument(systemPlan, driverSha256, judgeSha256, promptNodeIds, criticalCheckIds, wholeGraph = false) {
  const required = new Set(systemPlan.checks?.filter(check => check.severity === 'required').map(check => check.id));
  const nodeIds = new Set(systemPlan.nodes.map(node => node.id));
  if (!promptNodeIds.length || !promptNodeIds.every(nodeId => nodeIds.has(nodeId)) || !required.size || !Array.isArray(criticalCheckIds) ||
      criticalCheckIds.length > required.size || new Set(criticalCheckIds).size !== criticalCheckIds.length ||
      !criticalCheckIds.every(checkId => required.has(checkId))) {
    throw new Error('Select a graph prompt node and known required critical checks');
  }
  const reference = systemBindingReference(systemPlan, driverSha256, judgeSha256);
  const normalizedPlan = { ...systemPlan, nodes: systemPlan.nodes.map(node =>
    promptNodeIds.includes(node.id) ? { ...node, instructions: null } : node) };
  const scope = wholeGraph ? { promptNodeIds: [...promptNodeIds].sort() } : { promptNodeId: promptNodeIds[0] };
  return stableHash({ schema: wholeGraph ? 'open-evals-prompt-ab-graph-instrument-v1' : 'open-evals-prompt-ab-system-instrument-v1', graph: normalizedPlan,
    driverSha256: reference.driverSha256, judgeSha256: reference.judgeSha256 ?? null,
    ...scope, criticalCheckIds: [...criticalCheckIds].sort() }, 64);
}

export function promptGraphExperimentInstrument(plan, reference, policy) {
  return instrument(plan, reference.driverSha256, reference.judgeSha256, policy.promptNodeIds, policy.criticalCheckIds, true);
}

export function promptGraphBundleFingerprint(plan) {
  return stableHash(plan.nodes.map(({ id, instructions }) => ({ id, instructions })), 64);
}

export function structuralGraphExperimentInstrument(plan, reference, policy) {
  const required = new Set(plan.checks?.filter(check => check.severity === 'required').map(check => check.id));
  if (policy.systemId !== plan.id || !policy.criticalCheckIds.every(checkId => required.has(checkId))) {
    throw new Error('Structural graph requires known required critical checks');
  }
  const { concurrency: _concurrency, nodes, ...graph } = plan;
  return stableHash({ schema: 'open-evals-structural-ab-instrument-v1',
    graph: { ...graph, nodes: nodes.map(({ dependsOn: _dependsOn, reads: _reads, ...node }) => node) },
    driverSha256: reference.driverSha256, judgeSha256: reference.judgeSha256 ?? null,
    criticalCheckIds: [...policy.criticalCheckIds].sort() }, 64);
}

export function assertGraphResourceCoverage(plan, accounting) {
  if (!isTimedSystemPlan(plan.schema)) throw new Error('Archived resource accounting requires a timed graph binding');
  const identity = ({ provider, model }) => JSON.stringify([provider, model]);
  const priced = new Set(accounting.rates.map(identity));
  const judges = plan.checks.filter(check => check.kind === 'semantic').flatMap(check =>
    [check.judge, ...(check.council ?? []), ...(check.fallbackJudge ? [check.fallbackJudge] : [])]);
  if ([...plan.nodes, ...judges].some(role => !priced.has(identity(role)))) {
    throw new Error('Archived resource accounting requires a rate for every declared target and judge');
  }
}

function graphResourceOutcome(artifact, accounting) {
  assertGraphResourceCoverage(artifact.plan, accounting);
  const { units, missingUsage, missingRates } = systemCaseCostPricer(accounting.rates)(artifact).combined;
  const latencyMicros = artifact.run.timing?.totalMicros;
  if (missingUsage || missingRates || latencyMicros === undefined) {
    throw new Error('Graph outcome requires complete archived usage rates and timing');
  }
  return archivedGraphOutcomeResources(units.toString(), latencyMicros);
}

export function preparePromptExperimentSystemInstrument(raw) {
  const keys = ['systemPlan', 'driverSha256', 'promptNodeId', 'criticalCheckIds'];
  if (raw && Object.hasOwn(raw, 'judgeSha256')) keys.push('judgeSha256');
  const value = fields(raw, keys);
  return { evaluatorFingerprint: instrument(readSystemPlan(value.systemPlan), value.driverSha256, value.judgeSha256,
    [value.promptNodeId], value.criticalCheckIds) };
}

export function preparePromptExperimentSystemOutcome(raw) {
  const kind = raw?.plan?.design?.outcomeEvidence?.kind;
  const structural = kind === 'system_structural_graph';
  const wholeGraph = structural || kind === 'system_graph';
  const metered = wholeGraph && Object.hasOwn(raw.plan.design.outcomeEvidence, 'resourceAccounting');
  const value = fields(raw, ['plan', 'planFingerprint', 'exposure', 'artifact', 'artifactFingerprint',
    ...(wholeGraph ? [] : ['promptNodeId', 'criticalCheckIds']), 'recordedAt', ...(metered ? [] : ['costMicrousd', 'latencyMs'])]);
  const plan = readAnyPromptExperimentPlan(value.plan, value.planFingerprint);
  const policy = plan.design.outcomeEvidence;
  if (!wholeGraph && policy && (policy.promptNodeId !== value.promptNodeId || !Array.isArray(value.criticalCheckIds) ||
      !isDeepStrictEqual(policy.criticalCheckIds, [...value.criticalCheckIds].sort()))) {
    throw new Error('Graph outcome selection differs from the plan');
  }
  const { exposure } = value;
  const assignment = preparePromptExperimentAssignment({ plan, planFingerprint: value.planFingerprint,
    assignmentUnitId: exposure?.assignmentUnitId, assignedAt: exposure?.assignedAt });
  if (!isDeepStrictEqual(exposure, { requestId: exposure.requestId, ...assignment }) ||
      value.artifact?.fingerprint !== value.artifactFingerprint) {
    throw new Error('Graph evidence differs from the retained exposure or archive');
  }
  const artifact = replaySystemArtifact(value.artifact);
  const { driverSha256, judgeSha256 } = artifact.reference;
  const criticalCheckIds = wholeGraph ? policy.criticalCheckIds : value.criticalCheckIds;
  let evaluatorFingerprint, promptSha256;
  if (wholeGraph) {
    const expectedBinding = structural ? assignment.graphBindingFingerprint :
      policy[`${assignment.arm}BindingFingerprint`];
    if (artifact.reference.systemId !== policy.systemId || artifact.reference.bindingFingerprint !== expectedBinding) {
      throw new Error('Graph outcome differs from the assigned binding');
    }
    evaluatorFingerprint = structural ? structuralGraphExperimentInstrument(artifact.plan, artifact.reference, policy) :
      promptGraphExperimentInstrument(artifact.plan, artifact.reference, policy);
    promptSha256 = promptGraphBundleFingerprint(artifact.plan);
  } else {
    evaluatorFingerprint = instrument(artifact.plan, driverSha256, judgeSha256, [value.promptNodeId], criticalCheckIds);
    promptSha256 = textHash(artifact.plan.nodes.find(node => node.id === value.promptNodeId).instructions, 64);
  }
  if (artifact.request.caseId !== exposure.requestId || promptSha256 !== assignment.promptSha256 ||
      evaluatorFingerprint !== plan.design.evaluatorFingerprint) {
    throw new Error('Graph case, prompt, or evaluator differs from the experiment');
  }
  const { status, evaluation } = artifact.run;
  if (status !== 'completed' || !evaluation ||
      evaluation.checks.some(check => check.severity === 'required' && check.status === 'unavailable')) {
    throw new Error('Graph outcome requires all required checks to be measured');
  }
  return readPromptExperimentOutcome(plan, exposure, {
    requestId: exposure.requestId, recordedAt: value.recordedAt, promptSha256, evaluatorFingerprint,
    ...(structural ? { graphBindingFingerprint: artifact.reference.bindingFingerprint } : {}),
    evidenceFingerprint: artifact.fingerprint, passed: evaluation.passed,
    criticalFailure: evaluation.checks.some(check => check.status === 'failed' && criticalCheckIds.includes(check.id)),
    ...(metered ? graphResourceOutcome(artifact, policy.resourceAccounting) :
      { costMicrousd: value.costMicrousd, latencyMs: value.latencyMs }),
  });
}

export function verifyPromptExperimentSystemEvidence(raw) {
  const wholeGraph = ['system_graph', 'system_structural_graph'].includes(raw?.report?.cohort?.plan?.design?.outcomeEvidence?.kind);
  const value = fields(raw, ['report', 'reportFingerprint', 'sources', ...(wholeGraph ? [] : ['promptNodeId', 'criticalCheckIds'])]);
  const verified = verifyPromptExperiment(value.report);
  const { cohort, outcomes } = value.report;
  if (verified.fingerprint !== value.reportFingerprint || !Array.isArray(value.sources) ||
      !outcomes.length || value.sources.length !== outcomes.length) {
    throw new Error('Provide one graph source per retained outcome');
  }
  const pending = new Map(outcomes.map(outcome => [outcome.requestId, outcome]));
  const exposures = new Map(cohort.exposures.map(exposure => [exposure.requestId, exposure]));
  const selection = wholeGraph ? {} : { promptNodeId: value.promptNodeId, criticalCheckIds: value.criticalCheckIds };
  const metered = cohort.plan.design.outcomeEvidence?.resourceAccounting;
  for (const entry of value.sources) {
    const { artifact, artifactFingerprint } = fields(entry, ['artifact', 'artifactFingerprint']);
    const requestId = artifact?.request?.caseId;
    const outcome = pending.get(requestId);
    if (!outcome) throw new Error('Unknown or duplicate graph outcome source');
    const projected = preparePromptExperimentSystemOutcome({
      plan: cohort.plan, planFingerprint: cohort.plan.fingerprint, exposure: exposures.get(requestId),
      artifact, artifactFingerprint, ...selection,
      recordedAt: outcome.recordedAt, ...(metered ? {} : { costMicrousd: outcome.costMicrousd, latencyMs: outcome.latencyMs }),
    });
    if (!isDeepStrictEqual(projected, outcome)) throw new Error('Reported outcome differs from graph replay');
    pending.delete(requestId);
  }
  return { ...verified, verifiedGraphOutcomes: outcomes.length };
}
