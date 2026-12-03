import { isDeepStrictEqual } from "node:util";
import { isEngineRunId, readWorkspaceExecutionRow, readWorkspaceReleaseSelections, WorkspaceEngineError } from "./workspace-engine-run.ts";
import { readSystemArtifactRequest, readSystemReleasePlan, readSystemSuiteCalibrationPins, readSystemSuiteCalibrationSources,
  replaySystemArtifact, type SystemArtifactRequest } from "./system-run.ts";
import { parseJsonWithUniqueKeys } from "./strict-json.ts";
import type { JsonValue } from "./types";
import { readSystemSuiteCostPolicy, readSystemSuiteLatencyLimits, readSystemSuiteTokenLimits, SYSTEM_SUITE_MAX_BATCH } from "./system-suite-batch.ts";
import { stableHash, textHash } from "./hash.ts";

export type WorkspaceSystemDraft = {
  runId: string;
  datasetVersionId: string;
  rowId: string;
  systemId: string;
  bindingFingerprint: string;
} & (
  { schemaVersion: "workspace-system-run-request-v1" } |
  { schemaVersion: "workspace-system-run-request-v2"; expectedInputFingerprint: string } |
  { schemaVersion: "workspace-system-run-request-v3"; expectedInputFingerprint: string; caseId: string }
);

const systemId = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const sha = /^[a-f0-9]{64}$/;
const sourceId = (value: unknown): value is string =>
  typeof value === "string" && Boolean(value.trim()) && !value.includes("\0") && Buffer.byteLength(value) <= 512;

export function readWorkspaceSystemDraft(value: unknown): WorkspaceSystemDraft {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new WorkspaceEngineError(422, "system_request_invalid");
  const input = value as Record<string, unknown>;
  const { schemaVersion, runId, datasetVersionId, rowId, systemId: id, bindingFingerprint, expectedInputFingerprint, caseId } = input;
  const externalCase = schemaVersion === "workspace-system-run-request-v3";
  const pinned = externalCase || schemaVersion === "workspace-system-run-request-v2";
  if (Object.keys(input).length !== (externalCase ? 8 : pinned ? 7 : 6) || (!pinned && schemaVersion !== "workspace-system-run-request-v1")
    || !isEngineRunId(runId)
    || !sourceId(datasetVersionId) || typeof rowId !== "string" || !systemId.test(rowId) ||
    typeof id !== "string" || !systemId.test(id) || typeof bindingFingerprint !== "string" || !sha.test(bindingFingerprint)) {
    throw new WorkspaceEngineError(422, "system_request_invalid");
  }
  const selection = { runId, datasetVersionId, rowId, systemId: id, bindingFingerprint };
  if (pinned) {
    if (typeof expectedInputFingerprint !== "string" || !sha.test(expectedInputFingerprint)) {
      throw new WorkspaceEngineError(422, "system_request_invalid");
    }
    if (externalCase) {
      if (typeof caseId !== "string" || !systemId.test(caseId)) throw new WorkspaceEngineError(422, "system_request_invalid");
      return { schemaVersion, ...selection, expectedInputFingerprint, caseId };
    }
    return { schemaVersion, ...selection, expectedInputFingerprint };
  }
  return { schemaVersion, ...selection };
}

export function prepareWorkspaceSystemCase(draft: WorkspaceSystemDraft, snapshot: {
  dataset: { kind: string }; version: { id: string }; rows: Array<{ id: string; input: JsonValue; reviewStatus: string }>
}) {
  const input = readWorkspaceExecutionRow(draft, snapshot, "system");
  let request: SystemArtifactRequest;
  try {
    request = readSystemArtifactRequest({ systemId: draft.systemId, bindingFingerprint: draft.bindingFingerprint,
      caseId: "caseId" in draft ? draft.caseId : draft.rowId, input });
  } catch { throw new WorkspaceEngineError(422, "system_dataset_input_invalid"); }
  if ("expectedInputFingerprint" in draft &&
      stableHash(request.input, 64) !== draft.expectedInputFingerprint) {
    throw new WorkspaceEngineError(409, "system_dataset_input_pin_mismatch");
  }
  return request;
}

