import { ENGINE_RECORD_BYTES } from "../../../packages/core/src/workspace-engine-run.ts";
import { isLoopbackHttpEndpoint, isWorkspaceSessionCookie } from "../../../packages/sdk/src/http-endpoint.ts";
import { readBytes } from "./private-files.ts";

export { isLoopbackHttpEndpoint as isLoopbackWorkspace };

export const WORKSPACE_SESSION_BYTES = 16 * 1024;

export class WorkspaceEvalCliError extends Error {
  readonly code: string;
  readonly status?: number;
  constructor(code: string, status?: number) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export async function readWorkspaceSessionCookie(endpoint: string, path: string): Promise<string> {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" && !isLoopbackHttpEndpoint(endpoint)) {
    throw new WorkspaceEvalCliError("eval_session_requires_https");
  }
  try {
    const text = (await readBytes(path, WORKSPACE_SESSION_BYTES, true)).toString("utf8").replace(/\r?\n$/, "");
    if (!isWorkspaceSessionCookie(text)) throw new Error();
    return text;
  } catch {
    throw new WorkspaceEvalCliError("eval_session_file_invalid");
  }
}

export async function readWorkspaceResponse(response: Response, maximum = ENGINE_RECORD_BYTES): Promise<Buffer> {
  if (!response.body || response.headers.get("content-type")?.split(";", 1)[0]?.trim() !== "application/json") {
    await response.body?.cancel().catch(() => undefined);
    throw new WorkspaceEvalCliError("invalid_response");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maximum) {
        await reader.cancel().catch(() => undefined);
        throw new WorkspaceEvalCliError("eval_response_too_large");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
}
