import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stableHash } from '../../../../packages/core/src/hash.ts';
import {
  ImprovementHoldoutPrefixError, improvementBinding, isImprovementArtifact, readImprovementRequest,
  replayImprovementArtifact, runImprovementArtifact,
} from '../../../../packages/core/src/improvement-evidence.mjs';
import { prepareImprovementContinuation, PROMPT_IMPROVEMENT_CONTINUATION_BYTES }
  from '../../../../packages/core/src/prompt-improvement-continuation.mjs';
import { bindImprovementStudy, collectImprovementStudy, collectQualifiedImprovementStudy, freezeImprovementStudy,
  improvementStudyArmExecutionId, improvementStudyEntries, improvementStudyPlanFingerprint, readImprovementHoldoutProgress, readImprovementStudyPlan,
  sealImprovementHoldoutProgress, verifyImprovementStudy, verifyImprovementStudyCheckpoint } from '../../../../packages/core/src/improvement-study.mjs';
import { isScenarioImprovementSource, projectRuntimeImprovementEvidence }
  from '../../../../packages/core/src/runtime-improvement-evidence.mjs';
import { analyzePromptAttribution, collectPromptAttributionExecution, diagnosePromptFailures, preparePromptAttribution, preparePromptAttributionCandidate,
  preparePromptAttributionExecution, preparePromptAttributionQualification, qualifyPromptAttribution, verifyPromptAttributionExecution,
  preparePromptDiagnostic, preparePromptDiagnosticCandidates, verifyPromptDiagnostic,
  verifyPromptAttribution, verifyPromptAttributionQualification, PROMPT_ATTRIBUTION_EVIDENCE_BYTES, PROMPT_ATTRIBUTION_PLAN_BYTES,
  PROMPT_ATTRIBUTION_EXECUTION_PLAN_BYTES, PROMPT_ATTRIBUTION_QUALIFICATION_BYTES } from '../../../../packages/core/src/prompt-attribution.mjs';
import { collectPromptOptimizationRound, collectPromptProposalReview, evaluatePromptProposalGeneration,
  preparePromptOptimizationRound, preparePromptOptimizationRoundRun, preparePromptProposal, preparePromptProposalRun,
  projectPromptProposalReceipt, replayPromptProposalReview, verifyPromptOptimizationRound, verifyPromptProposalReview }
  from '../../../../packages/core/src/prompt-proposal-review.mjs';
import { advancePromptOptimizationCampaign, preparePromptOptimizationCampaign, preparePromptOptimizationCampaignRun,
  snapshotPromptOptimizationCampaign, verifyPromptOptimizationCampaign } from '../../../../packages/core/src/prompt-optimization-campaign.mjs';
import { collectPromptCampaignQualification, preparePromptCampaignQualification, preparePromptCampaignQualificationRun,
  verifyPromptCampaignQualification } from '../../../../packages/core/src/prompt-campaign-qualification.mjs';
import { collectStructuralWorkOrder, prepareStructuralWorkOrder, prepareStructuralWorkOrderRun, verifyStructuralWorkOrder }
  from '../../../../packages/core/src/structural-work-order.mjs';
import { collectStructuralQualification, prepareStructuralQualification, prepareStructuralQualificationRun, verifyStructuralQualification }
  from '../../../../packages/core/src/structural-work-order-qualification.mjs';
import { canExecuteSystem, executeSystemArtifact, SYSTEM_ARTIFACT_BYTES, SystemWorkerError, fields, parseSystemJson, readFileBytes,
  verifyLocalCalibration } from './registry.mjs';
import { checkRegisteredPlan, isScenarioCliImport } from './scenarios.mjs';
import { runGepaProcess, runSmacProcess, runTpeProcess } from './gepa-process.mjs';
import { executeSystemStudy, STUDY_EVIDENCE_BYTES, STUDY_PLAN_BYTES } from './study.mjs';

export { isImprovementArtifact } from '../../../../packages/core/src/improvement-evidence.mjs';
export const RUNTIME_IMPROVEMENT_REQUEST_BYTES = SYSTEM_ARTIFACT_BYTES + 1024;
export const IMPROVEMENT_STUDY_REQUEST_BYTES = 4096;
export const IMPROVEMENT_STUDY_RESUME_BYTES = SYSTEM_ARTIFACT_BYTES + 1024;
export const IMPROVEMENT_STUDY_VERIFY_BYTES = 2 * SYSTEM_ARTIFACT_BYTES + 1024;
const checkpointRequestFields = ['checkpoint', 'expectedStudyFingerprint', 'expectedCheckpointFingerprint'];
const diagnosticProofBytes = PROMPT_ATTRIBUTION_EVIDENCE_BYTES + 1024 * 1024;
const diagnosticReplayBytes = diagnosticProofBytes + SYSTEM_ARTIFACT_BYTES + 1024;