export function requireWorkspaceSystemGrant(raw: string | undefined, workspaceId: string,
  draft: Pick<WorkspaceSystemDraft, "systemId" | "bindingFingerprint">) {
  let items: unknown;
  try { items = raw && Buffer.byteLength(raw) <= 64 * 1024 ? parseJsonWithUniqueKeys(raw) : undefined; } catch { /* Invalid configuration. */ }
  if (!Array.isArray(items) || items.length > 128) throw new WorkspaceEngineError(503, "system_grants_not_configured");
  let authorized = false;
  for (const grant of items) {
    if (!grant || typeof grant !== "object" || Array.isArray(grant) || Object.keys(grant).length !== 3 ||
      !sourceId(grant.workspaceId) || typeof grant.systemId !== "string" || !systemId.test(grant.systemId) ||
      typeof grant.bindingFingerprint !== "string" || !sha.test(grant.bindingFingerprint)) {
      throw new WorkspaceEngineError(503, "system_grants_not_configured");
    }
    if (grant.workspaceId === workspaceId && grant.systemId === draft.systemId &&
      grant.bindingFingerprint === draft.bindingFingerprint) authorized = true;
  }
  if (!authorized) throw new WorkspaceEngineError(403, "system_binding_not_granted");
}

export function verifySystemWorkerResponse(raw: string, request: SystemArtifactRequest, expectedSourceManifestSha256?: string) {
  try {
    const artifact = replaySystemArtifact(parseJsonWithUniqueKeys(raw));
    if (!isDeepStrictEqual(artifact.request, request) || (expectedSourceManifestSha256 !== undefined &&
        artifact.runtime?.sourceManifestSha256 !== expectedSourceManifestSha256)) throw new Error("Unrelated system result");
    return artifact;
  } catch { throw new WorkspaceEngineError(502, "system_response_invalid"); }
}

export const WORKSPACE_SYSTEM_ARCHIVE_BYTES = 12 * 1024 * 1024;
export const WORKSPACE_SYSTEM_ARCHIVE_IMPORT_BYTES = 2 * WORKSPACE_SYSTEM_ARCHIVE_BYTES + 8192;

export function readWorkspaceSystemArchiveImport(value: unknown) {
  const invalid = () => new WorkspaceEngineError(422, "system_archive_request_invalid");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const { schemaVersion, workspaceId, datasetVersionId, rowId, expectedArtifactFingerprint, artifactJson } =
    value as Record<string, unknown>;
  if (Object.keys(value).length !== 6 || schemaVersion !== "workspace-system-archive-import-v1"
      || !sourceId(workspaceId) || !sourceId(datasetVersionId) || typeof rowId !== "string" || !systemId.test(rowId)
      || typeof expectedArtifactFingerprint !== "string" || !sha.test(expectedArtifactFingerprint)
      || typeof artifactJson !== "string" || !artifactJson || Buffer.byteLength(artifactJson) > WORKSPACE_SYSTEM_ARCHIVE_BYTES) {
    throw invalid();
  }
  let artifact;
  try { artifact = replaySystemArtifact(parseJsonWithUniqueKeys(artifactJson)); }
  catch { throw new WorkspaceEngineError(422, "system_archive_artifact_invalid"); }
  if (artifact.fingerprint !== expectedArtifactFingerprint) throw new WorkspaceEngineError(409, "system_archive_pin_mismatch");
  return { workspaceId, datasetVersionId, rowId, artifactJson, artifactSha256: textHash(artifactJson, 64),
    artifactFingerprint: artifact.fingerprint, request: artifact.request };
}

export type WorkspaceSystemArchiveImport = ReturnType<typeof readWorkspaceSystemArchiveImport>;

