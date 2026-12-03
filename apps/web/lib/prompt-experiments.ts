import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  isEngineRunId, isMultiArmExperimentPlan, parseJsonWithUniqueKeys, prepareImprovementContinuation, prepareMultiArmExperiment,
  prepareMultiArmStudyExperiment, preparePromptExperiment,
  PROMPT_EXPERIMENT_PREPARE_REQUEST_BYTES, PROMPT_EXPERIMENT_SOURCE_REQUEST_BYTES, PROMPT_IMPROVEMENT_CONTINUATION_BYTES, readPromptExperimentPlan,
  QUALIFIED_PROMPT_EXPERIMENT_WORKSPACE_BYTES, readMultiArmExperimentPlan, readQualifiedPromptExperimentProof, readWorkspaceImprovementStudyEvidence,
  replayMultiArmStudyExperimentPreparation, replayQualifiedPromptExperimentLaunch, verifyQualifiedPromptExperiment, WorkspaceEngineError,
  type MultiArmExperimentDesign, type MultiArmExperimentPlan,
  type PromptExperimentEvidence, type PromptExperimentPlan, type PromptImprovementContinuationRound,
  type QualifiedPromptExperimentComparison, type QualifiedPromptExperimentProof, type QualifiedPromptExperimentSource,
} from "@open-evals/core";
import {
  analyzeWorkspacePromptExperiment, enrollWorkspacePromptExperiment, getPromptAuthoringDetail, getWorkspaceImprovementRun, getWorkspaceImprovementStudy,
  getWorkspacePromptExperiment, getWorkspaceSystemRunEvidence, recordWorkspacePromptExposure, recordWorkspacePromptOutcome, sealWorkspacePromptCohort,
} from "@open-evals/db";
import { requireRouteAuth } from "./auth";
import { InstructionRequestError, instructionJson, readInstructionJson } from "./instruction-request";
import { registeredRunErrorResponse } from "./workspace-registered-run";

const id = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(value);
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const bad = (message = "prompt_experiment_request_invalid") => new WorkspaceEngineError(422, message);
const has = (value: unknown, key: string) => value !== null && typeof value === "object" && Object.hasOwn(value, key);
const multiArmPreparationSchema = "open-evals-workspace-prompt-multi-arm-prepare-v1";

function exact(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length ||
      keys.some(key => !Object.hasOwn(value, key))) throw bad();
  return value as Record<string, unknown>;
}

export async function requirePromptExperimentAuth(mode: "admin" | "write" | "read" | "system" | "resolve") {
  const auth = await requireRouteAuth(mode === "admin" ? "admin" : mode === "read" ? "viewer" : "editor",
    mode === "read" ? "prompts:read" : "experiments:write");
  const canReadSystemRuns = auth.authKind !== "api_key" && auth.scopes.some(scope => scope === "admin" || scope === "evals:read");
  if ((mode === "admin" && auth.authKind === "api_key") ||
      (mode === "system" && !canReadSystemRuns) ||
      (auth.authKind === "local" && (process.env.NODE_ENV === "production" || process.env.VERCEL))) {
    throw new WorkspaceEngineError(403, "prompt_experiment_workspace_session_required");
  }
  if (mode === "resolve" && !auth.scopes.some(scope => scope === "admin" || scope === "prompts:read")) {
    throw new WorkspaceEngineError(403, "api_key_scope_forbidden:prompts:read");
  }
  return { workspaceId: auth.workspaceId, actorId: auth.user.id, projectId: auth.projectId, canReadSystemRuns };
}

type Scope = Awaited<ReturnType<typeof requirePromptExperimentAuth>>;

