import { isDeepStrictEqual } from "node:util";
import { prepareEvalWorkerRequest } from "@open-evals/adapters";
import { encodeGymReleaseSources, ENGINE_RECORD_BYTES, parseJsonWithRootFields, parseJsonWithUniqueKeys,
  prepareWorkspaceReleaseRequest, readWorkspaceGymRelease, readWorkspaceReleaseEvidenceCheck,
  readWorkspaceReleaseEvidenceDraft, readWorkspaceReleaseEvidencePlan, readWorkspaceReleaseEvidenceReport,
  readWorkspaceScenarioStudyCollect, readWorkspaceScenarioStudyResult, readWorkspaceSuiteComparisonRequest,
  readWorkspaceSystemRelease, stableHash, type GymStudyEvidence, WORKSPACE_RELEASE_EVIDENCE_CHECK_BYTES,
  WORKSPACE_RELEASE_EVIDENCE_PLAN_BYTES, WorkspaceEngineError } from "@open-evals/core";
import { getWorkspaceGymStudy, getWorkspaceHarborComparison, getWorkspaceSystemStudy } from "@open-evals/db";
import { readWorkspaceEngineReleaseSources } from "./engine-release-sources";
import { readWorkspaceGymReleaseEvidence } from "./gym-release-sources";
import { readInstructionJson } from "./instruction-request";
import { readWorkspaceScenarioCampaignPair, type requireScenarioCampaignAuth } from "./scenario-campaign-runs";
import { readWorkspaceSystemReleaseSources } from "./system-release-sources";
import { prepareWorkspaceSuiteComparison } from "./system-suites";

type ObjectBody = Record<string, unknown>;
type Scope = Awaited<ReturnType<typeof requireScenarioCampaignAuth>>;
const isSha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isObject = (value: unknown): value is ObjectBody => Boolean(value && typeof value === "object" && !Array.isArray(value));
const fields = (value: unknown, keys: string[]): value is ObjectBody =>
  isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const invalid = () => new WorkspaceEngineError(422, "release_evidence_selection_invalid");
const objectText = (members: Map<string, string>) =>
  "{" + Array.from(members, ([key, value]) => JSON.stringify(key) + ":" + value).join(",") + "}";

async function savedEngineSources(scope: Scope, plan: ObjectBody, calibration: unknown, calibrationText?: string) {
  const input = prepareWorkspaceReleaseRequest(Object.hasOwn(plan, "calibration_plan_fingerprint") ? { plan, calibration } : plan);
  const pair = await readWorkspaceEngineReleaseSources(scope.workspaceId, input.plan);
  const sources = new Map(Object.entries(pair).map(([arm, artifact]) => [arm, JSON.stringify(artifact)]));
  if (calibrationText !== undefined) sources.set("calibration", calibrationText);
  return objectText(sources);
}

