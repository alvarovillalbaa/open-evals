import { isDeepStrictEqual } from "node:util";
import { prepareEvalWorkerRequest, prepareScenarioCampaignWorker, scenarioCampaignWorkerOriginFingerprint } from "@open-evals/adapters";
import {
  evaluateScenarioTrajectory, inspectScenarioTrajectory, prepareScenarioTrajectoryPlan, verifyScenarioTrajectory, SCENARIO_TRAJECTORY_PLAN_BYTES,
  isEngineRunId, parseJsonWithUniqueKeys, projectScenarioCalibrationCase, projectScenarioCalibrationReview, readScenarioCalibrationStage,
  readWorkspaceScenarioCampaignRun, requireWorkspaceScenarioCampaignGrant, WorkspaceEngineError,
  SCENARIO_CAMPAIGN_ARTIFACT_BYTES, SCENARIO_COMPARISON_PLAN_BYTES, scenarioComparisonOperations,
  SCENARIO_STUDY_PLAN_BYTES, SCENARIO_STUDY_RUN_BYTES, SCENARIO_STUDY_RECORD_BYTES, SCENARIO_STUDY_VERIFY_BYTES,
  prepareScenarioStudyEmbeddingInputs, readScenarioStudyEmbeddingRequest,
  readWorkspaceScenarioStudyCollect, projectWorkspaceScenarioStudyResult,
  type WorkspaceScenarioCampaignRun,
} from "@open-evals/core";
import { claimWorkspaceScenarioCampaignRun, getWorkspaceScenarioCampaignRun, getWorkspaceScenarioCampaignRunBinding,
  recoverWorkspaceScenarioCampaignRun, settleWorkspaceScenarioCampaignRun } from "@open-evals/db";
import { instructionJson, readInstructionJson } from "./instruction-request";
import { campaignRunErrorResponse, dispatchWorkspaceCampaignRun, loadWorkspaceCampaignRun, requireCampaignAuth,
  workspaceCampaignRunResponse } from "./workspace-campaign-run";
import { readWorkspaceCalibrationSelection, workspaceCalibrationResponse, type CalibrationOperation } from "./workspace-calibration";

export const requireScenarioCampaignAuth = (mode: "read" | "write") => requireCampaignAuth("scenario_campaign", mode);
type Scope = Awaited<ReturnType<typeof requireScenarioCampaignAuth>>;
type Binding = NonNullable<Awaited<ReturnType<typeof getWorkspaceScenarioCampaignRunBinding>>>;

const publicDraft = ({ executionId, campaignId, bindingFingerprint }: WorkspaceScenarioCampaignRun) =>
  ({ executionId, campaignId, bindingFingerprint });
const scenarioWorkerOptions = (signal: AbortSignal) => ({
  origin: process.env.OPEN_EVALS_SYSTEM_ORIGIN, token: process.env.OPEN_EVALS_SYSTEM_TOKEN, signal,
});

async function readScenarioCampaignOutcome(scope: Scope, binding: Binding, signal: AbortSignal) {
  const { request, view, token } = binding;
  if (view.state !== "outcome_unknown" || request.journalOriginFingerprint === undefined) return view;
  let artifact: string;
  try {
    const worker = prepareScenarioCampaignWorker(scenarioWorkerOptions(signal), request.journalOriginFingerprint);
    artifact = await worker(publicDraft(request), token, "recover");
  } catch {
    return view;
  }
  return recoverWorkspaceScenarioCampaignRun(scope, request, token, artifact);
}