const attributionLimits = {
  plan: PROMPT_ATTRIBUTION_PLAN_BYTES,
  analyze: PROMPT_ATTRIBUTION_EVIDENCE_BYTES,
  verify: PROMPT_ATTRIBUTION_EVIDENCE_BYTES,
  candidate: PROMPT_ATTRIBUTION_QUALIFICATION_BYTES,
  'qualify-plan': PROMPT_ATTRIBUTION_QUALIFICATION_BYTES,
  qualify: PROMPT_ATTRIBUTION_QUALIFICATION_BYTES,
  'qualify-verify': PROMPT_ATTRIBUTION_QUALIFICATION_BYTES,
  'execution-plan': PROMPT_ATTRIBUTION_EXECUTION_PLAN_BYTES,
  'execution-run': PROMPT_ATTRIBUTION_EXECUTION_PLAN_BYTES + 1024,
  'execution-verify': SYSTEM_ARTIFACT_BYTES + 1024,
  'diagnostic-plan': PROMPT_ATTRIBUTION_PLAN_BYTES,
  diagnose: PROMPT_ATTRIBUTION_EVIDENCE_BYTES,
  'diagnostic-verify': diagnosticProofBytes,
  'diagnostic-candidates': diagnosticProofBytes,
  'proposal-plan': diagnosticProofBytes,
  'proposal-run': diagnosticProofBytes,
  'proposal-verify': diagnosticReplayBytes,
  'round-plan': diagnosticProofBytes,
  'round-run': diagnosticProofBytes,
  'round-measure': diagnosticReplayBytes,
  'round-verify': diagnosticReplayBytes,
  'campaign-plan': diagnosticProofBytes,
  'campaign-run': diagnosticReplayBytes,
  'campaign-step': diagnosticReplayBytes,
  'campaign-verify': diagnosticReplayBytes,
  'campaign-qualify-plan': diagnosticReplayBytes + STUDY_PLAN_BYTES,
  'campaign-qualify-run': diagnosticReplayBytes + STUDY_EVIDENCE_BYTES,
  'campaign-qualify-verify': diagnosticReplayBytes + SYSTEM_ARTIFACT_BYTES + STUDY_EVIDENCE_BYTES,
  'structural-plan': diagnosticProofBytes,
  'structural-run': diagnosticProofBytes,
  'structural-verify': diagnosticReplayBytes,
  'structural-qualify-plan': diagnosticReplayBytes + STUDY_PLAN_BYTES,
  'structural-qualify-run': diagnosticReplayBytes + STUDY_EVIDENCE_BYTES,
  'structural-qualify-verify': diagnosticReplayBytes + SYSTEM_ARTIFACT_BYTES + STUDY_EVIDENCE_BYTES,
};
export const ATTRIBUTION_OPERATIONS = Object.keys(attributionLimits);
export const attributionInputBytes = operation => attributionLimits[operation];
export const isPromptAttributionRun = operation =>
  ['execution-run', 'proposal-run', 'round-run', 'round-measure', 'campaign-run', 'campaign-step', 'campaign-qualify-run',
    'structural-run', 'structural-qualify-run'].includes(operation);