export function readWorkspaceSystemRelease(value: unknown) {
  const invalid = () => new WorkspaceEngineError(422, "system_release_request_invalid");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const { schemaVersion, plan: rawPlan, runs, calibration, repeatabilityRuns } = value as Record<string, unknown>;
  if (Object.keys(value).some(key => !["schemaVersion", "plan", "runs", "calibration", "repeatabilityRuns"].includes(key))
    || schemaVersion !== "workspace-system-release-request-v1" || !Array.isArray(runs)) {
    throw invalid();
  }
  let plan;
  try { plan = readSystemReleasePlan(rawPlan); } catch { throw invalid(); }
  const selections = readWorkspaceReleaseSelections(runs, plan.cases.map(({ caseId }) => caseId), "system");
  const studies: { planFingerprint: string; candidateRunId: string; executionId: string }[] = [];
  if (Object.hasOwn(value, "repeatabilityRuns")) {
    if (!("repeatability" in plan) || !plan.repeatability || !repeatabilityRuns
      || typeof repeatabilityRuns !== "object" || Array.isArray(repeatabilityRuns)) throw invalid();
    for (const [planFingerprint, executionId] of Object.entries(repeatabilityRuns)) {
      const pin = plan.repeatability.find(pin => pin.planFingerprint === planFingerprint);
      const candidate = pin && selections.find(selection => selection.caseId === pin.caseId);
      if (!candidate || !isEngineRunId(executionId)) throw invalid();
      studies.push({ planFingerprint, executionId, candidateRunId: candidate.candidateRunId });
    }
  }
  return { plan, calibration, runs: selections, studies };
}

const suiteInvalid = () => new WorkspaceEngineError(422, "system_suite_request_invalid");
const suiteId = (value: unknown): value is string => typeof value === "string" && systemId.test(value);
const suiteRate = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 100;
function suiteFields(value: unknown, keys: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw suiteInvalid();
  return value as Record<string, unknown>;
}

export const WORKSPACE_SUITE_PLAN_BYTES = 512 * 1024;
export const WORKSPACE_REPEATABILITY_RECORD_BYTES = 12 * 1024 * 1024;

export interface WorkspaceRepeatabilityRun {
  executionId: string;
  sourceRunId: string;
  planFingerprint: string;
}

export interface WorkspaceRepeatabilityPin {
  sourceRunId: string;
  planFingerprint: string;
  recordFingerprint: string;
}

export function readWorkspaceSystemRepeatabilityRequest(value: unknown) {
  try {
    const request = suiteFields(value, ["planFingerprint", "recordFingerprint", "record"]);
    return { ...readRepeatabilityPins(request), record: request.record };
  } catch {
    throw new WorkspaceEngineError(422, "system_repeatability_request_invalid");
  }
}

function readRepeatabilityPins(value: Record<string, unknown>) {
  const { planFingerprint, recordFingerprint } = value;
  if (typeof planFingerprint !== "string" || !sha.test(planFingerprint) ||
      typeof recordFingerprint !== "string" || !sha.test(recordFingerprint)) throw suiteInvalid();
  return { planFingerprint, recordFingerprint };
}

