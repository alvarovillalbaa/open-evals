import { cancelEngineWorker, compareEngineSources, executeEngineWorker, readEngineWorkerCheckpoint, stepEngineWorker, verifyEngineWorkerRun } from "@open-evals/adapters";
import {
  buildWorkspaceEnginePlan, ENGINE_RECORD_BYTES, isEngineRunId, parseJsonWithUniqueKeys, prepareWorkspaceEngineDraft, prepareWorkspaceReleaseRequest,
  pinWorkspaceEngineVerification, prepareWorkspaceEngineCancellation, prepareWorkspaceEngineStep, readEngineEvalSetDefinition,
  readWorkspaceEngineVerificationRequest, stableHash, WorkspaceEngineError, engineRequestDeadlineMs,
  type WorkspaceEngineDraft
} from "@open-evals/core";
import {
  getWorkspaceEngineCheckpoint, getWorkspaceEngineDataset, getWorkspaceEngineEvalSetVersion, getWorkspaceEngineRun,
  saveWorkspaceEngineCheckpoint, saveWorkspaceEngineRun,
  EngineRunStoreError, isDatabaseUnavailable
} from "@open-evals/db";
import type { RouteAuthContext } from "./auth";
import { InstructionRequestError, instructionJson, readInstructionJson } from "./instruction-request";
import { readWorkspaceEngineReleaseSources } from "./engine-release-sources";
import { bindSystemSpanProvenance, loadSystemSpanRows, verifySystemSpanProvenance } from "./engine-system-spans";

export function workspaceEngineWorkerOptions(request: Request) {
  try {
    const requestDeadlineMs = engineRequestDeadlineMs(process.env.OPEN_EVALS_ENGINE_REQUEST_TIMEOUT_SECONDS, 20_000);
    return { origin: process.env.OPEN_EVALS_ENGINE_ORIGIN, token: process.env.OPEN_EVALS_ENGINE_TOKEN,
      signal: request.signal, requestDeadlineMs };
  } catch {
    throw new WorkspaceEngineError(503, "engine_worker_timeout_not_configured");
  }
}

function artifactResponse(runId: string, artifact: string, status: number, replayed?: boolean) {
  return new Response(artifact, { status, headers: {
    "Content-Type": "application/json", "Cache-Control": "no-store", "X-Open-Evals-Run-Id": runId,
    ...(replayed === undefined ? {} : { "X-Open-Evals-Replayed": String(replayed) })
  } });
}

async function loadEngineRunPlan(workspaceId: string, draft: WorkspaceEngineDraft) {
  const ref = draft.schemaVersion !== "workspace-engine-run-request-v1" ? draft.evalSetVersion : undefined;
  const [dataset, version] = await Promise.all([
    getWorkspaceEngineDataset(workspaceId, draft.datasetVersionId),
    ref ? getWorkspaceEngineEvalSetVersion(workspaceId, ref.setId, ref.versionId) : undefined
  ]);
  if (!dataset) throw new WorkspaceEngineError(404, "engine_dataset_not_found");
  if (ref && !version) throw new WorkspaceEngineError(404, "engine_eval_set_version_not_found");
  if (version && version.fingerprint !== ref?.fingerprint) throw new WorkspaceEngineError(409, "engine_eval_set_version_changed");
  const definition = version && readEngineEvalSetDefinition(version.definitionJson);
  if (draft.schemaVersion === "workspace-engine-run-request-v5" || draft.schemaVersion === "workspace-engine-run-request-v6") {
    const archived = draft.schemaVersion === "workspace-engine-run-request-v6";
    const selection = archived ? { nodeId: draft.systemArchive.nodeId,
      runs: draft.systemArchive.archives.map(({ archiveId, expectedArtifactFingerprint }) => ({ runId: archiveId, expectedArtifactFingerprint }))
    } : draft.systemSource;
    const captures = await loadSystemSpanRows(workspaceId, draft.datasetVersionId, dataset.fingerprint, selection, archived);
    const plan = buildWorkspaceEnginePlan({
      schemaVersion: "workspace-engine-run-request-v4", runId: draft.runId, datasetVersionId: draft.datasetVersionId,
      evalSetVersion: draft.evalSetVersion, unit: draft.unit, outputs: captures.map(capture => capture.output),
    }, dataset.snapshot, definition);
    return { plan: bindSystemSpanProvenance(plan, captures), datasetSnapshotFingerprint: dataset.fingerprint, ref,
      systemSpanSources: captures.map(capture => capture.settlementPin) };
  }
  const plan = buildWorkspaceEnginePlan(draft, dataset.snapshot, definition);
  return { plan, datasetSnapshotFingerprint: dataset.fingerprint, ref };
}

