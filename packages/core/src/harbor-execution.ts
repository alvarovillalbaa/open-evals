import { stableHash } from "./hash.ts";
import { isEngineRunId } from "./workspace-engine-run.ts";

export const HARBOR_EXECUTION_REQUEST_BYTES = 4096;
export const HARBOR_EXECUTION_ARTIFACT_BYTES = 12 * 1024 * 1024;

export interface HarborExecutionRequest {
  executionId: string;
  registrationId: string;
  managedPlanFingerprint: string;
}

type HarborRunRecord = Record<string, unknown> & {
  decision: "pass" | "soft_fail" | "hard_fail";
  fingerprint: string;
  plan_fingerprint: string;
  source_fingerprint: string;
};

export type HarborExecutionReceipt = HarborExecutionRequest & (
  { state: "running" | "outcome_unavailable" } |
  { state: "failed"; error: "harbor_runner_failed"; fingerprint: string } |
  { state: "completed"; record: HarborRunRecord; fingerprint: string }
);

const identity = ["executionId", "registrationId", "managedPlanFingerprint"];
const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));
const fields = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function readHarborExecutionRequest(value: unknown): HarborExecutionRequest {
  if (!fields(value, identity) || !isEngineRunId(value.executionId) ||
      typeof value.registrationId !== "string" || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(value.registrationId) ||
      !sha(value.managedPlanFingerprint)) throw new Error("harbor_execution_request_invalid");
  return { executionId: value.executionId, registrationId: value.registrationId, managedPlanFingerprint: value.managedPlanFingerprint };
}

export function readHarborRunRecord(value: unknown): HarborRunRecord {
  if (!isObject(value) || value.schema !== "open-evals-harbor-run-v1" ||
      (value.decision !== "pass" && value.decision !== "soft_fail" && value.decision !== "hard_fail") ||
      !sha(value.fingerprint) || !sha(value.source_fingerprint) || !sha(value.plan_fingerprint) ||
      !isObject(value.plan) || stableHash(value.plan, 64) !== value.plan_fingerprint) throw new Error("harbor_run_record_invalid");
  const { fingerprint, ...body } = value;
  if (stableHash(body, 64) !== fingerprint) throw new Error("harbor_run_record_invalid");
  return value as HarborRunRecord;
}

export function readHarborExecutionReceipt(value: unknown, request: HarborExecutionRequest): HarborExecutionReceipt {
  if (!isObject(value) || value.executionId !== request.executionId || value.registrationId !== request.registrationId ||
      value.managedPlanFingerprint !== request.managedPlanFingerprint) throw new Error("harbor_execution_receipt_invalid");
  const { state, fingerprint, ...rest } = value;
  if (state === "running" || state === "outcome_unavailable") {
    if (!fields(value, [...identity, "state"])) throw new Error("harbor_execution_receipt_invalid");
    return { ...request, state };
  }
  if (!sha(fingerprint) || stableHash({ ...rest, state }, 64) !== fingerprint) throw new Error("harbor_execution_receipt_invalid");
  if (state === "completed" && fields(value, [...identity, "state", "fingerprint", "record"])) {
    return { ...request, state, fingerprint, record: readHarborRunRecord(value.record) };
  }
  if (state === "failed" && fields(value, [...identity, "state", "fingerprint", "error"]) && value.error === "harbor_runner_failed") {
    return { ...request, state, fingerprint, error: value.error };
  }
  throw new Error("harbor_execution_receipt_invalid");
}

export function readHarborExecutionSources(value: unknown, receipt: Extract<HarborExecutionReceipt, { state: "completed" }>) {
  if (!fields(value, ["plan", "sources", "expectedPlanFingerprint", "expectedSourceFingerprint"]) ||
      !isObject(value.plan) || !isObject(value.sources) || !sha(value.expectedPlanFingerprint) ||
      value.expectedPlanFingerprint !== receipt.record.plan_fingerprint || stableHash(value.plan, 64) !== value.expectedPlanFingerprint ||
      value.expectedSourceFingerprint !== receipt.record.source_fingerprint) throw new Error("harbor_execution_sources_invalid");
  return { plan: value.plan, sources: value.sources, expectedPlanFingerprint: value.expectedPlanFingerprint,
    expectedSourceFingerprint: receipt.record.source_fingerprint };
}