export function readWorkspaceSystemSuiteDraft(value: unknown) {
  const schema = (value as { schemaVersion?: unknown } | null)?.schemaVersion;
  const configured = schema === "workspace-system-suite-draft-v5";
  const mixed = schema === "workspace-system-suite-draft-v4" ||
    configured && Object.hasOwn(value as object, "harborDatasets");
  const qualified = schema === "workspace-system-suite-draft-v3" ||
    (mixed || configured) && Object.hasOwn(value as object, "repeatability");
  const batched = schema === "workspace-system-suite-draft-v2" || schema === "workspace-system-suite-draft-v3" ||
    (mixed || configured) && Object.hasOwn(value as object, "stopPolicy");
  const { schemaVersion, executionId, maximumInvocations, agents, policy, stopPolicy, repeatability, harborDatasets, aggregation } =
    suiteFields(value, ["schemaVersion", "executionId", "maximumInvocations", "agents", "policy",
      ...(batched ? ["stopPolicy"] : []), ...(qualified ? ["repeatability"] : []), ...(mixed ? ["harborDatasets"] : []),
      ...(configured ? ["aggregation"] : [])]);
  if ((!batched && !mixed && !configured && schemaVersion !== "workspace-system-suite-draft-v1") ||
    qualified && !batched || !isEngineRunId(executionId) ||
    typeof maximumInvocations !== "number" || !Number.isSafeInteger(maximumInvocations) || maximumInvocations < 1 ||
    !Array.isArray(agents) || !agents.length || agents.length > 16) throw suiteInvalid();
  const stop = batched ? readWorkspaceSuiteStopPolicy(stopPolicy) : undefined;
  const aggregationPolicy = configured ? suiteFields(aggregation, [
    "row", "task", "dataset", "agent", "cross_agent",
    ...(aggregation && Object.hasOwn(aggregation, "task_groups") ? ["task_groups"] : []),
  ]) : undefined;
  const { overallThreshold, ciThreshold, criticalityThresholds } = suiteFields(policy,
    ["overallThreshold", "ciThreshold", "criticalityThresholds"]);
  if (!suiteRate(overallThreshold) || !suiteRate(ciThreshold) || !criticalityThresholds ||
    typeof criticalityThresholds !== "object" || Array.isArray(criticalityThresholds) ||
    Object.entries(criticalityThresholds).some(([key, rate]) => !["critical", "high", "standard"].includes(key) || !suiteRate(rate))) {
    throw suiteInvalid();
  }
  let totalDatasets = 0, totalRows = 0;
  const systemIds = new Set<string>();
  const groups = agents.map(raw => {
    const { systemId, bindingFingerprint, riskProfile, evalSetThreshold, datasetPassRateThreshold, datasets } =
      suiteFields(raw, ["systemId", "bindingFingerprint", "riskProfile", "evalSetThreshold", "datasetPassRateThreshold", "datasets"]);
    if (!suiteId(systemId) || systemIds.has(systemId) || typeof bindingFingerprint !== "string" || !sha.test(bindingFingerprint) ||
      typeof riskProfile !== "string" || !["critical_risk", "high_risk", "low_medium_risk_default"].includes(riskProfile) ||
      !suiteRate(evalSetThreshold) || !suiteRate(datasetPassRateThreshold) ||
      !Array.isArray(datasets) || !datasets.length || (totalDatasets += datasets.length) > 16) throw suiteInvalid();
    systemIds.add(systemId);
    const datasetIds = new Set<string>(), seenRows = new Set<string>();
    return { systemId, bindingFingerprint, riskProfile, evalSetThreshold, datasetPassRateThreshold, datasets: datasets.map(raw => {
      const { id, datasetVersionId, threshold, rowIds } = suiteFields(raw, ["id", "datasetVersionId", "threshold", "rowIds"]);
      if (!suiteId(id) || datasetIds.has(id) || !sourceId(datasetVersionId) || !suiteRate(threshold) ||
        !Array.isArray(rowIds) || !rowIds.length || (totalRows += rowIds.length) > 128) throw suiteInvalid();
      datasetIds.add(id);
      const rows = rowIds.map(rowId => {
        if (!suiteId(rowId) || seenRows.has(rowId)) throw suiteInvalid();
        seenRows.add(rowId);
        return rowId;
      });
      return { id, datasetVersionId, threshold, rowIds: rows };
    }) };
  });
  const requirements = qualified ? readWorkspaceSuiteRepeatability(repeatability, systemIds) : undefined;
  const harbor = mixed ? readWorkspaceSuiteHarborDatasets(harborDatasets,
    new Map(groups.map(agent => [agent.systemId, {
      datasets: new Set(agent.datasets.map(dataset => dataset.id)),
      rows: new Set(agent.datasets.flatMap(dataset => dataset.rowIds)),
    }])), 16 - totalDatasets, 128 - totalRows, configured) : undefined;
  return { schemaVersion, executionId, maximumInvocations, agents: groups, ...(stop ? { stopPolicy: stop } : {}),
    ...(requirements ? { repeatability: requirements } : {}), ...(harbor ? { harborDatasets: harbor } : {}),
    ...(aggregationPolicy ? { aggregation: aggregationPolicy } : {}),
    policy: { overallThreshold, ciThreshold, criticalityThresholds: criticalityThresholds as Record<string, number> } };
}