function requireGrant(scope: Scope, experimentId: string, planFingerprint: string) {
  let matched: { qualifiedLaunchFingerprint?: string } | undefined;
  try {
    const raw = process.env.OPEN_EVALS_PROMPT_AB_GRANTS;
    const list = raw && Buffer.byteLength(raw) <= 64 * 1024 ? parseJsonWithUniqueKeys(raw) : null;
    if (!Array.isArray(list) || list.length > 128) throw new Error();
    const seen = new Set<string>();
    for (const entry of list) {
      const qualified = has(entry, "qualifiedLaunchFingerprint");
      const grant = exact(entry, ["workspaceId", "experimentId", "planFingerprint", ...(qualified ? ["qualifiedLaunchFingerprint"] : [])]);
      if (!id(grant.workspaceId) || !id(grant.experimentId) || !sha(grant.planFingerprint)) throw new Error();
      const pin = grant.qualifiedLaunchFingerprint;
      if (qualified && !sha(pin)) throw new Error();
      const key = JSON.stringify([grant.workspaceId, grant.experimentId]);
      if (seen.has(key)) throw new Error();
      seen.add(key);
      if (grant.workspaceId === scope.workspaceId && grant.experimentId === experimentId && grant.planFingerprint === planFingerprint) {
        matched = sha(pin) ? { qualifiedLaunchFingerprint: pin } : {};
      }
    }
  } catch { throw new WorkspaceEngineError(503, "prompt_experiment_grants_not_configured"); }
  if (!matched) throw new WorkspaceEngineError(403, "prompt_experiment_not_approved");
  return matched;
}

function readExperimentRequest(request: Request, ordinaryLimit: number) {
  const declared = request.headers.get("content-length");
  return readInstructionJson(request, text => {
    const value = parseJsonWithUniqueKeys(text);
    if (!has(value, "qualifiedLaunch") &&
        (Buffer.byteLength(text) > ordinaryLimit || declared && /^\d+$/.test(declared) && Number(declared) > ordinaryLimit)) {
      throw new InstructionRequestError(413, "instruction_request_too_large");
    }
    return value;
  }, QUALIFIED_PROMPT_EXPERIMENT_WORKSPACE_BYTES);
}

function qualifiedProof(scope: Scope, value: unknown): QualifiedPromptExperimentProof {
  if (!scope.canReadSystemRuns) throw new WorkspaceEngineError(403, "prompt_experiment_workspace_session_required");
  try { return readQualifiedPromptExperimentProof(value); }
  catch { throw bad("prompt_experiment_qualified_launch_mismatch"); }
}

async function readSavedPromptStudy(scope: Scope, studyExecutionId: string) {
  const saved = await getWorkspaceImprovementStudy(scope, studyExecutionId);
  if (!saved) throw new WorkspaceEngineError(404, "prompt_experiment_study_not_found");
  if (saved.state !== "completed") throw new WorkspaceEngineError(409, "prompt_experiment_study_not_completed");
  try {
    if (saved.request.executionId !== studyExecutionId) throw new Error("Mismatched study execution");
    return readWorkspaceImprovementStudyEvidence(saved.artifactJson, saved.request);
  } catch { throw new WorkspaceEngineError(409, "prompt_experiment_study_conflict"); }
}

async function loadEnrollmentEvidence(scope: Scope, plan: PromptExperimentPlan,
  { executionId, studyExecutionId, study }: { executionId?: string; studyExecutionId?: string; study?: unknown }):
  Promise<PromptExperimentEvidence> {
  if (plan.source.study) {
    if (studyExecutionId) study = await readSavedPromptStudy(scope, studyExecutionId);
    const { record, expectedStudyFingerprint, expectedRecordFingerprint } =
      exact(study, ["record", "expectedStudyFingerprint", "expectedRecordFingerprint"]);
    if (expectedStudyFingerprint !== plan.source.study.studyFingerprint ||
        expectedRecordFingerprint !== plan.source.study.recordFingerprint) throw bad("prompt_experiment_source_mismatch");
    return { study: { record, expectedStudyFingerprint, expectedRecordFingerprint } };
  }
  if (!executionId) throw bad();
  const original = await getWorkspaceImprovementRun(scope, executionId);
  if (original?.state !== "completed") throw new WorkspaceEngineError(404, "prompt_experiment_optimization_not_found");
  try {
    const artifact = parseJsonWithUniqueKeys(original.artifactJson) as { request?: { executionId?: string } } | null;
    if (artifact?.request?.executionId !== executionId) throw new Error();
    return { artifact, artifactFingerprint: plan.source.artifactFingerprint };
  } catch { throw bad("prompt_experiment_source_mismatch"); }
}