async function resolveSavedSources(entry: Map<string, string>, scope: Scope, target: string, kind: unknown, value: ObjectBody) {
  const { record, expected_plan_fingerprint, expected_record_fingerprint } = value;
  const required = ["record", "expected_plan_fingerprint", "expected_record_fingerprint"];
  if (!isObject(record) || !isObject(record.plan) || !isSha(expected_record_fingerprint) ||
    record.fingerprint !== expected_record_fingerprint) throw invalid();

  if (kind === "scenario-study") {
    const plan = record.plan;
    const comparison = record.comparison;
    const calibrated = Object.hasOwn(plan, "calibration");
    const repeatability = plan.schema === "open-evals-scenario-study-plan-v6";
    const sliced = plan.schema === "open-evals-scenario-study-plan-v5" || (repeatability && Object.hasOwn(plan, "sliceGates"));
    const metrics = plan.schema === "open-evals-scenario-study-plan-v4" ||
      ((sliced || repeatability) && Object.hasOwn(plan, "metricGates"));
    const semantic = metrics && Object.hasOwn(value, "metric_evidence");
    if (!fields(value, [...required, ...(calibrated ? ["calibration"] : []), ...(semantic ? ["metric_evidence"] : [])]) ||
      (calibrated && !isObject(value.calibration)) ||
      record.schema !== "open-evals-scenario-study-v1" || Object.hasOwn(record, "sources") ||
      record.planFingerprint !== expected_plan_fingerprint ||
      !isObject(plan.baseline) || !isObject(plan.candidate) ||
      plan.baseline.campaignId !== target || plan.candidate.campaignId !== target ||
      !isObject(comparison) || !isObject(comparison.plan) || comparison.plan.target !== target ||
      !isSha(comparison.plan.baselineFingerprint) || !isSha(comparison.plan.candidateFingerprint)) throw invalid();
    if (metrics || sliced || repeatability) {
      try {
        const approval = readWorkspaceScenarioStudyCollect({ plan, expectedPlanFingerprint: expected_plan_fingerprint,
          ...(calibrated ? { calibration: value.calibration } : {}),
          ...(semantic ? { metricEvidence: value.metric_evidence } : {}) });
        readWorkspaceScenarioStudyResult(record, approval);
      } catch {
        throw invalid();
      }
    }
    const pair = await readWorkspaceScenarioCampaignPair(scope, plan.baseline.executionId, plan.candidate.executionId);
    if (!isDeepStrictEqual(plan.baseline, pair.baseline.request) || !isDeepStrictEqual(plan.candidate, pair.candidate.request) ||
      comparison.plan.baselineFingerprint !== pair.baseline.fingerprint ||
      comparison.plan.candidateFingerprint !== pair.candidate.fingerprint) {
      throw new WorkspaceEngineError(409, "scenario_study_source_pin_mismatch");
    }
    entry.set("record", JSON.stringify({ ...record, sources: pair }));
    return objectText(entry);
  }

  if (kind === "engine-inspect-parity") {
    const { comparison, parity } = value;
    if (!fields(value, [...required, "comparison", "parity"]) || !isObject(comparison) || !isObject(parity) ||
      record.plan.target !== target || record.plan_fingerprint !== expected_plan_fingerprint ||
      !isObject(comparison.record) || !isObject(comparison.record.plan) || comparison.record.plan.target !== target ||
      comparison.record.plan_fingerprint !== record.plan.comparison_plan_fingerprint) throw invalid();
    const calibrated = Object.hasOwn(comparison.record.plan, "calibration_plan_fingerprint");
    if (!fields(comparison, ["record", "workspaceRuns", ...(calibrated ? ["calibration"] : [])]) ||
      comparison.workspaceRuns !== true) throw invalid();
    const nested = parseJsonWithRootFields(entry.get("comparison")!).fields;
    nested.set("sources", await savedEngineSources(scope, comparison.record.plan, comparison.calibration, nested.get("calibration")));
    nested.delete("workspaceRuns");
    nested.delete("calibration");
    entry.set("comparison", objectText(nested));
    return objectText(entry);
  }

  let sources: string;
  if (kind === "scenario-campaign") {
    if (!fields(value, [...required, "baselineExecutionId", "candidateExecutionId"]) ||
      record.plan.target !== target || record.planFingerprint !== expected_plan_fingerprint) throw invalid();
    const pair = await readWorkspaceScenarioCampaignPair(scope, value.baselineExecutionId, value.candidateExecutionId);
    if (record.plan.baselineFingerprint !== pair.baseline.fingerprint ||
      record.plan.candidateFingerprint !== pair.candidate.fingerprint) throw invalid();
    sources = JSON.stringify(pair);
    entry.delete("baselineExecutionId");
    entry.delete("candidateExecutionId");
  } else if (kind === "gym") {
    const evidenceFields = ["judgments", "judgmentRuns", "calibration"].filter(key => Object.hasOwn(value, key));
    if (!fields(value, [...required, "runs", ...evidenceFields]) ||
        record.plan_fingerprint !== expected_plan_fingerprint) throw invalid();
    const selection = readWorkspaceGymRelease({
      schemaVersion: "workspace-gym-release-request-v1", plan: record.plan, runs: value.runs,
      ...Object.fromEntries(evidenceFields.map(key => [key, value[key]])),
    });
    const evidence = await readWorkspaceGymReleaseEvidence(scope.workspaceId, selection, entry.get("judgments"));
    sources = encodeGymReleaseSources(evidence.sources);
    if (evidence.judgments !== undefined) entry.set("judgments", evidence.judgments);
    entry.delete("judgmentRuns");
    entry.delete("runs");
  } else if (kind === "system") {
    const calibration = Object.hasOwn(value, "calibration") ? { calibration: value.calibration } : {};
    const repeatability = Object.hasOwn(value, "repeatabilityRuns") ? { repeatabilityRuns: value.repeatabilityRuns } : {};
    if (!fields(value, [...required, "runs", ...Object.keys(calibration), ...Object.keys(repeatability)]) ||
      record.plan.systemId !== target || record.planFingerprint !== expected_plan_fingerprint) throw invalid();
    const selection = readWorkspaceSystemRelease({ schemaVersion: "workspace-system-release-request-v1",
      plan: record.plan, runs: value.runs, ...calibration, ...repeatability });
    sources = JSON.stringify(await readWorkspaceSystemReleaseSources(scope, selection));
    entry.delete("runs");
    entry.delete("repeatabilityRuns");
  } else if (kind === "system-suite") {
    const calibration = Object.hasOwn(value, "calibration") ? { calibration: value.calibration } : {};
    if (!fields(value, [...required, "selection", "harborSources", ...Object.keys(calibration)]) ||
      record.comparisonFingerprint !== expected_plan_fingerprint) throw invalid();
    const input = readWorkspaceSuiteComparisonRequest({ selection: value.selection, sources: value.harborSources,
      expectedComparisonFingerprint: expected_plan_fingerprint, ...calibration });
    const hydrated = await prepareWorkspaceSuiteComparison(scope, input.selection, input.sources);
    if (stableHash(hydrated.plan, 64) !== expected_plan_fingerprint || !isDeepStrictEqual(hydrated.plan, record.plan)) {
      throw new WorkspaceEngineError(409, "system_suite_comparison_pin_mismatch");
    }
    sources = JSON.stringify(hydrated.sources);
    entry.delete("selection");
    entry.delete("harborSources");
  } else {
    const calibrated = Object.hasOwn(record.plan, "calibration_plan_fingerprint");
    if (!fields(value, [...required, "workspaceRuns", ...(calibrated ? ["calibration"] : [])]) ||
      value.workspaceRuns !== true || record.plan.target !== target || record.plan_fingerprint !== expected_plan_fingerprint) throw invalid();
    sources = await savedEngineSources(scope, record.plan, value.calibration, entry.get("calibration"));
    entry.delete("workspaceRuns");
    entry.delete("calibration");
    // The native engine verifier checks the retained record digest from the record.
    entry.delete("expected_record_fingerprint");
  }
  entry.set("sources", sources);
  return objectText(entry);
}

