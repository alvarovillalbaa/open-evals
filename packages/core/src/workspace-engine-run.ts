import { stableHash, stableStringify } from "./hash.ts";
import { parseJsonWithUniqueKeys } from "./strict-json.ts";
import type { JsonValue } from "./types";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const LABEL = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/;
export const ENGINE_PLAN_SCHEMA = "open-evals-engine-plan-v1";
export const ENGINE_RECORD_SCHEMA = "open-evals-engine-run-v1";
export const PINNED_ENGINE_PLAN_SCHEMA = "open-evals-engine-plan-v2";
export const PINNED_ENGINE_RECORD_SCHEMA = "open-evals-engine-run-v2";
export const BATCHED_ENGINE_PLAN_SCHEMA = "open-evals-engine-batched-plan-v1";
export const BATCHED_ENGINE_RECORD_SCHEMA = "open-evals-engine-batched-run-v1";
export const SPAN_ENGINE_PLAN_SCHEMA = "open-evals-engine-span-plan-v1";
export const SPAN_ENGINE_RECORD_SCHEMA = "open-evals-engine-span-run-v1";
const RECORD_SCHEMAS = {
  [ENGINE_PLAN_SCHEMA]: ENGINE_RECORD_SCHEMA,
  [PINNED_ENGINE_PLAN_SCHEMA]: PINNED_ENGINE_RECORD_SCHEMA,
  [BATCHED_ENGINE_PLAN_SCHEMA]: BATCHED_ENGINE_RECORD_SCHEMA,
  [SPAN_ENGINE_PLAN_SCHEMA]: SPAN_ENGINE_RECORD_SCHEMA,
} as const;
export const ENGINE_PLAN_BYTES = 1_048_576;
export const ENGINE_RECORD_BYTES = 4_194_304;
export const ENGINE_RELEASE_REQUEST_BYTES = 2 * ENGINE_RECORD_BYTES + 4096;

export class WorkspaceEngineError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "WorkspaceEngineError";
  }
}

interface SavedEngineDataset {
  dataset: { kind: string };
  version: { id: string };
  rows: {
    id: string;
    input: JsonValue;
    metadata: Record<string, JsonValue>;
    expectedOutput: { present: boolean; value: JsonValue };
    context: { present: boolean; value: JsonValue };
    history: { present: boolean; value: JsonValue };
    traceFixture: { present: boolean; value: JsonValue };
    reviewStatus: string;
  }[];
}

export function readWorkspaceExecutionRow(selection: { datasetVersionId: string; rowId: string },
  snapshot: { dataset: { kind: string }; version: { id: string }; rows: { id: string; input: JsonValue; reviewStatus: string }[] },
  kind: "system" | "gym") {
  const matching = snapshot.rows.filter(row => row.id === selection.rowId);
  if (snapshot.version.id !== selection.datasetVersionId || matching.length !== 1) {
    throw new WorkspaceEngineError(404, kind + "_dataset_row_not_found");
  }
  const { reviewStatus, input } = matching[0];
  if (!["custom-dataset-v1", "golden", "benchmark"].includes(snapshot.dataset.kind) ||
      !["synthetic", "golden"].includes(reviewStatus) || snapshot.rows.some(row => row.reviewStatus !== reviewStatus)) {
    throw new WorkspaceEngineError(422, kind + "_dataset_evidence_policy_rejected");
  }
  return input;
}

export interface EngineEvalSetRef {
  setId: string;
  versionId: string;
  fingerprint: string;
}

export interface EngineMetricPin {
  name: string;
  metric_id: string;
  implementation_id: string;
  version: number;
}

export interface EngineEvalSetDraft {
  schemaVersion: "workspace-engine-eval-set-draft-v1";
  setId: string;
  versionId: string;
  expectedVersionId: string | null;
  name: string;
  threshold: number;
  evaluators: Record<string, JsonValue>[];
}

export interface EngineEvalSetDefinition {
  draft: EngineEvalSetDraft;
  implementations: EngineMetricPin[];
  sourcePackageFingerprint?: string;
}

export const ENGINE_EVAL_SET_PACKAGE_SCHEMA = "workspace-engine-eval-set-package-v1";
export const ENGINE_EVAL_SET_IMPORT_SCHEMA = "workspace-engine-eval-set-import-v1";
export const ENGINE_EVAL_SET_PACKAGE_BYTES = ENGINE_PLAN_BYTES + 16_384;

interface EngineDraftIdentity {
  runId: string;
  datasetVersionId: string;
}

interface EngineRetrievalCapture {
  retrievedDocuments: string[];
  citedDocuments?: string[];
}

interface EngineDraftRows extends EngineDraftIdentity {
  outputs: { rowId: string; output: JsonValue; trace?: JsonValue[]; retrieval?: EngineRetrievalCapture }[];
}

interface EngineStopPolicy {
  batch_size?: number;
  warmup_rows?: number;
  math_early_stop?: boolean;
  zero_pass_stop?: boolean;
  max_failure_rate?: number | null;
  max_cost_usd?: number | null;
  max_tokens?: number | null;
}

interface EngineTraceUnit {
  kind: "trace_span";
  selector: Record<string, JsonValue>;
}

export type WorkspaceEnginePlanDraft = EngineDraftRows & ({
  schemaVersion: "workspace-engine-run-request-v1";
  evalSet: string;
  threshold: number;
  evaluators: Record<string, JsonValue>[];
} | {
  schemaVersion: "workspace-engine-run-request-v2";
  evalSetVersion: EngineEvalSetRef;
} | {
  schemaVersion: "workspace-engine-run-request-v3";
  evalSetVersion: EngineEvalSetRef;
  stopPolicy: EngineStopPolicy;
} | {
  schemaVersion: "workspace-engine-run-request-v4";
  evalSetVersion: EngineEvalSetRef;
  unit: EngineTraceUnit;
});

export type WorkspaceSystemSpanDraft = EngineDraftIdentity & {
  schemaVersion: "workspace-engine-run-request-v5";
  evalSetVersion: EngineEvalSetRef;
  unit: EngineTraceUnit;
  systemSource: {
    nodeId: string;
    runs: { runId: string; expectedArtifactFingerprint: string }[];
  };
};

export type WorkspaceArchiveSpanDraft = EngineDraftIdentity & {
  schemaVersion: "workspace-engine-run-request-v6";
  evalSetVersion: EngineEvalSetRef;
  unit: EngineTraceUnit;
  systemArchive: {
    nodeId: string;
    archives: { archiveId: string; expectedArtifactFingerprint: string }[];
  };
};

export type WorkspaceEngineDraft = WorkspaceEnginePlanDraft | WorkspaceSystemSpanDraft | WorkspaceArchiveSpanDraft;

export interface WorkspaceEnginePlan {
  schema: keyof typeof RECORD_SCHEMAS;
  dataset: string;
  dataset_kind: "golden" | "synthetic_seed";
  eval_set: string;
  threshold: number;
  evaluators: Record<string, JsonValue>[];
  rows: (Record<string, JsonValue> & { row_id: string })[];
  eval_set_version?: { set_id: string; version_id: string; fingerprint: string; implementations: EngineMetricPin[] };
  stop_policy?: EngineStopPolicy;
  unit?: EngineTraceUnit;
}

