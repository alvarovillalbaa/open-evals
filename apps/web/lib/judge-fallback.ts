import { prepareEvalWorkerRequest } from "@open-evals/adapters";
import {
  ENGINE_RECORD_BYTES, isJudgeFallbackOperation, JUDGE_FALLBACK_BYTES, parseJsonWithUniqueKeys,
  readJudgeFallbackProof, readJudgeFallbackReply, type JudgeFallbackOperation, WorkspaceEngineError,
} from "@open-evals/core";
import { getWorkspaceJudgeFallbackReceipt, saveWorkspaceJudgeFallbackReceipt } from "@open-evals/db";
import type { RouteAuthContext } from "./auth";
import { instructionJson, readInstructionJson } from "./instruction-request";
import { registeredRunErrorResponse } from "./workspace-registered-run";

async function replay(operation: JudgeFallbackOperation, request: Request) {
  const { text, value } = await readInstructionJson(request,
    text => ({ text, value: parseJsonWithUniqueKeys(text) }), JUDGE_FALLBACK_BYTES[operation]) as {
      text: string; value: unknown;
    };
  const expected = operation === "verify" ? readJudgeFallbackProof(value) : undefined;
  const worker = prepareEvalWorkerRequest<string>(`/v1/judges/scores/fallback/${operation}`, {
    origin: process.env.OPEN_EVALS_ENGINE_ORIGIN,
    token: process.env.OPEN_EVALS_ENGINE_TOKEN,
    signal: request.signal,
  }, {
    prefix: "judge_fallback", requestBytes: JUDGE_FALLBACK_BYTES[operation],
    responseBytes: 2 * ENGINE_RECORD_BYTES, timeoutMs: 20_000,
  }, packet => packet);
  const raw = await worker(text);
  try {
    readJudgeFallbackReply(operation, parseJsonWithUniqueKeys(raw), expected);
  } catch {
    throw new WorkspaceEngineError(502, "judge_fallback_worker_response_invalid");
  }
  return { raw, expected };
}

export async function replayWorkspaceJudgeFallback(operation: string, request: Request) {
  if (!isJudgeFallbackOperation(operation)) throw new WorkspaceEngineError(404, "judge_fallback_operation_not_found");
  const { raw } = await replay(operation, request);
  return new Response(raw, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

export async function retainWorkspaceJudgeFallback(auth: RouteAuthContext, request: Request) {
  const { expected } = await replay("verify", request);
  if (!expected) throw new WorkspaceEngineError(502, "judge_fallback_worker_response_invalid");
  const { created, receipt } = await saveWorkspaceJudgeFallbackReceipt(
    { workspaceId: auth.workspaceId, actorId: auth.user.id }, expected);
  return instructionJson(receipt, created ? 201 : 200);
}

export async function loadWorkspaceJudgeFallbackReceipt(workspaceId: string, fingerprint: string) {
  const receipt = await getWorkspaceJudgeFallbackReceipt(workspaceId, fingerprint);
  return receipt ? instructionJson(receipt) : instructionJson({ error: "judge_fallback_receipt_not_found" }, 404);
}

export function judgeFallbackErrorResponse(error: unknown) {
  return registeredRunErrorResponse("judge_fallback", error);
}