export async function createWorkspaceScenarioCampaignRun(scope: Scope, request: Request) {
  const draft = readWorkspaceScenarioCampaignRun(await readInstructionJson(request));
  const grant = requireWorkspaceScenarioCampaignGrant(process.env.OPEN_EVALS_SCENARIO_CAMPAIGN_GRANTS, scope.workspaceId, scope.actorId, draft);
  const existing = await getWorkspaceScenarioCampaignRunBinding(scope, draft.executionId);
  if (existing) {
    if (!isDeepStrictEqual(publicDraft(existing.request), draft)) throw new WorkspaceEngineError(409, "scenario_campaign_run_storage_conflict");
    return workspaceCampaignRunResponse(draft.executionId, await readScenarioCampaignOutcome(scope, existing, request.signal), "retry");
  }
  const options = scenarioWorkerOptions(request.signal);
  const journalOriginFingerprint = process.env.OPEN_EVALS_SCENARIO_CAMPAIGN_JOURNAL_ENABLED === "true"
    ? scenarioCampaignWorkerOriginFingerprint(options) : undefined;
  const boundDraft = { ...draft, journalOriginFingerprint };
  const worker = prepareScenarioCampaignWorker(options, journalOriginFingerprint);
  return dispatchWorkspaceCampaignRun({ ...grant, journalOriginFingerprint }, boundDraft,
    (_, token, operation) => worker(draft, token, operation), {
    claim: claimWorkspaceScenarioCampaignRun, settle: settleWorkspaceScenarioCampaignRun,
    recover: journalOriginFingerprint !== undefined ? recoverWorkspaceScenarioCampaignRun : undefined,
  });
}

export function loadWorkspaceScenarioCampaignRun(scope: Scope, executionId: string, signal: AbortSignal) {
  return loadWorkspaceCampaignRun("scenario_campaign", scope, executionId, async () => {
    const binding = await getWorkspaceScenarioCampaignRunBinding(scope, executionId);
    return binding && readScenarioCampaignOutcome(scope, binding, signal);
  });
}

async function readCompletedScenarioCampaign(scope: Scope, executionId: string) {
  const saved = isEngineRunId(executionId) ? await getWorkspaceScenarioCampaignRun(scope, executionId) : undefined;
  if (!saved) throw new WorkspaceEngineError(404, "scenario_campaign_run_not_found");
  if (saved.state !== "completed") throw new WorkspaceEngineError(409, "scenario_campaign_run_not_completed");

  let archive: { schema?: string; request?: unknown; fingerprint?: string } | null;
  try {
    archive = parseJsonWithUniqueKeys(saved.artifactJson) as typeof archive;
  } catch {
    throw new WorkspaceEngineError(409, "scenario_campaign_run_storage_conflict");
  }
  if (archive?.schema !== "open-evals-scenario-campaign-artifact-v2" || !isDeepStrictEqual(archive.request, publicDraft(saved.request))) {
    throw new WorkspaceEngineError(409, "scenario_campaign_run_storage_conflict");
  }
  return archive;
}

export async function readWorkspaceScenarioCampaignPair(scope: Scope, baselineExecutionId: unknown, candidateExecutionId: unknown) {
  if (!isEngineRunId(baselineExecutionId) || !isEngineRunId(candidateExecutionId) || baselineExecutionId === candidateExecutionId) {
    throw new WorkspaceEngineError(422, "scenario_campaign_comparison_selection_invalid");
  }
  const [baseline, candidate] = await Promise.all([
    readCompletedScenarioCampaign(scope, baselineExecutionId),
    readCompletedScenarioCampaign(scope, candidateExecutionId),
  ]);
  return { baseline, candidate };
}

