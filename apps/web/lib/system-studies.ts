import { prepareSystemStudyPreflightWorker, verifyEngineCalibration } from "@open-evals/adapters";
import { createSystemStudyRelease, isEngineRunId, parseJsonWithUniqueKeys, prepareWorkspaceSystemStudyRequest,
  readWorkspaceSystemStudyDraft, readWorkspaceSystemStudyFinalization, readWorkspaceSystemStudyImport, readWorkspaceSystemStudyStepIdentity,
  requireWorkspaceSystemGrant, SYSTEM_RELEASE_INPUT_BYTES, WORKSPACE_SYSTEM_STUDY_IMPORT_BYTES,
  verifyWorkspaceSystemStudy, WorkspaceEngineError, workspaceSystemStudyContextFingerprint, workspaceSystemStudyStepCount } from "@open-evals/core";
import { getWorkspaceEngineDataset, getWorkspaceSystemStudy, getWorkspaceSystemStudyStep, saveWorkspaceSystemStudy } from "@open-evals/db";
import type { RouteAuthContext } from "./auth";
import { instructionJson, readInstructionJson } from "./instruction-request";

type StudyDraft = ReturnType<typeof readWorkspaceSystemStudyDraft>;

export function requireWorkspaceSystemStudyGrants(workspaceId: string, { plan }: StudyDraft) {
  const { systemId, baselineBindingFingerprint, candidateBindingFingerprint } = plan;
  for (const bindingFingerprint of [baselineBindingFingerprint, candidateBindingFingerprint]) {
    requireWorkspaceSystemGrant(process.env.OPEN_EVALS_SYSTEM_GRANTS, workspaceId, { systemId, bindingFingerprint });
  }
}

export async function resolveWorkspaceSystemStudy(workspaceId: string, draft: StudyDraft) {
  const { datasetVersionId } = draft;
  const dataset = await getWorkspaceEngineDataset(workspaceId, datasetVersionId);
  if (!dataset) throw new WorkspaceEngineError(404, "system_study_dataset_not_found");
  const study = prepareWorkspaceSystemStudyRequest(draft, dataset.snapshot);
  return { datasetVersionId, datasetFingerprint: dataset.fingerprint, study };
}

export async function preflightWorkspaceSystemStudy(auth: RouteAuthContext, request: Request) {
  const draft = readWorkspaceSystemStudyDraft(await readInstructionJson(request, parseJsonWithUniqueKeys, SYSTEM_RELEASE_INPUT_BYTES));
  requireWorkspaceSystemStudyGrants(auth.workspaceId, draft);
  const { datasetVersionId, datasetFingerprint, study } = await resolveWorkspaceSystemStudy(auth.workspaceId, draft);
  const preflight = prepareSystemStudyPreflightWorker({ origin: process.env.OPEN_EVALS_SYSTEM_ORIGIN,
    token: process.env.OPEN_EVALS_SYSTEM_TOKEN, workerSourceSha256: process.env.OPEN_EVALS_SYSTEM_WORKER_SOURCE_SHA256,
    signal: request.signal });
  const admission = await preflight(study);
  return instructionJson({ schemaVersion: "workspace-system-study-preflight-v1", datasetVersionId,
    datasetFingerprint, request: study, admission });
}

const calibrationVerifier = (request: Request) => (raw: string) => verifyEngineCalibration(raw, {
  origin: process.env.OPEN_EVALS_ENGINE_ORIGIN, token: process.env.OPEN_EVALS_ENGINE_TOKEN, signal: request.signal,
});

function studyReceipt(studyId: string, workspaceId: string, { created, record }: Awaited<ReturnType<typeof saveWorkspaceSystemStudy>>,
  terminalFingerprint?: string) {
  const { datasetVersionId, rows, systemId, planFingerprint, recordFingerprint, decision, artifactSha256, fingerprint } = record;
  return instructionJson({ studyId, workspaceId, datasetVersionId, rows, systemId, planFingerprint,
    recordFingerprint, decision, artifactSha256, archiveFingerprint: fingerprint,
    ...(terminalFingerprint ? { terminalFingerprint } : {}) }, created ? 201 : 200);
}