async function prepareWorkspaceExperiment(scope: Scope, evidence: PromptExperimentEvidence, definitionId: string,
  baselineVersionId: string, candidateVersionId: string, design: PromptExperimentPlan["design"]) {
  const [baseline, candidate] = await Promise.all([baselineVersionId, candidateVersionId].map(versionId =>
    getPromptAuthoringDetail({ scope, definitionId, versionId })));
  if (!baseline?.selectedVersion || !candidate?.selectedVersion) throw new WorkspaceEngineError(404, "prompt_experiment_version_not_found");
  if (baseline.selectedVersion.id !== baselineVersionId || candidate.selectedVersion.id !== candidateVersionId) {
    throw new WorkspaceEngineError(409, "prompt_experiment_version_conflict");
  }
  try {
    return await preparePromptExperiment({ ...evidence, design, definitionId,
      baseline: { versionId: baselineVersionId, compiledText: baseline.selectedVersion.compiledText },
      candidate: { versionId: candidateVersionId, compiledText: candidate.selectedVersion.compiledText } });
  } catch { throw bad("prompt_experiment_source_mismatch"); }
}

async function replayWorkspaceQualifiedLaunch(scope: Scope, proof: QualifiedPromptExperimentProof, studyExecutionId?: string) {
  let replayed;
  try { replayed = await replayQualifiedPromptExperimentLaunch(proof); }
  catch { throw bad("prompt_experiment_qualified_launch_mismatch"); }
  const { plan, study, launch } = replayed;
  const saved = studyExecutionId ? await readSavedPromptStudy(scope, studyExecutionId) : study;
  const checked = await prepareWorkspaceExperiment(scope, { study: saved }, plan.definitionId, plan.baseline.versionId,
    plan.candidate.versionId, plan.design);
  if (!isDeepStrictEqual(plan, checked)) throw bad("prompt_experiment_source_mismatch");
  return { plan, launch };
}

async function prepareWorkspaceMultiArmExperiment(scope: Scope, raw: unknown) {
  const studied = has(raw, "studyExecutionId");
  const { definitionId, design, controlArm, arms, studyExecutionId } =
    exact(raw, ["schema", "definitionId", "design", "controlArm", "arms", ...(studied ? ["studyExecutionId"] : [])]);
  if (!id(definitionId) || !id(controlArm) || !Array.isArray(arms) || arms.length < 3 || arms.length > 8) throw bad();
  if (studied && !isEngineRunId(studyExecutionId)) throw bad();
  const versions = arms.map((rawArm: unknown) => {
    const arm = exact(rawArm, ["id", "versionId", "weightBps"]);
    if (!id(arm.id) || !id(arm.versionId) || typeof arm.weightBps !== "number") throw bad();
    return { id: arm.id, versionId: arm.versionId, weightBps: arm.weightBps };
  });
  const compiled = await Promise.all(versions.map(async arm => {
    const version = (await getPromptAuthoringDetail({ scope, definitionId, versionId: arm.versionId }))?.selectedVersion;
    if (!version) throw new WorkspaceEngineError(404, "prompt_experiment_version_not_found");
    if (version.id !== arm.versionId) throw new WorkspaceEngineError(409, "prompt_experiment_version_conflict");
    return { ...arm, compiledText: version.compiledText };
  }));
  const study = isEngineRunId(studyExecutionId) ? await readSavedPromptStudy(scope, studyExecutionId) : undefined;
  const input = { definitionId, design: design as MultiArmExperimentDesign, controlArm, arms: compiled };
  try { return study ? await prepareMultiArmStudyExperiment({ ...input, study }) : prepareMultiArmExperiment(input); }
  catch { throw bad("prompt_experiment_plan_invalid"); }
}

async function registerMultiArmExperiment(scope: Scope, raw: unknown) {
  const studied = has(raw, "studyExecutionId");
  const value = exact(raw, ["plan", "planFingerprint", ...(studied ? ["studyExecutionId"] : [])]);
  if (!sha(value.planFingerprint)) throw bad();
  let plan: MultiArmExperimentPlan;
  try { plan = readMultiArmExperimentPlan(value.plan, value.planFingerprint); }
  catch { throw bad("prompt_experiment_plan_invalid"); }
  if (requireGrant(scope, plan.design.id, plan.fingerprint).qualifiedLaunchFingerprint !== undefined) {
    throw new WorkspaceEngineError(403, "prompt_experiment_not_approved");
  }
  const studyExecutionId = isEngineRunId(value.studyExecutionId) ? value.studyExecutionId : undefined;
  if (studied !== Boolean(plan.source) || studied && !studyExecutionId) throw bad("prompt_experiment_source_mismatch");
  if (studyExecutionId) {
    const study = await readSavedPromptStudy(scope, studyExecutionId);
    try { await replayMultiArmStudyExperimentPreparation(plan, plan.fingerprint, study); }
    catch { throw bad("prompt_experiment_source_mismatch"); }
  }
  const result = await enrollWorkspacePromptExperiment(scope, { plan, ...(studyExecutionId ? { studyExecutionId } : {}) });
  return instructionJson(result, result.replayed ? 200 : 201);
}

