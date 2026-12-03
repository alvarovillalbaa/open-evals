import { prepareSystemWorker, readSystemWorkerSourceSha256, verifyEngineCalibration } from "@open-evals/adapters";
import {
  compareSystemRelease, isEngineRunId, parseJsonWithUniqueKeys, prepareWorkspaceSystemCase,
  projectSystemCalibrationCase, readSystemArtifactRequest, readSystemCalibrationStage,
  readWorkspaceSystemArchiveImport, readWorkspaceSystemDraft, readWorkspaceSystemRelease, requireWorkspaceSystemGrant, stableHash,
  WORKSPACE_SYSTEM_ARCHIVE_IMPORT_BYTES, WorkspaceEngineError,
} from "@open-evals/core";
import { claimWorkspaceSystemRun, getWorkspaceSystemArchive, getWorkspaceSystemRun,
  saveWorkspaceSystemArchive, settleWorkspaceSystemRun } from "@open-evals/db";
import type { RouteAuthContext } from "./auth";
import { instructionJson, readInstructionJson } from "./instruction-request";
import { dispatchWorkspaceRegisteredRun, loadWorkspaceRegisteredRun, registeredRunErrorResponse } from "./workspace-registered-run";
import { readWorkspaceCalibrationSelection, workspaceCalibrationResponse, type CalibrationOperation } from "./workspace-calibration";
import { readWorkspaceSystemReleaseSources } from "./system-release-sources";

export async function createWorkspaceSystemRun(auth: RouteAuthContext, request: Request) {
  const draft = readWorkspaceSystemDraft(await readInstructionJson(request, parseJsonWithUniqueKeys));
  const { workspaceId } = auth;
  requireWorkspaceSystemGrant(process.env.OPEN_EVALS_SYSTEM_GRANTS, workspaceId, draft);
  const workerSourceSha256 = readSystemWorkerSourceSha256(process.env.OPEN_EVALS_SYSTEM_WORKER_SOURCE_SHA256);
  const worker = prepareSystemWorker({
    origin: process.env.OPEN_EVALS_SYSTEM_ORIGIN, token: process.env.OPEN_EVALS_SYSTEM_TOKEN,
    signal: request.signal, workerSourceSha256,
  });
  const { runId, datasetVersionId, rowId } = draft;
  const requestFingerprint = stableHash(workerSourceSha256 === undefined ? draft : { draft, workerSourceSha256 }, 64);
  return dispatchWorkspaceRegisteredRun(auth, { runId, datasetVersionId, rowId, requestFingerprint },
    snapshot => prepareWorkspaceSystemCase(draft, snapshot), raw => worker(readSystemArtifactRequest(raw)),
    { claim: claimWorkspaceSystemRun, settle: settleWorkspaceSystemRun });
}

export function loadWorkspaceSystemRun(workspaceId: string, runId: string) {
  return loadWorkspaceRegisteredRun("system", workspaceId, runId, getWorkspaceSystemRun);
}

export async function importWorkspaceSystemArchive(auth: RouteAuthContext, archiveId: string, request: Request) {
  if (!isEngineRunId(archiveId)) throw new WorkspaceEngineError(422, "system_archive_identity_invalid");
  const raw = await readInstructionJson(request, parseJsonWithUniqueKeys, WORKSPACE_SYSTEM_ARCHIVE_IMPORT_BYTES);
  const archive = readWorkspaceSystemArchiveImport(raw);
  const { created, record } = await saveWorkspaceSystemArchive({ workspaceId: auth.workspaceId, actorId: auth.user.id },
    archiveId, archive);
  return instructionJson({ archiveId, workspaceId: auth.workspaceId, datasetVersionId: record.datasetVersionId, rowId: record.rowId,
    artifactFingerprint: record.artifactFingerprint, artifactSha256: record.artifactSha256,
    archiveFingerprint: record.fingerprint }, created ? 201 : 200);
}

export async function loadWorkspaceSystemArchive(workspaceId: string, archiveId: string) {
  const record = isEngineRunId(archiveId) ? await getWorkspaceSystemArchive(workspaceId, archiveId) : undefined;
  if (!record) throw new WorkspaceEngineError(404, "system_archive_not_found");
  return new Response(record.artifactJson, { headers: {
    "Content-Type": "application/json", "Cache-Control": "no-store", "X-Open-Evals-System-Archive-Id": archiveId,
    "X-Open-Evals-Artifact-Sha256": record.artifactSha256, "X-Open-Evals-Archive-Fingerprint": record.fingerprint,
  } });
}

export async function prepareWorkspaceSystemCalibration(workspaceId: string, runId: string, request: Request,
  operation: CalibrationOperation) {
  const saved = isEngineRunId(runId) ? await getWorkspaceSystemRun(workspaceId, runId) : undefined;
  if (!saved) throw new WorkspaceEngineError(404, "system_run_not_found");
  if (saved.state !== "completed") throw new WorkspaceEngineError(409, "system_run_not_completed");

  const { fingerprint, targetId: checkId, group, memberId, fallback, cascade, policy, stage, reviews } = await readWorkspaceCalibrationSelection(
    request, operation, "checkId", "system_calibration_selection_invalid", readSystemCalibrationStage);
  let projection;
  try {
    projection = projectSystemCalibrationCase(parseJsonWithUniqueKeys(saved.artifactJson), {
      fingerprint, checkId, group, memberId, fallback, cascade, policy, stage,
    });
  } catch {
    throw new WorkspaceEngineError(422, "system_calibration_case_rejected");
  }
  return workspaceCalibrationResponse(request, operation === "review-view" ? { operation, source: projection } :
    { operation, source: projection, reviews });
}

export async function compareWorkspaceSystemRuns(scope: { workspaceId: string; actorId: string }, request: Request) {
  const selection = readWorkspaceSystemRelease(await readInstructionJson(request, parseJsonWithUniqueKeys));
  const { plan, calibration } = selection;
  const sources = await readWorkspaceSystemReleaseSources(scope, selection);
  try {
    const report = await compareSystemRelease({ plan, sources, ...(calibration === undefined ? {} : { calibration }) },
      raw => verifyEngineCalibration(raw, {
        origin: process.env.OPEN_EVALS_ENGINE_ORIGIN, token: process.env.OPEN_EVALS_ENGINE_TOKEN, signal: request.signal,
      }));
    return instructionJson(report);
  } catch (error) {
    if (error instanceof WorkspaceEngineError) throw error;
    throw new WorkspaceEngineError(422, "invalid_system_release_evidence");
  }
}

export function systemRunErrorResponse(error: unknown) {
  return registeredRunErrorResponse("system", error);
}