export function isEngineRunId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export function readWorkspaceReleaseSelections(value: unknown, caseIds: readonly string[], profile: "system" | "gym") {
  const invalid = () => new WorkspaceEngineError(422, profile + "_release_request_invalid");
  if (!Array.isArray(value) || value.length !== caseIds.length) throw invalid();
  const approved = new Set(caseIds);
  const runIds = new Set<string>();
  const selections = new Map<string, { caseId: string; baselineRunId: string; candidateRunId: string }>();
  for (const run of value) {
    if (!isObject(run) || Object.keys(run).length !== 3) throw invalid();
    const { caseId, baselineRunId, candidateRunId } = run;
    if (typeof caseId !== "string" || !approved.has(caseId) || selections.has(caseId)
      || !isEngineRunId(baselineRunId) || !isEngineRunId(candidateRunId) || baselineRunId === candidateRunId
      || runIds.has(baselineRunId) || runIds.has(candidateRunId)) throw invalid();
    runIds.add(baselineRunId);
    runIds.add(candidateRunId);
    selections.set(caseId, { caseId, baselineRunId, candidateRunId });
  }
  return caseIds.map(caseId => selections.get(caseId)!);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function fields(value: unknown, required: string[], optional: string[] = []) {
  if (!isObject(value) || required.some(key => !Object.hasOwn(value, key))
    || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new WorkspaceEngineError(422, "engine_request_fields_invalid");
  }
  return value;
}

function requireJson(value: unknown, depth = 0): asserts value is JsonValue {
  if (depth > 32) throw new WorkspaceEngineError(422, "engine_json_depth_exceeded");
  if (value === null || typeof value === "boolean" || typeof value === "string"
    || typeof value === "number" && Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    for (const item of value) requireJson(item, depth + 1);
    return;
  }
  if (isObject(value)) {
    for (const item of Object.values(value)) requireJson(item, depth + 1);
    return;
  }
  throw new WorkspaceEngineError(422, "engine_json_invalid");
}

function evaluatorSettings(name: unknown, threshold: unknown, evaluators: unknown) {
  if (typeof name !== "string" || !LABEL.test(name) || typeof threshold !== "number"
    || !Number.isFinite(threshold) || threshold < 0 || threshold > 100
    || !Array.isArray(evaluators) || !evaluators.length || evaluators.length > 32) {
    throw new WorkspaceEngineError(422, "engine_evaluator_settings_invalid");
  }
  const names = new Set<string>();
  for (const evaluator of evaluators) {
    if (!isObject(evaluator) || typeof evaluator.name !== "string" || !LABEL.test(evaluator.name)
      || names.has(evaluator.name) || typeof evaluator.metric_id !== "string" || !LABEL.test(evaluator.metric_id)) {
      throw new WorkspaceEngineError(422, "engine_evaluator_identity_invalid");
    }
    names.add(evaluator.name);
  }
  return { name, threshold, evaluators: evaluators as Record<string, JsonValue>[] };
}

export function prepareEngineEvalSetDraft(value: unknown): EngineEvalSetDraft {
  requireJson(value);
  if (Buffer.byteLength(stableStringify(value)) > ENGINE_PLAN_BYTES) throw new WorkspaceEngineError(413, "engine_eval_set_too_large");
  const draft = fields(value, ["schemaVersion", "setId", "versionId", "expectedVersionId", "name", "threshold", "evaluators"]);
  const { setId, versionId, expectedVersionId } = draft;
  if (draft.schemaVersion !== "workspace-engine-eval-set-draft-v1" || !isEngineRunId(setId)
    || !isEngineRunId(versionId) || expectedVersionId !== null && (!isEngineRunId(expectedVersionId) || expectedVersionId === versionId)) {
    throw new WorkspaceEngineError(422, "engine_eval_set_identity_invalid");
  }
  return { schemaVersion: "workspace-engine-eval-set-draft-v1", setId, versionId, expectedVersionId,
    ...evaluatorSettings(draft.name, draft.threshold, draft.evaluators) };
}

function implementationPins(value: unknown, evaluators: EngineEvalSetDraft["evaluators"]): EngineMetricPin[] {
  if (!Array.isArray(value) || value.length !== evaluators.length) throw new Error("invalid engine pins");
  return value.map((pin, index) => {
    const item = fields(pin, ["name", "metric_id", "implementation_id", "version"]);
    const { name, metric_id, implementation_id, version } = item;
    if (typeof name !== "string" || name !== evaluators[index].name || typeof metric_id !== "string"
      || metric_id !== evaluators[index].metric_id || typeof implementation_id !== "string"
      || !/^core:[a-zA-Z0-9_]+$/.test(implementation_id) || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
      throw new Error("invalid engine pin");
    }
    return { name, metric_id, implementation_id, version };
  });
}

export function prepareEngineEvalSetDefinition(raw: string, draft: EngineEvalSetDraft): EngineEvalSetDefinition {
  try {
    const result = fields(parseJsonWithUniqueKeys(raw), ["schema", "engine_version", "implementations"]);
    if (result.schema !== "open-evals-engine-evaluators-v1" || typeof result.engine_version !== "string" || !result.engine_version) {
      throw new Error("invalid engine reply");
    }
    return { draft, implementations: implementationPins(result.implementations, draft.evaluators) };
  } catch {
    throw new WorkspaceEngineError(502, "engine_evaluator_response_invalid");
  }
}

export function readEngineEvalSetDefinition(raw: string): EngineEvalSetDefinition {
  try {
    const value = fields(parseJsonWithUniqueKeys(raw), ["draft", "implementations"], ["sourcePackageFingerprint"]);
    const draft = prepareEngineEvalSetDraft(value.draft);
    const { sourcePackageFingerprint } = value;
    if (sourcePackageFingerprint !== undefined &&
      (typeof sourcePackageFingerprint !== "string" || !SHA256.test(sourcePackageFingerprint))) throw new Error();
    return { draft, implementations: implementationPins(value.implementations, draft.evaluators),
      ...(sourcePackageFingerprint === undefined ? {} : { sourcePackageFingerprint }) };
  } catch {
    throw new WorkspaceEngineError(409, "engine_eval_set_storage_conflict");
  }
}

export function sealEngineEvalSetPackage(source: EngineEvalSetRef, { draft, implementations }: {
  draft: Pick<EngineEvalSetDraft, "name" | "threshold" | "evaluators">;
  implementations: EngineMetricPin[];
}) {
  const { name, threshold, evaluators } = draft;
  const body = { schemaVersion: ENGINE_EVAL_SET_PACKAGE_SCHEMA, source, name, threshold, evaluators, implementations };
  return { ...body, fingerprint: stableHash(body, 64) };
}

export function readEngineEvalSetPackage(value: unknown) {
  try {
    requireJson(value);
    const { schemaVersion, source, name, threshold, evaluators, implementations, fingerprint } =
      fields(value, ["schemaVersion", "source", "name", "threshold", "evaluators", "implementations", "fingerprint"]);
    if (schemaVersion !== ENGINE_EVAL_SET_PACKAGE_SCHEMA ||
      Buffer.byteLength(stableStringify(value)) > ENGINE_EVAL_SET_PACKAGE_BYTES) throw new Error();
    const settings = evaluatorSettings(name, threshold, evaluators);
    const body = { schemaVersion, source: evalSetRef(source), ...settings,
      implementations: implementationPins(implementations, settings.evaluators) };
    if (fingerprint !== stableHash(body, 64)) throw new Error();
    return { ...body, fingerprint };
  } catch {
    throw new WorkspaceEngineError(422, "engine_eval_set_package_invalid");
  }
}

export function prepareEngineEvalSetImport(value: unknown) {
  const input = fields(value, ["schemaVersion", "destination", "package", "packageFingerprint"]);
  const { workspaceId, setId, versionId, expectedVersionId } =
    fields(input.destination, ["workspaceId", "setId", "versionId", "expectedVersionId"]);
  if (input.schemaVersion !== ENGINE_EVAL_SET_IMPORT_SCHEMA ||
    typeof workspaceId !== "string" || !workspaceId.trim() || Buffer.byteLength(workspaceId) > 512 || workspaceId.includes("\0")) {
    throw new WorkspaceEngineError(422, "engine_eval_set_import_invalid");
  }
  const transported = readEngineEvalSetPackage(input.package);
  if (input.packageFingerprint !== transported.fingerprint) {
    throw new WorkspaceEngineError(409, "engine_eval_set_package_pin_mismatch");
  }
  const { name, threshold, evaluators } = transported;
  const draft = prepareEngineEvalSetDraft({ schemaVersion: "workspace-engine-eval-set-draft-v1",
    setId, versionId, expectedVersionId, name, threshold, evaluators });
  return { workspaceId, draft, transported };
}

function evalSetRef(value: unknown): EngineEvalSetRef {
  const { setId, versionId, fingerprint } = fields(value, ["setId", "versionId", "fingerprint"]);
  if (!isEngineRunId(setId) || !isEngineRunId(versionId) || typeof fingerprint !== "string" || !SHA256.test(fingerprint)) {
    throw new WorkspaceEngineError(422, "engine_eval_set_reference_invalid");
  }
  return { setId, versionId, fingerprint };
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function stopPolicy(value: unknown): EngineStopPolicy {
  const counts = ["warmup_rows", "batch_size"] as const;
  const switches = ["math_early_stop", "zero_pass_stop"] as const;
  const budget = ["max_cost_usd", "max_failure_rate", "max_tokens"] as const;
  const policy = fields(value, [], [...counts, ...switches, ...budget]);
  for (const key of counts) {
    const limit = policy[key];
    if (limit !== undefined && (!count(limit) || limit < 1 || key === "batch_size" && limit > 1000)) {
      throw new WorkspaceEngineError(422, "engine_stop_policy_invalid");
    }
  }
  if (switches.some(key => policy[key] !== undefined && typeof policy[key] !== "boolean")) {
    throw new WorkspaceEngineError(422, "engine_stop_policy_invalid");
  }
  for (const key of budget) {
    const limit = policy[key];
    if (limit === undefined || limit === null) continue;
    const upper = key === "max_failure_rate" ? 100 : Number.MAX_SAFE_INTEGER;
    if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 0 || limit > upper
      || key === "max_tokens" && !count(limit)) {
      throw new WorkspaceEngineError(422, "engine_stop_policy_invalid");
    }
  }
  return policy as EngineStopPolicy;
}

function traceSpanUnit(value: unknown): EngineTraceUnit {
  const { kind, selector } = fields(value, ["kind", "selector"]);
  const bounds = ["start_event_id", "end_event_id"];
  const filters = ["include_agent_ids", "include_tool_names", "include_event_types", "phase_labels"];
  const span = fields(selector, [], [...bounds, ...filters, "trace_id", "include_causal_descendants"]);
  const text = (item: unknown) => typeof item === "string" && !!item.trim() && [...item].length <= 256;
  if (kind !== "trace_span"
    || [...bounds, "trace_id"].some(key => span[key] != null && !text(span[key]))
    || filters.some(key => Object.hasOwn(span, key) && (
      !Array.isArray(span[key]) || !span[key].every(text) || new Set(span[key]).size !== span[key].length
    ))
    || Object.hasOwn(span, "include_causal_descendants") && typeof span.include_causal_descendants !== "boolean"
    || !bounds.some(key => span[key] != null) && !filters.some(key => Array.isArray(span[key]) && span[key].length)) {
    throw new WorkspaceEngineError(422, "engine_trace_span_unit_invalid");
  }
  return { kind, selector: span as Record<string, JsonValue> };
}

function spanEvidenceSelection(value: unknown, collection: "runs" | "archives", key: "runId" | "archiveId") {
  const { nodeId, [collection]: sources } = fields(value, ["nodeId", collection]);
  const invalid = () => new WorkspaceEngineError(422, "engine_system_span_source_invalid");
  if (typeof nodeId !== "string" || !LABEL.test(nodeId) || !Array.isArray(sources)
      || !sources.length || sources.length > 100) throw invalid();
  const seen = new Set<string>();
  const pins = sources.map(value => {
    const { [key]: id, expectedArtifactFingerprint } = fields(value, [key, "expectedArtifactFingerprint"]);
    if (!isEngineRunId(id) || seen.has(id) || !exactPin(expectedArtifactFingerprint)) throw invalid();
    seen.add(id);
    return { id, expectedArtifactFingerprint };
  }).sort((a, b) => a.id < b.id ? -1 : 1);
  return { nodeId, pins };
}

function retrievalCapture(value: unknown): EngineRetrievalCapture {
  const { retrievedDocuments, citedDocuments } = fields(value, ["retrievedDocuments"], ["citedDocuments"]);
  const documentIds = (ids: unknown): string[] => {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !id.trim())) {
      throw new WorkspaceEngineError(422, "engine_retrieval_capture_invalid");
    }
    return ids;
  };
  return { retrievedDocuments: documentIds(retrievedDocuments),
    ...(citedDocuments === undefined ? {} : { citedDocuments: documentIds(citedDocuments) }) };
}