export async function previewWorkspaceStudyExperiment(scope: Scope, request: Request) {
  const raw = await readExperimentRequest(request, PROMPT_EXPERIMENT_PREPARE_REQUEST_BYTES);
  if ((raw as { schema?: unknown } | null)?.schema === multiArmPreparationSchema) {
    const plan = await prepareWorkspaceMultiArmExperiment(scope, raw);
    return instructionJson({ plan, planFingerprint: plan.fingerprint });
  }
  if (has(raw, "qualifiedLaunch")) {
    const saved = has(raw, "studyExecutionId");
    const { studyExecutionId, qualifiedLaunch } = exact(raw, ["qualifiedLaunch", ...(saved ? ["studyExecutionId"] : [])]);
    if (saved && !isEngineRunId(studyExecutionId)) throw bad();
    const { plan, launch } = await replayWorkspaceQualifiedLaunch(scope, qualifiedProof(scope, qualifiedLaunch),
      isEngineRunId(studyExecutionId) ? studyExecutionId : undefined);
    return instructionJson({ plan, planFingerprint: plan.fingerprint, qualifiedLaunch: launch });
  }
  const { studyExecutionId, definitionId, baselineVersionId, candidateVersionId, design } =
    exact(raw, ["studyExecutionId", "definitionId", "baselineVersionId", "candidateVersionId", "design"]);
  if (!isEngineRunId(studyExecutionId) || !id(definitionId) || !id(baselineVersionId) || !id(candidateVersionId)) throw bad();
  const study = await readSavedPromptStudy(scope, studyExecutionId);
  const plan = await prepareWorkspaceExperiment(scope, { study }, definitionId, baselineVersionId,
    candidateVersionId, design as PromptExperimentPlan["design"]);
  return instructionJson({ plan, planFingerprint: plan.fingerprint });
}

export async function registerPromptExperiment(scope: Scope, request: Request) {
  const raw = await readExperimentRequest(request, PROMPT_EXPERIMENT_SOURCE_REQUEST_BYTES);
  if (isMultiArmExperimentPlan((raw as { plan?: unknown } | null)?.plan)) {
    return registerMultiArmExperiment(scope, raw);
  }
  const qualified = has(raw, "qualifiedLaunch");
  const source = has(raw, "studyExecutionId") ? ["studyExecutionId"] : qualified ? [] : has(raw, "study") ? ["study"] : ["executionId"];
  const value = exact(raw, [...source, "plan", "planFingerprint", ...(qualified ? ["qualifiedLaunch"] : [])]);
  const executionId = isEngineRunId(value.executionId) ? value.executionId : undefined;
  const studyExecutionId = isEngineRunId(value.studyExecutionId) ? value.studyExecutionId : undefined;
  if (!sha(value.planFingerprint) || source.includes("executionId") && !executionId ||
      source.includes("studyExecutionId") && !studyExecutionId) throw bad();
  let plan: PromptExperimentPlan;
  try { plan = readPromptExperimentPlan(value.plan, value.planFingerprint); }
  catch { throw bad("prompt_experiment_plan_invalid"); }
  if ((!source.includes("executionId")) !== Boolean(plan.source.study)) throw bad("prompt_experiment_source_mismatch");
  const grant = requireGrant(scope, plan.design.id, plan.fingerprint);
  const proof = qualified ? qualifiedProof(scope, value.qualifiedLaunch) : undefined;
  if (grant.qualifiedLaunchFingerprint !== proof?.expectedLaunchFingerprint) {
    throw new WorkspaceEngineError(403, "prompt_experiment_not_approved");
  }
  const checked = proof
    ? await replayWorkspaceQualifiedLaunch(scope, proof, studyExecutionId)
    : { plan: await prepareWorkspaceExperiment(scope,
      await loadEnrollmentEvidence(scope, plan, { executionId, studyExecutionId, study: value.study }),
      plan.definitionId, plan.baseline.versionId, plan.candidate.versionId, plan.design), launch: undefined };
  if (!isDeepStrictEqual(plan, checked.plan)) throw bad("prompt_experiment_source_mismatch");
  const result = await enrollWorkspacePromptExperiment(scope, {
    plan, ...(executionId ? { executionId } : {}), ...(studyExecutionId ? { studyExecutionId } : {}),
    ...(checked.launch ? { qualifiedLaunch: checked.launch } : {}),
  });
  return instructionJson(result, result.replayed ? 200 : 201);
}

