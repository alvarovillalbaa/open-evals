import { isDeepStrictEqual } from "node:util";
import { stableHash, textHash } from "./hash.ts";
import { parseJsonWithUniqueKeys } from "./strict-json.ts";
import { completeReleaseEvidence, readSystemRuntimeIdentity, readSystemStudyPlan, replaySystemStudy, replaySystemStudyCheckpoint,
  SYSTEM_RELEASE_INPUT_BYTES, systemStudyPlanFingerprint, verifySystemStudyRelease,
  type createSystemStudyRelease, type SystemArtifact } from "./system-run.ts";
import { isEngineRunId, readWorkspaceExecutionRow, WorkspaceEngineError } from "./workspace-engine-run.ts";

export const WORKSPACE_SYSTEM_STUDY_BYTES = SYSTEM_RELEASE_INPUT_BYTES;
export const WORKSPACE_SYSTEM_STUDY_IMPORT_BYTES = 2 * WORKSPACE_SYSTEM_STUDY_BYTES + 32 * 1024;
export const WORKSPACE_SYSTEM_STUDY_STEP_BYTES = 12 * 1024 * 1024;
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const isSystemStudyIdentity = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);

type Body = Record<string, unknown>;
const isObject = (value: unknown): value is Body => Boolean(value && typeof value === "object" && !Array.isArray(value));
const fields = (value: unknown, keys: string[]): value is Body => isObject(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const invalid = (code: string) => new WorkspaceEngineError(422, code);

export function readWorkspaceSystemStudyDraft(value: unknown) {
  if (!isObject(value) || !fields(value, ["schemaVersion", "datasetVersionId", "rowIds", "plan",
    ...["calibration", "maxSteps"].filter(key => Object.hasOwn(value, key))]) ||
    value.schemaVersion !== "workspace-system-study-draft-v1" || !isSystemStudyIdentity(value.datasetVersionId) ||
    !Array.isArray(value.rowIds) || value.rowIds.length < 1 || value.rowIds.length > 32 ||
    !value.rowIds.every(isSystemStudyIdentity) || new Set(value.rowIds).size !== value.rowIds.length ||
    !isObject(value.plan) || Object.hasOwn(value.plan, "cases")) throw invalid("system_study_draft_invalid");
  const { datasetVersionId, rowIds, plan, calibration, maxSteps } = value;
  if (Object.hasOwn(value, "maxSteps") && (typeof maxSteps !== "number" || !Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 64)) {
    throw invalid("system_study_draft_invalid");
  }
  try {
    return { datasetVersionId, rowIds, plan: readSystemStudyPlan({ ...plan, cases: rowIds.map(caseId => ({ caseId, input: null })) }),
      ...(calibration === undefined ? {} : { calibration }), ...(maxSteps === undefined ? {} : { maxSteps: maxSteps as number }) };
  } catch {
    throw invalid("system_study_draft_invalid");
  }
}

type StudyDraft = ReturnType<typeof readWorkspaceSystemStudyDraft>;
type StudyPlan = ReturnType<typeof readSystemStudyPlan>;

function sealStudyRequest(draft: StudyDraft, cases: StudyPlan["cases"]) {
  const plan = readSystemStudyPlan({ ...draft.plan, cases });
  return { plan, expectedStudyFingerprint: systemStudyPlanFingerprint(plan),
    ...(draft.calibration === undefined ? {} : { calibration: draft.calibration }),
    ...(draft.maxSteps === undefined ? {} : { maxSteps: draft.maxSteps }) };
}

export function prepareWorkspaceSystemStudyRequest(draft: StudyDraft, snapshot: Parameters<typeof readWorkspaceExecutionRow>[1]) {
  const cases = draft.rowIds.map(caseId => ({ caseId, input: readWorkspaceExecutionRow({
    datasetVersionId: draft.datasetVersionId, rowId: caseId,
  }, snapshot, "system") }));
  try { return sealStudyRequest(draft, cases); }
  catch { throw invalid("system_study_dataset_input_invalid"); }
}

export function readWorkspaceSystemStudyAdmission(raw: unknown, request: ReturnType<typeof sealStudyRequest>, sourcePin?: string) {
  try {
    const { plan, expectedStudyFingerprint, maxSteps } = request;
    if (!isObject(raw) || typeof raw.invocationLimit !== "number" || !Number.isSafeInteger(raw.invocationLimit) ||
      raw.invocationLimit < 2 * plan.cases.length || raw.invocationLimit > plan.maximumInvocations) throw new Error();
    const runtime = Object.hasOwn(raw, "runtimeIdentity") ? readSystemRuntimeIdentity(raw.runtimeIdentity) : undefined;
    if (sourcePin !== undefined && runtime?.sourceManifestSha256 !== sourcePin) throw new Error();
    const totalSteps = plan.cases.length + ("repeatability" in plan ? plan.repeatability.length : 0);
    const expected = { schema: "open-evals-system-study-preflight-v1", studyFingerprint: expectedStudyFingerprint,
      systemId: plan.systemId, baselineBindingFingerprint: plan.baselineBindingFingerprint,
      candidateBindingFingerprint: plan.candidateBindingFingerprint, caseCount: plan.cases.length,
      invocationLimit: raw.invocationLimit, maximumInvocations: plan.maximumInvocations,
      calibration: ("calibration" in plan ? plan.calibration ?? [] : []).map(pin => ({ ...pin, decision: "pass" })),
      ...(maxSteps === undefined ? {} : { totalSteps, completedSteps: 0, newSteps: Math.min(totalSteps, maxSteps) }),
      ...(runtime ? { runtimeIdentity: runtime } : {}) };
    if (!isDeepStrictEqual(raw, expected)) throw new Error();
    return expected;
  } catch {
    throw new WorkspaceEngineError(502, "system_study_preflight_response_invalid");
  }
}

export function readWorkspaceSystemStudyPreflight(value: unknown, draft: StudyDraft) {
  if (!fields(value, ["schemaVersion", "datasetVersionId", "datasetFingerprint", "request", "admission"]) ||
    value.schemaVersion !== "workspace-system-study-preflight-v1" || value.datasetVersionId !== draft.datasetVersionId ||
    !sha(value.datasetFingerprint) || !isObject(value.request)) throw invalid("system_study_preflight_invalid");
  const { cases } = readSystemStudyPlan(value.request.plan);
  if (!isDeepStrictEqual(cases.map(entry => entry.caseId), draft.rowIds)) throw invalid("system_study_preflight_invalid");
  const request = sealStudyRequest(draft, cases);
  if (!isDeepStrictEqual(value.request, request)) throw invalid("system_study_preflight_invalid");
  const admission = readWorkspaceSystemStudyAdmission(value.admission, request);
  return { datasetVersionId: draft.datasetVersionId, datasetFingerprint: value.datasetFingerprint, request, admission };
}

export function readWorkspaceSystemStudyStepIdentity(studyId: unknown, indexText: unknown) {
  if (!isEngineRunId(studyId) || typeof indexText !== "string" || !/^(0|[1-9]\d?)$/.test(indexText) || Number(indexText) >= 64) {
    throw invalid("system_study_step_identity_invalid");
  }
  const index = Number(indexText);
  const raw = textHash(JSON.stringify(["workspace-system-study-step-v1", studyId, index]), 32);
  const executionId = [raw.slice(0, 8), raw.slice(8, 12), raw.slice(12, 16), raw.slice(16, 20), raw.slice(20)].join("-");
  return { studyId, index, executionId };
}

const pinnedStudyFields = ["schemaVersion", "draft", "expectedDatasetFingerprint", "expectedStudyFingerprint", "workerSourceSha256"];

function readWorkspaceSystemStudyPins(value: Body, error: string) {
  if (!sha(value.expectedDatasetFingerprint) || !sha(value.expectedStudyFingerprint) ||
      (value.workerSourceSha256 !== null && !sha(value.workerSourceSha256))) throw invalid(error);
  const draft = readWorkspaceSystemStudyDraft(value.draft);
  if (draft.maxSteps !== undefined && draft.maxSteps !== 1) throw invalid(error);
  return { draft, expectedDatasetFingerprint: value.expectedDatasetFingerprint,
    expectedStudyFingerprint: value.expectedStudyFingerprint, workerSourceSha256: value.workerSourceSha256 };
}

export function readWorkspaceSystemStudyStep(value: unknown, index: number) {
  const error = "system_study_step_request_invalid";
  if (!fields(value, [...pinnedStudyFields, "checkpointFingerprint"]) || value.schemaVersion !== "workspace-system-study-step-v1" ||
    (index === 0 ? value.checkpointFingerprint !== null : !sha(value.checkpointFingerprint))) {
    throw invalid(error);
  }
  return { ...readWorkspaceSystemStudyPins(value, error),
    checkpointFingerprint: value.checkpointFingerprint as string | null };
}

export function readWorkspaceSystemStudyFinalization(value: unknown) {
  const error = "system_study_finalization_invalid";
  if (!fields(value, [...pinnedStudyFields, "expectedTerminalFingerprint"]) ||
      value.schemaVersion !== "workspace-system-study-finalize-v1" || !sha(value.expectedTerminalFingerprint)) throw invalid(error);
  return { ...readWorkspaceSystemStudyPins(value, error), expectedTerminalFingerprint: value.expectedTerminalFingerprint };
}

export function workspaceSystemStudyContextFingerprint(datasetFingerprint: string, studyFingerprint: string,
  workerSourceSha256: string | null, calibration: unknown) {
  return stableHash([datasetFingerprint, studyFingerprint, workerSourceSha256, calibration ?? null], 64);
}

export function workspaceSystemStudyStepCount(plan: StudyPlan) {
  return plan.cases.length + ("repeatability" in plan ? plan.repeatability.length : 0);
}

type StepParent = ReturnType<typeof replaySystemStudyCheckpoint>;

export function verifyWorkspaceSystemStudyStep(value: unknown, plan: StudyPlan, index: number,
  workerSourceSha256?: string, parent?: StepParent) {
  const total = workspaceSystemStudyStepCount(plan);
  const completedSteps = index + 1;
  if (completedSteps > total || (parent && parent.completedSteps !== index)) throw new Error("System study step is out of order");
  const terminal = completedSteps === total;
  const checkpoint = !terminal && isObject(value) ? replaySystemStudyCheckpoint(plan, value, value.fingerprint) : undefined;
  const record = checkpoint ?? replaySystemStudy(value, systemStudyPlanFingerprint(plan));
  if (!terminal && checkpoint?.completedSteps !== completedSteps) throw new Error("System study step advanced by the wrong amount");
  const runtime = record.sources.baseline[0].runtime;
  if (workerSourceSha256 !== undefined && runtime?.sourceManifestSha256 !== workerSourceSha256) {
    throw new Error("System study worker source pin mismatch");
  }
  for (const arm of ["baseline", "candidate"] as const) {
    if (record.sources[arm].some(artifact => !isDeepStrictEqual(artifact.runtime, runtime)) ||
      parent?.sources[arm].some((artifact, offset) => record.sources[arm][offset]?.fingerprint !== artifact.fingerprint)) {
      throw new Error("System study step changed its runtime or retained cases");
    }
  }
  if (parent?.repeatability && Object.entries(parent.repeatability).some(([id, artifact]) =>
    !isDeepStrictEqual(record.repeatability?.[id], artifact))) throw new Error("System study step changed its retained repeatability");
  return { record, checkpoint, completedSteps, totalSteps: total, fingerprint: record.fingerprint };
}

export interface SystemStudyEvidence {
  systemId: string;
  planFingerprint: string;
  recordFingerprint: string;
  decision: "pass" | "fail";
}

export interface WorkspaceSystemStudyEvidence extends SystemStudyEvidence {
  evidenceJson: string;
  artifactSha256: string;
}

export function readWorkspaceSystemStudyPacket(evidenceJson: unknown) {
  if (typeof evidenceJson !== "string" || !evidenceJson.length) throw invalid("system_study_evidence_invalid");
  if (Buffer.byteLength(evidenceJson) > WORKSPACE_SYSTEM_STUDY_BYTES) {
    throw new WorkspaceEngineError(413, "system_study_evidence_too_large");
  }
  try {
    const packet: unknown = parseJsonWithUniqueKeys(evidenceJson);
    const calibrated = isObject(packet) && Object.hasOwn(packet, "calibration");
    if (!fields(packet, ["record", "sources", "expected_plan_fingerprint", "expected_record_fingerprint",
      ...(calibrated ? ["calibration"] : [])]) || !fields(packet.sources, ["study"]) ||
      !isObject(packet.sources.study) || !isObject(packet.record)) throw new Error();
    const { record, sources, calibration } = packet;
    const { systemId, planFingerprint, fingerprint: recordFingerprint, decision } = record;
    if (!isSystemStudyIdentity(systemId) || !sha(planFingerprint) || !sha(recordFingerprint) ||
      (decision !== "pass" && decision !== "fail") || typeof record.schema !== "string" ||
      !/^open-evals-system-study-release-v[1-4]$/.test(record.schema) ||
      planFingerprint !== packet.expected_plan_fingerprint || recordFingerprint !== packet.expected_record_fingerprint) throw new Error();
    const study = readSystemStudyPlan(packet.sources.study.study);
    if (study.systemId !== systemId || systemStudyPlanFingerprint(study) !== planFingerprint) throw new Error();
    const evidence: WorkspaceSystemStudyEvidence = { evidenceJson, artifactSha256: textHash(evidenceJson, 64),
      systemId, planFingerprint, recordFingerprint, decision };
    return { evidence, cases: study.cases, verification: { record, sources, expectedPlanFingerprint: planFingerprint,
      ...(calibrated ? { calibration } : {}) } };
  } catch {
    throw invalid("system_study_evidence_invalid");
  }
}

export function readWorkspaceSystemStudyImport(value: unknown) {
  if (!fields(value, ["schemaVersion", "workspaceId", "datasetVersionId", "rows", "evidenceJson"]) ||
      value.schemaVersion !== "workspace-system-study-import-v1" || !isSystemStudyIdentity(value.workspaceId) ||
      !isSystemStudyIdentity(value.datasetVersionId) || !Array.isArray(value.rows)) throw invalid("system_study_import_invalid");
  const { workspaceId, datasetVersionId } = value;
  const packet = readWorkspaceSystemStudyPacket(value.evidenceJson);
  if (value.rows.length !== packet.cases.length) throw invalid("system_study_case_mapping_invalid");
  const rows = value.rows.map((entry, index) => {
    if (!fields(entry, ["caseId", "rowId"]) || entry.caseId !== packet.cases[index].caseId ||
        !isSystemStudyIdentity(entry.rowId)) throw invalid("system_study_case_mapping_invalid");
    return { caseId: packet.cases[index].caseId, rowId: entry.rowId };
  });
  if (new Set(rows.map(row => row.rowId)).size !== rows.length) throw invalid("system_study_case_mapping_invalid");
  return { workspaceId, datasetVersionId, rows, ...packet };
}

export function projectWorkspaceSystemStudyReview(saved: WorkspaceSystemStudyEvidence & {
  datasetVersionId: string; rows: { caseId: string; rowId: string }[]; fingerprint: string;
}) {
  const { evidence, verification } = readWorkspaceSystemStudyPacket(saved.evidenceJson);
  const { fingerprint: reportFingerprint, ...reportBody } = verification.record;
  const report = verification.record as unknown as Awaited<ReturnType<typeof createSystemStudyRelease>>;
  const study = replaySystemStudy(verification.sources.study, evidence.planFingerprint);
  if (reportFingerprint !== textHash(JSON.stringify(reportBody), 64) || study.fingerprint !== report.studyRecordFingerprint ||
      evidence.recordFingerprint !== saved.recordFingerprint || evidence.planFingerprint !== saved.planFingerprint ||
      evidence.artifactSha256 !== saved.artifactSha256 || evidence.systemId !== saved.systemId || evidence.decision !== saved.decision ||
      saved.rows.length !== study.study.cases.length) throw invalid("system_study_review_invalid");
  function status(artifact: SystemArtifact): "pass" | "fail" | "unavailable" {
    return completeReleaseEvidence(artifact) ? artifact.run.evaluation.passed ? "pass" : "fail" : "unavailable";
  }
  function reviewDecision(value: string) {
    const decision = (["pass", "fail", "unavailable", "missing", "inconclusive"] as const).find(item => item === value);
    if (decision === undefined) throw invalid("system_study_review_invalid");
    return decision;
  }
  const cases = study.study.cases.map(({ caseId }, index) => {
    const row = saved.rows[index];
    if (row.caseId !== caseId) throw invalid("system_study_review_invalid");
    return { caseId, rowId: row.rowId, baseline: status(study.sources.baseline[index]), candidate: status(study.sources.candidate[index]) };
  });
  return { systemId: saved.systemId, datasetVersionId: saved.datasetVersionId, decision: saved.decision,
    archiveFingerprint: saved.fingerprint, studyFingerprint: saved.planFingerprint, reportFingerprint: saved.recordFingerprint,
    terminalFingerprint: study.fingerprint, reasons: report.reasons ?? [], cases,
    calibration: (report.calibration ?? []).map(({ checkId, stage, decision, qualificationFingerprint }) =>
      ({ checkId, stage, decision: reviewDecision(decision), qualificationFingerprint })),
    repeatability: (report.repeatability ?? []).map(({ id, caseId, decision, recordFingerprint }) =>
      ({ id, caseId, decision: reviewDecision(decision), recordFingerprint })),
  };
}

export async function verifyWorkspaceSystemStudy(packet: ReturnType<typeof readWorkspaceSystemStudyPacket>,
  verify?: Parameters<typeof verifySystemStudyRelease>[1]) {
  try {
    return await verifySystemStudyRelease(packet.verification, verify);
  } catch (error) {
    if (error instanceof WorkspaceEngineError) throw error;
    throw invalid("system_study_replay_failed");
  }
}
