import { prepareEvalWorkerRequest } from "@open-evals/adapters";
import { ENGINE_RECORD_BYTES, parseJsonWithUniqueKeys, WorkspaceEngineError } from "@open-evals/core";
import { requireRouteAuth } from "./auth";

const pageSize = 16;
const maximumTimestamp = 253_402_300_799_999;
const ackSchema = "open-evals-release-alert-acknowledgment-v1";
const pageSchema = "open-evals-release-alert-review-page-v1";
const identity = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);
const fingerprint = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const deliveryKey = (value: unknown): value is string =>
  typeof value === "string" && /^eval-alert:[a-f0-9]{64}$/.test(value);
const fields = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const invalidResponse = () => new WorkspaceEngineError(502, "release_alert_worker_response_invalid");
const invalidSelection = () => new WorkspaceEngineError(422, "release_alert_selection_invalid");

const triggerLabels = {
  impact_blocked: "Release impact blocked",
  comparison_failed: "Comparison failed",
  critical_regression: "Critical regression",
  calibration_failed: "Calibration failed",
  comparison_missing: "Comparison missing",
  calibration_missing: "Calibration missing",
  repeatability_failed: "Required repeatability did not pass",
  runtime_unavailable: "Required execution evidence unavailable",
  experiment_budget_exceeded: "Experiment cost or latency limit exceeded",
  scheduled_suite_missed: "Scheduled suite missed its deadline",
} satisfies Record<string, string>;

type Binding = { workspaceId: string; operatorId: string; scope: string; policyFingerprint: string };
type Selection = { sequence: number; entryFingerprint: string; idempotencyKey: string };

export async function getReleaseAlertBinding(): Promise<Binding | null> {
  const raw = process.env.OPEN_EVALS_RELEASE_ALERT_BINDING;
  if (!raw || raw.length > 2048) return null;
  let config: unknown;
  try {
    config = parseJsonWithUniqueKeys(raw);
  } catch {
    return null;
  }
  if (!fields(config, ["workspaceId", "operatorId", "scope", "policyFingerprint"])
    || !identity(config.workspaceId) || !identity(config.operatorId) || !identity(config.scope)
    || !fingerprint(config.policyFingerprint)) return null;
  const auth = await requireRouteAuth("admin", "evals:write").catch(() => null);
  if (!auth || auth.authKind === "api_key"
    || (auth.authKind === "local" && (process.env.NODE_ENV === "production" || process.env.VERCEL))
    || auth.workspaceId !== config.workspaceId || auth.user.id !== config.operatorId) return null;
  return {
    workspaceId: config.workspaceId, operatorId: config.operatorId,
    scope: config.scope, policyFingerprint: config.policyFingerprint,
  };
}

export function parseAlertCursor(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,15})$/.test(value)
    || !integer(Number(value), 0, Number.MAX_SAFE_INTEGER)) throw invalidSelection();
  return Number(value);
}

function worker(path: "/v1/release/alerts/review" | "/v1/release/alerts/acknowledge") {
  return prepareEvalWorkerRequest(path, {
    origin: process.env.OPEN_EVALS_ENGINE_ORIGIN, token: process.env.OPEN_EVALS_ENGINE_TOKEN,
  }, { prefix: "release_alert", requestBytes: 4096, responseBytes: ENGINE_RECORD_BYTES, timeoutMs: 20_000 });
}

function parse(raw: string): unknown {
  try {
    return parseJsonWithUniqueKeys(raw);
  } catch {
    throw invalidResponse();
  }
}

function receipt(value: unknown, policyFingerprint: string, selection: Selection) {
  if (!fields(value, ["schema", "policy_fingerprint", "sequence", "entry_fingerprint",
    "idempotency_key", "operator_id", "acknowledged_at_ms", "fingerprint"])
    || value.schema !== ackSchema || value.policy_fingerprint !== policyFingerprint
    || value.sequence !== selection.sequence || value.entry_fingerprint !== selection.entryFingerprint
    || value.idempotency_key !== selection.idempotencyKey || !identity(value.operator_id)
    || !integer(value.acknowledged_at_ms, 0, maximumTimestamp) || !fingerprint(value.fingerprint)) {
    throw invalidResponse();
  }
  return { operatorId: value.operator_id, acknowledgedAt: value.acknowledged_at_ms, fingerprint: value.fingerprint };
}