/** Restore an execution's capture when transferring its sealed artifact. */
export function readWorkspaceEngineRetrievalCapture(metadata: unknown): EngineRetrievalCapture | undefined {
  if (!isObject(metadata) || metadata.workspace_retrieval_captured !== true) return undefined;
  return retrievalCapture({ retrievedDocuments: metadata.retrieved_documents,
    ...(Object.hasOwn(metadata, "cited_documents") ? { citedDocuments: metadata.cited_documents } : {}) });
}

export function prepareWorkspaceEngineDraft(value: unknown): WorkspaceEngineDraft {
  requireJson(value);
  const version = isObject(value) ? value.schemaVersion : undefined;
  const batched = version === "workspace-engine-run-request-v3";
  const span = version === "workspace-engine-run-request-v4";
  const systemSpan = version === "workspace-engine-run-request-v5";
  const archiveSpan = version === "workspace-engine-run-request-v6";
  const pinned = batched || span || systemSpan || archiveSpan || version === "workspace-engine-run-request-v2";
  const common = ["schemaVersion", "runId", "datasetVersionId", archiveSpan ? "systemArchive" : systemSpan ? "systemSource" : "outputs"];
  const specific = pinned ? ["evalSetVersion"] : ["evalSet", "threshold", "evaluators"];
  if (batched) specific.push("stopPolicy");
  if (span || systemSpan || archiveSpan) specific.push("unit");
  const draft = fields(value, [...common, ...specific]);
  const { runId, datasetVersionId } = draft;
  if (!pinned && draft.schemaVersion !== "workspace-engine-run-request-v1" || !isEngineRunId(runId)
    || typeof datasetVersionId !== "string" || !datasetVersionId.trim() || Buffer.byteLength(datasetVersionId) > 512
    || datasetVersionId.includes("\0")) {
    throw new WorkspaceEngineError(422, "engine_request_invalid");
  }
  if (systemSpan) {
    const { nodeId, pins } = spanEvidenceSelection(draft.systemSource, "runs", "runId");
    return { schemaVersion: "workspace-engine-run-request-v5", runId, datasetVersionId,
      evalSetVersion: evalSetRef(draft.evalSetVersion), unit: traceSpanUnit(draft.unit),
      systemSource: { nodeId, runs: pins.map(({ id, ...pin }) => ({ runId: id, ...pin })) } };
  }
  if (archiveSpan) {
    const { nodeId, pins } = spanEvidenceSelection(draft.systemArchive, "archives", "archiveId");
    return { schemaVersion: "workspace-engine-run-request-v6", runId, datasetVersionId,
      evalSetVersion: evalSetRef(draft.evalSetVersion), unit: traceSpanUnit(draft.unit),
      systemArchive: { nodeId, archives: pins.map(({ id, ...pin }) => ({ archiveId: id, ...pin })) } };
  }
  if (!Array.isArray(draft.outputs) || !draft.outputs.length || draft.outputs.length > 100) {
    throw new WorkspaceEngineError(422, "engine_request_invalid");
  }
  const seen = new Set<string>();
  const outputs = draft.outputs.map(raw => {
    const { rowId, output, trace, retrieval } = fields(raw, ["rowId", "output"], ["trace", "retrieval"]);
    if (typeof rowId !== "string" || !rowId.trim() || Buffer.byteLength(rowId) > 512 || seen.has(rowId)
      || trace !== undefined && !Array.isArray(trace)) {
      throw new WorkspaceEngineError(422, "engine_output_identity_invalid");
    }
    seen.add(rowId);
    return { rowId, output: output as JsonValue, ...(trace === undefined ? {} : { trace: trace as JsonValue[] }),
      ...(retrieval === undefined ? {} : { retrieval: retrievalCapture(retrieval) }) };
  }).sort((a, b) => Buffer.compare(Buffer.from(a.rowId), Buffer.from(b.rowId)));
  if (batched) return { schemaVersion: "workspace-engine-run-request-v3", runId, datasetVersionId, outputs,
    evalSetVersion: evalSetRef(draft.evalSetVersion), stopPolicy: stopPolicy(draft.stopPolicy) };
  if (span) return { schemaVersion: "workspace-engine-run-request-v4", runId, datasetVersionId, outputs,
    evalSetVersion: evalSetRef(draft.evalSetVersion), unit: traceSpanUnit(draft.unit) };
  if (pinned) return { schemaVersion: "workspace-engine-run-request-v2", runId, datasetVersionId, outputs,
    evalSetVersion: evalSetRef(draft.evalSetVersion) };
  const settings = evaluatorSettings(draft.evalSet, draft.threshold, draft.evaluators);
  if (outputs.length * settings.evaluators.length > 512) throw new WorkspaceEngineError(422, "engine_matrix_size_invalid");
  return { schemaVersion: "workspace-engine-run-request-v1", runId, datasetVersionId, outputs,
    evalSet: settings.name, threshold: settings.threshold, evaluators: settings.evaluators };
}