export async function collectWorkspaceScenarioStudy(scope: Scope, request: Request) {
  const value = await readInstructionJson(request, parseJsonWithUniqueKeys, SCENARIO_STUDY_RUN_BYTES);
  let approved;
  try { approved = readWorkspaceScenarioStudyCollect(value); }
  catch { throw new WorkspaceEngineError(422, "scenario_study_collection_invalid"); }
  const { baseline, candidate } = approved.plan;
  const sources = await readWorkspaceScenarioCampaignPair(scope, baseline.executionId, candidate.executionId);
  if (!isDeepStrictEqual(sources.baseline.request, baseline) || !isDeepStrictEqual(sources.candidate.request, candidate)) {
    throw new WorkspaceEngineError(409, "scenario_study_source_pin_mismatch");
  }
  const collect = prepareEvalWorkerRequest("/v1/scenario-campaign-runs/studies/collect", {
    origin: process.env.OPEN_EVALS_SYSTEM_ORIGIN, token: process.env.OPEN_EVALS_SYSTEM_TOKEN, signal: request.signal,
  }, { prefix: "scenario_study", requestBytes: SCENARIO_STUDY_VERIFY_BYTES, responseBytes: SCENARIO_STUDY_RECORD_BYTES,
    timeoutMs: 125_000, rejectionStatuses: [409] });
  const raw = await collect({ ...approved, sources });
  try {
    return instructionJson(await projectWorkspaceScenarioStudyResult(parseJsonWithUniqueKeys(raw), approved, sources));
  } catch {
    throw new WorkspaceEngineError(502, "scenario_study_worker_response_invalid");
  }
}

export async function prepareWorkspaceScenarioStudyEmbeddingInputs(scope: Scope, request: Request) {
  const value = await readInstructionJson(request, parseJsonWithUniqueKeys, SCENARIO_STUDY_PLAN_BYTES);
  let approved;
  try { approved = readScenarioStudyEmbeddingRequest(value); }
  catch { throw new WorkspaceEngineError(422, "scenario_study_embedding_selection_invalid"); }
  const { plan: { baseline, candidate }, expectedSourceFingerprints } = approved;
  const sources = await readWorkspaceScenarioCampaignPair(scope, baseline.executionId, candidate.executionId);
  if (sources.baseline.fingerprint !== expectedSourceFingerprints.baseline ||
      sources.candidate.fingerprint !== expectedSourceFingerprints.candidate) {
    throw new WorkspaceEngineError(409, "scenario_study_source_pin_mismatch");
  }
  try { return instructionJson(await prepareScenarioStudyEmbeddingInputs(approved, sources)); }
  catch { throw new WorkspaceEngineError(422, "scenario_study_embedding_inputs_unavailable"); }
}

export const WORKSPACE_SCENARIO_COMPARISON_REQUEST_BYTES = SCENARIO_COMPARISON_PLAN_BYTES + 1024;

async function scenarioComparisonSelection(scope: Scope, operation: "plan" | "compare" | "verify", raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new WorkspaceEngineError(422, "scenario_campaign_comparison_selection_invalid");
  }
  const body = raw as Record<string, unknown>;
  const fields = ["baselineExecutionId", "candidateExecutionId", operation === "verify" ? "record" : "plan"];
  if (operation !== "plan") fields.push("expectedPlanFingerprint");
  const { baselineExecutionId, candidateExecutionId, ...selection } = body;
  if (Object.keys(body).length !== fields.length || fields.some(field => !Object.hasOwn(body, field))) {
    throw new WorkspaceEngineError(422, "scenario_campaign_comparison_selection_invalid");
  }
  const sources = await readWorkspaceScenarioCampaignPair(scope, baselineExecutionId, candidateExecutionId);
  return { selection, sources };
}

export async function readWorkspaceScenarioComparison(scope: Scope, value: unknown) {
  const { selection, sources } = await scenarioComparisonSelection(scope, "compare", value);
  try {
    return await scenarioComparisonOperations.compare({ ...selection, sources });
  } catch {
    throw new WorkspaceEngineError(422, "scenario_campaign_comparison_evidence_rejected");
  }
}