export async function importWorkspaceSystemStudy(auth: RouteAuthContext, studyId: string, request: Request) {
  if (!isEngineRunId(studyId)) throw new WorkspaceEngineError(422, "system_study_identity_invalid");
  const submission = readWorkspaceSystemStudyImport(await readInstructionJson(request, parseJsonWithUniqueKeys,
    WORKSPACE_SYSTEM_STUDY_IMPORT_BYTES));
  if (submission.workspaceId !== auth.workspaceId) throw new WorkspaceEngineError(403, "system_study_workspace_mismatch");
  await verifyWorkspaceSystemStudy(submission, calibrationVerifier(request));
  const saved = await saveWorkspaceSystemStudy({ workspaceId: auth.workspaceId, actorId: auth.user.id }, studyId, submission);
  return studyReceipt(studyId, auth.workspaceId, saved);
}

export async function finalizeWorkspaceSystemStudy(auth: RouteAuthContext, studyId: string, request: Request) {
  if (!isEngineRunId(studyId)) throw new WorkspaceEngineError(422, "system_study_identity_invalid");
  const selection = readWorkspaceSystemStudyFinalization(await readInstructionJson(request, parseJsonWithUniqueKeys, SYSTEM_RELEASE_INPUT_BYTES));
  const { expectedTerminalFingerprint, workerSourceSha256, draft } = selection;
  const scope = { workspaceId: auth.workspaceId, actorId: auth.user.id };
  const { datasetVersionId, datasetFingerprint, study } = await resolveWorkspaceSystemStudy(scope.workspaceId, draft);
  const { plan, expectedStudyFingerprint, calibration } = study;
  const conflict = () => new WorkspaceEngineError(409, "system_study_finalization_conflict");
  if (datasetFingerprint !== selection.expectedDatasetFingerprint || expectedStudyFingerprint !== selection.expectedStudyFingerprint) throw conflict();
  const index = workspaceSystemStudyStepCount(plan) - 1;
  const { executionId } = readWorkspaceSystemStudyStepIdentity(studyId, String(index));
  const terminal = await getWorkspaceSystemStudyStep(scope, executionId);
  const context = workspaceSystemStudyContextFingerprint(datasetFingerprint, expectedStudyFingerprint, workerSourceSha256, calibration);
  if (terminal?.state !== "completed" || terminal.request.studyId !== studyId || terminal.request.index !== index ||
      terminal.request.contextFingerprint !== context) throw conflict();
  const record = parseJsonWithUniqueKeys(terminal.artifactJson) as { fingerprint?: unknown } | null;
  if (record?.fingerprint !== expectedTerminalFingerprint) throw conflict();

  const calibrationField = calibration === undefined ? {} : { calibration };
  let report;
  try {
    report = await createSystemStudyRelease({ record, expectedStudyFingerprint, expectedRecordFingerprint: expectedTerminalFingerprint,
      ...calibrationField }, calibrationVerifier(request));
  } catch (error) {
    if (error instanceof WorkspaceEngineError) throw error;
    throw new WorkspaceEngineError(422, "system_study_finalization_evidence_invalid");
  }
  const packet = readWorkspaceSystemStudyImport({ schemaVersion: "workspace-system-study-import-v1", workspaceId: scope.workspaceId,
    datasetVersionId, rows: draft.rowIds.map(rowId => ({ caseId: rowId, rowId })),
    evidenceJson: JSON.stringify({ record: report, sources: { study: record }, expected_plan_fingerprint: expectedStudyFingerprint,
      expected_record_fingerprint: report.fingerprint, ...calibrationField }) });
  const saved = await saveWorkspaceSystemStudy(scope, studyId, packet,
    { expectedDatasetFingerprint: datasetFingerprint, terminalFingerprint: expectedTerminalFingerprint });
  return studyReceipt(studyId, scope.workspaceId, saved, expectedTerminalFingerprint);
}

export async function loadWorkspaceSystemStudy(workspaceId: string, studyId: string) {
  const saved = isEngineRunId(studyId) ? await getWorkspaceSystemStudy(workspaceId, studyId) : undefined;
  if (!saved) throw new WorkspaceEngineError(404, "system_study_not_found");
  return new Response(saved.evidenceJson, { headers: {
    "Content-Type": "application/json", "Cache-Control": "no-store", "X-Open-Evals-System-Study-Id": studyId,
    "X-Open-Evals-Artifact-Sha256": saved.artifactSha256, "X-Open-Evals-Archive-Fingerprint": saved.fingerprint,
  } });
}
