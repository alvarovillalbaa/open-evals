import { ENGINE_RECORD_BYTES, WorkspaceEngineError } from "./workspace-engine-run.ts";

// These limits mirror the portable engine's fallback commands.
const planBytes = 5 * ENGINE_RECORD_BYTES + 1024;
const routeBytes = planBytes + 2 * ENGINE_RECORD_BYTES + 1024;
const runBytes = routeBytes + 2 * ENGINE_RECORD_BYTES + 1024;
export const JUDGE_FALLBACK_BYTES = {
  plan: planBytes,
  route: routeBytes,
  run: runBytes,
  verify: runBytes + ENGINE_RECORD_BYTES,
} as const;
export type JudgeFallbackOperation = keyof typeof JUDGE_FALLBACK_BYTES;

const receiptSchema = "workspace-judge-fallback-receipt-v1";
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const isJudgeFallbackFingerprint = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

function isDecision(value: unknown): value is WorkspaceJudgeFallbackReceipt["decision"] {
  return value === "pass" || value === "soft_fail" || value === "hard_fail";
}

export function isJudgeFallbackOperation(value: string): value is JudgeFallbackOperation {
  return Object.hasOwn(JUDGE_FALLBACK_BYTES, value);
}

export interface WorkspaceJudgeFallbackReceipt {
  schemaVersion: typeof receiptSchema;
  resultFingerprint: string;
  planFingerprint: string;
  routeFingerprint: string;
  candidateFingerprint: string;
  previousFingerprint: string | null;
  decision: "pass" | "soft_fail" | "hard_fail";
}

export function readWorkspaceJudgeFallbackReceipt(value: unknown): WorkspaceJudgeFallbackReceipt | undefined {
  if (!isObject(value) || Object.keys(value).length !== 7) return undefined;
  const { schemaVersion, resultFingerprint, planFingerprint, routeFingerprint,
    candidateFingerprint, previousFingerprint, decision } = value;
  if (schemaVersion !== receiptSchema || !isJudgeFallbackFingerprint(resultFingerprint) ||
      !isJudgeFallbackFingerprint(planFingerprint) || !isJudgeFallbackFingerprint(routeFingerprint) ||
      !isJudgeFallbackFingerprint(candidateFingerprint) ||
      (previousFingerprint !== null && !isJudgeFallbackFingerprint(previousFingerprint)) ||
      !isDecision(decision)) return undefined;
  return { schemaVersion, resultFingerprint, planFingerprint, routeFingerprint,
    candidateFingerprint, previousFingerprint, decision };
}

function projectRecord(record: unknown) {
  if (!isObject(record) || record.schema !== "open-evals-judge-score-fallback-v1") return undefined;
  return readWorkspaceJudgeFallbackReceipt({
    schemaVersion: receiptSchema,
    resultFingerprint: record.fingerprint,
    planFingerprint: record.plan_fingerprint,
    routeFingerprint: record.route_fingerprint,
    candidateFingerprint: record.candidate_fingerprint,
    previousFingerprint: record.previous_fingerprint,
    decision: record.decision,
  });
}

export function readJudgeFallbackProof(value: unknown): WorkspaceJudgeFallbackReceipt {
  const record = isObject(value) ? projectRecord(value.record) : undefined;
  if (!record || !isObject(value) || Object.keys(value).length !== 3 || !isObject(value.request) ||
      value.expected_fingerprint !== record.resultFingerprint) {
    throw new WorkspaceEngineError(422, "judge_fallback_proof_invalid");
  }
  return record;
}

export function readJudgeFallbackReply(operation: JudgeFallbackOperation, reply: unknown,
  expected?: WorkspaceJudgeFallbackReceipt): { fingerprint: string; decision?: WorkspaceJudgeFallbackReceipt["decision"] } {
  if (isObject(reply) && isJudgeFallbackFingerprint(reply.fingerprint)) {
    const { fingerprint } = reply;
    if (operation === "plan" && isObject(reply.plan) && reply.plan.schema === "open-evals-judge-score-fallback-plan-v1" &&
        isJudgeFallbackFingerprint(reply.plan.promotion_fingerprint) &&
        isJudgeFallbackFingerprint(reply.plan.candidate_plan_fingerprint) &&
        ((reply.plan.policy === "block" && reply.plan.previous_plan_fingerprint === null) ||
         (reply.plan.policy === "previous" && isJudgeFallbackFingerprint(reply.plan.previous_plan_fingerprint)))) {
      return { fingerprint };
    }
    if (operation === "route" && reply.schema === "open-evals-judge-score-fallback-route-v1" &&
        isJudgeFallbackFingerprint(reply.plan_fingerprint) && isJudgeFallbackFingerprint(reply.candidate_fingerprint) &&
        Array.isArray(reply.ungraded_rows) && reply.ungraded_rows.every(row => typeof row === "string") &&
        (reply.dispatch === null || (isObject(reply.dispatch) && isObject(reply.dispatch.request) &&
          isJudgeFallbackFingerprint(reply.dispatch.expected_plan_fingerprint)))) {
      return { fingerprint };
    }
    if (operation === "run") {
      const record = projectRecord(reply);
      if (record && Array.isArray(reply.rows)) return { fingerprint, decision: record.decision };
    }
    if (operation === "verify" && expected && Object.keys(reply).length === 3 && reply.verified === true &&
        fingerprint === expected.resultFingerprint && reply.decision === expected.decision) {
      return { fingerprint, decision: expected.decision };
    }
  }
  throw new WorkspaceEngineError(502, "judge_fallback_worker_response_invalid");
}