export async function compareWorkspaceScenarioCampaigns(scope: Scope, operation: string, request: Request) {
  if (operation !== "plan" && operation !== "compare" && operation !== "verify") {
    throw new WorkspaceEngineError(404, "scenario_campaign_comparison_operation_not_found");
  }
  const maxBytes = operation === "verify" ? SCENARIO_CAMPAIGN_ARTIFACT_BYTES + 1024 : WORKSPACE_SCENARIO_COMPARISON_REQUEST_BYTES;
  const raw = await readInstructionJson(request, parseJsonWithUniqueKeys, maxBytes);
  if (operation === "compare") return instructionJson(await readWorkspaceScenarioComparison(scope, raw));
  const { selection, sources } = await scenarioComparisonSelection(scope, operation, raw);
  try {
    if (operation === "plan") {
      const { plan } = selection;
      if (!plan || typeof plan !== "object" || Array.isArray(plan) ||
          Object.hasOwn(plan, "baselineFingerprint") || Object.hasOwn(plan, "candidateFingerprint")) {
        throw new Error("Expected a campaign comparison draft");
      }
      const approved = scenarioComparisonOperations.plan({
        ...plan, baselineFingerprint: sources.baseline.fingerprint, candidateFingerprint: sources.candidate.fingerprint,
      });
      await scenarioComparisonOperations.compare({ plan: approved.plan, expectedPlanFingerprint: approved.planFingerprint, sources });
      return instructionJson(approved);
    }
    return instructionJson(await scenarioComparisonOperations.verify({ ...selection, sources }));
  } catch {
    throw new WorkspaceEngineError(422, "scenario_campaign_comparison_evidence_rejected");
  }
}

export async function prepareWorkspaceScenarioCalibration(scope: Scope, executionId: string, request: Request,
  operation: CalibrationOperation) {
  const archive = await readCompletedScenarioCampaign(scope, executionId);
  const { fingerprint, targetId: runId, group, memberId, policy, stage, reviews } = await readWorkspaceCalibrationSelection(
    request, operation, "runId", "scenario_calibration_selection_invalid", readScenarioCalibrationStage);
  const projection = await (operation === "review-view"
    ? projectScenarioCalibrationReview(archive, { fingerprint, runId }).then(source => ({ operation, source }))
    : projectScenarioCalibrationCase(archive, { fingerprint, runId, group, memberId, policy, stage })
      .then(source => ({ operation, source, reviews }))).catch(() => {
    throw new WorkspaceEngineError(422, "scenario_calibration_case_rejected");
  });
  return workspaceCalibrationResponse(request, projection);
}

export async function inspectWorkspaceScenarioTrajectory(scope: Scope, executionId: string) {
  const archive = await readCompletedScenarioCampaign(scope, executionId);
  try {
    return instructionJson(await inspectScenarioTrajectory(archive));
  } catch {
    throw new WorkspaceEngineError(422, "scenario_trajectory_source_rejected");
  }
}

export async function replayWorkspaceScenarioTrajectory(scope: Scope, executionId: string, operation: string, request: Request) {
  if (operation !== "plan" && operation !== "evaluate" && operation !== "verify") {
    throw new WorkspaceEngineError(404, "scenario_trajectory_operation_not_found");
  }
  const artifact = await readCompletedScenarioCampaign(scope, executionId);
  const maxBytes = operation === "plan" ? SCENARIO_TRAJECTORY_PLAN_BYTES : 2 * SCENARIO_TRAJECTORY_PLAN_BYTES;
  const body = await readInstructionJson(request, parseJsonWithUniqueKeys, maxBytes);
  try {
    if (operation === "plan") return instructionJson(await prepareScenarioTrajectoryPlan(artifact, body));
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.hasOwn(body, "artifact")) {
      throw new Error("Invalid workspace trajectory payload");
    }
    const value = { ...body, artifact };
    const result = operation === "verify" ? await verifyScenarioTrajectory(value) : await evaluateScenarioTrajectory(value);
    return instructionJson(result);
  } catch {
    throw new WorkspaceEngineError(422, "scenario_trajectory_evidence_rejected");
  }
}

export const scenarioCampaignRunErrorResponse = (error: unknown) => campaignRunErrorResponse("scenario_campaign", error);
