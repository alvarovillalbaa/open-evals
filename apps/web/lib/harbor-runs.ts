import { isDeepStrictEqual } from "node:util";
import { prepareEvalWorkerEndpoint, prepareEvalWorkerRequest } from "@open-evals/adapters";
import {
  HARBOR_EXECUTION_ARTIFACT_BYTES, HARBOR_EXECUTION_REQUEST_BYTES, isEngineRunId,
  parseJsonWithUniqueKeys, readHarborExecutionReceipt, readHarborExecutionRequest, readHarborExecutionSources,
  requireWorkspaceCampaignGrant, stableHash, WorkspaceEngineError,
  type HarborExecutionReceipt, type HarborExecutionRequest,
} from "@open-evals/core";
import { claimWorkspaceHarborRun, getWorkspaceHarborRunBinding, settleWorkspaceHarborRun } from "@open-evals/db";
import { instructionJson, readInstructionJson } from "./instruction-request";
import { campaignRunErrorResponse, requireCampaignAuth } from "./workspace-campaign-run";

export const requireHarborRunAuth = (mode: "read" | "write") => requireCampaignAuth("harbor", mode);
export const harborRunErrorResponse = (error: unknown) => campaignRunErrorResponse("harbor", error);
type Scope = Awaited<ReturnType<typeof requireHarborRunAuth>>;
type Binding = NonNullable<Awaited<ReturnType<typeof getWorkspaceHarborRunBinding>>>;
const base = "/v1/harbor/executions/";

function getWorker(signal: AbortSignal) {
  const options = { origin: process.env.OPEN_EVALS_HARBOR_WORKER_ORIGIN,
    token: process.env.OPEN_EVALS_HARBOR_WORKER_TOKEN, signal };
  const endpoint = prepareEvalWorkerEndpoint(base + "start", options, "harbor_execution");
  return { options, fingerprint: stableHash(endpoint.origin, 64) };
}

function workerFor(binding: Binding, signal: AbortSignal) {
  const worker = getWorker(signal);
  if (worker.fingerprint !== binding.request.workerOriginFingerprint) {
    throw new WorkspaceEngineError(409, "harbor_execution_worker_changed");
  }
  return worker;
}

const publicRequest = ({ executionId, registrationId, managedPlanFingerprint }: HarborExecutionRequest) =>
  ({ executionId, registrationId, managedPlanFingerprint });
const workerRequest = (binding: Binding) => ({ ...publicRequest(binding.request), executionId: binding.token });

function dispatch(worker: ReturnType<typeof getWorker>, operation: "start" | "status" | "sources", request: HarborExecutionRequest) {
  return prepareEvalWorkerRequest<HarborExecutionRequest>(`${base}${operation}`, worker.options, {
    prefix: "harbor_execution", requestBytes: HARBOR_EXECUTION_REQUEST_BYTES,
    responseBytes: HARBOR_EXECUTION_ARTIFACT_BYTES, timeoutMs: 20_000, rejectionStatuses: [404, 409],
  })(request);
}

function readReceipt(raw: string, request: HarborExecutionRequest) {
  try { return readHarborExecutionReceipt(parseJsonWithUniqueKeys(raw), request); }
  catch { throw new WorkspaceEngineError(502, "harbor_execution_receipt_invalid"); }
}

async function persist(scope: Scope, binding: Binding, raw: string): Promise<HarborExecutionReceipt> {
  const upstream = readReceipt(raw, workerRequest(binding));
  const request = publicRequest(binding.request);
  if (upstream.state !== "completed" && upstream.state !== "failed") return { ...request, state: upstream.state };
  const body = upstream.state === "completed" ? { ...request, state: upstream.state, record: upstream.record }
    : { ...request, state: upstream.state, error: upstream.error };
  const receipt = { ...body, fingerprint: stableHash(body, 64) };
  const saved = await settleWorkspaceHarborRun(scope, binding.request, binding.token, JSON.stringify(receipt));
  if (saved.state !== "completed") throw new WorkspaceEngineError(409, "harbor_execution_storage_conflict");
  return readReceipt(saved.artifactJson, request);
}

async function lookup(scope: Scope, executionId: string) {
  const binding = isEngineRunId(executionId) ? await getWorkspaceHarborRunBinding(scope, executionId) : undefined;
  if (!binding) throw new WorkspaceEngineError(404, "harbor_execution_not_found");
  return binding;
}

async function status(scope: Scope, binding: Binding, signal: AbortSignal): Promise<HarborExecutionReceipt> {
  if (binding.view.state === "completed") return readReceipt(binding.view.artifactJson, publicRequest(binding.request));
  const worker = workerFor(binding, signal);
  let raw: string;
  try { raw = await dispatch(worker, "status", workerRequest(binding)); }
  catch (error) {
    if (error instanceof WorkspaceEngineError && error.status === 404) {
      return { ...publicRequest(binding.request), state: "outcome_unavailable" };
    }
    throw error;
  }
  return persist(scope, binding, raw);
}

export async function startWorkspaceHarborRun(scope: Scope, request: Request) {
  const raw = await readInstructionJson(request, parseJsonWithUniqueKeys, HARBOR_EXECUTION_REQUEST_BYTES);
  let draft;
  try { draft = readHarborExecutionRequest(raw); }
  catch { throw new WorkspaceEngineError(422, "harbor_execution_request_invalid"); }
  const grant = requireWorkspaceCampaignGrant(process.env.OPEN_EVALS_HARBOR_GRANTS, scope.workspaceId, scope.actorId,
    draft, readHarborExecutionRequest, "harbor");
  const existing = await getWorkspaceHarborRunBinding(scope, draft.executionId);
  if (existing) {
    if (!isDeepStrictEqual(publicRequest(existing.request), draft)) throw new WorkspaceEngineError(409, "harbor_execution_claim_mismatch");
    return instructionJson(await status(scope, existing, request.signal));
  }
  const worker = getWorker(request.signal);
  const claim = await claimWorkspaceHarborRun({ ...grant, workerOriginFingerprint: worker.fingerprint });
  const binding = await lookup(scope, draft.executionId);
  if (!claim.claimed) return instructionJson(await status(scope, binding, request.signal));
  if (claim.token !== binding.token) throw new WorkspaceEngineError(409, "harbor_execution_storage_conflict");
  let result: string;
  try { result = await dispatch(worker, "start", workerRequest(binding)); }
  catch {
    // The worker may already have accepted the request. Only the status route can recover it.
    return instructionJson({ ...draft, state: "outcome_unavailable" }, 202);
  }
  const receipt = await persist(scope, binding, result);
  return instructionJson(receipt, receipt.state === "completed" || receipt.state === "failed" ? 201 : 202);
}

export async function loadWorkspaceHarborRun(scope: Scope, executionId: string, signal: AbortSignal) {
  return instructionJson(await status(scope, await lookup(scope, executionId), signal));
}

export async function exportWorkspaceHarborRun(scope: Scope, executionId: string, signal: AbortSignal) {
  const binding = await lookup(scope, executionId);
  const receipt = await status(scope, binding, signal);
  if (receipt.state !== "completed") throw new WorkspaceEngineError(409, "harbor_execution_sources_unavailable");
  const raw = await dispatch(workerFor(binding, signal), "sources", workerRequest(binding));
  try { readHarborExecutionSources(parseJsonWithUniqueKeys(raw), receipt); }
  catch { throw new WorkspaceEngineError(502, "harbor_execution_sources_invalid"); }
  return new Response(raw, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store",
    "X-Open-Evals-Run-Id": executionId } });
}