export function prepareWorkspaceEngineStep(value: unknown) {
  const { run, expectedCheckpointFingerprint, maxBatches } = fields(value, ["run", "expectedCheckpointFingerprint", "maxBatches"]);
  const draft = prepareWorkspaceEngineDraft(run);
  if (draft.schemaVersion !== "workspace-engine-run-request-v3"
    || expectedCheckpointFingerprint !== null
      && (typeof expectedCheckpointFingerprint !== "string" || !SHA256.test(expectedCheckpointFingerprint))
    || typeof maxBatches !== "number" || !Number.isInteger(maxBatches) || maxBatches < 1 || maxBatches > 128) {
    throw new WorkspaceEngineError(422, "engine_batch_request_invalid");
  }
  return { draft, expectedCheckpointFingerprint, maxBatches };
}

export function prepareWorkspaceEngineCancellation(value: unknown) {
  const { run, expectedCheckpointFingerprint } = fields(value, ["run", "expectedCheckpointFingerprint"]);
  const draft = prepareWorkspaceEngineDraft(run);
  if (draft.schemaVersion !== "workspace-engine-run-request-v3"
    || typeof expectedCheckpointFingerprint !== "string" || !SHA256.test(expectedCheckpointFingerprint)) {
    throw new WorkspaceEngineError(422, "engine_batch_cancellation_invalid");
  }
  return { draft, expectedCheckpointFingerprint };
}

export function buildWorkspaceEnginePlan(draft: WorkspaceEnginePlanDraft, dataset: SavedEngineDataset,
  definition?: EngineEvalSetDefinition): WorkspaceEnginePlan {
  const pinned = draft.schemaVersion !== "workspace-engine-run-request-v1" ? draft.evalSetVersion : undefined;
  const batched = draft.schemaVersion === "workspace-engine-run-request-v3";
  const span = draft.schemaVersion === "workspace-engine-run-request-v4";
  if (pinned && (!definition || definition.draft.setId !== pinned.setId || definition.draft.versionId !== pinned.versionId)) {
    throw new WorkspaceEngineError(409, "engine_eval_set_version_changed");
  }
  const settings = draft.schemaVersion !== "workspace-engine-run-request-v1"
    ? { evalSet: definition!.draft.name, threshold: definition!.draft.threshold, evaluators: definition!.draft.evaluators }
    : draft;
  const { rows } = dataset;
  if (rows.length * settings.evaluators.length > 512) throw new WorkspaceEngineError(422, "engine_matrix_size_invalid");
  const outputs = new Map(draft.outputs.map(output => [output.rowId, output]));
  if (dataset.version.id !== draft.datasetVersionId || rows.length !== outputs.size
    || new Set(rows.map(row => row.id)).size !== rows.length
    || rows.some(row => !outputs.has(row.id) || !LABEL.test(row.id))) {
    throw new WorkspaceEngineError(422, "engine_dataset_output_coverage_invalid");
  }
  const allGolden = rows.every(row => row.reviewStatus === "golden");
  if (!["custom-dataset-v1", "golden", "benchmark"].includes(dataset.dataset.kind)
    || !allGolden && !rows.every(row => row.reviewStatus === "synthetic")) {
    throw new WorkspaceEngineError(422, "engine_dataset_evidence_policy_rejected");
  }
  const trajectoryEvaluators = settings.evaluators.filter(evaluator =>
    typeof evaluator.metric_id === "string" && evaluator.metric_id.startsWith("trajectory_"));
  const retrievalEvaluators = settings.evaluators.filter(evaluator =>
    typeof evaluator.metric_id === "string" && evaluator.metric_id.startsWith("retrieval_"));
  const overridesTrace = ({ params }: Record<string, JsonValue>) => isObject(params)
    && Object.hasOwn(params, "trace") && params.trace !== "$trace";
  if (span && trajectoryEvaluators.length !== settings.evaluators.length) {
    throw new WorkspaceEngineError(422, "engine_trace_span_requires_trace_metrics");
  }
  if (span && trajectoryEvaluators.some(overridesTrace)) {
    throw new WorkspaceEngineError(422, "engine_observed_trace_override_forbidden");
  }
  function listField(value: JsonValue, code: string): JsonValue[] {
    if (!Array.isArray(value)) throw new WorkspaceEngineError(422, code);
    return value;
  }
  return {
    schema: span ? SPAN_ENGINE_PLAN_SCHEMA : batched ? BATCHED_ENGINE_PLAN_SCHEMA
      : pinned ? PINNED_ENGINE_PLAN_SCHEMA : ENGINE_PLAN_SCHEMA,
    dataset: `dataset_${stableHash(dataset.version.id, 64)}`,
    ...(batched ? { stop_policy: draft.stopPolicy } : {}),
    ...(span ? { unit: draft.unit } : {}),
    ...(pinned ? { eval_set_version: { set_id: pinned.setId, version_id: pinned.versionId,
      fingerprint: pinned.fingerprint, implementations: definition!.implementations } } : {}),
    dataset_kind: allGolden ? "golden" : "synthetic_seed", eval_set: settings.evalSet,
    threshold: settings.threshold, evaluators: settings.evaluators, rows: rows.map(row => {
      const supplied = outputs.get(row.id)!;
      const metadata = { ...row.metadata };
      delete metadata.row_id;
      delete metadata.workspace_retrieval_captured;
      const scopedNames = metadata.evaluator_names;
      const selected = (evaluator: Record<string, JsonValue>) =>
        !Array.isArray(scopedNames) || !scopedNames.length || scopedNames.includes(evaluator.name);
      const selectedTrajectory = allGolden ? trajectoryEvaluators.filter(selected) : [];
      if ((span || selectedTrajectory.length) && supplied.trace === undefined) {
        throw new WorkspaceEngineError(422, "engine_observed_trace_required");
      }
      if (span && (!supplied.trace?.length || supplied.trace.length > 512)) {
        throw new WorkspaceEngineError(422, "engine_span_trace_size_invalid");
      }
      if (!span && selectedTrajectory.some(overridesTrace)) {
        throw new WorkspaceEngineError(422, "engine_observed_trace_override_forbidden");
      }
      const selectedRetrieval = retrievalEvaluators.filter(selected);
      if (supplied.retrieval || allGolden && selectedRetrieval.length) {
        if (selectedRetrieval.some(overridesRetrieval)) {
          throw new WorkspaceEngineError(422, "engine_observed_retrieval_override_forbidden");
        }
        for (const field of ["retrieved_documents", "retrieved", "cited_documents", "cited"]) delete metadata[field];
        if (supplied.retrieval) {
          metadata.workspace_retrieval_captured = true;
          metadata.retrieved_documents = supplied.retrieval.retrievedDocuments;
          if (supplied.retrieval.citedDocuments !== undefined) metadata.cited_documents = supplied.retrieval.citedDocuments;
        }
      }
      const trace = supplied.trace ?? (!allGolden && row.traceFixture.present
        ? listField(row.traceFixture.value, "engine_dataset_trace_invalid") : undefined);
      return { row_id: row.id, input: row.input, output: supplied.output, metadata,
        ...(row.expectedOutput.present ? { expected: row.expectedOutput.value } : {}),
        ...(row.context.present ? { context: row.context.value } : {}),
        ...(row.history.present ? { history: listField(row.history.value, "engine_dataset_history_invalid") } : {}),
        ...(trace === undefined ? {} : { trace }) };
    })
  };
}

