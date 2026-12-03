import { isEngineRunId, WorkspaceEngineError } from "@open-evals/core";
import { EngineRunStoreError, isDatabaseUnavailable } from "@open-evals/db";
import { requireRouteAuth } from "./auth";
import { InstructionRequestError, instructionJson } from "./instruction-request";

type CampaignKind = "improvement" | "scenario_campaign" | "improvement_study" | "harbor";

export async function requireCampaignAuth(kind: CampaignKind, mode: "read" | "write") {
  const domain = kind === "scenario_campaign" || kind === "harbor" ? "evals" : "prompts";
  const auth = await requireRouteAuth(mode === "write" ? "admin" : "viewer", `${domain}:${mode}`);
  if (auth.authKind === "api_key" || (auth.authKind === "local" && (process.env.NODE_ENV === "production" || process.env.VERCEL))) {
    throw new WorkspaceEngineError(403, kind + "_workspace_session_required");
  }
  return { workspaceId: auth.workspaceId, actorId: auth.user.id };
}

type Scope = Awaited<ReturnType<typeof requireCampaignAuth>>;
type RunView = { state: "completed"; artifactJson: string } | { state: "running" | "outcome_unknown" }
  | { state: "selected"; checkpointFingerprint: string };

export function workspaceCampaignRunResponse(executionId: string, view: RunView, action: "read" | "started" | "retry") {
  if (view.state === "selected") return instructionJson({ executionId, ...view });
  if (view.state !== "completed") {
    const status = action === "read" ? 200 : view.state === "running" ? 202 : action === "retry" ? 409 : 502;
    return instructionJson({ executionId, state: view.state }, status);
  }
  return new Response(view.artifactJson, { status: action === "started" ? 201 : 200, headers: {
    "Content-Type": "application/json", "Cache-Control": "no-store", "X-Open-Evals-Run-Id": executionId,
    ...(action === "read" ? {} : { "X-Open-Evals-Replayed": String(action === "retry") }),
  } });
}

export async function dispatchWorkspaceCampaignRun<Draft extends { executionId: string }>(grant: Draft & Scope, draft: Draft,
  worker: (draft: Draft, token: string, operation: "run" | "recover") => Promise<string>, store: {
    claim: (grant: Draft & Scope) => Promise<{ claimed: true; token: string } | { claimed: false; view: RunView; recoveryToken?: string }>;
    settle: (scope: Scope, draft: Draft, token: string, artifactJson?: string) => Promise<RunView>;
    recover?: (scope: Scope, draft: Draft, token: string, artifactJson: string) => Promise<RunView>;
  }, publicExecutionId = draft.executionId) {
  const scope = { workspaceId: grant.workspaceId, actorId: grant.actorId };
  const claim = await store.claim(grant);
  if (!claim.claimed) {
    if (claim.view.state === "outcome_unknown" && claim.recoveryToken && store.recover) {
      let recovered: string;
      try { recovered = await worker(draft, claim.recoveryToken, "recover"); }
      catch { return workspaceCampaignRunResponse(publicExecutionId, claim.view, "retry"); }
      const result = await store.recover(scope, draft, claim.recoveryToken, recovered);
      return workspaceCampaignRunResponse(publicExecutionId, result, "retry");
    }
    return workspaceCampaignRunResponse(publicExecutionId, claim.view, "retry");
  }
  let artifactJson: string | undefined;
  try {
    artifactJson = await worker(draft, claim.token, "run");
  } catch {
    // The remote run may already have made billable calls.
  }
  const result = await store.settle(scope, draft, claim.token, artifactJson);
  return workspaceCampaignRunResponse(publicExecutionId, result, "started");
}

export async function loadWorkspaceCampaignRun(kind: CampaignKind | "system_repeatability" | "system_study_step", scope: Scope, executionId: string,
  get: (scope: Scope, executionId: string) => Promise<RunView | undefined>) {
  const result = isEngineRunId(executionId) ? await get(scope, executionId) : undefined;
  return result ? workspaceCampaignRunResponse(executionId, result, "read") : instructionJson({ error: kind + "_run_not_found" }, 404);
}

export function campaignRunErrorResponse(kind: CampaignKind, error: unknown) {
  if (isDatabaseUnavailable(error)) return instructionJson({ error: "database_unavailable" }, 503);
  if (error instanceof WorkspaceEngineError || error instanceof EngineRunStoreError || error instanceof InstructionRequestError) {
    return instructionJson({ error: error.message }, error.status);
  }
  const status = error instanceof Error && "status" in error ? error.status : undefined;
  if (status === 401 || status === 403) return instructionJson({ error: kind + "_workspace_session_required" }, status);
  return instructionJson({ error: kind + "_run_failed" }, 500);
}
