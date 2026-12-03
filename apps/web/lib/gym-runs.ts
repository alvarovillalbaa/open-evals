import { compareGymWorker, prepareGymWorker, resolveGymJudgmentWorker } from "@open-evals/adapters";
import {
  prepareWorkspaceGymPlan, readWorkspaceGymDraft,
  readWorkspaceGymRelease, requireWorkspaceGymGrant, stableHash,
  isEngineRunId, parseJsonWithRootFields, readWorkspaceGymEpisode, readWorkspaceGymJudgmentSelection,
  WORKSPACE_GYM_JUDGMENT_REQUEST_BYTES, WORKSPACE_GYM_JUDGE_VIEW_BYTES, WORKSPACE_GYM_RELEASE_BYTES, WorkspaceEngineError,
} from "@open-evals/core";
import { claimWorkspaceGymRun, getWorkspaceGymRun, settleWorkspaceGymRun } from "@open-evals/db";
import type { RouteAuthContext } from "./auth";
import { readInstructionJson } from "./instruction-request";
import { dispatchWorkspaceRegisteredRun, loadWorkspaceRegisteredRun, registeredRunErrorResponse } from "./workspace-registered-run";
import { readWorkspaceGymReleaseEvidence } from "./gym-release-sources";

export async function createWorkspaceGymRun(auth: RouteAuthContext, request: Request) {
  const draft = readWorkspaceGymDraft(await readInstructionJson(request));
  const planSha256 = requireWorkspaceGymGrant(process.env.OPEN_EVALS_GYM_GRANTS, auth.workspaceId, draft);
  const worker = prepareGymWorker({
    origin: process.env.OPEN_EVALS_GYM_ORIGIN, token: process.env.OPEN_EVALS_GYM_TOKEN, signal: request.signal,
  });
  const { runId, datasetVersionId, rowId } = draft;
  return dispatchWorkspaceRegisteredRun(auth, {
    runId, datasetVersionId, rowId, requestFingerprint: stableHash({ ...draft, planSha256 }, 64),
  }, snapshot => prepareWorkspaceGymPlan(auth.workspaceId, draft, planSha256, snapshot), worker,
  { claim: claimWorkspaceGymRun, settle: settleWorkspaceGymRun });
}

export function loadWorkspaceGymRun(workspaceId: string, runId: string) {
  return loadWorkspaceRegisteredRun("gym", workspaceId, runId, getWorkspaceGymRun);
}

export async function resolveWorkspaceGymJudgment(workspaceId: string, runId: string, request: Request, verify: boolean) {
  const saved = isEngineRunId(runId) ? await getWorkspaceGymRun(workspaceId, runId) : undefined;
  if (!saved) throw new WorkspaceEngineError(404, "gym_run_not_found");
  if (saved.state !== "completed") throw new WorkspaceEngineError(409, "gym_run_not_completed");
  let fields = new Map<string, string>();
  const value = await readInstructionJson(request, input => {
    const parsed = parseJsonWithRootFields(input);
    fields = parsed.fields;
    return parsed.value;
  }, verify ? WORKSPACE_GYM_JUDGMENT_REQUEST_BYTES : WORKSPACE_GYM_JUDGE_VIEW_BYTES);
  const selection = readWorkspaceGymJudgmentSelection(value, verify);
  const episode = readWorkspaceGymEpisode(saved.artifactJson);
  if (episode.fingerprint !== selection.episodeFingerprint) throw new WorkspaceEngineError(422, "gym_judgment_episode_pin_mismatch");
  if (episode.decision === "infrastructure_error") throw new WorkspaceEngineError(409, "gym_judgment_episode_incomplete");
  const raw = await resolveGymJudgmentWorker({ record: saved.artifactJson, view: fields.get("view")!,
    artifact: fields.get("artifact") }, selection, {
    origin: process.env.OPEN_EVALS_GYM_ORIGIN, token: process.env.OPEN_EVALS_GYM_TOKEN, signal: request.signal,
  });
  return new Response(raw, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

export async function compareWorkspaceGymRuns(workspaceId: string, request: Request) {
  let evidenceFields = new Map<string, string>();
  const value = await readInstructionJson(request, raw => {
    const parsed = parseJsonWithRootFields(raw);
    evidenceFields = parsed.fields;
    return parsed.value;
  }, WORKSPACE_GYM_RELEASE_BYTES);
  const selection = readWorkspaceGymRelease(value);
  const { sources, judgments } = await readWorkspaceGymReleaseEvidence(workspaceId, selection, evidenceFields.get("judgments"));
  const result = await compareGymWorker(selection.plan, sources, {
    origin: process.env.OPEN_EVALS_GYM_ORIGIN, token: process.env.OPEN_EVALS_GYM_TOKEN, signal: request.signal,
  }, { judgments, calibration: evidenceFields.get("calibration") });
  return new Response(result, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

export function gymRunErrorResponse(error: unknown) {
  return registeredRunErrorResponse("gym", error);
}
