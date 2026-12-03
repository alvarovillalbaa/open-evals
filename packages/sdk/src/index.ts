import { isEngineRunId, normalizeGenericTrace, type CanonicalSpan, type CanonicalTrace, type JsonValue,
  type WorkspaceSystemDraft } from "@open-evals/core";
import type { InstructionDetailDTO, PromptDraftInput, PromptDraftPreview, PromptExperimentPlan } from "@open-evals/core";
import { isLoopbackHttpEndpoint, isWorkspaceSessionCookie, normalizeHttpEndpoint } from "./http-endpoint";
import { PromptClient, type CreatePromptDefinitionInput, type CreatePromptDefinitionResult, type PromptRequestOptions,
  type PromptExperimentResolution, type PromptExperimentResolveInput, type PromptResolution, type PromptResolveInput, type PromptSaveResult } from "./prompts";
export * from "./prompts";
export * from "./harbor";

export interface OpenEvalsSdkOptions {
  endpoint?: string;
  apiKey?: string;
  flushIntervalMs?: number;
}

export interface EvaluationRequestOptions {
  /** Raw Cookie header from an authorized workspace session in a server-side caller. */
  sessionCookie?: string;
  signal?: AbortSignal;
}

export interface WorkspaceSessionRequestOptions extends EvaluationRequestOptions {
  sessionCookie: string;
}

function spanPayload(span: CanonicalSpan) {
  const attributes = span.provider && span.attributes["gen_ai.system"] == null && span.attributes["llm.provider"] == null
    ? { ...span.attributes, "gen_ai.system": span.provider }
    : span.attributes;
  return {
    spanId: span.externalSpanId,
    parentSpanId: span.parentSpanId,
    name: span.name,
    startTime: span.startedAt,
    endTime: span.endedAt,
    status: span.status,
    error: span.error,
    input: span.input,
    output: span.output,
    modelParameters: span.modelParameters,
    messages: span.messages,
    attributes,
    events: span.events,
    links: span.links,
    promptVersionId: span.promptVersionId,
    promptHash: span.promptHash,
    rawSourceRef: span.rawSourceRef,
  };
}

function tracePayload(trace: CanonicalTrace) {
  const {
    id, externalTraceId, canonicalSchemaVersion, contentHash, redactionState, ingestedAt, spans, ...observed
  } = trace;
  return { ...observed, traceId: externalTraceId, spans: spans.map(spanPayload) };
}

export class OpenEvalsClient {
  private readonly endpoint: string;
  private readonly apiKey?: string;
  private readonly buffer: CanonicalTrace[] = [];
  private flushTimer?: ReturnType<typeof setInterval>;

  constructor(options: OpenEvalsSdkOptions = {}) {
    this.endpoint = (options.endpoint ?? process.env.OPEN_EVALS_URL ?? "http://127.0.0.1:3216").replace(/\/$/, "");
    this.apiKey = options.apiKey;
    if (options.flushIntervalMs && options.flushIntervalMs > 0) {
      this.flushTimer = setInterval(() => void this.flush(), options.flushIntervalMs);
    }
  }

  startTrace(payload: JsonValue): CanonicalTrace {
    const trace = normalizeGenericTrace(payload, { source: "sdk" });
    this.buffer.push(trace);
    return trace;
  }

  startSpan(trace: CanonicalTrace, span: JsonValue): CanonicalTrace {
    const payload = tracePayload(trace);
    const normalized = normalizeGenericTrace(
      { ...payload, spans: [...payload.spans, span] },
      { id: trace.id, source: trace.source }
    );
    const index = this.buffer.indexOf(trace);
    if (index !== -1) this.buffer[index] = normalized;
    return normalized;
  }

  endSpan(trace: CanonicalTrace): CanonicalTrace {
    return trace;
  }

  async submitTrace(payload: JsonValue): Promise<Response> {
    return this.post("/api/v1/traces", payload);
  }

