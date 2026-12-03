import { isDeepStrictEqual } from "node:util";
import { isEngineRunId } from "../../../packages/core/src/workspace-engine-run.ts";
import { stableHash, stableStringify } from "../../../packages/core/src/hash.ts";
import { parseJsonWithUniqueKeys } from "../../../packages/core/src/strict-json.ts";
import { readBytes, writePrivateBytes } from "./private-files.ts";
import { readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-session.ts";
import { promptExperimentHttp } from "./workspace-experiments.ts";

const reviewSchema = "open-evals-workspace-prompt-release-review-v1";
const locatorKeys = ["experimentId", "requestId", "reportFingerprint"] as const;
const maxFileBytes = 32 * 1024;
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const invalidText = /[\u0000\uD800-\uDFFF]/u;
const name = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 1024
  && !invalidText.test(value) && value.trim() === value;
const invalid = () => new WorkspaceEvalCliError("invalid_response");

function exact<K extends string>(raw: unknown, keys: readonly K[]): Record<K, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== keys.length ||
      keys.some(key => !Object.hasOwn(raw, key))) throw invalid();
  return raw as Record<K, unknown>;
}

function readLocator(raw: unknown) {
  const { experimentId, requestId, reportFingerprint } = exact(raw, locatorKeys);
  if (typeof experimentId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(experimentId) ||
      !isEngineRunId(requestId) || !sha(reportFingerprint)) throw invalid();
  return { experimentId, requestId, reportFingerprint };
}

type Locator = ReturnType<typeof readLocator>;

function readReason(raw: unknown) {
  if (typeof raw !== "string" || invalidText.test(raw)) throw invalid();
  const reason = raw.trim();
  if (!reason || Buffer.byteLength(reason) > 2048) throw invalid();
  return reason;
}

function readAction(raw: Record<"action" | "promotionRequestId" | "reason", unknown>, locator: Locator) {
  const { action, promotionRequestId } = raw;
  if ((action !== "promote" && action !== "rollback") ||
      (action === "promote" ? promotionRequestId !== null : !isEngineRunId(promotionRequestId) || promotionRequestId === locator.requestId)) {
    throw invalid();
  }
  return { action, promotionRequestId, reason: readReason(raw.reason) };
}

function readPin(raw: unknown) {
  const { releaseId, versionId, promptSha256 } = exact(raw, ["releaseId", "versionId", "promptSha256"]);
  if (!name(releaseId) || !name(versionId) || !sha(promptSha256)) throw invalid();
  return { releaseId, versionId, promptSha256 };
}

function readApproval(raw: unknown, locator: Locator) {
  const { id, action, requesterId, status, payload: value, fingerprint, decidedBy, decisionReason } =
    exact(raw, ["id", "action", "requesterId", "status", "payload", "fingerprint", "decidedBy", "decisionReason"]);
  const payload = exact(value, ["schemaVersion", "action", "definitionId", "reportFingerprint", "planFingerprint", "scopeType",
    "scopeId", "stage", "from", "to", "sourceRestorations", "promotionRequestId", "reason"]);
  const bound = readAction(payload, locator);
  const from = readPin(payload.from), to = readPin(payload.to);
  if (payload.schemaVersion !== "workspace-prompt-release-action-v1" || payload.reportFingerprint !== locator.reportFingerprint ||
      !sha(payload.planFingerprint) || !name(payload.definitionId) || !name(payload.scopeId) || payload.stage !== "active" ||
      (payload.scopeType !== "project" && payload.scopeType !== "workspace") ||
      typeof payload.sourceRestorations !== "string" || !/^(?:0|[1-9][0-9]{0,18})$/.test(payload.sourceRestorations) ||
      from.releaseId === to.releaseId || !name(id) || !name(requesterId) || action !== `${bound.action}_prompt_release` ||
      !sha(fingerprint) || stableHash(payload, 64) !== fingerprint ||
      (status !== "pending" && status !== "approved" && status !== "rejected") ||
      (status === "pending" ? decidedBy !== null || decisionReason !== null : !name(decidedBy) || !readReason(decisionReason))) {
    throw invalid();
  }
  return { id, action, requesterId, status, payload, fingerprint, decidedBy, decisionReason, bound, from, to };
}

type Approval = ReturnType<typeof readApproval>;

function readReceipt(raw: unknown, approval: Approval) {
  if (raw === null) return null;
  const { approvalId, approvalFingerprint, action, fromReleaseId, toReleaseId, fingerprint } =
    exact(raw, ["approvalId", "approvalFingerprint", "action", "fromReleaseId", "toReleaseId", "fingerprint"]);
  const body = { approvalId: approval.id, approvalFingerprint: approval.fingerprint, action: approval.bound.action,
    fromReleaseId: approval.from.releaseId, toReleaseId: approval.to.releaseId };
  if (approval.status !== "approved" || !isDeepStrictEqual({ approvalId, approvalFingerprint, action, fromReleaseId, toReleaseId }, body) ||
      !sha(fingerprint) || stableHash(body, 64) !== fingerprint) throw invalid();
  return { ...body, fingerprint };
}