export async function actOnPromptExperiment(scope: Scope, experimentId: string,
  operation: "assign" | "resolve" | "outcome" | "seal" | "analyze", request: Request) {
  if (!id(experimentId)) throw bad();
  if (operation === "analyze") {
    const raw = await readExperimentRequest(request, PROMPT_EXPERIMENT_PREPARE_REQUEST_BYTES);
    const qualified = has(raw, "qualifiedLaunch");
    const { planFingerprint, qualifiedLaunch } = exact(raw, ["planFingerprint", ...(qualified ? ["qualifiedLaunch"] : [])]);
    if (!sha(planFingerprint)) throw bad();
    return instructionJson(await analyzeWorkspacePromptExperiment(scope, experimentId, planFingerprint,
      qualified ? qualifiedProof(scope, qualifiedLaunch) : undefined));
  }
  const assigning = operation === "assign" || operation === "resolve";
  const fields = assigning ? ["planFingerprint", "assignmentUnitId", "requestId"] :
    operation === "outcome" ? ["planFingerprint", "outcome"] : ["planFingerprint"];
  const value = exact(await readInstructionJson(request, operation === "resolve" ? parseJsonWithUniqueKeys : undefined), fields);
  const { planFingerprint } = value;
  if (!sha(planFingerprint)) throw bad();
  if (assigning) {
    if (!id(value.assignmentUnitId) || !id(value.requestId)) throw bad();
    const grant = requireGrant(scope, experimentId, planFingerprint);
    const result = await recordWorkspacePromptExposure(scope, experimentId, planFingerprint,
      { assignmentUnitId: value.assignmentUnitId, requestId: value.requestId }, operation === "resolve", grant.qualifiedLaunchFingerprint);
    return instructionJson(result, result.replayed ? 200 : 201);
  }
  if (operation === "outcome") {
    const outcome = exact(value.outcome, ["requestId", "promptSha256", "evaluatorFingerprint", "evidenceFingerprint",
      "passed", "criticalFailure", "costMicrousd", "latencyMs"]);
    if (!id(outcome.requestId) || !sha(outcome.promptSha256) || !sha(outcome.evaluatorFingerprint) || !sha(outcome.evidenceFingerprint) ||
        typeof outcome.passed !== "boolean" || typeof outcome.criticalFailure !== "boolean" ||
        typeof outcome.costMicrousd !== "number" || typeof outcome.latencyMs !== "number") throw bad();
    const result = await recordWorkspacePromptOutcome(scope, experimentId, planFingerprint, {
      requestId: outcome.requestId, promptSha256: outcome.promptSha256, evaluatorFingerprint: outcome.evaluatorFingerprint,
      evidenceFingerprint: outcome.evidenceFingerprint, passed: outcome.passed, criticalFailure: outcome.criticalFailure,
      costMicrousd: outcome.costMicrousd, latencyMs: outcome.latencyMs,
    });
    return instructionJson(result, result.replayed ? 200 : 201);
  }
  return instructionJson(await sealWorkspacePromptCohort(scope, experimentId, planFingerprint));
}

async function readPromptExperimentSystemArchive(workspaceId: string, runId: string, expectedFingerprint: string) {
  const saved = await getWorkspaceSystemRunEvidence(workspaceId, runId);
  if (!saved) throw new WorkspaceEngineError(404, "prompt_experiment_system_run_not_found");
  if (saved.state !== "completed") throw new WorkspaceEngineError(409, "prompt_experiment_system_run_not_completed");
  let artifact: unknown;
  try { artifact = parseJsonWithUniqueKeys(saved.artifactJson); }
  catch { throw new WorkspaceEngineError(409, "prompt_experiment_system_run_conflict"); }
  if ((artifact as { fingerprint?: unknown } | null)?.fingerprint !== expectedFingerprint) {
    throw new WorkspaceEngineError(409, "prompt_experiment_system_run_conflict");
  }
  return { artifact, artifactFingerprint: expectedFingerprint, claimedAt: saved.claimedAt };
}

