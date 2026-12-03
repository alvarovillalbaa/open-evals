import { setTimeout as wait } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  ENGINE_PLAN_BYTES, ENGINE_RECORD_BYTES, ENGINE_RELEASE_REQUEST_BYTES, WorkspaceEngineError, parseJsonWithUniqueKeys, prepareEngineEvalSetDefinition,
  validateWorkspaceEngineArtifact, validateWorkspaceReleaseArtifact, type EngineEvalSetDraft, type WorkspaceEnginePlan, type WorkspaceReleaseCalibration, type WorkspaceReleasePlan,
  type JudgeFallbackOperation, type projectScenarioCalibrationCase,
  type projectSystemCalibrationCase,
} from "@open-evals/core";

export interface EngineWorkerOptions {
  origin?: string;
  token?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  requestDeadlineMs?: number;
}

interface WorkerRequestProfile {
  prefix: string;
  requestBytes: number;
  responseBytes: number;
  timeoutMs: number;
  rejectionStatuses?: readonly number[];
}

const deterministicPaths = new Set([
  "/v1/runs", "/v1/runs/verify", "/v1/evaluator-sets/validate", "/v1/release/sources/compare", "/v1/release/matrix/review",
  "/v1/matrix/batches/plan", "/v1/matrix/batches/step", "/v1/matrix/batches/cancel",
  "/v1/calibration/review-view", "/v1/calibration/manifest-row", "/v1/calibration/row",
  "/v1/calibration/verify",
  "/v1/release/evidence/plan", "/v1/release/evidence/check",
  "/v1/gym/episodes/judge-case", "/v1/gym/episodes/judgment/verify", "/v1/gym/studies/verify",
  "/v1/judges/scores/fallback/plan", "/v1/judges/scores/fallback/route",
  "/v1/judges/scores/fallback/run", "/v1/judges/scores/fallback/verify",
]);

export function prepareEvalWorkerRequest<T = unknown>(path: "/v1/runs" | "/v1/runs/verify" | "/v1/matrix/batches/plan" | "/v1/matrix/batches/step" |
  "/v1/matrix/batches/cancel" |
  "/v1/evaluator-sets/validate" | "/v1/system-runs" | "/v1/system-runs/repeatability/run" |
  "/v1/system-runs/study/preflight" | "/v1/system-runs/study/run" | "/v1/system-runs/study/recover" |
  "/v1/system-suites/aggregation/plan" | "/v1/system-suites/aggregation/bound" | "/v1/system-suites/execution/plan" | "/v1/system-suites/run" |
  "/v1/prompt-improvement/runs" | "/v1/prompt-improvement/studies/run" |
  "/v1/prompt-improvement/studies/select" | "/v1/prompt-improvement/studies/qualify" | "/v1/prompt-improvement/studies/step" |
  "/v1/system-suite-comparisons/plan" | "/v1/system-suite-comparisons/compare" |
  "/v1/system-suite-comparisons/case" | "/v1/system-suite-comparisons/review" |
  "/v1/gym/agent-episodes" | "/v1/gym/episodes/verify" | "/v1/gym/releases/compare" | "/v1/gym/releases/verify" |
  "/v1/gym/episodes/judge-case" | "/v1/gym/episodes/judgment/verify" | "/v1/gym/studies/verify" |
  "/v1/harbor/results/comparison-verify" | "/v1/harbor/executions/start" | "/v1/harbor/executions/status" | "/v1/harbor/executions/sources" |
  "/v1/scenario-campaign-runs" | "/v1/scenario-campaign-runs/journal/run" | "/v1/scenario-campaign-runs/journal/recover" |
  "/v1/scenario-campaign-runs/studies/collect" |
  "/v1/release/sources/compare" | "/v1/release/matrix/review" | "/v1/release/evidence/plan" | "/v1/release/evidence/check" | "/v1/calibration/review-view" |
  "/v1/calibration/manifest-row" | "/v1/calibration/row" | "/v1/calibration/verify" |
  "/v1/release/alerts/review" | "/v1/release/alerts/acknowledge" |
  `/v1/judges/scores/fallback/${JudgeFallbackOperation}`, options: EngineWorkerOptions,
  profile: WorkerRequestProfile = { prefix: "engine", requestBytes: ENGINE_PLAN_BYTES, responseBytes: ENGINE_RECORD_BYTES, timeoutMs: 20_000 },
  encode: (payload: T) => string = JSON.stringify) {
  const endpoint = prepareEvalWorkerEndpoint(path, options, profile.prefix);
  return (payload: T, request?: { idempotencyKey: string }) =>
    sendEvalWorkerRequest(endpoint, options, encode(payload), profile, request?.idempotencyKey);
}