function readView(raw: unknown, locator: Locator) {
  const value = exact(raw, ["approval", "receipt"]);
  const approval = readApproval(value.approval, locator);
  return { approval, receipt: readReceipt(value.receipt, approval) };
}

type View = ReturnType<typeof readView>;

export async function runWorkspaceRelease(command: string, options: {
  endpoint: string; sessionFile?: string; file: string; out?: string; reason?: string;
}) {
  const { endpoint, sessionFile, file, out, reason } = options;
  if (!sessionFile) throw new WorkspaceEvalCliError("release_session_required");
  const cookie = await readWorkspaceSessionCookie(endpoint, sessionFile);
  const http = promptExperimentHttp(endpoint, cookie);
  let locator: Locator;
  let authored: ReturnType<typeof readAction> | undefined;
  let reviewed: View | undefined;
  let decisionReason: string | undefined;
  try {
    const bytes = await readBytes(file, maxFileBytes);
    const input = parseJsonWithUniqueKeys(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (command === "request" || command === "status") {
      const { experimentId, requestId, reportFingerprint, ...fields } = exact(input, [...locatorKeys, "action", "reason", "promotionRequestId"]);
      locator = readLocator({ experimentId, requestId, reportFingerprint });
      authored = readAction(fields, locator);
    } else {
      const envelope = exact(input, ["schema", "endpoint", "locator", "approval", "receipt"]);
      if (envelope.schema !== reviewSchema) throw invalid();
      if (envelope.endpoint !== endpoint) throw new WorkspaceEvalCliError("release_review_endpoint_mismatch");
      locator = readLocator(envelope.locator);
      reviewed = readView({ approval: envelope.approval, receipt: envelope.receipt }, locator);
      if (command === "apply") {
        if (reviewed.approval.status !== "approved") throw new WorkspaceEvalCliError("release_approved_review_required");
      } else decisionReason = readReason(reason);
    }
  } catch (error) {
    if (error instanceof WorkspaceEvalCliError && error.code !== "invalid_response") throw error;
    throw new WorkspaceEvalCliError("release_input_file_invalid");
  }

  const base = `/api/v1/prompt-experiments/${encodeURIComponent(locator.experimentId)}/release-actions/${locator.requestId}`;
  const { reportFingerprint } = locator;
  const readCurrent = async () => {
    const result = await http(base + "?" + new URLSearchParams({ reportFingerprint }), undefined, maxFileBytes);
    if (result.status !== 200) throw invalid();
    return readView(result.value, locator);
  };
  let view: View;
  let replayed: boolean | undefined;
  if (authored) {
    if (command === "status") view = await readCurrent();
    else {
      const result = await http(base, { command, reportFingerprint, ...authored }, maxFileBytes);
      const response = exact(result.value, ["approval", "replayed"]);
      const approval = readApproval(response.approval, locator);
      if (response.replayed !== (result.status === 200) || (result.status === 201 && approval.status !== "pending")) throw invalid();
      replayed = response.replayed;
      view = { approval, receipt: null };
    }
    if (!isDeepStrictEqual(view.approval.bound, authored)) throw invalid();
  } else {
    const current = await readCurrent();
    const approvalFingerprint = reviewed!.approval.fingerprint;
    if (current.approval.id !== reviewed!.approval.id || current.approval.fingerprint !== approvalFingerprint) {
      throw new WorkspaceEvalCliError("release_review_conflict");
    }
    if (command === "apply") {
      if (current.approval.status !== "approved") throw new WorkspaceEvalCliError("release_approved_review_required");
      const result = await http(base, { command, reportFingerprint, approvalFingerprint }, maxFileBytes);
      const response = exact(result.value, ["receipt", "replayed"]);
      const receipt = readReceipt(response.receipt, current.approval);
      if (result.status !== 200 || !receipt || typeof response.replayed !== "boolean") throw invalid();
      replayed = response.replayed;
      view = { approval: current.approval, receipt };
    } else {
      const result = await http(base, { command, reportFingerprint, approvalFingerprint, reason: decisionReason }, maxFileBytes);
      const approval = readApproval(exact(result.value, ["approval"]).approval, locator);
      if (result.status !== 200 || approval.id !== current.approval.id || approval.fingerprint !== approvalFingerprint ||
          approval.status !== (command === "approve" ? "approved" : "rejected") || approval.decisionReason !== decisionReason) throw invalid();
      view = { approval, receipt: current.receipt };
    }
  }
  const { approval, receipt } = view;
  const { bound, from, to, ...record } = approval;
  const artifactWrite = out ? await writePrivateBytes(out,
    Buffer.from(stableStringify({ schema: reviewSchema, endpoint, locator, approval: record, receipt }) + "\n")) : undefined;
  return { ...locator, action: bound.action, approvalFingerprint: approval.fingerprint, status: approval.status, from, to,
    scopeType: approval.payload.scopeType, scopeId: approval.payload.scopeId, receiptFingerprint: receipt?.fingerprint ?? null,
    ...(replayed === undefined ? {} : { replayed }), ...(artifactWrite ? { artifactWrite } : {}) };
}
