import { parseJsonWithUniqueKeys, pinnedSystemRunRequestSchema, readWorkspaceSystemStudyAdmission, SYSTEM_RELEASE_INPUT_BYTES,
  SYSTEM_SUITE_MAX_BATCH, SYSTEM_WORKER_HTTP_TIMEOUT_MS, verifySystemWorkerResponse, WORKSPACE_SYSTEM_STUDY_STEP_BYTES, WorkspaceEngineError,
  type prepareWorkspaceSystemStudyRequest, type SystemArtifactRequest } from "@open-evals/core";
import { prepareEvalWorkerEndpoint, prepareEvalWorkerRequest, type EngineWorkerOptions } from "./engine-worker";

const requestBytes = 512 * 1024;
const artifactBytes = 12 * 1024 * 1024;
const timeoutMs = SYSTEM_WORKER_HTTP_TIMEOUT_MS;
const invalidBatch = () => new WorkspaceEngineError(502, "system_batch_response_invalid");

export interface SystemWorkerOptions extends EngineWorkerOptions {
  workerSourceSha256?: string;
}

export function readSystemWorkerSourceSha256(value: string | undefined) {
  if (value !== undefined && !/^[0-9a-f]{64}$/.test(value)) {
    throw new WorkspaceEngineError(503, "system_worker_source_pin_invalid");
  }
  return value;
}

function encodeRun(payload: unknown, expectedSourceManifestSha256: string | undefined) {
  return JSON.stringify(expectedSourceManifestSha256 === undefined ? payload : {
    schema: pinnedSystemRunRequestSchema, expectedSourceManifestSha256, payload,
  });
}

function requireSystemToken(options: EngineWorkerOptions) {
  if (!options.token || !/^[!-~]{32,512}$/.test(options.token)) {
    throw new WorkspaceEngineError(503, "system_worker_not_configured");
  }
}

export function prepareSystemWorker(options: SystemWorkerOptions) {
  requireSystemToken(options);
  const sourcePin = readSystemWorkerSourceSha256(options.workerSourceSha256);
  const request = prepareEvalWorkerRequest<SystemArtifactRequest>("/v1/system-runs", options,
    { prefix: "system", requestBytes, responseBytes: artifactBytes, timeoutMs }, input => encodeRun(input, sourcePin));
  return async (input: SystemArtifactRequest): Promise<string> => {
    const raw = await request(input);
    verifySystemWorkerResponse(raw, input, sourcePin);
    return raw;
  };
}

export function prepareSystemStudyPreflightWorker(options: SystemWorkerOptions) {
  requireSystemToken(options);
  const sourcePin = readSystemWorkerSourceSha256(options.workerSourceSha256);
  const preflight = prepareEvalWorkerRequest<ReturnType<typeof prepareWorkspaceSystemStudyRequest>>(
    "/v1/system-runs/study/preflight", options,
    { prefix: "system_study", requestBytes: SYSTEM_RELEASE_INPUT_BYTES, responseBytes: 64 * 1024,
      timeoutMs, rejectionStatuses: [409] }, input => encodeRun(input, sourcePin));
  return async (input: ReturnType<typeof prepareWorkspaceSystemStudyRequest>) => {
    const raw = await preflight(input);
    let admission: unknown;
    try { admission = parseJsonWithUniqueKeys(raw); }
    catch { throw new WorkspaceEngineError(502, "system_study_preflight_response_invalid"); }
    return readWorkspaceSystemStudyAdmission(admission, input, sourcePin);
  };
}

export function prepareSystemStudyStepWorker(input: unknown, options: SystemWorkerOptions) {
  requireSystemToken(options);
  const body = encodeRun(input, readSystemWorkerSourceSha256(options.workerSourceSha256));
  if (Buffer.byteLength(body) > SYSTEM_RELEASE_INPUT_BYTES) throw new WorkspaceEngineError(413, "system_study_step_too_large");
  const profile = {
    prefix: "system_study_step", requestBytes: SYSTEM_RELEASE_INPUT_BYTES,
    responseBytes: WORKSPACE_SYSTEM_STUDY_STEP_BYTES, timeoutMs,
  };
  const execute = prepareEvalWorkerRequest("/v1/system-runs/study/run", options, profile, () => body);
  const recover = prepareEvalWorkerRequest("/v1/system-runs/study/recover", options,
    { ...profile, rejectionStatuses: [404, 409] }, () => body);
  return (idempotencyKey?: string, operation: "run" | "recover" = "run") => {
    if (idempotencyKey !== undefined && !/^[0-9a-f]{64}$/.test(idempotencyKey) ||
        operation === "recover" && idempotencyKey === undefined) {
      throw new WorkspaceEngineError(422, "system_study_step_idempotency_key_invalid");
    }
    const send = operation === "recover" ? recover : execute;
    return send(undefined, idempotencyKey === undefined ? undefined : { idempotencyKey });
  };
}

async function* batchLines(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const maxLineBytes = 2 * artifactBytes + 128;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = Buffer.alloc(0), length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
        const needed = length + part.length;
        if (needed > maxLineBytes) throw invalidBatch();
        if (needed > buffer.length) {
          const larger = Buffer.allocUnsafe(Math.min(maxLineBytes, Math.max(4096, needed, 2 * buffer.length)));
          buffer.copy(larger, 0, 0, length);
          buffer = larger;
        }
        part.copy(buffer, length);
        length = needed;
        if (newline < 0) break;
        yield decoder.decode(buffer.subarray(0, length));
        length = 0;
        start = newline + 1;
      }
    }
    if (length) throw invalidBatch();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function prepareSystemBatchWorker(options: SystemWorkerOptions) {
  requireSystemToken(options);
  const sourcePin = readSystemWorkerSourceSha256(options.workerSourceSha256);
  const endpoint = prepareEvalWorkerEndpoint("/v1/system-runs/batch", options, "system");
  return async (cases: SystemArtifactRequest[], accept: (index: number, artifactJson: string | null) => Promise<void>) => {
    const body = encodeRun({ cases }, sourcePin);
    if (!cases.length || cases.length > SYSTEM_SUITE_MAX_BATCH ||
        Buffer.byteLength(body) > SYSTEM_SUITE_MAX_BATCH * requestBytes + (sourcePin === undefined ? 128 : 256)) throw invalidBatch();
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(options.signal ? [options.signal] : [])]);
    const response = await (options.fetch ?? fetch)(endpoint, {
      method: "POST", redirect: "error", cache: "no-store", signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${options.token}` }, body,
    });
    if (response.status !== 200 || response.headers.get("content-type") !== "application/x-ndjson" || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw invalidBatch();
    }
    const observed = new Set<number>();
    for await (const line of batchLines(response.body)) {
      const value = parseJsonWithUniqueKeys(line) as { index: number; artifactJson: unknown } | null;
      if (!value || Object.keys(value).length !== 2 || !Number.isInteger(value.index) ||
          !cases[value.index] || observed.has(value.index)) throw invalidBatch();
      const { index, artifactJson } = value;
      if (artifactJson !== null) {
        if (typeof artifactJson !== "string" || Buffer.byteLength(artifactJson) > artifactBytes) throw invalidBatch();
        verifySystemWorkerResponse(artifactJson, cases[index], sourcePin);
      }
      await accept(index, artifactJson);
      observed.add(index);
    }
    if (observed.size !== cases.length) throw invalidBatch();
  };
}