function readWorkspaceSuiteHarborDatasets(value: unknown, manifests: Map<string, { datasets: Set<string>; rows: Set<string> }>,
  remainingDatasets: number, remainingRows: number, configured: boolean) {
  if (!Array.isArray(value) || !value.length || value.length > remainingDatasets) throw suiteInvalid();
  const seenSources = new Set<string>();
  return value.map(raw => {
    const { systemId, id, threshold, taskCount, planFingerprint, sourceFingerprint, taskIds } =
      suiteFields(raw, ["systemId", "id", "threshold", "taskCount", "planFingerprint", "sourceFingerprint",
        ...(configured ? ["taskIds"] : [])]);
    const manifest = typeof systemId === "string" ? manifests.get(systemId) : undefined;
    if (typeof systemId !== "string" || !manifest || !suiteId(id) || manifest.datasets.has(id) || !suiteRate(threshold) ||
      typeof taskCount !== "number" || !Number.isSafeInteger(taskCount) || taskCount < 1 || (remainingRows -= taskCount) < 0 ||
      typeof planFingerprint !== "string" || !sha.test(planFingerprint) ||
      typeof sourceFingerprint !== "string" || !sha.test(sourceFingerprint) || seenSources.has(sourceFingerprint)) throw suiteInvalid();
    const tasks = configured ? readWorkspaceHarborTaskIds(taskIds, taskCount, manifest.rows) : undefined;
    manifest.datasets.add(id);
    seenSources.add(sourceFingerprint);
    return { systemId, id, threshold, taskCount, planFingerprint, sourceFingerprint,
      ...(tasks ? { taskIds: tasks } : {}) };
  });
}

function readWorkspaceHarborTaskIds(value: unknown, count: number, seen: Set<string>) {
  if (!Array.isArray(value) || value.length !== count) throw suiteInvalid();
  return value.map((id, index) => {
    if (!suiteId(id) || seen.has(id) || index > 0 && id <= value[index - 1]) throw suiteInvalid();
    seen.add(id);
    return id;
  });
}

function readWorkspaceSuiteRepeatability(value: unknown, systemIds: Set<string>) {
  if (!Array.isArray(value) || !value.length || value.length > 16) throw suiteInvalid();
  const seen = new Set<string>();
  return value.map(raw => {
    const requirement = suiteFields(raw, ["systemId", "sourceRunId", "planFingerprint", "recordFingerprint"]);
    const { systemId, sourceRunId } = requirement;
    const pins = readRepeatabilityPins(requirement);
    if (typeof systemId !== "string" || !systemIds.has(systemId) || !isEngineRunId(sourceRunId) ||
        seen.has(pins.planFingerprint)) throw suiteInvalid();
    seen.add(pins.planFingerprint);
    return { systemId, sourceRunId, ...pins };
  });
}

function readWorkspaceSuiteStopPolicy(value: unknown) {
  const capped = Boolean(value && Object.hasOwn(value, "maximumTokens"));
  const { batchSize, stopOnUnreachableDataset, maximumTokens } = suiteFields(value,
    ["batchSize", "stopOnUnreachableDataset", ...(capped ? ["maximumTokens"] : [])]);
  if (typeof batchSize !== "number" || !Number.isSafeInteger(batchSize) || batchSize < 1 ||
      batchSize > SYSTEM_SUITE_MAX_BATCH || typeof stopOnUnreachableDataset !== "boolean" ||
      capped && (typeof maximumTokens !== "number" || !Number.isSafeInteger(maximumTokens) || maximumTokens < 0)) throw suiteInvalid();
  return { batchSize, stopOnUnreachableDataset, ...(typeof maximumTokens === "number" ? { maximumTokens } : {}) };
}