function overridesRetrieval({ params, metric_id }: Record<string, JsonValue>): boolean {
  if (!isObject(params)) return false;
  const replaces = (key: string, field: string) => {
    if (!Object.hasOwn(params, key)) return false;
    const binding = params[key];
    return typeof binding !== "string" || (binding !== `$metadata.${field}`
      && binding !== "$output" && !binding.startsWith("$output."));
  };
  return replaces("retrieved", "retrieved_documents")
    || metric_id === "retrieval_citation_coverage" && replaces("cited", "cited_documents");
}

function validateBatchedRows(record: Record<string, unknown>, ordered: string[], invalid: () => WorkspaceEngineError): Set<string> {
  const { executed_row_ids: executed, unexecuted_row_ids: unexecuted, batch_progress: progress } = record;
  if (!Array.isArray(executed) || !Array.isArray(unexecuted) || executed.length + unexecuted.length !== ordered.length
    || executed.some((id, index) => id !== ordered[index])
    || unexecuted.some((id, index) => id !== ordered[executed.length + index]) || !isObject(progress)) throw invalid();
  const { observed_rows: observed, total_rows: total, passed_rows: passed, failed_rows: failed, batch_count: batches, stop_reason: stop } = progress;
  if (observed !== executed.length || total !== ordered.length || !count(passed) || !count(failed) || passed + failed !== observed
    || !count(batches) || batches > executed.length || (executed.length === 0) !== (batches === 0)
    || stop !== null && (!isObject(stop) || typeof stop.type !== "string" || !stop.type)
    || unexecuted.length > 0 && stop === null || stop !== null && record.decision !== "hard_fail") throw invalid();
  const observedIds = new Set(ordered.slice(0, executed.length));
  const rowGates = isObject(record.gates) ? record.gates.rows : undefined;
  if (!isObject(rowGates)) throw invalid();
  const isObserved = (id: unknown) => typeof id === "string" && observedIds.has(id);
  for (const list of [record.unusable_metrics, rowGates.rows, rowGates.inconclusive_rows]) {
    if (!Array.isArray(list) || list.some(entry => !isObject(entry) || !isObserved(entry.row_id))) throw invalid();
  }
  if (!Array.isArray(record.uncovered_rows) || record.uncovered_rows.some(id => !isObserved(id))) throw invalid();
  return observedIds;
}

function validateSpanRows(entries: unknown, rows: WorkspaceEnginePlan["rows"], invalid: () => WorkspaceEngineError) {
  if (!Array.isArray(entries) || entries.length !== rows.length) throw invalid();
  for (const [index, entry] of entries.entries()) {
    const row = rows[index];
    if (!isObject(entry) || Object.keys(entry).length !== 3 || entry.row_id !== row.row_id
      || !exactPin(entry.source_trace_fingerprint) || !Array.isArray(entry.tool_event_ids)
      || !Array.isArray(row.trace)) throw invalid();
    const order = new Map<string, number>();
    for (const [position, event] of row.trace.entries()) {
      if (isObject(event) && event.type === "tool_call" && typeof event.id === "string") {
        order.set(event.id, position);
      }
    }
    let last = -1;
    for (const eventId of entry.tool_event_ids) {
      const position = typeof eventId === "string" ? order.get(eventId) : undefined;
      if (position === undefined || position <= last) throw invalid();
      last = position;
    }
  }
}

export function validateWorkspaceEngineArtifact(raw: string, plan: WorkspaceEnginePlan): void {
  const invalid = () => new WorkspaceEngineError(502, "engine_response_invalid");
  if (Buffer.byteLength(raw) > ENGINE_RECORD_BYTES) throw invalid();
  let record: unknown;
  try {
    record = parseJsonWithUniqueKeys(raw);
    requireJson(record);
  } catch {
    throw invalid();
  }
  const batched = plan.schema === BATCHED_ENGINE_PLAN_SCHEMA;
  const recordSchema = RECORD_SCHEMAS[plan.schema];
  if (!isObject(record) || record.schema !== recordSchema
    || typeof record.engine_version !== "string" || !record.engine_version
    || typeof record.plan_fingerprint !== "string" || !SHA256.test(record.plan_fingerprint)
    || typeof record.fingerprint !== "string" || !SHA256.test(record.fingerprint)
    || typeof record.decision !== "string" || !["pass", "soft_fail", "hard_fail"].includes(record.decision)
    || !Array.isArray(record.sample_manifest) || record.sample_manifest.length !== plan.rows.length
    || !Array.isArray(record.results) || record.results.length > plan.rows.length * plan.evaluators.length
    || !isObject(record.gates)
    || stableStringify(record.plan) !== stableStringify(plan)) throw invalid();
  for (const [index, entry] of record.sample_manifest.entries()) {
    if (!isObject(entry) || entry.row_id !== plan.rows[index].row_id
      || typeof entry.fingerprint !== "string" || !SHA256.test(entry.fingerprint)) throw invalid();
  }
  if (plan.schema === SPAN_ENGINE_PLAN_SCHEMA) validateSpanRows(record.trace_spans, plan.rows, invalid);
  const order = plan.rows.map(row => row.row_id);
  const rows = batched ? validateBatchedRows(record, order, invalid) : new Set(order);
  const metrics = new Map(plan.evaluators.map(item => [item.name, item.metric_id]));
  const implementations = new Map(plan.eval_set_version?.implementations.map(pin => [pin.name, pin]));
  const seen = new Set<string>();
  for (const result of record.results) {
    if (!isObject(result) || typeof result.row_id !== "string" || !rows.has(result.row_id)
      || typeof result.evaluator_name !== "string" || !metrics.has(result.evaluator_name)
      || metrics.get(result.evaluator_name) !== result.metric_id) throw invalid();
    const pin = implementations.get(result.evaluator_name);
    if (pin && (result.metric_implementation_id !== pin.implementation_id
      || result.metric_implementation_version !== pin.version)) throw invalid();
    const identity = JSON.stringify([result.row_id, result.evaluator_name]);
    if (seen.has(identity)) throw invalid();
    seen.add(identity);
  }
}

interface WorkspaceReleaseArm {
  kind: "engine";
  run_id: string;
  behavior_checksum: string;
  result_fingerprint: string;
}

interface WorkspaceReleasePlanFields {
  target: string;
  instrument_commit: string;
  instrument_checksum: string;
  absolute_threshold: number;
  maximum_regression: number;
  baseline: WorkspaceReleaseArm;
  candidate: WorkspaceReleaseArm;
  paired_statistics?: WorkspaceReleaseStatistics;
}

interface WorkspaceReleaseStatistics {
  expected_pairs: number;
  minimum_pairs: number;
  confidence: number;
  minimum_candidate_pass_rate_lower_bound: number;
  minimum_mean_delta_lower_bound: number;
}

interface WorkspaceReleaseSlices {
  catalog_fingerprint: string;
  slices: { id: string; row_ids: string[]; gates: Record<string, number> }[];
}

export type WorkspaceReleasePlan = WorkspaceReleasePlanFields & (
  | { schema: "open-evals-release-source-plan-v1" }
  | { schema: "open-evals-release-source-plan-v2"; calibration_plan_fingerprint: string }
  | { schema: "open-evals-release-source-plan-v3"; slices: WorkspaceReleaseSlices; calibration_plan_fingerprint?: string }
);

export interface WorkspaceReleaseCalibration {
  plan: { target: string } & (
    | { schema: "open-evals-paired-calibration-suite-plan-v1"; protocols: Record<string, unknown> }
    | { schema: "open-evals-calibration-suite-plan-v2"; checks: Record<string, unknown> }
  );
  plan_fingerprint: string;
  results: Record<string, unknown>;
}

function exactPin(value: unknown): value is string {
  return typeof value === "string" && SHA256.test(value);
}

function releaseScore(value: unknown): value is number {
  return boundedNumber(value, 0, 100);
}

function boundedNumber(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === "number" && value >= minimum && value <= maximum;
}

function prepareReleaseArm(value: unknown): WorkspaceReleaseArm {
  const { kind, run_id, behavior_checksum, result_fingerprint } =
    fields(value, ["kind", "run_id", "behavior_checksum", "result_fingerprint"]);
  if (kind !== "engine" || !isEngineRunId(run_id) || !exactPin(behavior_checksum) || !exactPin(result_fingerprint)) {
    throw new WorkspaceEngineError(422, "engine_release_run_invalid");
  }
  return { kind, run_id, behavior_checksum, result_fingerprint };
}