async function resolveComparisons(sourceText: string, rootFields: Map<string, string>, scope: Scope,
  selections: ReturnType<typeof readWorkspaceReleaseEvidenceCheck>["selections"]) {
  let comparisons: Map<string, string> | undefined;
  const storedComparisons = new Map<string, Pick<GymStudyEvidence, "decision">>();
  let expandedBytes = Buffer.byteLength(sourceText);
  for (const { target, value, kind, reference } of selections) {
    const stored = reference || kind === "scenario-campaign" || kind === "scenario-study" ||
      ((kind === "gym" || kind === "system") && Object.hasOwn(value, "runs")) ||
      (kind === "system-suite" && Object.hasOwn(value, "selection")) ||
      (kind === "engine-inspect-parity" && isObject(value.comparison) && Object.hasOwn(value.comparison, "workspaceRuns")) ||
      (kind === "engine" && Object.hasOwn(value, "workspaceRuns"));
    if (!stored) continue;
    comparisons ??= parseJsonWithRootFields(rootFields.get("comparisons")!).fields;
    const original = comparisons.get(target)!;
    let entry: string;
    if (reference && kind === "harbor") {
      const saved = await getWorkspaceHarborComparison(scope.workspaceId, reference.id);
      if (!saved) throw new WorkspaceEngineError(404, "harbor_comparison_not_found");
      if (saved.planFingerprint !== value.expected_plan_fingerprint || saved.recordFingerprint !== reference.recordFingerprint ||
          saved.suiteId !== target) throw new WorkspaceEngineError(409, "harbor_comparison_source_pin_mismatch");
      storedComparisons.set(target, saved);
      entry = saved.evidenceJson;
    } else if (reference) {
      const prefix = kind === "system-study" ? "system_study" : "gym_study";
      const saved = kind === "system-study" ? await getWorkspaceSystemStudy(scope.workspaceId, reference.id)
        : await getWorkspaceGymStudy(scope.workspaceId, reference.id);
      if (!saved) throw new WorkspaceEngineError(404, `${prefix}_not_found`);
      if (saved.planFingerprint !== value.expected_plan_fingerprint ||
          saved.recordFingerprint !== reference.recordFingerprint || ("systemId" in saved && saved.systemId !== target)) {
        throw new WorkspaceEngineError(409, `${prefix}_source_pin_mismatch`);
      }
      storedComparisons.set(target, saved);
      const packet = parseJsonWithRootFields(saved.evidenceJson).fields;
      packet.set("expected_record_fingerprint", JSON.stringify(saved.recordFingerprint));
      entry = objectText(packet);
    } else {
      entry = await resolveSavedSources(parseJsonWithRootFields(original).fields, scope, target, kind, value);
    }
    expandedBytes += Buffer.byteLength(entry) - Buffer.byteLength(original);
    if (expandedBytes > WORKSPACE_RELEASE_EVIDENCE_CHECK_BYTES) {
      throw new WorkspaceEngineError(413, "release_evidence_sources_too_large");
    }
    comparisons.set(target, entry);
  }
  if (comparisons) {
    // Keep native floating literals in gym evidence during hydration.
    rootFields.set("comparisons", objectText(comparisons));
  }
  return { expanded: comparisons ? objectText(rootFields) : sourceText, storedComparisons };
}

