import { isEngineRunId, WorkspaceEngineError } from "@open-evals/core";
import { applyPromptReleaseAction, decidePromptReleaseAction, getPromptReleaseAction, requestPromptReleaseAction } from "@open-evals/db";
import { requireRouteAuth } from "./auth";
import { instructionJson, readInstructionJson } from "./instruction-request";
import { registeredRunErrorResponse } from "./workspace-registered-run";

type Params = { experimentId: string; requestId: string };

const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const bad = () => new WorkspaceEngineError(422, "prompt_release_request_invalid");

function reason(value: unknown) {
  if (typeof value !== "string" || /[\u0000\uD800-\uDFFF]/u.test(value)) throw bad();
  const trimmed = value.trim();
  if (!trimmed || Buffer.byteLength(trimmed) > 2048) throw bad();
  return trimmed;
}

function expectFields(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw bad();
}

export async function handlePromptReleaseAction(request: Request, params: Promise<Params>) {
  try {
    const auth = await requireRouteAuth("admin", "prompts:write");
    if (auth.authKind !== "session" && auth.authKind !== "supabase") {
      throw new WorkspaceEngineError(403, "prompt_release_workspace_session_required");
    }
    const scope = { workspaceId: auth.workspaceId, actorId: auth.user.id, projectId: auth.projectId };
    const { experimentId, requestId } = await params;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(experimentId) || !isEngineRunId(requestId)) throw bad();
    if (request.method === "GET") {
      const fingerprints = new URL(request.url).searchParams.getAll("reportFingerprint");
      if (fingerprints.length !== 1 || !sha(fingerprints[0])) throw bad();
      return instructionJson(await getPromptReleaseAction(scope, experimentId, fingerprints[0], requestId));
    }
    const body = await readInstructionJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw bad();
    const value = body as Record<string, unknown>;
    const { command, reportFingerprint, approvalFingerprint } = value;
    if (!sha(reportFingerprint)) throw bad();
    const binding = [scope, experimentId, reportFingerprint, requestId] as const;
    if (command === "request") {
      expectFields(value, ["command", "reportFingerprint", "action", "reason", "promotionRequestId"]);
      const { action, promotionRequestId } = value;
      if (action !== "promote" && action !== "rollback") throw bad();
      if (action === "promote" ? promotionRequestId !== null : !isEngineRunId(promotionRequestId) || promotionRequestId === requestId) throw bad();
      const result = await requestPromptReleaseAction(...binding,
        { action, promotionRequestId: promotionRequestId as string | null, reason: reason(value.reason) });
      return instructionJson(result, result.replayed ? 200 : 201);
    }
    if (!sha(approvalFingerprint)) throw bad();
    if (command === "approve" || command === "reject") {
      expectFields(value, ["command", "reportFingerprint", "approvalFingerprint", "reason"]);
      const approval = await decidePromptReleaseAction(...binding,
        approvalFingerprint, command === "approve" ? "approved" : "rejected", reason(value.reason));
      return instructionJson({ approval });
    }
    if (command !== "apply") throw bad();
    expectFields(value, ["command", "reportFingerprint", "approvalFingerprint"]);
    return instructionJson(await applyPromptReleaseAction(...binding, approvalFingerprint));
  } catch (error) {
    return registeredRunErrorResponse("prompt_release", error);
  }
}
