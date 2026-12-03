import { isEngineRunId, pinWorkspaceEngineVerification } from "../../../packages/core/src/workspace-engine-run.ts";
import { parseJsonWithUniqueKeys } from "../../../packages/core/src/strict-json.ts";
import { readBytes, writePrivateBytes } from "./private-files.ts";
import { readWorkspaceResponse, readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-session.ts";

export { isLoopbackWorkspace, readWorkspaceResponse, readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-session.ts";

const INPUT_BYTES = 2 * 1024 * 1024;

interface WorkspaceEvalOptions {
  endpoint: string;
  apiKey?: string;
  sessionFile?: string;
  file?: string;
  runId?: string;
  out?: string;
  artifactFingerprint?: string;
}

export async function runWorkspaceEval(command: string, options: WorkspaceEvalOptions): Promise<unknown> {
  const { endpoint, apiKey, sessionFile, file, runId, out, artifactFingerprint } = options;
  if (runId !== undefined && !isEngineRunId(runId)) throw new WorkspaceEvalCliError("engine_run_identity_invalid");
  if (artifactFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(artifactFingerprint)) {
    throw new WorkspaceEvalCliError("engine_artifact_fingerprint_invalid");
  }
  const base = "/api/v1/engine-runs";
  let body: string | undefined;
  let path: string;
  switch (command) {
    case "eval run": path = "/api/v1/eval-runs"; break;
    case "eval step": path = base + "/step"; break;
    case "eval cancel": path = base + "/cancel"; break;
    case "eval status": path = base + "/" + runId + "/status"; break;
    case "eval export": path = base + "/" + runId; break;
    case "eval verify":
      if (!artifactFingerprint || !/^[a-f0-9]{64}$/.test(artifactFingerprint)) {
        throw new WorkspaceEvalCliError("engine_artifact_fingerprint_invalid");
      }
      path = base + "/" + runId + "/verify";
      body = JSON.stringify({ expectedArtifactFingerprint: artifactFingerprint });
      break;
    default: throw new WorkspaceEvalCliError("unknown_command");
  }
  const cookie = sessionFile ? await readWorkspaceSessionCookie(endpoint, sessionFile) : undefined;
  const headers: Record<string, string> = cookie ? { cookie } : apiKey ? { authorization: "Bearer " + apiKey } : {};
  if (file) {
    try { body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readBytes(file, INPUT_BYTES)); }
    catch { throw new WorkspaceEvalCliError("eval_input_file_invalid"); }
    try { parseJsonWithUniqueKeys(body.charCodeAt(0) === 0xfeff ? body.slice(1) : body); }
    catch { throw new WorkspaceEvalCliError("input_json_invalid"); }
  }
  if (body !== undefined) headers["content-type"] = "application/json";
  const deadline = AbortSignal.timeout(30_000);
  try {
    const response = await fetch(endpoint + path, {
      method: body === undefined ? "GET" : "POST", headers, body, redirect: "error", signal: deadline
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new WorkspaceEvalCliError("http_request_failed", response.status);
    }
    const raw = await readWorkspaceResponse(response);
    let value: unknown;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
      value = command === "eval verify" ? parseJsonWithUniqueKeys(text) : JSON.parse(text);
    }
    catch { throw new WorkspaceEvalCliError("invalid_response"); }
    if (command === "eval verify") {
      const receipt = value as { runId?: unknown; artifactFingerprint?: unknown; decision?: unknown; verified?: unknown } | null;
      if (response.status !== 200 || !receipt || Object.keys(receipt).length !== 4 || receipt.runId !== runId
        || receipt.artifactFingerprint !== artifactFingerprint || receipt.verified !== true
        || receipt.decision !== "pass" && receipt.decision !== "soft_fail" && receipt.decision !== "hard_fail") {
        throw new WorkspaceEvalCliError("invalid_response");
      }
    }
    if (!out) return value;
    if (response.status !== 200 || response.headers.get("x-open-evals-run-id") !== runId) {
      throw new WorkspaceEvalCliError("invalid_response");
    }
    if (artifactFingerprint) {
      try { pinWorkspaceEngineVerification(new TextDecoder("utf-8", { fatal: true }).decode(raw), artifactFingerprint); }
      catch { throw new WorkspaceEvalCliError("engine_export_pin_mismatch"); }
    }
    try { return { runId, artifactWrite: await writePrivateBytes(out, raw) }; }
    catch (error) {
      if (error instanceof Error && error.message === "prompt_file_exists") throw new WorkspaceEvalCliError("eval_output_file_exists");
      throw new WorkspaceEvalCliError("eval_output_write_failed");
    }
  } catch (error) {
    if (error instanceof WorkspaceEvalCliError) throw error;
    throw new WorkspaceEvalCliError(deadline.aborted ? "eval_request_timeout" : "request_failed");
  }
}