export async function workspaceReleaseEvidence(scope: Scope, operation: string, request: Request) {
  if (operation !== "plan" && operation !== "check") throw new WorkspaceEngineError(404, "release_evidence_operation_not_found");
  const requestBytes = operation === "plan" ? WORKSPACE_RELEASE_EVIDENCE_PLAN_BYTES : WORKSPACE_RELEASE_EVIDENCE_CHECK_BYTES;
  let rootFields = new Map<string, string>();
  let sourceText = "";
  const body = await readInstructionJson(request, input => {
    sourceText = input;
    if (operation === "plan") return parseJsonWithUniqueKeys(input);
    const { value, fields } = parseJsonWithRootFields(input);
    rootFields = fields;
    return value;
  }, requestBytes);
  const worker = () => prepareEvalWorkerRequest(operation === "plan" ? "/v1/release/evidence/plan" : "/v1/release/evidence/check", {
    origin: process.env.OPEN_EVALS_ENGINE_ORIGIN, token: process.env.OPEN_EVALS_ENGINE_TOKEN, signal: request.signal,
  }, { prefix: "release_evidence", requestBytes, responseBytes: ENGINE_RECORD_BYTES, timeoutMs: operation === "plan" ? 20_000 : 123_000 },
  (text: string) => text);

  let raw: string;
  if (operation === "plan") {
    const draft = readWorkspaceReleaseEvidenceDraft(body);
    raw = await worker()(sourceText);
    readWorkspaceReleaseEvidencePlan(raw, draft);
  } else {
    const check = readWorkspaceReleaseEvidenceCheck(body);
    const { expanded, storedComparisons } = await resolveComparisons(sourceText, rootFields, scope, check.selections);
    raw = await worker()(expanded);
    readWorkspaceReleaseEvidenceReport(raw, check, storedComparisons);
  }
  return new Response(raw, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
