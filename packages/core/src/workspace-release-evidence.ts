import { isDeepStrictEqual } from "node:util";
import { stableHash } from "./hash.ts";
import { parseJsonWithUniqueKeys } from "./strict-json.ts";
import { ENGINE_PLAN_BYTES, ENGINE_RECORD_BYTES, isEngineRunId, WorkspaceEngineError } from "./workspace-engine-run.ts";
import type { GymStudyEvidence } from "./workspace-gym-study.ts";

export const WORKSPACE_RELEASE_EVIDENCE_PLAN_BYTES = ENGINE_PLAN_BYTES + ENGINE_RECORD_BYTES;
export const WORKSPACE_RELEASE_EVIDENCE_CHECK_BYTES = 32 * 1024 * 1024;
const planSchema = "open-evals-release-evidence-plan-v2";
type ObjectBody = Record<string, unknown>;
const isSha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isObject = (value: unknown): value is ObjectBody => Boolean(value && typeof value === "object" && !Array.isArray(value));
const fields = (value: unknown, keys: string[]): value is ObjectBody =>
  isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const invalid = () => new WorkspaceEngineError(422, "release_evidence_selection_invalid");
const invalidReceipt = () => new WorkspaceEngineError(502, "release_evidence_worker_response_invalid");
const isDecision = (value: unknown): value is "pass" | "fail" | "inconclusive" =>
  value === "pass" || value === "fail" || value === "inconclusive";

export function readWorkspaceReleaseEvidenceDraft(body: unknown) {
  if (!fields(body, ["schema", "impact", "comparison_plans", "calibration_plans"]) ||
      body.schema !== "open-evals-release-evidence-request-v2") throw invalid();
  return body;
}

function readReleaseReference(value: ObjectBody, field: "studyId" | "comparisonId") {
  const id = value[field];
  const { expected_record_fingerprint: recordFingerprint } = value;
  if (!fields(value, [field, "expected_plan_fingerprint", "expected_record_fingerprint"]) ||
      !isEngineRunId(id) || !isSha(recordFingerprint)) throw invalid();
  return { id, recordFingerprint };
}

export function readWorkspaceReleaseEvidenceCheck(body: unknown) {
  if (!fields(body, ["plan", "plan_fingerprint", "impact", "comparisons", "calibrations"])) throw invalid();
  const { plan, plan_fingerprint: planFingerprint, comparisons, calibrations } = body;
  if (!fields(plan, ["schema", "impact_fingerprint", "impact_decision", "comparison_plans", "calibration_plans", "static_validation_paths"]) ||
      plan.schema !== planSchema || !isObject(plan.comparison_plans) || !isObject(plan.calibration_plans) ||
      !isObject(comparisons) || !isObject(calibrations) || !isSha(planFingerprint) ||
      planFingerprint !== stableHash(plan, 64)) throw invalid();
  const { comparison_plans: comparisonPlans, calibration_plans: calibrationPlans } = plan;
  const selections = Object.entries(comparisons).map(([target, value]) => {
    const approval = Object.hasOwn(comparisonPlans, target) ? comparisonPlans[target] : undefined;
    if (!fields(approval, ["kind", "plan_fingerprint"]) || !isObject(value) ||
        value.expected_plan_fingerprint !== approval.plan_fingerprint) throw invalid();
    const kind = approval.kind;
    const field = kind === "harbor" ? "comparisonId" : kind === "gym-study" || kind === "system-study" ? "studyId" : undefined;
    const reference = field && Object.hasOwn(value, field) ? readReleaseReference(value, field) : undefined;
    return { target, value, kind, reference };
  });
  return { plan, planFingerprint, comparisonPlans, calibrationPlans, comparisons, calibrations, selections };
}

function readReceipt(raw: string, keys: string[]) {
  let result;
  try { result = parseJsonWithUniqueKeys(raw); }
  catch { throw invalidReceipt(); }
  if (!fields(result, keys)) throw invalidReceipt();
  return result;
}