export async function executePromptAttribution(operation, value, registry, options = {}) {
  const lookup = registry && ((id, fingerprint) => registry.get(id, fingerprint));
  try {
    if (operation === 'execution-plan') return preparePromptAttributionExecution(value, lookup);
    if (operation === 'execution-run') return await runPromptAttributionExecution(value, registry, lookup, options);
    if (operation === 'execution-verify') return verifyPromptAttributionExecution(value);
    if (operation === 'diagnostic-plan') return preparePromptDiagnostic(value, lookup);
    if (operation === 'diagnose') return diagnosePromptFailures(value, lookup);
    if (operation === 'diagnostic-verify') return verifyPromptDiagnostic(value, lookup);
    if (operation === 'diagnostic-candidates') return preparePromptDiagnosticCandidates(value, lookup);
    if (operation === 'proposal-plan') return preparePromptProposal(value, lookup);
    if (operation === 'proposal-run') return await runPromptProposalReview(value, registry, lookup, options);
    if (operation === 'proposal-verify') return verifyPromptProposalReview(value);
    if (operation === 'round-plan') return preparePromptOptimizationRound(value, lookup);
    if (operation === 'round-run' || operation === 'round-measure') {
      return await runPromptOptimizationRound(operation, value, registry, lookup, options);
    }
    if (operation === 'round-verify') return verifyPromptOptimizationRound(value);
    if (operation === 'campaign-plan') return preparePromptOptimizationCampaign(value, lookup);
    if (operation === 'campaign-run' || operation === 'campaign-step') {
      return await runPromptOptimizationCampaign(operation, value, registry, lookup, options);
    }
    if (operation === 'campaign-verify') return verifyPromptOptimizationCampaign(value);
    if (operation === 'campaign-qualify-plan') return preparePromptCampaignQualification(value);
    if (operation === 'campaign-qualify-run') return await runPromptCampaignQualification(value, lookup, options);
    if (operation === 'campaign-qualify-verify') {
      return await verifyPromptCampaignQualification(value, raw => verifyLocalCalibration(raw, options.signal, options.runEngine));
    }
    if (operation === 'structural-plan') return prepareStructuralWorkOrder(value);
    if (operation === 'structural-run' || operation === 'structural-qualify-run') {
      return await runStructuralStudy(operation, value, registry, lookup, options);
    }
    if (operation === 'structural-verify') return await verifyStructuralWorkOrder(value);
    if (operation === 'structural-qualify-plan') return await prepareStructuralQualification(value);
    if (operation === 'structural-qualify-verify') {
      return await verifyStructuralQualification(value, raw => verifyLocalCalibration(raw, options.signal, options.runEngine));
    }
    if (operation === 'candidate') return await preparePromptAttributionCandidate(value, lookup);
    if (operation === 'qualify-plan') return await preparePromptAttributionQualification(value, lookup);
    if (operation === 'qualify') return await qualifyPromptAttribution(value, lookup);
    if (operation === 'qualify-verify') return await verifyPromptAttributionQualification(value, lookup);
    if (operation === 'plan' || registry) {
      const prepared = preparePromptAttribution(operation === 'plan' ? value : value?.plan, lookup);
      if (operation === 'plan') return prepared;
    }
    return operation === 'analyze' ? analyzePromptAttribution(value) : verifyPromptAttribution(value);
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof SystemWorkerError) throw error;
    throw new SystemWorkerError(422, 'invalid_prompt_attribution_evidence');
  }
}

async function runPromptProposalReview(value, registry, lookup, options) {
  if (!lookup) throw new SystemWorkerError(422, 'prompt_proposal_registry_required');
  return executePromptProposalReview(preparePromptProposalRun(value, lookup), registry, options);
}

async function checkPromptBindingFiles(bindings, signal) {
  try {
    for (const binding of bindings) await binding.checkDriverFiles?.(signal);
  } catch {
    signal?.throwIfAborted();
    throw new SystemWorkerError(409, 'system_driver_files_changed');
  }
}

async function executePromptProposalReview(prepared, registry, options) {
  const { plan: { generator: proposer, reviewer: validator }, generatorRequest } = prepared;
  await checkPromptBindingFiles([proposer, validator].map(({ systemId, bindingFingerprint }) =>
    registry.get(systemId, bindingFingerprint)), options.signal);
  const executeRole = request => executeSystemArtifact(registry, request, { ...options, invoke(driver, input) {
    const project = async args => projectPromptProposalReceipt(await driver(args), request.caseId);
    return options.invoke ? options.invoke(project, input) : project(input);
  } });
  const generator = await executeRole(generatorRequest);
  if (Buffer.byteLength(JSON.stringify(generator)) >= SYSTEM_ARTIFACT_BYTES) {
    throw new SystemWorkerError(422, 'system_artifact_too_large');
  }
  const generation = evaluatePromptProposalGeneration(prepared, generator);
  const reviewer = generation.reviewerRequest ? await executeRole(generation.reviewerRequest) : null;
  const record = collectPromptProposalReview(prepared, generator, reviewer, generation);
  if (Buffer.byteLength(JSON.stringify(record)) + 1 > SYSTEM_ARTIFACT_BYTES) {
    throw new SystemWorkerError(422, 'system_artifact_too_large');
  }
  return record;
}

function reviewedPromptBindings(baseline, candidates) {
  const bindings = new Map([[baseline.reference.bindingFingerprint, baseline]]);
  for (const { plan, reference } of candidates) {
    bindings.set(reference.bindingFingerprint, { ...baseline, plan, reference });
  }
  return {
    get(systemId, fingerprint) {
      const binding = systemId === baseline.reference.systemId && bindings.get(fingerprint);
      if (!binding) throw new SystemWorkerError(409, 'system_binding_not_registered');
      return { ...binding, plan: structuredClone(binding.plan), reference: { ...binding.reference } };
    },
  };
}