function alertRow(value: unknown, policy: string, after: number, through: number) {
  if (!fields(value, ["sequence", "entry_fingerprint", "release_id", "observed_at_ms", "report_ref",
    "signal", "acknowledgment"]) || !integer(value.sequence, after + 1, through)
    || !fingerprint(value.entry_fingerprint) || !identity(value.release_id)
    || !integer(value.observed_at_ms, 0, maximumTimestamp)
    || !fields(value.report_ref, ["plan_fingerprint", "report_fingerprint"])
    || !fingerprint(value.report_ref.plan_fingerprint) || !fingerprint(value.report_ref.report_fingerprint)) {
    throw invalidResponse();
  }
  const signal = value.signal;
  if (!fields(signal, ["trigger", "target_ref", "severity", "disposition", "route", "idempotency_key",
    "consecutive_observations", "metrics"]) || typeof signal.trigger !== "string"
    || !Object.hasOwn(triggerLabels, signal.trigger) || (signal.target_ref !== null && !fingerprint(signal.target_ref))
    || (signal.severity !== "high" && signal.severity !== "critical") || signal.disposition !== "route"
    || !identity(signal.route) || !deliveryKey(signal.idempotency_key)
    || !integer(signal.consecutive_observations, 1, 33)) throw invalidResponse();
  let metrics: { scoreDelta: number; criticalRegressions: number } | undefined;
  if (!fields(signal.metrics, [])) {
    if (!fields(signal.metrics, ["critical_regressions", "score_delta"])
      || !integer(signal.metrics.critical_regressions, 0, 1_000_000)
      || typeof signal.metrics.score_delta !== "number" || !Number.isFinite(signal.metrics.score_delta)
      || Math.abs(signal.metrics.score_delta) > 100) throw invalidResponse();
    metrics = { scoreDelta: signal.metrics.score_delta, criticalRegressions: signal.metrics.critical_regressions };
  }
  const selection = {
    sequence: value.sequence, entryFingerprint: value.entry_fingerprint, idempotencyKey: signal.idempotency_key,
  };
  return {
    ...selection, releaseId: value.release_id, observedAt: value.observed_at_ms,
    label: triggerLabels[signal.trigger as keyof typeof triggerLabels],
    severity: signal.severity, route: signal.route, consecutive: signal.consecutive_observations,
    targetRef: signal.target_ref, planFingerprint: value.report_ref.plan_fingerprint,
    reportFingerprint: value.report_ref.report_fingerprint, metrics,
    acknowledgment: value.acknowledgment === null ? null : receipt(value.acknowledgment, policy, selection),
  };
}

export async function readWorkspaceReleaseAlerts(binding: Binding, after: number) {
  const page = parse(await worker("/v1/release/alerts/review")({
    after_sequence: after, limit: pageSize, expected_policy_fingerprint: binding.policyFingerprint,
  }));
  if (!fields(page, ["schema", "scope", "policy_fingerprint", "alerts", "next_sequence", "has_more"])
    || page.schema !== pageSchema || page.scope !== binding.scope || page.policy_fingerprint !== binding.policyFingerprint
    || !integer(page.next_sequence, after, after + pageSize) || typeof page.has_more !== "boolean"
    || (page.has_more && page.next_sequence !== after + pageSize)
    || !Array.isArray(page.alerts) || page.alerts.length > 128 * (page.next_sequence - after)) {
    throw invalidResponse();
  }
  const through = page.next_sequence;
  const alerts = page.alerts.map(value => alertRow(value, binding.policyFingerprint, after, through));
  return { scope: binding.scope, alerts, next: page.has_more ? through : undefined };
}

export async function acknowledgeWorkspaceReleaseAlert(binding: Binding, form: FormData) {
  const sequence = parseAlertCursor(form.get("sequence"));
  const entryFingerprint = form.get("entryFingerprint");
  const idempotencyKey = form.get("idempotencyKey");
  if (sequence === 0 || !fingerprint(entryFingerprint) || !deliveryKey(idempotencyKey)) throw invalidSelection();
  const raw = await worker("/v1/release/alerts/acknowledge")({
    sequence, expected_entry_fingerprint: entryFingerprint, expected_policy_fingerprint: binding.policyFingerprint,
    idempotency_key: idempotencyKey, expected_operator_id: binding.operatorId,
  });
  return receipt(parse(raw), binding.policyFingerprint, { sequence, entryFingerprint, idempotencyKey });
}