export async function recordPromptExperimentSystemOutcome(scope: Scope, experimentId: string, request: Request) {
  if (!id(experimentId)) throw bad();
  const { planFingerprint, requestId, systemRunId, artifactFingerprint, costMicrousd, latencyMs } =
    exact(await readInstructionJson(request, parseJsonWithUniqueKeys, 4096),
      ["planFingerprint", "requestId", "systemRunId", "artifactFingerprint", "costMicrousd", "latencyMs"]);
  if (!sha(planFingerprint) || !id(requestId) || !isEngineRunId(systemRunId) || !sha(artifactFingerprint) ||
      typeof costMicrousd !== "number" || !Number.isSafeInteger(costMicrousd) || costMicrousd < 0 || costMicrousd > 1e9 ||
      typeof latencyMs !== "number" || !Number.isSafeInteger(latencyMs) || latencyMs < 0 || latencyMs > 1e9) throw bad();
  const archive = await readPromptExperimentSystemArchive(scope.workspaceId, systemRunId, artifactFingerprint);
  const result = await recordWorkspacePromptOutcome(scope, experimentId, planFingerprint,
    { requestId, systemRunId, ...archive, costMicrousd, latencyMs });
  return instructionJson(result, result.replayed ? 200 : 201);
}

export async function loadPromptExperiment(scope: Scope, experimentId: string) {
  const value = id(experimentId) ? await getWorkspacePromptExperiment(scope, experimentId) : undefined;
  return value ? instructionJson({ status: value.status, plan: value.plan, report: value.report,
    ...(value.qualifiedLaunch ? { qualifiedLaunch: value.qualifiedLaunch } : {}) })
    : instructionJson({ error: "prompt_experiment_not_found" }, 404);
}

async function loadExperimentSystemSources(scope: Scope,
  runs: Array<{ runId: string; artifactFingerprint: string }> | undefined,
  reserve: (source: QualifiedPromptExperimentSource) => void) {
  if (!runs) throw new WorkspaceEngineError(409, "prompt_experiment_storage_conflict");
  const sources = [];
  for (const { runId, artifactFingerprint } of runs) {
    const { artifact } = await readPromptExperimentSystemArchive(scope.workspaceId, runId, artifactFingerprint);
    const source = { artifact, artifactFingerprint };
    reserve(source);
    sources.push(source);
  }
  return sources;
}

export async function exportWorkspaceQualifiedExperiment(scope: Scope, experimentId: string, request: Request) {
  if (!id(experimentId)) throw bad();
  const limit = QUALIFIED_PROMPT_EXPERIMENT_WORKSPACE_BYTES;
  const { preparation, expectedLaunchFingerprint, reportFingerprint } =
    exact(await readInstructionJson(request, parseJsonWithUniqueKeys, limit),
      ["preparation", "expectedLaunchFingerprint", "reportFingerprint"]);
  if (!sha(expectedLaunchFingerprint) || !sha(reportFingerprint)) throw bad();
  const saved = await getWorkspacePromptExperiment(scope, experimentId, true);
  if (!saved) throw new WorkspaceEngineError(404, "prompt_experiment_not_found");
  if (!saved.report) throw new WorkspaceEngineError(409, "prompt_experiment_report_required");
  if (saved.report.schema !== "open-evals-prompt-ab-report-v1" || isMultiArmExperimentPlan(saved.plan)) {
    throw bad("prompt_experiment_qualified_evidence_required");
  }
  if (saved.report.fingerprint !== reportFingerprint) throw new WorkspaceEngineError(409, "prompt_experiment_report_conflict");
  if (saved.qualifiedLaunch && saved.qualifiedLaunch.fingerprint !== expectedLaunchFingerprint) {
    throw bad("prompt_experiment_qualified_launch_mismatch");
  }
  if (!saved.plan.design.outcomeEvidence) throw bad("prompt_experiment_qualified_evidence_required");

  const comparison: QualifiedPromptExperimentComparison = { record: saved.report,
    expected_record_fingerprint: reportFingerprint, expected_plan_fingerprint: expectedLaunchFingerprint, preparation, sources: [] };
  const tooLarge = () => new WorkspaceEngineError(413, "prompt_experiment_qualified_evidence_too_large");
  let bytes = Buffer.byteLength(JSON.stringify(comparison));
  if (bytes > limit) throw tooLarge();
  comparison.sources = await loadExperimentSystemSources(scope, saved.systemRuns, source => {
    bytes += Buffer.byteLength(JSON.stringify(source)) + 1;
    if (bytes > limit) throw tooLarge();
  });
  let verification;
  try {
    verification = await verifyQualifiedPromptExperiment({ preparation, expectedLaunchFingerprint,
      report: saved.report, reportFingerprint, sources: comparison.sources });
  } catch { throw bad("prompt_experiment_qualified_evidence_mismatch"); }
  const result = { comparison, verification };
  if (Buffer.byteLength(JSON.stringify(result)) > limit) throw tooLarge();
  return instructionJson(result);
}