async function runPromptOptimizationRound(operation, value, registry, lookup, options) {
  const measure = operation === 'round-measure';
  const keys = ['plan', 'diagnostic', 'expectedPlanFingerprint'];
  if (measure) keys.push('review', 'expectedReviewFingerprint');
  if (!lookup || !fields(value, keys)) throw new SystemWorkerError(422, 'invalid_prompt_optimization_round');
  const { review: suppliedReview, expectedReviewFingerprint, ...request } = value;
  const prepared = preparePromptOptimizationRoundRun(request, measure ? undefined : lookup);
  const { preparedProposal } = prepared;
  const { systemId, baselineBindingFingerprint } = preparedProposal.diagnosis.plan;
  let review, baseline;
  if (measure) review = replayPromptProposalReview(preparedProposal, suppliedReview, expectedReviewFingerprint);
  if (!measure || review.accepted) {
    baseline = lookup(systemId, baselineBindingFingerprint);
    if (!canExecuteSystem(baseline)) throw new SystemWorkerError(409, 'system_binding_not_executable');
    await checkPromptBindingFiles([baseline], options.signal);
  }
  if (!measure) review = await executePromptProposalReview(preparedProposal, registry, options);
  const record = await measurePromptOptimizationRound(prepared, review, baseline, options);
  if (Buffer.byteLength(JSON.stringify(record)) + 1 > SYSTEM_ARTIFACT_BYTES) {
    throw new SystemWorkerError(422, 'system_artifact_too_large');
  }
  return record;
}

async function measurePromptOptimizationRound(prepared, review, baseline, options) {
  let execution = null;
  if (review.accepted) {
    const transient = reviewedPromptBindings(baseline, review.accepted.candidates);
    execution = await runPromptAttributionExecution({
      plan: review.accepted.executionPlan, expectedPlanFingerprint: review.accepted.executionPlanFingerprint,
    }, transient, transient.get, options);
  }
  return collectPromptOptimizationRound(prepared, review, execution);
}

async function runPromptOptimizationCampaign(operation, value, registry, lookup, options) {
  if (!lookup) throw new SystemWorkerError(422, 'prompt_proposal_registry_required');
  const { prepared, state: initial } = preparePromptOptimizationCampaignRun(value, lookup);
  if (!initial.next) return snapshotPromptOptimizationCampaign(prepared, initial);
  const { systemId, baselineBindingFingerprint } = prepared.first.preparedProposal.diagnosis.plan;
  const original = lookup(systemId, baselineBindingFingerprint);
  if (!canExecuteSystem(original)) throw new SystemWorkerError(409, 'system_binding_not_executable');
  await checkPromptBindingFiles([original], options.signal);
  let state = initial, record;
  do {
    options.signal?.throwIfAborted();
    const review = await executePromptProposalReview(state.next.preparedProposal, registry, options);
    const round = await measurePromptOptimizationRound(state.next, review, { ...original, ...state.incumbent }, options);
    state = advancePromptOptimizationCampaign(prepared, state, round);
    record = snapshotPromptOptimizationCampaign(prepared, state);
    if (Buffer.byteLength(JSON.stringify(record)) + 1 > SYSTEM_ARTIFACT_BYTES) {
      throw new SystemWorkerError(422, 'system_artifact_too_large');
    }
  } while (state.next && operation === 'campaign-run');
  return record;
}

async function runPromptCampaignQualification(value, lookup, options) {
  if (!lookup) throw new SystemWorkerError(422, 'prompt_proposal_registry_required');
  const prepared = preparePromptCampaignQualificationRun(value);
  const { systemId, baselineBindingFingerprint } = prepared.study;
  const baseline = lookup(systemId, baselineBindingFingerprint);
  if (!canExecuteSystem(baseline)) throw new SystemWorkerError(409, 'system_binding_not_executable');
  const bindings = reviewedPromptBindings(baseline, [prepared.candidate]);
  const study = await executeSystemStudy(bindings, {
    plan: prepared.study, expectedStudyFingerprint: prepared.plan.studyFingerprint,
    ...(prepared.calibration === undefined ? {} : { calibration: prepared.calibration }),
  }, options);
  const result = await collectPromptCampaignQualification(prepared, study,
    raw => verifyLocalCalibration(raw, options.signal, options.runEngine));
  if (Buffer.byteLength(JSON.stringify(result)) + 1 > SYSTEM_ARTIFACT_BYTES) {
    throw new SystemWorkerError(422, 'system_artifact_too_large');
  }
  return result;
}