function prepareReleaseStatistics(value: unknown): WorkspaceReleaseStatistics {
  const { expected_pairs, minimum_pairs, confidence, minimum_candidate_pass_rate_lower_bound,
    minimum_mean_delta_lower_bound } = fields(value, ["expected_pairs", "minimum_pairs", "confidence",
    "minimum_candidate_pass_rate_lower_bound", "minimum_mean_delta_lower_bound"]);
  if (!boundedNumber(expected_pairs, 1, 4096) || !Number.isInteger(expected_pairs)
    || !boundedNumber(minimum_pairs, 2, 4096) || !Number.isInteger(minimum_pairs)
    || !boundedNumber(confidence, 0.5, 0.999)
    || !releaseScore(minimum_candidate_pass_rate_lower_bound)
    || !boundedNumber(minimum_mean_delta_lower_bound, -100, 100)) {
    throw new WorkspaceEngineError(422, "engine_release_statistics_invalid");
  }
  return { expected_pairs, minimum_pairs, confidence, minimum_candidate_pass_rate_lower_bound, minimum_mean_delta_lower_bound };
}

function prepareReleaseSlices(value: unknown): WorkspaceReleaseSlices {
  const { catalog_fingerprint, slices } = fields(value, ["catalog_fingerprint", "slices"]);
  const invalid = () => new WorkspaceEngineError(422, "engine_release_slices_invalid");
  if (!exactPin(catalog_fingerprint) || !Array.isArray(slices) || !slices.length || slices.length > 32) throw invalid();
  const seen = new Set<string>();
  const definitions = slices.map(value => {
    const { id, row_ids, gates } = fields(value, ["id", "row_ids", "gates"]);
    if (typeof id !== "string" || !LABEL.test(id) || seen.has(id)
      || !Array.isArray(row_ids) || row_ids.length > 4096 || !isObject(gates) || !Object.keys(gates).length) throw invalid();
    const rows = row_ids.map((row, index) => {
      if (typeof row !== "string" || !LABEL.test(row) || index > 0 && row <= row_ids[index - 1]) throw invalid();
      return row;
    });
    const checkedGates = Object.entries(gates).map(([key, limit]) => {
      if (typeof limit !== "number" || !Number.isFinite(limit)) throw invalid();
      if (key === "minimum_rows" || key === "critical_failures_max") {
        if (!Number.isInteger(limit) || limit < (key === "minimum_rows" ? 1 : 0) || limit > 4096) throw invalid();
      } else if (!["pass_rate_min", "mean_score_min", "p10_score_min"].includes(key) || limit < 0 || limit > 1) {
        throw invalid();
      }
      return [key, limit] as const;
    });
    seen.add(id);
    return { id, row_ids: rows, gates: Object.fromEntries(checkedGates) };
  });
  return { catalog_fingerprint, slices: definitions };
}

export function prepareWorkspaceReleasePlan(value: unknown): WorkspaceReleasePlan {
  const plan = fields(value, ["schema", "target", "instrument_commit", "instrument_checksum",
    "absolute_threshold", "maximum_regression", "baseline", "candidate"],
  ["calibration_plan_fingerprint", "slices", "paired_statistics"]);
  const { schema, target, instrument_commit, instrument_checksum, absolute_threshold, maximum_regression } = plan;
  if ((schema !== "open-evals-release-source-plan-v1" && schema !== "open-evals-release-source-plan-v2"
    && schema !== "open-evals-release-source-plan-v3")
    || typeof target !== "string" || !LABEL.test(target)
    || typeof instrument_commit !== "string" || !LABEL.test(instrument_commit) || !exactPin(instrument_checksum)
    || !releaseScore(absolute_threshold) || !releaseScore(maximum_regression)) {
    throw new WorkspaceEngineError(422, "engine_release_plan_invalid");
  }
  const baseline = prepareReleaseArm(plan.baseline);
  const candidate = prepareReleaseArm(plan.candidate);
  if (baseline.run_id === candidate.run_id || baseline.behavior_checksum === candidate.behavior_checksum) {
    throw new WorkspaceEngineError(422, "engine_release_requires_distinct_runs_and_behavior");
  }
  const parameters = { target, instrument_commit, instrument_checksum, absolute_threshold, maximum_regression, baseline, candidate,
    ...(Object.hasOwn(plan, "paired_statistics") ? { paired_statistics: prepareReleaseStatistics(plan.paired_statistics) } : {}) };
  const hasCalibration = Object.hasOwn(plan, "calibration_plan_fingerprint");
  if (schema === "open-evals-release-source-plan-v3") {
    if (hasCalibration && !exactPin(plan.calibration_plan_fingerprint)) {
      throw new WorkspaceEngineError(422, "engine_release_plan_invalid");
    }
    const calibration = exactPin(plan.calibration_plan_fingerprint)
      ? { calibration_plan_fingerprint: plan.calibration_plan_fingerprint } : {};
    return { ...parameters, schema, slices: prepareReleaseSlices(plan.slices), ...calibration };
  }
  if (Object.hasOwn(plan, "slices")) throw new WorkspaceEngineError(422, "engine_release_plan_invalid");
  if (schema === "open-evals-release-source-plan-v1" && !hasCalibration) {
    return { ...parameters, schema };
  }
  if (schema === "open-evals-release-source-plan-v2" && exactPin(plan.calibration_plan_fingerprint)) {
    return { ...parameters, schema, calibration_plan_fingerprint: plan.calibration_plan_fingerprint };
  }
  throw new WorkspaceEngineError(422, "engine_release_plan_invalid");
}

export function prepareWorkspaceReleaseRequest(value: unknown): {
  plan: WorkspaceReleasePlan;
  calibration?: WorkspaceReleaseCalibration | null;
} {
  const envelope = isObject(value) && Object.hasOwn(value, "plan") ? fields(value, ["plan", "calibration"]) : null;
  const plan = prepareWorkspaceReleasePlan(envelope ? envelope.plan : value);
  const calibrationPin = "calibration_plan_fingerprint" in plan ? plan.calibration_plan_fingerprint : undefined;
  if (!envelope && !calibrationPin) return { plan };
  if (!envelope || !calibrationPin) {
    throw new WorkspaceEngineError(422, "engine_release_plan_invalid");
  }
  if (envelope.calibration === null) return { plan, calibration: null };
  requireJson(envelope.calibration);
  const { plan: suite, plan_fingerprint, results } = fields(envelope.calibration, ["plan", "plan_fingerprint", "results"]);
  const invalid = () => new WorkspaceEngineError(422, "engine_release_calibration_invalid");
  if (!isObject(suite) || suite.target !== plan.target || !isObject(results)
    || plan_fingerprint !== calibrationPin) throw invalid();
  const { schema } = suite;
  const target = plan.target;
  const receipt = { plan_fingerprint: calibrationPin, results };
  if (schema === "open-evals-paired-calibration-suite-plan-v1") {
    const { protocols } = fields(suite, ["schema", "target", "protocols"]);
    if (!isObject(protocols) || !Object.keys(protocols).length) throw invalid();
    return { plan, calibration: { plan: { schema, target, protocols }, ...receipt } };
  }
  if (schema === "open-evals-calibration-suite-plan-v2") {
    const { checks } = fields(suite, ["schema", "target", "checks"]);
    if (!isObject(checks) || !Object.keys(checks).length) throw invalid();
    return { plan, calibration: { plan: { schema, target, checks }, ...receipt } };
  }
  throw invalid();
}

const matrixReviewTransitions = [
  "stable_pass", "regression", "improvement", "persistent_failure",
  "baseline_only", "candidate_only", "inconclusive",
];
const nonnegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

type MatrixReviewFilter = "regressions" | "critical_regressions";
type MatrixReviewPage = { offset: number; limit: number; filter?: MatrixReviewFilter };