function assertCancelledFrom(artifactJson: string, checkpoint: string) {
  const record = parseJsonWithUniqueKeys(artifactJson) as {
    batch_progress?: { stop_reason?: { type?: string; checkpoint_fingerprint?: string } };
  };
  const stop = record?.batch_progress?.stop_reason;
  if (stop?.type !== "cancelled" || stop.checkpoint_fingerprint !== checkpoint) {
    throw new WorkspaceEngineError(409, "engine_batch_cancellation_conflict");
  }
}

async function replayEngineRun(workspaceId: string, runId: string, requestFingerprint: string,
  cancellationCheckpoint?: string) {
  const prior = await getWorkspaceEngineRun(workspaceId, runId);
  if (!prior) return undefined;
  if (prior.requestFingerprint !== requestFingerprint) throw new WorkspaceEngineError(409, "engine_run_request_conflict");
  if (cancellationCheckpoint !== undefined) assertCancelledFrom(prior.artifactJson, cancellationCheckpoint);
  return artifactResponse(runId, prior.artifactJson, 200, true);
}

async function readEngineRunDraft(request: Request) {
  return prepareWorkspaceEngineDraft(await readInstructionJson(request, parseJsonWithUniqueKeys));
}

export async function previewWorkspaceEngineRun(auth: RouteAuthContext, request: Request) {
  const draft = await readEngineRunDraft(request);
  const { plan, datasetSnapshotFingerprint } = await loadEngineRunPlan(auth.workspaceId, draft);
  return instructionJson({ plan, datasetSnapshotFingerprint, requestFingerprint: stableHash(draft, 64) });
}

export async function createWorkspaceEngineRun(auth: RouteAuthContext, request: Request) {
  const draft = await readEngineRunDraft(request);
  const { workspaceId } = auth;
  const requestFingerprint = stableHash(draft, 64);
  const replay = await replayEngineRun(workspaceId, draft.runId, requestFingerprint);
  if (replay) return replay;
  if (await getWorkspaceEngineCheckpoint(workspaceId, draft.runId)) {
    throw new WorkspaceEngineError(409, "engine_batch_checkpoint_pending");
  }
  const { plan, datasetSnapshotFingerprint, ref, systemSpanSources } = await loadEngineRunPlan(workspaceId, draft);
  const artifactJson = await executeEngineWorker(plan, workspaceEngineWorkerOptions(request));
  const result = await saveWorkspaceEngineRun({ workspaceId, actorId: auth.user.id }, draft.runId, {
    requestFingerprint, datasetVersionId: draft.datasetVersionId, datasetSnapshotFingerprint, artifactJson, systemSpanSources,
  }, ref);
  return artifactResponse(draft.runId, result.artifactJson, result.replayed ? 200 : 201, result.replayed);
}

function checkpointStatus(checkpoint: ReturnType<typeof readEngineWorkerCheckpoint>) {
  const { observed_rows: observedRows, total_rows: totalRows, batch_count: batchCount } = checkpoint.batch_progress;
  return { status: "pending", checkpointFingerprint: checkpoint.fingerprint, observedRows, totalRows, batchCount };
}

function checkpointResponse(runId: string, checkpoint: ReturnType<typeof readEngineWorkerCheckpoint>, replayed: boolean) {
  return artifactResponse(runId, JSON.stringify(checkpointStatus(checkpoint)), 202, replayed);
}