async function runStructuralStudy(operation, value, registry, lookup, options) {
  if (!lookup) throw new SystemWorkerError(422, 'structural_registry_required');
  const qualification = operation === 'structural-qualify-run';
  const prepared = qualification ? await prepareStructuralQualificationRun(value) : prepareStructuralWorkOrderRun(value);
  const { systemId, baselineBindingFingerprint, candidateBindingFingerprint } = prepared.study;
  const registered = [lookup(systemId, baselineBindingFingerprint), lookup(systemId, candidateBindingFingerprint)];
  for (const [index, approved] of [prepared.baseline, prepared.candidate].entries()) {
    const actual = registered[index];
    if (!canExecuteSystem(actual) || !isDeepStrictEqual(actual.plan, approved.plan) || !isDeepStrictEqual(actual.reference, approved.reference)) {
      throw new SystemWorkerError(409, 'structural_binding_not_approved');
    }
  }
  const orderPin = qualification ? prepared.plan.workOrderPlanFingerprint : prepared.planFingerprint;
  if (registry.approvesStructuralWorkOrder?.(orderPin) !== true) {
    throw new SystemWorkerError(403, 'structural_work_order_not_approved');
  }
  if (qualification && registry.approvesStructuralWorkOrder?.(prepared.planFingerprint) !== true) {
    throw new SystemWorkerError(403, 'structural_qualification_not_approved');
  }
  const study = await executeSystemStudy(registry, { plan: prepared.study, expectedStudyFingerprint: prepared.plan.studyFingerprint,
    ...(prepared.calibration === undefined ? {} : { calibration: prepared.calibration }) }, options);
  const record = qualification
    ? await collectStructuralQualification(prepared, study, raw => verifyLocalCalibration(raw, options.signal, options.runEngine))
    : await collectStructuralWorkOrder(prepared, study);
  if (Buffer.byteLength(JSON.stringify(record)) + 1 > SYSTEM_ARTIFACT_BYTES) {
    throw new SystemWorkerError(422, 'system_artifact_too_large');
  }
  return record;
}

async function runPromptAttributionExecution(value, registry, lookup, options) {
  if (!fields(value, ['plan', 'expectedPlanFingerprint']) || !lookup) {
    throw new SystemWorkerError(422, 'invalid_prompt_attribution_execution');
  }
  const prepared = preparePromptAttributionExecution(value.plan, lookup);
  if (value.expectedPlanFingerprint !== prepared.planFingerprint) {
    throw new SystemWorkerError(422, 'prompt_attribution_execution_pin_mismatch');
  }
  const { systemId, baselineBindingFingerprint, interventions } = prepared.plan.attribution;
  const bindings = [baselineBindingFingerprint, ...interventions.map(scope => scope.candidateBindingFingerprint)];
  const registered = bindings.map(binding => lookup(systemId, binding));
  if (registered.some(binding => !canExecuteSystem(binding))) {
    throw new SystemWorkerError(409, 'system_binding_not_executable');
  }
  await checkPromptBindingFiles(registered, options.signal);
  const records = Object.create(null);
  let bytes = Buffer.byteLength(JSON.stringify(prepared.plan));
  const parallelStudies = prepared.plan.parallelStudies ?? 1;
  for (let index = 0; index < interventions.length; index += parallelStudies) {
    options.signal?.throwIfAborted();
    const group = interventions.slice(index, index + parallelStudies);
    const results = await Promise.allSettled(group.map(async ({ id }) => ({
      id, record: await executeSystemStudy(registry, prepared.studies[id], options),
    })));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      const { id, record } = result.value;
      bytes += Buffer.byteLength(JSON.stringify(record));
      if (bytes >= SYSTEM_ARTIFACT_BYTES) throw new SystemWorkerError(422, 'system_artifact_too_large');
      records[id] = record;
    }
  }
  const record = collectPromptAttributionExecution(prepared, records);
  if (Buffer.byteLength(JSON.stringify(record)) + 1 > SYSTEM_ARTIFACT_BYTES) {
    throw new SystemWorkerError(422, 'system_artifact_too_large');
  }
  return record;
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const key = (campaignId, fingerprint) => JSON.stringify([campaignId, fingerprint]);
const fixtureExportBytes = 4 * 1024 * 1024;
const isSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const WORKSPACE_FIXTURE_OPERATIONS = ['bind', 'verify'];
export const workspaceFixtureInputBytes = action => fixtureExportBytes + (action === 'bind' ? 512 * 1024 : SYSTEM_ARTIFACT_BYTES);