export type WorkspaceSystemSuiteDraft = ReturnType<typeof readWorkspaceSystemSuiteDraft>;

export function readWorkspaceSuiteHarborReport(value: unknown, sourceFingerprints: string[]) {
  const { expectedApprovalFingerprint, sources } = suiteFields(value, ["expectedApprovalFingerprint", "sources"]);
  if (typeof expectedApprovalFingerprint !== "string" || !sha.test(expectedApprovalFingerprint)) throw suiteInvalid();
  return { expectedApprovalFingerprint, sources: readWorkspaceSuiteHarborSources(sources, sourceFingerprints) };
}

export function readWorkspaceSuiteHarborSources(value: unknown, sourceFingerprints: string[]) {
  const indexed = suiteFields(value, sourceFingerprints);
  for (const source of Object.values(indexed)) suiteFields(source, ["plan", "sources"]);
  return indexed;
}

export function readWorkspaceSuiteComparisonSelection(value: unknown) {
  const schema = (value as { schemaVersion?: unknown } | null)?.schemaVersion;
  const timed = schema === "workspace-system-suite-comparison-selection-v5";
  const priced = schema === "workspace-system-suite-comparison-selection-v4" || timed && Object.hasOwn(value as object, "costPolicy");
  const metered = schema === "workspace-system-suite-comparison-selection-v3" ||
    (priced || timed) && Object.hasOwn(value as object, "tokenLimits");
  const qualified = schema === "workspace-system-suite-comparison-selection-v2" ||
    (metered || priced || timed) && Object.hasOwn(value as object, "calibration");
  const { baseline, candidate, maximumHarborRegressionRate, calibration, tokenLimits, costPolicy, latencyLimits } =
    suiteFields(value, ["schemaVersion", "baseline", "candidate", "maximumHarborRegressionRate",
      ...(qualified ? ["calibration"] : []), ...(metered ? ["tokenLimits"] : []), ...(priced ? ["costPolicy"] : []),
      ...(timed ? ["latencyLimits"] : [])]);
  if ((!qualified && !metered && !priced && !timed && schema !== "workspace-system-suite-comparison-selection-v1") ||
      !suiteRate(maximumHarborRegressionRate)) throw suiteInvalid();
  function readArm(raw: unknown) {
    const { executionId, ...cursor } = suiteFields(raw, ["executionId", "expectedApprovalFingerprint", "expectedCheckpointFingerprint"]);
    if (!isEngineRunId(executionId)) throw suiteInvalid();
    return { executionId, ...readWorkspaceSuiteCursor(cursor) };
  }
  const before = readArm(baseline), after = readArm(candidate);
  if (before.executionId === after.executionId) throw suiteInvalid();
  try {
    return { baseline: before, candidate: after, maximumHarborRegressionRate,
      ...(metered ? { tokenLimits: readSystemSuiteTokenLimits(tokenLimits) } : {}),
      ...(priced ? { costPolicy: readSystemSuiteCostPolicy(costPolicy) } : {}),
      ...(timed ? { latencyLimits: readSystemSuiteLatencyLimits(latencyLimits) } : {}),
      ...(qualified ? { calibration: readSystemSuiteCalibrationPins(calibration) } : {}) };
  } catch { throw suiteInvalid(); }
}