export async function stepWorkspaceEngineRun(auth: RouteAuthContext, request: Request) {
  const { draft, expectedCheckpointFingerprint, maxBatches } = prepareWorkspaceEngineStep(
    await readInstructionJson(request, parseJsonWithUniqueKeys)
  );
  const { workspaceId } = auth;
  const { runId, datasetVersionId } = draft;
  const requestFingerprint = stableHash(draft, 64);
  const replay = await replayEngineRun(workspaceId, runId, requestFingerprint);
  if (replay) return replay;
  const checkpoint = await getWorkspaceEngineCheckpoint(workspaceId, runId);
  if (checkpoint && checkpoint.requestFingerprint !== requestFingerprint) {
    throw new WorkspaceEngineError(409, "engine_run_request_conflict");
  }
  if (checkpoint && checkpoint.checkpointFingerprint !== expectedCheckpointFingerprint) {
    return checkpointResponse(runId, readEngineWorkerCheckpoint(checkpoint.checkpointJson), true);
  }
  if (!checkpoint && expectedCheckpointFingerprint !== null) throw new WorkspaceEngineError(409, "engine_batch_checkpoint_conflict");
  const { plan, datasetSnapshotFingerprint } = await loadEngineRunPlan(workspaceId, draft);
  if (checkpoint && (checkpoint.datasetVersionId !== datasetVersionId || checkpoint.datasetSnapshotFingerprint !== datasetSnapshotFingerprint)) {
    throw new WorkspaceEngineError(409, "engine_run_dataset_changed");
  }
  const result = await stepEngineWorker(plan, maxBatches, checkpoint?.checkpointJson, workspaceEngineWorkerOptions(request));
  const source = { requestFingerprint, datasetVersionId, datasetSnapshotFingerprint };
  if (result.status === "pending") {
    const saved = readEngineWorkerCheckpoint(result.checkpointJson);
    await saveWorkspaceEngineCheckpoint(workspaceId, runId, {
      ...source, checkpointFingerprint: saved.fingerprint, checkpointJson: result.checkpointJson,
    }, expectedCheckpointFingerprint, draft.evalSetVersion);
    return checkpointResponse(runId, saved, false);
  }
  const final = await saveWorkspaceEngineRun({ workspaceId, actorId: auth.user.id }, runId,
    { ...source, artifactJson: result.artifactJson }, draft.evalSetVersion, expectedCheckpointFingerprint);
  return artifactResponse(runId, final.artifactJson, final.replayed ? 200 : 201, final.replayed);
}

export async function cancelWorkspaceEngineRun(auth: RouteAuthContext, request: Request) {
  const { draft, expectedCheckpointFingerprint } = prepareWorkspaceEngineCancellation(
    await readInstructionJson(request, parseJsonWithUniqueKeys)
  );
  const { workspaceId } = auth;
  const { runId, datasetVersionId } = draft;
  const requestFingerprint = stableHash(draft, 64);
  const replay = await replayEngineRun(workspaceId, runId, requestFingerprint, expectedCheckpointFingerprint);
  if (replay) return replay;
  const checkpoint = await getWorkspaceEngineCheckpoint(workspaceId, runId);
  if (!checkpoint) {
    const settled = await replayEngineRun(workspaceId, runId, requestFingerprint, expectedCheckpointFingerprint);
    if (settled) return settled;
    throw new WorkspaceEngineError(404, "engine_batch_checkpoint_not_found");
  }
  if (checkpoint.requestFingerprint !== requestFingerprint) throw new WorkspaceEngineError(409, "engine_run_request_conflict");
  if (checkpoint.checkpointFingerprint !== expectedCheckpointFingerprint) {
    throw new WorkspaceEngineError(409, "engine_batch_checkpoint_conflict");
  }
  const { plan, datasetSnapshotFingerprint } = await loadEngineRunPlan(workspaceId, draft);
  if (checkpoint.datasetVersionId !== datasetVersionId || checkpoint.datasetSnapshotFingerprint !== datasetSnapshotFingerprint) {
    throw new WorkspaceEngineError(409, "engine_run_dataset_changed");
  }
  const artifactJson = await cancelEngineWorker(plan, checkpoint.checkpointJson, workspaceEngineWorkerOptions(request));
  const final = await saveWorkspaceEngineRun({ workspaceId, actorId: auth.user.id }, runId,
    { requestFingerprint, datasetVersionId, datasetSnapshotFingerprint, artifactJson }, draft.evalSetVersion, expectedCheckpointFingerprint);
  assertCancelledFrom(final.artifactJson, expectedCheckpointFingerprint);
  return artifactResponse(runId, final.artifactJson, final.replayed ? 200 : 201, final.replayed);
}