function workspaceFixtureFields(value, expected) {
  if (!fields(value, ['schemaVersion', 'workspaceId', 'sources', 'cohorts', 'fingerprint']) ||
      value.schemaVersion !== 'open-evals-workspace-fixture-cohorts-v1' ||
      typeof value.workspaceId !== 'string' || !value.workspaceId.trim() ||
      !Array.isArray(value.sources) || value.sources.length < 1 || value.sources.length > 8 ||
      !isSha(expected) || expected !== value.fingerprint) throw new Error('Invalid workspace fixture export');
  const { fingerprint, ...body } = value;
  if (stableHash(body, 64) !== fingerprint) throw new Error('Workspace fixture export differs from its pin');
  const { cohorts, sources } = value;
  if (!fields(cohorts, ['schema', 'sources', 'planFields', 'fingerprint']) ||
      cohorts.schema !== 'open-evals-improvement-cohort-export-v1' || !isSha(cohorts.fingerprint) ||
      !fields(cohorts.planFields, ['datasets', 'dataClassification']) ||
      !Array.isArray(cohorts.sources) || cohorts.sources.length !== sources.length ||
      sources.some((source, index) => {
        const origin = cohorts.sources[index];
        return !fields(source, ['datasetId', 'versionId', 'datasetVersionId', 'recordFingerprint', 'preparationFingerprint']) ||
          ![source.datasetId, source.versionId, source.datasetVersionId].every(id => typeof id === 'string' && id.trim()) ||
          !isSha(source.recordFingerprint) || !isSha(source.preparationFingerprint) ||
          !fields(origin, ['sourceSha256', 'preparationFingerprint']) || !isSha(origin.sourceSha256) ||
          source.preparationFingerprint !== origin.preparationFingerprint;
      })) throw new Error('Invalid workspace fixture source evidence');
  return { ...cohorts.planFields, workspaceFixtureFingerprint: fingerprint };
}

function assertWorkspaceFixturePlan(plan, evidence, expected) {
  const bound = workspaceFixtureFields(evidence, expected);
  if (!Object.keys(bound).every(name => isDeepStrictEqual(plan?.[name], bound[name]))) {
    throw new Error('Workspace fixture evidence differs from the plan');
  }
}

export async function workspaceFixtureImprovement(action, input) {
  try {
    const common = ['workspaceCohorts', 'expectedWorkspaceFixtureFingerprint'];
    if (action === 'bind' && fields(input, [...common, 'campaignId', 'driverSha256', 'plan'])) {
      const bound = workspaceFixtureFields(input.workspaceCohorts, input.expectedWorkspaceFixtureFingerprint);
      const template = input.plan;
      if (!template || typeof template !== 'object' || Array.isArray(template) ||
          Object.keys(bound).some(name => Object.hasOwn(template, name))) throw new Error('Supply a template without cohort fields');
      const plan = { ...template, ...bound };
      return { plan, reference: improvementBinding(input.campaignId, plan, input.driverSha256) };
    }
    if (action === 'verify' && fields(input, [...common, 'artifact', 'expectedArtifactFingerprint']) &&
        isSha(input.expectedArtifactFingerprint) && input.expectedArtifactFingerprint === input.artifact?.fingerprint) {
      assertWorkspaceFixturePlan(input.artifact.plan, input.workspaceCohorts, input.expectedWorkspaceFixtureFingerprint);
      return { ...await verifyImprovementArtifact(input.artifact), workspaceFixtureFingerprint: input.expectedWorkspaceFixtureFingerprint };
    }
    throw new Error('Invalid workspace fixture command input');
  } catch {
    throw new SystemWorkerError(422, 'invalid_improvement_workspace_fixtures');
  }
}