export async function prepareWorkspacePromptContinuation(scope: Scope, experimentId: string, request: Request) {
  if (!id(experimentId)) throw bad();
  const value = exact(await readInstructionJson(request, parseJsonWithUniqueKeys, PROMPT_IMPROVEMENT_CONTINUATION_BYTES),
    ["campaignId", "driverSha256", "plan", "history"]);
  const { campaignId, driverSha256 } = value;
  if (!id(campaignId) || !sha(driverSha256) || !Array.isArray(value.history) || value.history.length < 1 || value.history.length > 8 ||
      !value.plan || typeof value.plan !== "object" || Array.isArray(value.plan)) throw bad("prompt_experiment_continuation_invalid");
  const draft = value.plan as Record<string, unknown>;
  const prompts = exact(draft.prompts, ["ruleEdits"]);
  const entries = value.history.map((raw: unknown) => {
    const optional = ["study", "systemEvidence", "qualifiedLaunch", "planFingerprint"].filter(key => has(raw, key));
    const entry = exact(raw, ["experimentId", "reportFingerprint", ...optional]);
    if (!id(entry.experimentId) || !sha(entry.reportFingerprint)) throw bad("prompt_experiment_continuation_invalid");
    if (optional.includes("planFingerprint") && !sha(entry.planFingerprint)) throw bad("prompt_experiment_continuation_invalid");
    const qualified = optional.includes("qualifiedLaunch") ? qualifiedProof(scope, entry.qualifiedLaunch) : undefined;
    return { experimentId: entry.experimentId, reportFingerprint: entry.reportFingerprint,
      ...(sha(entry.planFingerprint) ? { planFingerprint: entry.planFingerprint } : {}),
      ...(Object.hasOwn(entry, "study") ? { study: entry.study } : {}),
      ...(qualified ? { qualifiedLaunch: qualified } : {}),
      ...(Object.hasOwn(entry, "systemEvidence") ? { systemEvidence: entry.systemEvidence } : {}) };
  });
  if (entries.at(-1)?.experimentId !== experimentId || new Set(entries.map(entry => entry.experimentId)).size !== entries.length) {
    throw bad("prompt_experiment_continuation_invalid");
  }

  const history: PromptImprovementContinuationRound[] = [];
  let proofBytes = 0;
  const proofTooLarge = () => new WorkspaceEngineError(413, "prompt_experiment_continuation_too_large");
  const reserve = (size: number) => {
    proofBytes += size;
    if (proofBytes > PROMPT_IMPROVEMENT_CONTINUATION_BYTES) throw proofTooLarge();
  };
  for (const entry of entries) {
    const saved = await getWorkspacePromptExperiment(scope, entry.experimentId, scope.canReadSystemRuns);
    if (!saved) throw new WorkspaceEngineError(404, "prompt_experiment_not_found");
    if (!saved.report) throw new WorkspaceEngineError(409, "prompt_experiment_report_required");
    if (saved.report.fingerprint !== entry.reportFingerprint) throw new WorkspaceEngineError(409, "prompt_experiment_report_conflict");
    if (saved.report.schema === "open-evals-prompt-multi-arm-report-v1") {
      if (!isMultiArmExperimentPlan(saved.plan) || !saved.plan.source || !saved.studyExecutionId ||
          !entry.planFingerprint || entry.planFingerprint !== saved.plan.fingerprint ||
          ["study", "systemEvidence", "qualifiedLaunch"].some(key => has(entry, key))) {
        throw bad("prompt_experiment_continuation_invalid");
      }
      const study = await readSavedPromptStudy(scope, saved.studyExecutionId);
      const round = { study, report: saved.report, reportFingerprint: entry.reportFingerprint, planFingerprint: entry.planFingerprint };
      reserve(Buffer.byteLength(JSON.stringify(round)));
      history.push(round);
      continue;
    }
    if (isMultiArmExperimentPlan(saved.plan) || entry.planFingerprint) throw bad("prompt_experiment_continuation_invalid");
    if (saved.qualifiedLaunch && saved.qualifiedLaunch.fingerprint !== entry.qualifiedLaunch?.expectedLaunchFingerprint) {
      throw bad("prompt_experiment_qualified_launch_mismatch");
    }
    const fromQualification = Boolean(saved.qualifiedLaunch && !saved.studyExecutionId);
    if (Object.hasOwn(entry, "study") !== Boolean(saved.plan.source.study && !saved.studyExecutionId && !fromQualification)) {
      throw bad("prompt_experiment_source_mismatch");
    }
    const preparation = entry.qualifiedLaunch?.preparation as { qualification?: { input?: { optimizerStudy?: unknown } } } | undefined;
    const evidence = await loadEnrollmentEvidence(scope, saved.plan, {
      executionId: saved.executionId, studyExecutionId: saved.studyExecutionId,
      study: fromQualification ? preparation?.qualification?.input?.optimizerStudy : entry.study,
    });
    const round: Extract<PromptImprovementContinuationRound, { report: { schema: "open-evals-prompt-ab-report-v1" } }> =
      { ...evidence, report: saved.report, reportFingerprint: entry.reportFingerprint,
      ...(entry.qualifiedLaunch ? { qualifiedLaunch: entry.qualifiedLaunch } : {}),
      ...(Object.hasOwn(entry, "systemEvidence") ? { systemEvidence: entry.systemEvidence } : {}) };
    reserve(Buffer.byteLength(JSON.stringify(round)));
    const policy = saved.plan.design.outcomeEvidence;
    if (policy) {
      if (!scope.canReadSystemRuns) throw new WorkspaceEngineError(403, "prompt_experiment_workspace_session_required");
      if (Object.hasOwn(entry, "systemEvidence")) throw bad("prompt_experiment_source_mismatch");
      const sources = await loadExperimentSystemSources(scope, saved.systemRuns, source => reserve(Buffer.byteLength(JSON.stringify(source)) + 1));
      round.systemEvidence = { promptNodeId: policy.promptNodeId, criticalCheckIds: policy.criticalCheckIds, sources };
    }
    history.push(round);
  }

  const { report } = history[history.length - 1];
  const { definitionId } = report.cohort.plan;
  const seed = report.schema === "open-evals-prompt-multi-arm-report-v1"
    ? report.cohort.plan.arms.find(arm => arm.id === (report.selectedArm ?? report.cohort.plan.controlArm))
    : report.decision === "candidate_eligible" ? report.cohort.plan.candidate : report.cohort.plan.baseline;
  if (!seed) throw bad("prompt_experiment_continuation_invalid");
  const version = (await getPromptAuthoringDetail({ scope, definitionId, versionId: seed.versionId }))?.selectedVersion;
  if (!version) throw new WorkspaceEngineError(404, "prompt_experiment_version_not_found");
  if (version.id !== seed.versionId || createHash("sha256").update(version.compiledText).digest("hex") !== seed.promptSha256) {
    throw new WorkspaceEngineError(409, "prompt_experiment_version_conflict");
  }
  const proof = { campaignId, driverSha256, plan: { ...draft, prompts: { ...prompts, baseline: version.compiledText } }, history };
  if (Buffer.byteLength(JSON.stringify(proof)) > PROMPT_IMPROVEMENT_CONTINUATION_BYTES) throw proofTooLarge();
  try {
    return instructionJson({ ...await prepareImprovementContinuation(proof), proof });
  } catch { throw bad("prompt_experiment_continuation_invalid"); }
}

export function promptExperimentErrorResponse(error: unknown) {
  return registeredRunErrorResponse("prompt_experiment", error);
}