export function readWorkspaceReleaseEvidencePlan(raw: string, draft: ObjectBody) {
  const result = readReceipt(raw, ["plan", "plan_fingerprint"]);
  const impact = isObject(draft.impact) && isObject(draft.impact.record) ? draft.impact.record : undefined;
  const { plan, plan_fingerprint: planFingerprint } = result;
  if (!impact || !isDeepStrictEqual(plan, {
    schema: planSchema, impact_fingerprint: impact.fingerprint, impact_decision: impact.decision,
    comparison_plans: draft.comparison_plans, calibration_plans: draft.calibration_plans,
    static_validation_paths: impact.static_validation_only,
  }) || !isSha(planFingerprint) || planFingerprint !== stableHash(plan, 64)) throw invalidReceipt();
  return { planFingerprint };
}

export function readWorkspaceReleaseEvidenceReport(raw: string, check: ReturnType<typeof readWorkspaceReleaseEvidenceCheck>,
  storedComparisons?: ReadonlyMap<string, Pick<GymStudyEvidence, "decision">>) {
  const { comparisonPlans, calibrationPlans, plan, planFingerprint, comparisons: supplied, calibrations: calibrationSources, selections } = check;
  const result = readReceipt(raw, ["schema", "plan_fingerprint", "impact_fingerprint", "impact_decision", "comparisons", "calibrations",
    "missing_comparisons", "missing_calibrations", "static_validation_paths", "decision", "fingerprint"]);
  const { fingerprint, comparisons, calibrations, ...rest } = result;
  if (result.schema !== "open-evals-release-evidence-report-v2" || result.plan_fingerprint !== planFingerprint ||
      result.impact_fingerprint !== plan.impact_fingerprint || result.impact_decision !== plan.impact_decision ||
      !isDeepStrictEqual(result.static_validation_paths, plan.static_validation_paths) ||
      !fields(comparisons, Object.keys(supplied)) || !fields(calibrations, Object.keys(calibrationSources)) ||
      !isSha(fingerprint) || fingerprint !== stableHash({ ...rest, comparisons, calibrations }, 64)) throw invalidReceipt();

  const missingComparisons = Object.keys(comparisonPlans).filter(target => !Object.hasOwn(comparisons, target)).sort();
  const missingCalibrations = Object.keys(calibrationPlans).filter(target => !Object.hasOwn(calibrations, target)).sort();
  if (!isDeepStrictEqual(result.missing_comparisons, missingComparisons) ||
      !isDeepStrictEqual(result.missing_calibrations, missingCalibrations)) throw invalidReceipt();
  let passed = result.impact_decision === "pass" && !missingComparisons.length && !missingCalibrations.length;
  for (const { target, value: source, kind, reference } of selections) {
    const reported = comparisons[target];
    if (!fields(reported, ["kind", "source_fingerprint", "decision"]) ||
        kind !== reported.kind || !isSha(reported.source_fingerprint) || !isDecision(reported.decision)) throw invalidReceipt();
    const saved = storedComparisons?.get(target);
    // The CLI has the reference pin. The workspace additionally checks the archived decision.
    const record = isObject(source.record) ? source.record : undefined;
    const sourceFingerprint = reference ? reference.recordFingerprint : record?.fingerprint;
    if (reported.source_fingerprint !== sourceFingerprint) throw invalidReceipt();
    const archivedDecision = saved?.decision ?? record?.decision;
    const suiteFailed = kind === "engine-suite" && (archivedDecision === "hard_fail" || archivedDecision === "soft_fail");
    if (kind === "engine-suite" && archivedDecision !== "pass" && !suiteFailed) throw invalidReceipt();
    let expectedDecision = suiteFailed ? "fail" : archivedDecision;
    if (kind === "prompt-experiment" || kind === "qualified-prompt-experiment") {
      if (archivedDecision !== "candidate_eligible" && archivedDecision !== "no_winner" &&
        archivedDecision !== "inconclusive") throw invalidReceipt();
      expectedDecision = archivedDecision === "candidate_eligible" ? "pass" : "fail";
    }
    if ((!reference || storedComparisons !== undefined) && reported.decision !== expectedDecision) throw invalidReceipt();
    passed &&= reported.decision === "pass";
  }
  for (const reported of Object.values(calibrations)) {
    if (!fields(reported, ["source_fingerprint", "decision"]) || !isSha(reported.source_fingerprint) ||
        !isDecision(reported.decision)) throw invalidReceipt();
    passed &&= reported.decision === "pass";
  }
  const decision = passed ? "pass" : "fail";
  if (result.decision !== decision) throw invalidReceipt();
  return { planFingerprint, fingerprint, decision, missingComparisons, missingCalibrations };
}