export async function loadImprovementRegistry(file) {
  const manifest = parseSystemJson(await readFileBytes(file, 5 * 1024 * 1024));
  if (!fields(manifest, ['schema', 'campaigns']) || manifest.schema !== 'open-evals-improvement-registry-v1' ||
      !Array.isArray(manifest.campaigns) || manifest.campaigns.length < 1 || manifest.campaigns.length > 32) {
    throw new Error('Provide an open-evals-improvement-registry-v1 manifest with 1–32 campaigns');
  }
  const campaigns = new Map();
  for (const entry of manifest.campaigns) {
    const keys = ['campaignId', 'plan', 'driver'];
    if (entry?.plan?.continuation !== undefined) keys.push('continuation');
    if (entry?.plan?.workspaceFixtureFingerprint !== undefined) {
      keys.push('workspaceFixtures');
      const source = entry.workspaceFixtures;
      if (!fields(source, ['file']) || typeof source.file !== 'string' || !source.file.trim()) {
        throw new Error('Specify the retained workspace fixture export file');
      }
    }
    if (!fields(entry, keys) || !fields(entry.driver, ['module', 'sha256']) ||
        typeof entry.driver.module !== 'string' || !entry.driver.module.trim()) {
      throw new Error('Specify a local runtime module and SHA-256 for every campaign');
    }
    const { campaignId, plan, driver } = entry;
    const reference = improvementBinding(campaignId, plan, driver.sha256);
    if (plan.workspaceFixtureFingerprint) {
      const evidence = parseSystemJson(await readFileBytes(resolve(dirname(file), entry.workspaceFixtures.file), fixtureExportBytes));
      assertWorkspaceFixturePlan(plan, evidence, plan.workspaceFixtureFingerprint);
    }
    if (plan.continuation) {
      const proof = entry.continuation;
      if (!fields(proof, ['file', 'sha256']) || typeof proof.file !== 'string' || !proof.file.trim()) {
        throw new Error('Specify the retained continuation input file and its SHA-256');
      }
      const bytes = await readFileBytes(resolve(dirname(file), proof.file), PROMPT_IMPROVEMENT_CONTINUATION_BYTES);
      if (digest(bytes) !== proof.sha256) throw new Error('Continuation input bytes differ from their pin');
      const verified = await prepareImprovementContinuation(parseSystemJson(bytes));
      if (!isDeepStrictEqual({ plan, reference }, verified)) throw new Error('Continuation evidence differs from the registered plan');
    }
    const version = key(campaignId, reference.bindingFingerprint);
    if (campaigns.has(version)) throw new Error(`Duplicate binding for ${campaignId}`);
    const module = resolve(dirname(file), driver.module);
    if (digest(await readFileBytes(module, 2 * 1024 * 1024)) !== driver.sha256) {
      throw new Error(`Runtime bytes differ from registry pin for ${campaignId}`);
    }
    const { openaiRuntime } = await import(pathToFileURL(module).href);
    if (typeof openaiRuntime !== 'function') throw new Error(`Runtime for ${campaignId} must export openaiRuntime`);
    campaigns.set(version, { plan, reference, openaiRuntime,
      ...(plan.version === 13 ? { gepaEngine: runGepaProcess } : {}),
      ...(plan.version === 14 ? { tpeEngine: runTpeProcess } : {}),
      ...(plan.version === 15 ? { smacEngine: runSmacProcess } : {}),
    });
  }
  return {
    list: () => [...campaigns.values()].map(({ reference }) => ({ ...reference })),
    get(campaignId, fingerprint) {
      const campaign = campaigns.get(key(campaignId, fingerprint));
      if (!campaign) throw new SystemWorkerError(409, 'improvement_binding_not_registered');
      return { ...campaign, plan: structuredClone(campaign.plan), reference: { ...campaign.reference } };
    },
  };
}

export async function executeImprovementArtifact(registry, raw, options) {
  let request;
  try {
    request = readImprovementRequest(raw);
  } catch {
    throw new SystemWorkerError(422, 'invalid_improvement_request');
  }
  return runImprovementArtifact(registry.get(request.campaignId, request.bindingFingerprint), request, options);
}

export async function verifyImprovementArtifact(artifact, registry) {
  let verified;
  try {
    verified = await replayImprovementArtifact(artifact);
  } catch {
    throw new SystemWorkerError(422, 'invalid_improvement_artifact');
  }
  const { reference, improved, fingerprint } = verified;
  if (registry) registry.get(reference.campaignId, reference.bindingFingerprint);
  return { verified: true, bindingFingerprint: reference.bindingFingerprint, improved, fingerprint };
}

export async function improvementStudyEvidence(action, value) {
  try {
    if (action === 'plan') return { studyFingerprint: improvementStudyPlanFingerprint(value) };
    if (action === 'collect') return boundedStudyArtifact(await collectQualifiedImprovementStudy(value));
    return await verifyImprovementStudy(value);
  } catch {
    throw new SystemWorkerError(422, 'invalid_improvement_study_evidence');
  }
}

function boundedStudyArtifact(value) {
  if (Buffer.byteLength(JSON.stringify(value)) + 1 > SYSTEM_ARTIFACT_BYTES) {
    throw new SystemWorkerError(422, 'system_artifact_too_large');
  }
  return value;
}

export async function executeImprovementStudyStep(registry, raw, options) {
  let checkpoint;
  let request;
  let holdoutPrefix;
  try {
    if (!fields(raw, [...checkpointRequestFields, 'arm', 'progress', 'expectedProgressFingerprint']) ||
        typeof raw.arm !== 'string') throw new Error('Invalid holdout step request');
    checkpoint = await verifyImprovementStudyCheckpoint(raw);
    request = improvementStudyEntries(checkpoint.plan).find(([arm]) => arm === raw.arm)?.[1];
    if (!request) throw new Error('Unknown improvement study arm');
    holdoutPrefix = readImprovementHoldoutProgress(raw.progress, raw.expectedProgressFingerprint, checkpoint.fingerprint, raw.arm);
  } catch {
    throw new SystemWorkerError(422, 'invalid_improvement_holdout_progress');
  }
  const binding = registry.get(request.campaignId, request.bindingFingerprint);
  const retainedSelection = checkpoint.sources[raw.arm];
  request = retainedSelection.request ?? request;
  let result;
  try {
    result = await runImprovementArtifact(binding, request, { ...options, retainedSelection, holdoutPrefix });
  } catch (error) {
    if (error instanceof ImprovementHoldoutPrefixError) throw new SystemWorkerError(422, 'invalid_improvement_holdout_progress');
    throw error;
  }
  return boundedStudyArtifact(isImprovementArtifact(result)
    ? { status: 'complete', artifact: result }
    : { status: 'pending', progress: sealImprovementHoldoutProgress(checkpoint.fingerprint, raw.arm, result) });
}