  async submitTraces(payload: string | JsonValue[]): Promise<Response> {
    return fetch(`${this.endpoint}/api/v1/traces/batch`, {
      method: "POST",
      headers: {
        "content-type": typeof payload === "string" ? "application/jsonl" : "application/json",
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {})
      },
      body: typeof payload === "string" ? payload : JSON.stringify(payload)
    });
  }

  async recordExposure(payload: JsonValue): Promise<Response> {
    return this.post("/api/v1/experiments/assign", payload);
  }

  async recordOutcome(payload: JsonValue): Promise<Response> {
    return this.post("/api/v1/experiments/outcomes", payload);
  }

  async resolvePrompt(payload: JsonValue): Promise<Response> {
    return this.post("/api/v1/prompts/resolve", payload);
  }

  createPromptDefinition(input: CreatePromptDefinitionInput, options?: PromptRequestOptions): Promise<CreatePromptDefinitionResult> {
    return new PromptClient(this.endpoint, this.apiKey).createPromptDefinition(input, options);
  }

  getPromptDefinition(definitionId: string, versionId?: string, options?: PromptRequestOptions): Promise<InstructionDetailDTO> {
    return new PromptClient(this.endpoint, this.apiKey).getPromptDefinition(definitionId, versionId, options);
  }

  previewPromptVersion(definitionId: string, input: PromptDraftInput, options?: PromptRequestOptions): Promise<PromptDraftPreview> {
    return new PromptClient(this.endpoint, this.apiKey).previewPromptVersion(definitionId, input, options);
  }

  savePromptVersion(definitionId: string, input: PromptDraftInput, previewFingerprint: string, options?: PromptRequestOptions): Promise<PromptSaveResult> {
    return new PromptClient(this.endpoint, this.apiKey).savePromptVersion(definitionId, input, previewFingerprint, options);
  }

  resolvePromptJson(input: PromptResolveInput, options?: PromptRequestOptions): Promise<PromptResolution> {
    return new PromptClient(this.endpoint, this.apiKey).resolvePromptJson(input, options);
  }

  resolveExperimentPrompt(plan: PromptExperimentPlan, input: PromptExperimentResolveInput,
    options?: PromptRequestOptions): Promise<PromptExperimentResolution> {
    return new PromptClient(this.endpoint, this.apiKey).resolveExperimentPrompt(plan, input, options);
  }

  async evaluate(payload: JsonValue, options?: EvaluationRequestOptions): Promise<Response> {
    const path = "/api/v1/eval-runs";
    const { sessionCookie, signal } = options ?? {};
    if (sessionCookie === undefined) return this.post(path, payload, signal);
    return this.workspaceRequest("POST", path, { sessionCookie, signal }, payload);
  }

  async startSystemRun(draft: WorkspaceSystemDraft, options: WorkspaceSessionRequestOptions): Promise<Response> {
    return this.workspaceRequest("POST", "/api/v1/system-runs", options, draft);
  }

  async getSystemRun(runId: string, options: WorkspaceSessionRequestOptions): Promise<Response> {
    if (!isEngineRunId(runId)) throw new Error("system_run_id_invalid");
    return this.workspaceRequest("GET", `/api/v1/system-runs/${runId}`, options);
  }

  async compareSystemRuns(payload: JsonValue, options: WorkspaceSessionRequestOptions): Promise<Response> {
    return this.workspaceRequest("POST", "/api/v1/system-runs/compare", options, payload);
  }

  private async workspaceRequest(method: "POST" | "GET", path: string, options: WorkspaceSessionRequestOptions,
    payload?: JsonValue) {
    const { sessionCookie, signal } = options ?? {};
    if (!isWorkspaceSessionCookie(sessionCookie)) throw new Error("eval_session_cookie_invalid");

    let endpoint: string;
    try { endpoint = normalizeHttpEndpoint(this.endpoint); }
    catch { throw new Error("eval_endpoint_invalid"); }
    if (!endpoint.startsWith("https://") && !isLoopbackHttpEndpoint(endpoint)) {
      throw new Error("eval_session_requires_https");
    }
    return fetch(endpoint + path, {
      method,
      headers: { cookie: sessionCookie, ...(method === "POST" ? { "content-type": "application/json" } : {}) },
      body: method === "POST" ? JSON.stringify(payload) : undefined,
      redirect: "error",
      cache: "no-store",
      signal,
    });
  }

  async flush(): Promise<number> {
    const count = this.buffer.length;
    if (!count) return 0;
    const payload = this.buffer.splice(0).map(tracePayload);
    const response = await this.submitTraces(payload as unknown as JsonValue[]);
    if (!response.ok) throw new Error(`open_evals_flush_failed:${response.status}`);
    return count;
  }

  close() {
    if (this.flushTimer) clearInterval(this.flushTimer);
  }

  private async post(path: string, payload: JsonValue, signal?: AbortSignal) {
    return fetch(`${this.endpoint}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {})
      },
      body: JSON.stringify(payload),
      ...(signal ? { signal } : {}),
    });
  }
}

export const submitTrace = (payload: JsonValue, options?: OpenEvalsSdkOptions) => new OpenEvalsClient(options).submitTrace(payload);
export const submitTraces = (payload: string | JsonValue[], options?: OpenEvalsSdkOptions) => new OpenEvalsClient(options).submitTraces(payload);
export const startTrace = (payload: JsonValue, options?: OpenEvalsSdkOptions) => new OpenEvalsClient(options).startTrace(payload);
export const startSpan = (trace: CanonicalTrace, span: JsonValue, options?: OpenEvalsSdkOptions) => new OpenEvalsClient(options).startSpan(trace, span);
export const endSpan = (trace: CanonicalTrace, options?: OpenEvalsSdkOptions) => new OpenEvalsClient(options).endSpan(trace);
export const resolvePrompt = (payload: JsonValue, options?: OpenEvalsSdkOptions) => new OpenEvalsClient(options).resolvePrompt(payload);
export const recordExposure = (payload: JsonValue, options?: OpenEvalsSdkOptions) => new OpenEvalsClient(options).recordExposure(payload);
export const recordOutcome = (payload: JsonValue, options?: OpenEvalsSdkOptions) => new OpenEvalsClient(options).recordOutcome(payload);
export const evaluate = (payload: JsonValue, options?: OpenEvalsSdkOptions & EvaluationRequestOptions) =>
  new OpenEvalsClient(options).evaluate(payload, options);
