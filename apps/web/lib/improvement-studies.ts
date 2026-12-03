import { prepareEvalWorkerRequest } from "@open-evals/adapters";
import {
  IMPROVEMENT_ARTIFACT_BYTES, isEngineRunId, parseJsonWithUniqueKeys, readWorkspaceImprovementQualificationPin,
  readWorkspaceImprovementStudy, readWorkspaceImprovementStudyCheckpoint, requireWorkspaceImprovementStudyGrant,
  verifyWorkspaceImprovementSelection, verifyWorkspaceImprovementStudy, WORKSPACE_IMPROVEMENT_STUDY_REQUEST_BYTES, WorkspaceEngineError,
} from "@open-evals/core";
import {
  claimWorkspaceImprovementQualification, claimWorkspaceImprovementStudy, getWorkspaceImprovementStudy,
  getWorkspaceImprovementStudyStart, settleWorkspaceImprovementQualification, settleWorkspaceImprovementStudy,
} from "@open-evals/db";
import { readInstructionJson } from "./instruction-request";
import { campaignRunErrorResponse, dispatchWorkspaceCampaignRun, loadWorkspaceCampaignRun, requireCampaignAuth } from "./workspace-campaign-run";

export const requireImprovementStudyAuth = (mode: "read" | "write") => requireCampaignAuth("improvement_study", mode);
type Scope = Awaited<ReturnType<typeof requireImprovementStudyAuth>>;

export function connectStudyWorker(request: Request, operation: "run" | "select" | "qualify" | "step") {
  const token = process.env.OPEN_EVALS_SYSTEM_TOKEN;
  if (!token || !/^[!-~]{32,512}$/.test(token)) throw new WorkspaceEngineError(503, "improvement_study_worker_not_configured");
  return prepareEvalWorkerRequest(`/v1/prompt-improvement/studies/${operation}`, {
    origin: process.env.OPEN_EVALS_SYSTEM_ORIGIN, token, signal: request.signal,
  }, { prefix: "improvement_study",
    requestBytes: operation === "step" ? 2 * IMPROVEMENT_ARTIFACT_BYTES + 1024 :
      operation === "qualify" ? IMPROVEMENT_ARTIFACT_BYTES + 1024 : WORKSPACE_IMPROVEMENT_STUDY_REQUEST_BYTES,
    responseBytes: IMPROVEMENT_ARTIFACT_BYTES, timeoutMs: 125_000 });
}

export async function createWorkspaceImprovementStudy(scope: Scope, request: Request, mode?: "staged") {
  const { plan, ...draft } = readWorkspaceImprovementStudy(
    await readInstructionJson(request, parseJsonWithUniqueKeys, WORKSPACE_IMPROVEMENT_STUDY_REQUEST_BYTES), mode
  );
  const grant = requireWorkspaceImprovementStudyGrant(process.env.OPEN_EVALS_IMPROVEMENT_STUDY_GRANTS,
    scope.workspaceId, scope.actorId, draft);
  const execute = connectStudyWorker(request, mode ? "select" : "run");
  return dispatchWorkspaceCampaignRun(grant, draft, async binding => {
    const raw = await execute({ plan, expectedStudyFingerprint: binding.studyFingerprint, executionId: binding.executionId });
    if (mode) await verifyWorkspaceImprovementSelection(raw, binding);
    else await verifyWorkspaceImprovementStudy(raw, binding);
    return raw;
  }, { claim: claimWorkspaceImprovementStudy, settle: settleWorkspaceImprovementStudy });
}

export async function qualifyWorkspaceImprovementStudy(scope: Scope, executionId: string, request: Request) {
  const checkpointFingerprint = readWorkspaceImprovementQualificationPin(
    await readInstructionJson(request, parseJsonWithUniqueKeys, 1024)
  );
  const { binding, selection } = await readWorkspaceStudySelection(scope, executionId, "staged", checkpointFingerprint);
  const grant = requireWorkspaceImprovementStudyGrant(process.env.OPEN_EVALS_IMPROVEMENT_STUDY_GRANTS,
    scope.workspaceId, scope.actorId, binding);
  const execute = connectStudyWorker(request, "qualify");
  const draft = { ...binding, checkpointFingerprint };
  return dispatchWorkspaceCampaignRun({ ...grant, checkpointFingerprint }, draft, async binding => {
    const raw = await execute({ ...selection, executionId: binding.executionId });
    await verifyWorkspaceImprovementStudy(raw, binding, selection);
    return raw;
  }, { claim: claimWorkspaceImprovementQualification, settle: settleWorkspaceImprovementQualification });
}

export async function readWorkspaceStudySelection(scope: Scope, executionId: string, mode: "staged" | "stepped", checkpointFingerprint?: string) {
  const saved = isEngineRunId(executionId) ? await getWorkspaceImprovementStudyStart(scope, executionId) : undefined;
  if (!saved) throw new WorkspaceEngineError(404, "improvement_study_run_not_found");
  if (saved.state !== "completed" || saved.request.mode !== mode) {
    throw new WorkspaceEngineError(409, "improvement_study_selection_required");
  }
  const conflict = () => new WorkspaceEngineError(409, "improvement_study_selection_conflict");
  let selection;
  try { selection = readWorkspaceImprovementStudyCheckpoint(saved.artifactJson, saved.request); }
  catch { throw conflict(); }
  if (checkpointFingerprint && checkpointFingerprint !== selection.expectedCheckpointFingerprint) throw conflict();
  return { binding: saved.request, selection };
}

export function loadWorkspaceImprovementStudy(scope: Scope, executionId: string) {
  return loadWorkspaceCampaignRun("improvement_study", scope, executionId, getWorkspaceImprovementStudy);
}

export function loadWorkspaceImprovementSelection(scope: Scope, executionId: string) {
  return loadWorkspaceCampaignRun("improvement_study", scope, executionId, async (scope, id) => {
    const selected = await getWorkspaceImprovementStudyStart(scope, id);
    if (selected?.state === "completed" && !selected.request.mode) return undefined;
    return selected;
  });
}

export const improvementStudyErrorResponse = (error: unknown) => campaignRunErrorResponse("improvement_study", error);