export async function executeImprovementStudy(registry, raw, { phase = 'run', ...options } = {}) {
  let plan;
  let checkpoint;
  const workspaceExecution = raw && Object.hasOwn(raw, 'executionId');
  const workspaceFields = workspaceExecution ? ['executionId'] : [];
  try {
    if (workspaceExecution && (typeof raw.executionId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(raw.executionId))) {
      throw new Error('Invalid study execution identity');
    }
    if (phase === 'qualify') {
      if (!fields(raw, [...checkpointRequestFields, ...workspaceFields])) throw new Error('Invalid checkpoint request');
      checkpoint = await verifyImprovementStudyCheckpoint(raw);
      plan = checkpoint.plan;
      if (Object.values(checkpoint.sources).some(({ result, reference }) => result.liabilityMicrousd >= reference.budgetMicrousd)) {
        throw new Error('Improvement holdout budget is exhausted');
      }
    } else {
      if (!fields(raw, ['plan', 'expectedStudyFingerprint', ...workspaceFields])) throw new Error('Invalid study request');
      plan = readImprovementStudyPlan(raw.plan);
      if (improvementStudyPlanFingerprint(plan) !== raw.expectedStudyFingerprint) throw new Error('Invalid study pin');
    }
  } catch {
    throw new SystemWorkerError(422, 'invalid_improvement_study_request');
  }
  const entries = improvementStudyEntries(plan).map(([arm, request]) => [arm, workspaceExecution ? {
    ...request, executionId: improvementStudyArmExecutionId(raw.executionId, raw.expectedStudyFingerprint, arm),
  } : request]);
  if (checkpoint && entries.some(([arm, request]) =>
    !isDeepStrictEqual(workspaceExecution ? request : undefined, checkpoint.sources[arm].request))) {
    throw new SystemWorkerError(422, 'invalid_improvement_study_request');
  }
  const bindings = Object.fromEntries(entries.map(([arm, request]) => [
    arm, registry.get(request.campaignId, request.bindingFingerprint),
  ]));
  try { bindImprovementStudy(plan, bindings); } catch {
    throw new SystemWorkerError(422, 'incompatible_improvement_study_bindings');
  }

  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, ...(options.signal ? [options.signal] : [])]);
  signal.throwIfAborted();
  const ready = Promise.withResolvers();
  let waiting = entries.length;
  const beforeHoldout = async () => {
    if (--waiting === 0) ready.resolve();
    await ready.promise;
    signal.throwIfAborted();
  };
  const settled = await Promise.allSettled(entries.map(async ([arm, request]) => {
    try {
      return await runImprovementArtifact(bindings[arm], request, {
        ...options, signal, beforeHoldout,
        selectionOnly: phase === 'select', retainedSelection: checkpoint?.sources[arm],
      });
    } catch (error) {
      stop.abort(error);
      ready.resolve();
      throw error;
    }
  }));
  if (signal.aborted) throw signal.reason;
  const sources = Object.fromEntries(entries.map(([arm], index) => [arm, settled[index].value]));
  if (Buffer.byteLength(JSON.stringify(sources)) >= SYSTEM_ARTIFACT_BYTES) {
    throw new SystemWorkerError(422, 'system_artifact_too_large');
  }
  const record = await (phase === 'select' ? freezeImprovementStudy : collectImprovementStudy)(plan, sources);
  return boundedStudyArtifact(record);
}

export async function prepareRuntimeImprovementEvidence(value, registries) {
  const artifact = value?.artifact;
  const scenario = isScenarioImprovementSource(artifact);
  if (registries && !(scenario ? registries.scenarioRegistry : registries.registry)) {
    throw new SystemWorkerError(422, 'improvement_source_not_enabled');
  }
  let result;
  try { result = await projectRuntimeImprovementEvidence(value); }
  catch { throw new SystemWorkerError(422, 'invalid_runtime_improvement_source'); }
  if (registries && scenario && !isScenarioCliImport(artifact)) {
    checkRegisteredPlan(registries.scenarioRegistry, artifact.request, artifact.plan);
  }
  if (registries && !scenario) {
    registries.registry.get(artifact.reference.systemId, artifact.reference.bindingFingerprint);
  }
  return result;
}
