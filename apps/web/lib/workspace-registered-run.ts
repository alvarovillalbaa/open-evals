import { isEngineRunId, WorkspaceEngineError } from "@open-evals/core";
import { EngineRunStoreError, isDatabaseUnavailable } from "@open-evals/db";
import type { claimWorkspaceSystemRun, getWorkspaceSystemRun, settleWorkspaceSystemRun } from "@open-evals/db";
import type { RouteAuthContext } from "./auth";
import { InstructionRequestError, instructionJson } from "./instruction-request";

type RunView = NonNullable<Awaited<ReturnType<typeof getWorkspaceSystemRun>>>;

function runResponse(runId: string, view: RunView, action: "get" | "created" | "retry") {
  if (view.state !== "completed") {
    const status = view.state === "running" ? (action === "get" ? 200 : 202) :
      (action === "created" ? 502 : action === "retry" ? 409 : 200);
    return instructionJson({ runId, state: view.state }, status);
  }
  return new Response(view.artifactJson, { status: action === "created" ? 201 : 200, headers: {
    "Content-Type": "application/json", "Cache-Control": "no-store", "X-Open-Evals-Run-Id": runId,
    ...(action === "get" ? {} : { "X-Open-Evals-Replayed": String(action === "retry") })
  } });
}

export async function dispatchWorkspaceRegisteredRun(auth: RouteAuthContext,
  selection: Parameters<typeof claimWorkspaceSystemRun>[1], build: Parameters<typeof claimWorkspaceSystemRun>[2],
  invoke: (request: unknown) => Promise<string>, operations: {
    claim: typeof claimWorkspaceSystemRun; settle: typeof settleWorkspaceSystemRun;
  }) {
  const scope = { workspaceId: auth.workspaceId, actorId: auth.user.id };
  const { runId } = selection;
  const claim = await operations.claim(scope, selection, build);
  if (!claim.claimed) return runResponse(runId, claim.view, "retry");
  let artifactJson: string;
  try {
    artifactJson = await invoke(JSON.parse(claim.workerRequestJson));
  } catch {
    const view = await operations.settle(scope, runId, claim.claimToken, { outcomeUnknown: true });
    return runResponse(runId, view, "created");
  }
  const view = await operations.settle(scope, runId, claim.claimToken, { artifactJson });
  return runResponse(runId, view, "created");
}

export async function loadWorkspaceRegisteredRun(kind: "system" | "gym", workspaceId: string, runId: string,
  get: typeof getWorkspaceSystemRun) {
  const view = isEngineRunId(runId) ? await get(workspaceId, runId) : undefined;
  return view ? runResponse(runId, view, "get") : instructionJson({ error: kind + "_run_not_found" }, 404);
}

export function registeredRunErrorResponse(kind: "system" | "gym" | "prompt_experiment" | "prompt_release" | "system_suite" | "judge_fallback", error: unknown) {
  if (isDatabaseUnavailable(error)) return instructionJson({ error: "database_unavailable" }, 503);
  if (error instanceof WorkspaceEngineError || error instanceof EngineRunStoreError || error instanceof InstructionRequestError) {
    return instructionJson({ error: error.message }, error.status);
  }
  const status = error instanceof Error && "status" in error ? error.status : undefined;
  if (status === 401 || status === 403) return instructionJson({ error: kind + "_workspace_session_required" }, status);
  return instructionJson({ error: kind + "_run_failed" }, 500);
}