export function readWorkspaceSuiteComparisonRequest(value: unknown) {
  const hasCalibration = Boolean(value && Object.hasOwn(value, "calibration"));
  const { selection, expectedComparisonFingerprint, sources, calibration } =
    suiteFields(value, ["selection", "expectedComparisonFingerprint", "sources", ...(hasCalibration ? ["calibration"] : [])]);
  if (typeof expectedComparisonFingerprint !== "string" || !sha.test(expectedComparisonFingerprint)) throw suiteInvalid();
  const { baseline, candidate } = suiteFields(sources, ["baseline", "candidate"]);
  const selected = readWorkspaceSuiteComparisonSelection(selection);
  try {
    return { selection: selected, expectedComparisonFingerprint, sources: { baseline, candidate },
      calibration: readSystemSuiteCalibrationSources(selected.calibration, calibration) };
  } catch { throw suiteInvalid(); }
}

function reviewText({ disposition, rationale }: Record<string, unknown>) {
  if ((disposition !== "accept" && disposition !== "reject" && disposition !== "investigate") ||
    typeof rationale !== "string" || !rationale.trim() || rationale.includes("\0") ||
    Buffer.byteLength(rationale) > 4096) throw suiteInvalid();
  return { disposition, rationale };
}

function reviewComparison(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw suiteInvalid();
  const record = value as Record<string, unknown>;
  const { fingerprint, ...body } = record;
  const { comparisonFingerprint, plan, decision } = body;
  if (typeof comparisonFingerprint !== "string" || !sha.test(comparisonFingerprint) ||
      typeof fingerprint !== "string" || !sha.test(fingerprint) ||
      (decision !== "pass" && decision !== "fail") || !plan || typeof plan !== "object" ||
      stableHash(plan, 64) !== comparisonFingerprint || stableHash(body, 64) !== fingerprint) throw suiteInvalid();
  return { record, comparisonFingerprint, fingerprint, decision, plan };
}

export function readWorkspaceSuiteReviewRequest(value: unknown) {
  const { reviewId, comparison, comparisonRecord, expectedComparisonRecordFingerprint, disposition, rationale } =
    suiteFields(value, ["reviewId", "comparison", "comparisonRecord", "expectedComparisonRecordFingerprint", "disposition", "rationale"]);
  const input = readWorkspaceSuiteComparisonRequest(comparison);
  const report = reviewComparison(comparisonRecord);
  if (!isEngineRunId(reviewId) || report.fingerprint !== expectedComparisonRecordFingerprint ||
      report.comparisonFingerprint !== input.expectedComparisonFingerprint) throw suiteInvalid();
  return { reviewId, input, report, ...reviewText({ disposition, rationale }) };
}

export function readWorkspaceSuiteReviewEvidence(value: unknown) {
  const { reviewId, comparison, review } = suiteFields(value, ["reviewId", "comparison", "review"]);
  const report = reviewComparison(comparison);
  const { schema, comparisonPlanFingerprint, comparisonRecordFingerprint, machineDecision, review: details, fingerprint } =
    suiteFields(review, ["schema", "comparisonPlanFingerprint", "comparisonRecordFingerprint", "machineDecision", "review", "fingerprint"]);
  const { reviewerId, disposition, rationale } = suiteFields(details, ["reviewerId", "disposition", "rationale"]);
  if (!isEngineRunId(reviewId) || typeof reviewerId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,127}$/.test(reviewerId) ||
      schema !== "open-evals-system-suite-review-v1" || comparisonPlanFingerprint !== report.comparisonFingerprint ||
      comparisonRecordFingerprint !== report.fingerprint || machineDecision !== report.decision) throw suiteInvalid();
  const body = { schema, comparisonPlanFingerprint, comparisonRecordFingerprint, machineDecision,
    review: { reviewerId, ...reviewText({ disposition, rationale }) } };
  if (typeof fingerprint !== "string" || stableHash(body, 64) !== fingerprint) throw suiteInvalid();
  return { reviewId, comparison: report.record, review: { ...body, fingerprint } };
}

export type WorkspaceSuiteReviewEvidence = ReturnType<typeof readWorkspaceSuiteReviewEvidence>;