export async function loadWorkspaceEngineRun(workspaceId: string, runId: string) {
  if (!isEngineRunId(runId)) return instructionJson({ error: "engine_run_not_found" }, 404);
  const record = await getWorkspaceEngineRun(workspaceId, runId);
  return record ? artifactResponse(runId, record.artifactJson, 200) : instructionJson({ error: "engine_run_not_found" }, 404);
}

export async function loadWorkspaceEngineRunStatus(workspaceId: string, runId: string) {
  if (!isEngineRunId(runId)) return instructionJson({ error: "engine_run_not_found" }, 404);
  // Settlement writes the artifact and clears the checkpoint atomically. Probe the
  // checkpoint first so a concurrent settlement can only advance the reported state.
  const pending = await getWorkspaceEngineCheckpoint(workspaceId, runId);
  if (pending) {
    return instructionJson({ runId, ...checkpointStatus(readEngineWorkerCheckpoint(pending.checkpointJson)) });
  }
  const terminal = await getWorkspaceEngineRun(workspaceId, runId);
  if (!terminal) return instructionJson({ error: "engine_run_not_found" }, 404);
  const record = JSON.parse(terminal.artifactJson) as {
    decision: string; fingerprint: string; batch_progress?: { stop_reason: null | { type: string } };
  };
  const stopReason = record.batch_progress?.stop_reason?.type;
  const status = stopReason === "cancelled" ? "cancelled" : stopReason ? "stopped" : "completed";
  return instructionJson({ runId, status, decision: record.decision, artifactFingerprint: record.fingerprint,
    ...(stopReason ? { stopReason } : {}) });
}

export async function verifyWorkspaceEngineRun(workspaceId: string, runId: string, request: Request) {
  if (!isEngineRunId(runId)) throw new WorkspaceEngineError(404, "engine_run_not_found");
  const artifactFingerprint = readWorkspaceEngineVerificationRequest(
    await readInstructionJson(request, parseJsonWithUniqueKeys, 1024)
  );
  const record = await getWorkspaceEngineRun(workspaceId, runId);
  if (!record) throw new WorkspaceEngineError(404, "engine_run_not_found");
  const pin = pinWorkspaceEngineVerification(record.artifactJson, artifactFingerprint);
  await verifySystemSpanProvenance(workspaceId, record);
  const { decision, verified } = await verifyEngineWorkerRun(record.artifactJson, pin, workspaceEngineWorkerOptions(request));
  return instructionJson({ runId, artifactFingerprint, decision, verified });
}

export async function compareWorkspaceEngineRuns(workspaceId: string, request: Request) {
  const { plan, calibration } = prepareWorkspaceReleaseRequest(
    await readInstructionJson(request, parseJsonWithUniqueKeys, ENGINE_RECORD_BYTES + 4096)
  );
  const sources = {
    ...await readWorkspaceEngineReleaseSources(workspaceId, plan),
    ...(calibration === undefined ? {} : { calibration })
  };
  const result = await compareEngineSources(plan, sources, workspaceEngineWorkerOptions(request));
  return new Response(result, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

export function engineRunErrorResponse(error: unknown) {
  if (isDatabaseUnavailable(error)) return instructionJson({ error: "database_unavailable" }, 503);
  if (error instanceof WorkspaceEngineError || error instanceof EngineRunStoreError || error instanceof InstructionRequestError) {
    return instructionJson({ error: error.message }, error.status);
  }
  const status = error instanceof Error && "status" in error ? error.status : undefined;
  if (status === 401 || status === 403) return instructionJson({ error: "engine_workspace_session_required" }, status);
  if (status === 409) return instructionJson({ error: "engine_run_storage_conflict" }, 409);
  return instructionJson({ error: "engine_run_failed" }, 500);
}