export function prepareEvalWorkerEndpoint(path: string, options: EngineWorkerOptions, prefix: string) {
  try {
    const origin = new URL(options.origin ?? "");
    const local = origin.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname);
    if (!(origin.protocol === "https:" || local) || origin.username || origin.password
      || origin.pathname !== "/" || origin.search || origin.hash || !options.token
      || !/^[!-~]{32,}$/.test(options.token)) throw new Error("invalid worker configuration");
    const endpoint = new URL(path, origin);
    if (endpoint.origin !== origin.origin) throw new Error("invalid worker endpoint");
    return endpoint;
  } catch {
    throw new WorkspaceEngineError(503, prefix + "_worker_not_configured");
  }
}

async function sendEvalWorkerRequest(endpoint: URL, options: EngineWorkerOptions, body: string,
  profile: WorkerRequestProfile, idempotencyKey?: string): Promise<string> {
  const { prefix, timeoutMs } = profile;
  if (Buffer.byteLength(body) > profile.requestBytes) throw new WorkspaceEngineError(413, prefix + "_plan_too_large");
  const deadline = Math.max(timeoutMs, options.requestDeadlineMs ?? 0);
  const signal = AbortSignal.any([AbortSignal.timeout(deadline), ...(options.signal ? [options.signal] : [])]);
  // The listed deterministic operations can retry an explicit pre-dispatch refusal.
  const busyResponse = endpoint.pathname === "/v1/system-suite-comparisons/review" ? '{"error":"system_worker_busy"}' :
    deterministicPaths.has(endpoint.pathname) ? '{"error":"engine_worker_busy"}' : undefined;
  const delays = busyResponse ? [0, 100, 250, 500, 1000, 1500, 2000, 3000, 3500, 4500] : [0];
  for (const delay of delays) {
    let response: Response;
    try {
      if (delay) await wait(delay, undefined, { signal });
      response = await (options.fetch ?? fetch)(endpoint, {
        method: "POST", redirect: "error", cache: "no-store", signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${options.token}`,
          ...(idempotencyKey === undefined ? {} : { "Idempotency-Key": idempotencyKey }) }, body
      });
    } catch {
      throw new WorkspaceEngineError(502, prefix + "_worker_unavailable");
    }
    const json = response.headers.get("content-type")?.split(";", 1)[0]?.trim() === "application/json";
    if (busyResponse && response.status === 503 && json && response.body) {
      const error = await readWorkerResponse(response.body, 128, prefix);
      if (error === busyResponse) continue;
      throw new WorkspaceEngineError(502, prefix + "_worker_failed");
    }
    if (!response.ok || !response.body || !json) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 422 || response.status === 413 || profile.rejectionStatuses?.includes(response.status)) {
        throw new WorkspaceEngineError(response.status, prefix + "_plan_rejected");
      }
      throw new WorkspaceEngineError(502, prefix + "_worker_failed");
    }
    return readWorkerResponse(response.body, profile.responseBytes, prefix);
  }
  throw new WorkspaceEngineError(503, prefix + "_worker_busy");
}

async function readWorkerResponse(body: ReadableStream<Uint8Array>, maximum: number, prefix: string): Promise<string> {
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  let artifact: string;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maximum) throw new Error("oversize response");
      chunks.push(Buffer.from(chunk.value));
    }
    artifact = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size));
  } catch {
    await reader.cancel().catch(() => undefined);
    throw new WorkspaceEngineError(502, prefix + "_response_invalid");
  } finally {
    reader.releaseLock();
  }
  return artifact;
}

export async function executeEngineWorker(plan: WorkspaceEnginePlan, options: EngineWorkerOptions): Promise<string> {
  const artifact = await prepareEvalWorkerRequest("/v1/runs", options)(plan);
  validateWorkspaceEngineArtifact(artifact, plan);
  return artifact;
}

export async function verifyEngineWorkerRun(raw: string, expected: { verified: true; fingerprint: string; decision: string },
  options: EngineWorkerOptions) {
  const receipt = await prepareEvalWorkerRequest<string>("/v1/runs/verify", options, {
    prefix: "engine_verification", requestBytes: ENGINE_RECORD_BYTES, responseBytes: 1024, timeoutMs: 20_000
  }, payload => payload)(raw);
  try {
    if (isDeepStrictEqual(parseJsonWithUniqueKeys(receipt), expected)) return expected;
  } catch {
    // Malformed receipts cannot establish replay.
  }
  throw new WorkspaceEngineError(502, "engine_verification_response_invalid");
}

interface BatchWorkerPin {
  plan_fingerprint: string;
  engine_version: string;
  implementations: unknown[];
}

interface BatchWorkerProgress {
  observed_rows: number;
  total_rows: number;
  batch_count: number;
  stop_reason: unknown;
}

interface BatchWorkerCheckpoint extends BatchWorkerPin {
  schema: "open-evals-matrix-checkpoint-v1";
  fingerprint: string;
  batches: unknown[][];
  batch_progress: BatchWorkerProgress;
}

function invalidBatch() {
  return new WorkspaceEngineError(502, "engine_batch_response_invalid");
}

function decodeBatchJson<T>(raw: string): T {
  try {
    const parsed = parseJsonWithUniqueKeys(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as T;
  } catch {
    // The worker contract requires an unambiguous JSON object.
  }
  throw invalidBatch();
}

function validBatchPin(pin: BatchWorkerPin) {
  return typeof pin.plan_fingerprint === "string" && /^[a-f0-9]{64}$/.test(pin.plan_fingerprint)
    && typeof pin.engine_version === "string" && !!pin.engine_version && Array.isArray(pin.implementations);
}

export function readEngineWorkerCheckpoint(raw: string) {
  const checkpoint = decodeBatchJson<BatchWorkerCheckpoint>(raw);
  const progress = checkpoint.batch_progress;
  if (Buffer.byteLength(raw) >= ENGINE_RECORD_BYTES || !validBatchPin(checkpoint)
    || checkpoint.schema !== "open-evals-matrix-checkpoint-v1"
    || typeof checkpoint.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(checkpoint.fingerprint)
    || !progress || progress.stop_reason !== null
    || !Number.isInteger(progress.observed_rows) || progress.observed_rows < 1
    || !Number.isInteger(progress.total_rows) || progress.total_rows <= progress.observed_rows
    || !Number.isInteger(progress.batch_count) || progress.batch_count < 1 || progress.batch_count > progress.observed_rows
    || !Array.isArray(checkpoint.batches) || checkpoint.batches.length !== progress.batch_count
    || checkpoint.batches.some(batch => !Array.isArray(batch))) throw invalidBatch();
  return checkpoint;
}

/** The worker sends sorted, compact JSON. Retain the native numeric encoding of the sealed object. */
function batchResultBytes(raw: string, field: "checkpoint" | "record", status: string) {
  const start = `{"${field}":`;
  const end = `,"status":"${status}"}`;
  const body = raw.trimEnd();
  if (!body.startsWith(start) || !body.endsWith(end)) throw invalidBatch();
  return body.slice(start.length, -end.length);
}

function encodeBatchResume(params: object, previousJson: string, fingerprint: string) {
  return `${JSON.stringify(params).slice(0, -1)},"resume":{"checkpoint":${previousJson},"expected_fingerprint":"${fingerprint}"}}`;
}

export async function stepEngineWorker(plan: WorkspaceEnginePlan, maxBatches: number, previousJson: string | undefined,
  options: EngineWorkerOptions) {
  const previous = previousJson === undefined ? undefined : readEngineWorkerCheckpoint(previousJson);
  const pin = previous ?? decodeBatchJson<BatchWorkerPin>(await prepareEvalWorkerRequest("/v1/matrix/batches/plan", options)(plan));
  if (!validBatchPin(pin) || !isDeepStrictEqual(pin.implementations, plan.eval_set_version?.implementations)) throw invalidBatch();
  const params = { plan, expected_plan_fingerprint: pin.plan_fingerprint, max_batches: maxBatches };
  const raw = await prepareEvalWorkerRequest("/v1/matrix/batches/step", options, {
    prefix: "engine_batch", requestBytes: ENGINE_PLAN_BYTES + ENGINE_RECORD_BYTES + 4096,
    responseBytes: ENGINE_RECORD_BYTES + 128, timeoutMs: 20_000,
  }, () => previous ? encodeBatchResume(params, previousJson!, previous.fingerprint)
    : JSON.stringify({ ...params, resume: null }))(params);
  const { status } = decodeBatchJson<{ status: unknown }>(raw);
  const initialCount = previous?.batch_progress.batch_count ?? 0;
  const priorResults = previous?.batches.flat() ?? [];
  const sameRun = (result: Pick<BatchWorkerPin, "plan_fingerprint" | "engine_version">, progress: BatchWorkerProgress) =>
    result.plan_fingerprint === pin.plan_fingerprint && result.engine_version === pin.engine_version
    && progress.total_rows === plan.rows.length && progress.batch_count >= initialCount
    && progress.batch_count - initialCount <= maxBatches;

  if (status === "pending") {
    const checkpointJson = batchResultBytes(raw, "checkpoint", status);
    const checkpoint = readEngineWorkerCheckpoint(checkpointJson);
    const { batch_progress: progress, batches } = checkpoint;
    if (!sameRun(checkpoint, progress) || progress.batch_count - initialCount !== maxBatches
      || progress.observed_rows <= (previous?.batch_progress.observed_rows ?? 0)
      || !isDeepStrictEqual(checkpoint.implementations, pin.implementations)
      || !isDeepStrictEqual(batches.slice(0, initialCount), previous?.batches ?? [])) throw invalidBatch();
    return { status, checkpointJson } as const;
  }
  if (status !== "completed" && status !== "stopped") throw invalidBatch();
  const artifactJson = batchResultBytes(raw, "record", status) + "\n";
  validateWorkspaceEngineArtifact(artifactJson, plan);
  const record = decodeBatchJson<BatchWorkerPin & { batch_progress: BatchWorkerProgress; results: unknown[] }>(artifactJson);
  const { batch_progress: progress } = record;
  if (!sameRun(record, progress) || (progress.stop_reason !== null) !== (status === "stopped")
    || (progress.batch_count === initialCount && (previous || progress.observed_rows > 0))
    || progress.observed_rows < (previous?.batch_progress.observed_rows ?? 0)
    || !isDeepStrictEqual(record.results.slice(0, priorResults.length), priorResults)) throw invalidBatch();
  return { status, artifactJson } as const;
}

export async function cancelEngineWorker(plan: WorkspaceEnginePlan, previousJson: string, options: EngineWorkerOptions) {
  const previous = readEngineWorkerCheckpoint(previousJson);
  const params = { plan, expected_plan_fingerprint: previous.plan_fingerprint };
  const raw = await prepareEvalWorkerRequest("/v1/matrix/batches/cancel", options, {
    prefix: "engine_batch", requestBytes: ENGINE_PLAN_BYTES + ENGINE_RECORD_BYTES + 4096,
    responseBytes: ENGINE_RECORD_BYTES + 128, timeoutMs: 20_000,
  }, () => encodeBatchResume(params, previousJson, previous.fingerprint))(params);
  const artifactJson = batchResultBytes(raw, "record", "cancelled") + "\n";
  validateWorkspaceEngineArtifact(artifactJson, plan);
  const record = decodeBatchJson<BatchWorkerPin & { batch_progress: BatchWorkerProgress; results: unknown[] }>(artifactJson);
  const expectedProgress = { ...previous.batch_progress,
    stop_reason: { type: "cancelled", checkpoint_fingerprint: previous.fingerprint } };
  if (record.plan_fingerprint !== previous.plan_fingerprint || record.engine_version !== previous.engine_version
    || !isDeepStrictEqual(record.batch_progress, expectedProgress)
    || !isDeepStrictEqual(record.results, previous.batches.flat())) throw invalidBatch();
  return artifactJson;
}

export async function compareEngineSources(plan: WorkspaceReleasePlan,
  sources: { baseline: Record<string, unknown>; candidate: Record<string, unknown>; calibration?: WorkspaceReleaseCalibration | null },
  options: EngineWorkerOptions): Promise<string> {
  const calibrationBytes = "calibration_plan_fingerprint" in plan ? ENGINE_RECORD_BYTES : 0;
  const slicePlanBytes = plan.schema === "open-evals-release-source-plan-v3" ? ENGINE_PLAN_BYTES : 0;
  const raw = await prepareEvalWorkerRequest("/v1/release/sources/compare", options, {
    prefix: "engine_release", requestBytes: ENGINE_RELEASE_REQUEST_BYTES + calibrationBytes + slicePlanBytes,
    responseBytes: ENGINE_RECORD_BYTES, timeoutMs: 20_000
  })({ plan, sources });
  validateWorkspaceReleaseArtifact(raw, plan, sources.calibration);
  return raw;
}

export async function validateEngineEvalSet(draft: EngineEvalSetDraft, options: EngineWorkerOptions) {
  const raw = await prepareEvalWorkerRequest("/v1/evaluator-sets/validate", options)({ evaluators: draft.evaluators });
  return prepareEngineEvalSetDefinition(raw, draft);
}

export async function verifyEngineCalibration(raw: string, options: EngineWorkerOptions): Promise<unknown> {
  const receipt = await prepareEvalWorkerRequest<string>("/v1/calibration/verify", options, {
    prefix: "calibration_verify", requestBytes: ENGINE_RECORD_BYTES, responseBytes: 1024, timeoutMs: 20_000,
  }, payload => payload)(raw);
  try { return parseJsonWithUniqueKeys(receipt); } catch {
    throw new WorkspaceEngineError(502, "calibration_verify_response_invalid");
  }
}

export async function prepareEngineCalibrationReview(input: { id: string; evidence: unknown }, options: EngineWorkerOptions) {
  const raw = await prepareEvalWorkerRequest("/v1/calibration/review-view", options, {
    prefix: "calibration_review", requestBytes: ENGINE_PLAN_BYTES, responseBytes: ENGINE_PLAN_BYTES + 512, timeoutMs: 20_000,
  })(input);
  try {
    const view = parseJsonWithUniqueKeys(raw) as { evidence_sha256?: unknown } | null;
    const digest = view?.evidence_sha256;
    if (typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest) && isDeepStrictEqual(view, {
      schema: "open-evals-calibration-review-view-v1", id: input.id, evidence_sha256: digest, evidence: input.evidence,
    })) return raw;
  } catch {
    // A malformed response is handled the same way as a mismatched review view.
  }
  throw new WorkspaceEngineError(502, "calibration_review_response_invalid");
}

export type EngineCalibrationSource = Awaited<ReturnType<typeof projectScenarioCalibrationCase>>
  | ReturnType<typeof projectSystemCalibrationCase>;

export async function prepareEngineCalibrationRow(source: EngineCalibrationSource, options: EngineWorkerOptions, reviews?: unknown[]) {
  const raw = await prepareEvalWorkerRequest(reviews ? "/v1/calibration/row" : "/v1/calibration/manifest-row", options, {
    prefix: "calibration_row", requestBytes: ENGINE_PLAN_BYTES, responseBytes: ENGINE_PLAN_BYTES, timeoutMs: 20_000,
  })(reviews ? { case: source, reviews } : { ...source, observation: null });
  try {
    const artifact = parseJsonWithUniqueKeys(raw) as { evidence_sha256?: unknown } | null;
    const digest = artifact?.evidence_sha256;
    if (typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)) {
      const manifest = { id: source.id, group: source.group, source_sha256: source.source_sha256, evidence_sha256: digest };
      const expected = reviews ? {
        ...manifest,
        instrument: source.instrument,
        prediction: source.observation === null ? null : { ...source.instrument, ...source.observation, evidence_sha256: digest },
        reviews,
      } : manifest;
      if (isDeepStrictEqual(artifact, expected) && (!reviews || reviews.every(review =>
        (review as { evidence_sha256?: unknown } | null)?.evidence_sha256 === digest))) return raw;
    }
  } catch {
    // Invalid JSON cannot be used as calibration evidence.
  }
  throw new WorkspaceEngineError(502, "calibration_row_response_invalid");
}