function readWorkspaceSuiteCaseSelection(value: unknown) {
  const { kind, systemId, datasetId, caseId } = suiteFields(value, ["kind", "systemId", "datasetId", "caseId"]);
  if ((kind !== "graph" && kind !== "harbor") || !suiteId(systemId) || !suiteId(datasetId) || !suiteId(caseId)) throw suiteInvalid();
  return { kind, systemId, datasetId, caseId } as const;
}

export function readWorkspaceSuiteComparisonCaseRequest(value: unknown) {
  const { comparison, comparisonRecord, expectedComparisonRecordFingerprint, case: selection } =
    suiteFields(value, ["comparison", "comparisonRecord", "expectedComparisonRecordFingerprint", "case"]);
  const input = readWorkspaceSuiteComparisonRequest(comparison);
  const report = reviewComparison(comparisonRecord);
  if (report.fingerprint !== expectedComparisonRecordFingerprint || report.comparisonFingerprint !== input.expectedComparisonFingerprint) throw suiteInvalid();
  return { input, report, selection: readWorkspaceSuiteCaseSelection(selection) };
}

export function readWorkspaceSuiteComparisonCaseEvidence(value: unknown,
  { report, selection }: ReturnType<typeof readWorkspaceSuiteComparisonCaseRequest>) {
  const { schema, comparisonPlanFingerprint, comparisonRecordFingerprint, case: selected, baseline, candidate, fingerprint } =
    suiteFields(value, ["schema", "comparisonPlanFingerprint", "comparisonRecordFingerprint", "case", "baseline", "candidate", "fingerprint"]);
  const choice = readWorkspaceSuiteCaseSelection(selected);
  if (schema !== "open-evals-system-suite-comparison-case-v1" || comparisonPlanFingerprint !== report.comparisonFingerprint ||
      comparisonRecordFingerprint !== report.fingerprint || !isDeepStrictEqual(choice, selection) || typeof fingerprint !== "string") throw suiteInvalid();

  const plan = report.plan as { baseline?: unknown; candidate?: unknown };
  function arm(raw: unknown, side: "baseline" | "candidate") {
    const graph = choice.kind === "graph";
    const evidence = suiteFields(raw, graph
      ? ["suitePlanFingerprint", "artifactFingerprint", "binding", "inputHash", "input", "outputs", "checkDefinitions", "evaluation", "judgments"]
      : ["suitePlanFingerprint", "harborPlanFingerprint", "sourceFingerprint", "jobId", "agent", "task", "rewardRule", "passed", "trials"]);
    const { expectedPlanFingerprint } = suiteFields(plan[side], ["plan", "expectedPlanFingerprint"]);
    if (typeof expectedPlanFingerprint !== "string" || !sha.test(expectedPlanFingerprint) ||
        evidence.suitePlanFingerprint !== expectedPlanFingerprint) throw suiteInvalid();
    return evidence;
  }
  const body = { schema, comparisonPlanFingerprint, comparisonRecordFingerprint, case: choice,
    baseline: arm(baseline, "baseline"), candidate: arm(candidate, "candidate") };
  if (stableHash(body, 64) !== fingerprint) throw suiteInvalid();
  return { ...body, fingerprint };
}

export function readWorkspaceSuiteCursor(value: unknown) {
  const { expectedApprovalFingerprint, expectedCheckpointFingerprint } =
    suiteFields(value, ["expectedApprovalFingerprint", "expectedCheckpointFingerprint"]);
  if (typeof expectedApprovalFingerprint !== "string" || !sha.test(expectedApprovalFingerprint) ||
    typeof expectedCheckpointFingerprint !== "string" || !sha.test(expectedCheckpointFingerprint)) throw suiteInvalid();
  return { expectedApprovalFingerprint, expectedCheckpointFingerprint };
}

export function readWorkspaceSuiteCancellation(value: unknown) {
  const { expectedApprovalFingerprint } = suiteFields(value, ["expectedApprovalFingerprint"]);
  if (typeof expectedApprovalFingerprint !== "string" || !sha.test(expectedApprovalFingerprint)) throw suiteInvalid();
  return expectedApprovalFingerprint;
}