export function prepareWorkspaceReleaseMatrixRequest(value: unknown) {
  const calibrated = isObject(value) && Object.hasOwn(value, "calibration");
  const draft = fields(value, ["plan", "page", ...(calibrated ? ["calibration"] : [])]);
  const rawPage = fields(draft.page, ["offset", "limit"], ["filter"]);
  const { offset, limit, filter } = rawPage;
  if (!nonnegativeInteger(offset) || !nonnegativeInteger(limit) || limit < 1 || limit > 200) {
    throw new WorkspaceEngineError(422, "invalid_release_matrix_page");
  }
  const page: MatrixReviewPage = { offset, limit };
  if (Object.hasOwn(rawPage, "filter")) {
    if (filter !== "regressions" && filter !== "critical_regressions") {
      throw new WorkspaceEngineError(422, "invalid_release_matrix_filter");
    }
    page.filter = filter;
  }
  return {
    ...prepareWorkspaceReleaseRequest(calibrated ? { plan: draft.plan, calibration: draft.calibration } : draft.plan),
    page,
  };
}

function reviewFields(value: unknown, names: string[]): value is Record<string, unknown> {
  return isObject(value) && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

function isReviewVerdict(value: unknown) {
  if (value === null) return true;
  if (reviewFields(value, ["score", "passed"])) {
    return typeof value.passed === "boolean" &&
      (value.score === null || typeof value.score === "number" && Number.isFinite(value.score));
  }
  return reviewFields(value, ["score", "passed", "outcome"]) &&
    value.score === null && value.passed === null &&
    typeof value.outcome === "string" && /^[a-z_]{1,64}$/.test(value.outcome);
}

export function readWorkspaceReleaseMatrixReview(raw: string, { offset, limit, filter }: MatrixReviewPage) {
  try {
    const value = parseJsonWithUniqueKeys(raw);
    const schema = filter === undefined ? "open-evals-release-matrix-review-v1" : "open-evals-release-matrix-review-v2";
    if (reviewFields(value, [
      "schema", "comparison_fingerprint", "plan_fingerprint", "decision", "counts",
      "total_cells", "offset", "limit", "next_offset", "cells", "fingerprint",
      ...(filter === undefined ? [] : ["filter", "matched_cells"]),
    ]) && value.schema === schema &&
      exactPin(value.comparison_fingerprint) && exactPin(value.plan_fingerprint) && exactPin(value.fingerprint) &&
      (value.decision === "pass" || value.decision === "fail") &&
      reviewFields(value.counts, [...matrixReviewTransitions, "critical_regressions"]) &&
      Object.values(value.counts).every(nonnegativeInteger) && nonnegativeInteger(value.total_cells) &&
      value.offset === offset && value.limit === limit && Array.isArray(value.cells) &&
      value.cells.every(cell => reviewFields(cell, ["row_id", "evaluator", "critical", "transition", "baseline", "candidate"]) &&
        typeof cell.row_id === "string" && typeof cell.evaluator === "string" && typeof cell.critical === "boolean" &&
        typeof cell.transition === "string" && matrixReviewTransitions.includes(cell.transition) &&
        (filter === undefined || cell.transition === "regression" && (filter === "regressions" || cell.critical)) &&
        isReviewVerdict(cell.baseline) && isReviewVerdict(cell.candidate))) {
      const matched = filter === undefined ? value.total_cells : value.matched_cells;
      const expectedMatches = filter === undefined ? value.total_cells
        : value.counts[filter === "regressions" ? "regression" : "critical_regressions"];
      if (!nonnegativeInteger(matched) || matched !== expectedMatches || matched > value.total_cells
        || value.filter !== filter || offset > matched || value.cells.length !== Math.min(limit, matched - offset)
        || value.next_offset !== (offset + value.cells.length < matched ? offset + value.cells.length : null)) {
        throw new Error("invalid matrix page");
      }
      return { fingerprint: value.fingerprint, comparisonFingerprint: value.comparison_fingerprint,
        planFingerprint: value.plan_fingerprint, decision: value.decision, nextOffset: value.next_offset,
        ...(filter === undefined ? {} : { filter, matchedCells: matched }) };
    }
  } catch {
    // A malformed worker reply cannot be exposed as a review.
  }
  throw new WorkspaceEngineError(502, "engine_matrix_review_response_invalid");
}

function readStoredEngineArtifact(raw: string, invalidCode: string): Record<string, unknown> {
  let record: unknown;
  try {
    if (Buffer.byteLength(raw) > ENGINE_RECORD_BYTES) throw new Error("oversize stored artifact");
    record = parseJsonWithUniqueKeys(raw);
  } catch {
    throw new WorkspaceEngineError(409, invalidCode);
  }
  if (!isObject(record) || !Object.values(RECORD_SCHEMAS).some(schema => record.schema === schema)
    || !exactPin(record.fingerprint)) {
    throw new WorkspaceEngineError(409, invalidCode);
  }
  return record;
}

export function readWorkspaceReleaseRun(raw: string, expectedFingerprint: string): Record<string, unknown> {
  const record = readStoredEngineArtifact(raw, "engine_release_saved_artifact_invalid");
  if (record.fingerprint !== expectedFingerprint) {
    throw new WorkspaceEngineError(409, "engine_release_source_pin_mismatch");
  }
  return record;
}

export function readWorkspaceEngineVerificationRequest(value: unknown) {
  if (!isObject(value) || Object.keys(value).length !== 1 || !exactPin(value.expectedArtifactFingerprint)) {
    throw new WorkspaceEngineError(422, "engine_verification_fingerprint_required");
  }
  return value.expectedArtifactFingerprint;
}

export function pinWorkspaceEngineVerification(raw: string, expectedArtifactFingerprint: string) {
  const { fingerprint, decision } = readStoredEngineArtifact(raw, "engine_saved_artifact_invalid");
  if (fingerprint !== expectedArtifactFingerprint) {
    throw new WorkspaceEngineError(409, "engine_artifact_fingerprint_mismatch");
  }
  if (decision !== "pass" && decision !== "soft_fail" && decision !== "hard_fail") {
    throw new WorkspaceEngineError(409, "engine_saved_artifact_invalid");
  }
  return { verified: true as const, fingerprint, decision };
}

function validateReleaseSliceResults(value: unknown, policy: WorkspaceReleaseSlices): boolean {
  const assessment = fields(value, ["decision", "failed", "results"]);
  const results = fields(assessment.results, policy.slices.map(slice => slice.id));
  const failed = [];
  for (const { id, row_ids } of policy.slices) {
    const reports = fields(results[id], ["baseline", "candidate"]);
    for (const arm of ["baseline", "candidate"] as const) {
      const report = fields(reports[arm], ["slice_id", "row_count", "passed_rows", "pass_rate",
        "mean_score", "p10_score", "critical_failures", "gate_passed", "reasons"]);
      if (report.slice_id !== id || report.row_count !== row_ids.length
        || typeof report.gate_passed !== "boolean" || !Array.isArray(report.reasons)
        || report.gate_passed !== (report.reasons.length === 0)) throw new Error("invalid slice report");
      if (arm === "candidate" && !report.gate_passed) failed.push(id);
    }
  }
  if (stableStringify(assessment.failed) !== stableStringify(failed.sort())
    || assessment.decision !== (failed.length ? "fail" : "pass")) throw new Error("invalid slice decision");
  return assessment.decision === "pass";
}

const statisticalReasons = ["paired_sample_size_mismatch", "insufficient_paired_samples",
  "candidate_pass_rate_lower_bound_failed", "paired_mean_delta_lower_bound_failed"];

function validateReleaseStatistics(value: unknown, policy: WorkspaceReleaseStatistics,
  pairedRows: number, passes: { baseline: number; candidate: number }, discordantRows: number, reasons: string[]) {
  const statistics = fields(value, ["expected_pairs", "paired_rows", "missing_pairs", "unexpected_pairs",
    "baseline_passes", "candidate_passes", "confidence", "candidate_pass_rate_lower_bound",
    "mean_paired_score_delta", "mean_delta_bootstrap_interval", "bootstrap_draws", "discordant_rows", "mcnemar_exact_p_value"]);
  const { candidate_pass_rate_lower_bound: lowerRate, mean_delta_bootstrap_interval: interval,
    bootstrap_draws: draws, mcnemar_exact_p_value: pValue } = statistics;
  const unmatched = pairedRows !== policy.expected_pairs;
  const insufficient = pairedRows < policy.minimum_pairs;
  const invalid = () => new Error("invalid release statistics");
  if (statistics.expected_pairs !== policy.expected_pairs || statistics.paired_rows !== pairedRows
    || statistics.missing_pairs !== Math.max(0, policy.expected_pairs - pairedRows)
    || statistics.unexpected_pairs !== Math.max(0, pairedRows - policy.expected_pairs)
    || statistics.baseline_passes !== passes.baseline || statistics.candidate_passes !== passes.candidate
    || statistics.confidence !== policy.confidence || statistics.discordant_rows !== discordantRows
    || !boundedNumber(statistics.mean_paired_score_delta, -100, 100)
    || reasons.includes("paired_sample_size_mismatch") !== unmatched
    || reasons.includes("insufficient_paired_samples") !== insufficient) throw invalid();
  if (unmatched || insufficient) {
    if (lowerRate !== null || interval !== null || pValue !== null || draws !== 0
      || reasons.includes("candidate_pass_rate_lower_bound_failed")
      || reasons.includes("paired_mean_delta_lower_bound_failed")) throw invalid();
    return;
  }
  const { lower, upper } = fields(interval, ["lower", "upper"]);
  if (!releaseScore(lowerRate) || !boundedNumber(lower, -100, 100) || !boundedNumber(upper, lower, 100)
    || !boundedNumber(pValue, 0, 1) || draws !== 2048) throw invalid();
  // The worker gates unrounded values, then rounds the displayed bounds to six decimals.
  const matchesGate = (bound: number, threshold: number, reason: string) =>
    Math.abs(bound - threshold) < 0.000001 || reasons.includes(reason) === (bound < threshold);
  if (!matchesGate(lowerRate, policy.minimum_candidate_pass_rate_lower_bound, "candidate_pass_rate_lower_bound_failed")
    || !matchesGate(lower, policy.minimum_mean_delta_lower_bound, "paired_mean_delta_lower_bound_failed")) throw invalid();
}

export function validateWorkspaceReleaseArtifact(raw: string, plan: WorkspaceReleasePlan,
  calibrationSource?: WorkspaceReleaseCalibration | null): void {
  const invalid = () => new WorkspaceEngineError(502, "engine_release_response_invalid");
  if (Buffer.byteLength(raw) > ENGINE_RECORD_BYTES) throw invalid();
  try {
    const parsed: unknown = parseJsonWithUniqueKeys(raw);
    requireJson(parsed);
    const schema = plan.schema.replace("-plan-", "-comparison-");
    const slices = plan.schema === "open-evals-release-source-plan-v3" ? plan.slices : undefined;
    const calibrationPin = "calibration_plan_fingerprint" in plan ? plan.calibration_plan_fingerprint : undefined;
    const required = ["schema", "plan", "plan_fingerprint", "comparison", "decision", "fingerprint"];
    if (calibrationPin) required.push("calibration");
    if (slices) required.push("slices");
    const record = fields(parsed, required);
    if (record.schema !== schema || stableStringify(record.plan) !== stableStringify(plan)
      || !exactPin(record.plan_fingerprint) || !exactPin(record.fingerprint)
      || record.decision !== "pass" && record.decision !== "fail") throw invalid();
    const comparison = fields(record.comparison, ["schema", "plan", "report", "decision", "fingerprint"]);
    if (comparison.schema !== "open-evals-release-comparison-v1" || comparison.decision !== "pass" && comparison.decision !== "fail"
      || !exactPin(comparison.fingerprint)) throw invalid();
    let calibrationPassed = true;
    if (calibrationPin) {
      const calibration = fields(record.calibration, ["plan_fingerprint", "report_fingerprint", "decision"]);
      if (calibration.plan_fingerprint !== calibrationPin) throw invalid();
      if (calibrationSource) {
        if (!exactPin(calibration.report_fingerprint)
          || calibration.decision !== "pass" && calibration.decision !== "inconclusive" && calibration.decision !== "fail") throw invalid();
        if (calibration.decision === "pass") {
          const suite = calibrationSource.plan;
          const checks = suite.schema === "open-evals-calibration-suite-plan-v2" ? suite.checks : suite.protocols;
          for (const name of Object.keys(checks)) {
            const source = calibrationSource.results[name];
            if (!Object.hasOwn(calibrationSource.results, name) || !isObject(source)
              || !isObject(source.record) || source.record.decision !== "pass") throw invalid();
          }
        }
      } else if (calibration.decision !== "missing" || calibration.report_fingerprint !== null) throw invalid();
      calibrationPassed = calibration.decision === "pass";
    }
    const slicesPassed = !slices || validateReleaseSliceResults(record.slices, slices);
    if (record.decision !== (comparison.decision === "pass" && calibrationPassed && slicesPassed ? "pass" : "fail")) throw invalid();
    const policy = plan.paired_statistics;
    const statisticalFields = policy ? ["paired_statistics"] : [];
    const paired = fields(comparison.plan, ["schema", "absolute_threshold", "maximum_regression", "baseline", "candidate",
      ...statisticalFields]);
    if (paired.schema !== "open-evals-release-comparison-plan-v1" || paired.absolute_threshold !== plan.absolute_threshold
      || paired.maximum_regression !== plan.maximum_regression
      || policy && stableStringify(paired.paired_statistics) !== stableStringify(policy)) throw invalid();
    const report = fields(comparison.report, ["schema", "schema_version", "baseline_run_id", "candidate_run_id",
      "target_slug", "baseline_score", "candidate_score", "score_delta", "absolute_threshold", "maximum_regression",
      "passed", "reasons", "regression_count", "improvement_count", "pass_to_fail_rate", "fail_to_pass_rate", "paired_rows",
      "critical_regressions", "baseline_result_checksum", "candidate_result_checksum", "instrument_commit", "instrument_checksum",
      ...statisticalFields]);
    const allowedReasons = ["candidate_gate_failed", "absolute_threshold_failed", "maximum_regression_exceeded",
      "critical_row_regression", ...(policy ? statisticalReasons : [])];
    if (report.schema !== "evaluation_comparison" || report.schema_version !== 1
      || report.passed !== (comparison.decision === "pass") || report.target_slug !== plan.target
      || report.instrument_commit !== plan.instrument_commit || report.instrument_checksum !== plan.instrument_checksum
      || report.absolute_threshold !== plan.absolute_threshold || report.maximum_regression !== plan.maximum_regression
      || !releaseScore(report.baseline_score) || !releaseScore(report.candidate_score)
      || !count(report.paired_rows) || report.paired_rows < 1 || !Array.isArray(report.reasons)
      || report.passed !== (report.reasons.length === 0)
      || report.reasons.some(reason => !allowedReasons.includes(reason))) throw invalid();
    const passes = { baseline: 0, candidate: 0 };
    for (const side of ["baseline", "candidate"] as const) {
      const entry = fields(paired[side], ["run_id", "target", "behavior_checksum", "result_checksum", "protocol_checksum",
        "instrument_commit", "instrument_checksum", "status", "ci_passed", "score", "executed_row_ids", "rows"]);
      const arm = plan[side];
      if (entry.run_id !== arm.run_id || entry.result_checksum !== arm.result_fingerprint
        || entry.behavior_checksum !== arm.behavior_checksum || entry.target !== plan.target
        || entry.instrument_commit !== plan.instrument_commit || entry.instrument_checksum !== plan.instrument_checksum
        || report[side + "_run_id"] !== arm.run_id || report[side + "_result_checksum"] !== arm.result_fingerprint
        || !Array.isArray(entry.rows) || !Array.isArray(entry.executed_row_ids)
        || entry.rows.length !== entry.executed_row_ids.length || entry.rows.length !== report.paired_rows) throw invalid();
      const executed = entry.executed_row_ids;
      for (const [index, value] of entry.rows.entries()) {
        const row = fields(value, ["row_id", "score", "passed", "critical"]);
        if (typeof row.row_id !== "string" || !LABEL.test(row.row_id) || row.row_id !== executed[index]
          || !releaseScore(row.score) || typeof row.passed !== "boolean" || typeof row.critical !== "boolean") throw invalid();
        if (row.passed) passes[side]++;
      }
    }
    if (policy) {
      if (!count(report.regression_count) || !count(report.improvement_count)) throw invalid();
      validateReleaseStatistics(report.paired_statistics, policy, report.paired_rows, passes,
        report.regression_count + report.improvement_count, report.reasons);
    }
  } catch {
    throw invalid();
  }
}
