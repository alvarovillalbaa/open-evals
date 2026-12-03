import {
  collectWorkspaceImprovementStudy, improvementStudyStepExecutionId, IMPROVEMENT_ARTIFACT_BYTES, parseJsonWithUniqueKeys,
  readWorkspaceImprovementCollection, readWorkspaceImprovementStep, readWorkspaceImprovementStepResult, readWorkspaceImprovementStudyPosition,
  requireWorkspaceImprovementStudyGrant, verifyWorkspaceImprovementStep, WorkspaceEngineError,
  type WorkspaceImprovementStudyPosition,
} from "@open-evals/core";
import {
  claimWorkspaceImprovementQualification, claimWorkspaceImprovementStep, getWorkspaceImprovementStep,
  settleWorkspaceImprovementQualification, settleWorkspaceImprovementStep,
} from "@open-evals/db";
import { connectStudyWorker, readWorkspaceStudySelection, requireImprovementStudyAuth } from "./improvement-studies";
import { readInstructionJson } from "./instruction-request";
import { dispatchWorkspaceCampaignRun, loadWorkspaceCampaignRun } from "./workspace-campaign-run";

type Scope = Awaited<ReturnType<typeof requireImprovementStudyAuth>>;
const conflict = () => new WorkspaceEngineError(409, "improvement_study_progress_conflict");

async function readStep(scope: Scope, studyExecutionId: string, checkpointFingerprint: string, { arm, index }: WorkspaceImprovementStudyPosition) {
  const saved = await getWorkspaceImprovementStep(scope, improvementStudyStepExecutionId(studyExecutionId, arm, index));
  if (saved?.state === "completed" && (saved.request.studyExecutionId !== studyExecutionId || saved.request.arm !== arm ||
      saved.request.index !== index || saved.request.checkpointFingerprint !== checkpointFingerprint)) throw conflict();
  return saved;
}

async function readStepSource(scope: Scope, studyExecutionId: string, checkpointFingerprint: string, position: WorkspaceImprovementStudyPosition) {
  const saved = await readStep(scope, studyExecutionId, checkpointFingerprint, position);
  if (saved?.state !== "completed") throw conflict();
  try { return { artifactBytes: Buffer.byteLength(saved.artifactJson), result: readWorkspaceImprovementStepResult(saved.artifactJson) }; }
  catch { throw conflict(); }
}

export async function advanceWorkspaceImprovementStep(scope: Scope, studyExecutionId: string, request: Request) {
  const input = readWorkspaceImprovementStep(await readInstructionJson(request, parseJsonWithUniqueKeys, 1024));
  const { arm, index, checkpointFingerprint, progressFingerprint } = input;
  const { binding, selection } = await readWorkspaceStudySelection(scope, studyExecutionId, "stepped", checkpointFingerprint);
  if (!Object.hasOwn(selection.checkpoint.sources, arm)) throw new WorkspaceEngineError(422, "improvement_study_arm_invalid");
  requireWorkspaceImprovementStudyGrant(process.env.OPEN_EVALS_IMPROVEMENT_STUDY_GRANTS, scope.workspaceId, scope.actorId, binding);
  let progress = null;
  if (index > 0) {
    const { result } = await readStepSource(scope, studyExecutionId, checkpointFingerprint, { arm, index: index - 1 });
    if (result.status !== "pending" || result.progress.fingerprint !== progressFingerprint) throw conflict();
    progress = result.progress;
  }
  const draft = { executionId: improvementStudyStepExecutionId(studyExecutionId, arm, index), studyExecutionId, ...input };
  const execute = connectStudyWorker(request, "step");
  return dispatchWorkspaceCampaignRun({ ...scope, ...draft }, draft, async () => {
    const raw = await execute({ ...selection, arm, progress, expectedProgressFingerprint: progressFingerprint });
    await verifyWorkspaceImprovementStep(raw, selection, arm, progress);
    return raw;
  }, { claim: claimWorkspaceImprovementStep, settle: settleWorkspaceImprovementStep }, studyExecutionId);
}

export async function loadWorkspaceImprovementStep(scope: Scope, studyExecutionId: string, url: URL) {
  const index = url.searchParams.get("index");
  if (!index || !/^\d{1,3}$/.test(index) || url.searchParams.size !== 2) throw new WorkspaceEngineError(422, "improvement_study_request_invalid");
  const position = readWorkspaceImprovementStudyPosition(url.searchParams.get("arm"), Number(index));
  const { selection } = await readWorkspaceStudySelection(scope, studyExecutionId, "stepped");
  return loadWorkspaceCampaignRun("improvement_study", scope, studyExecutionId, () =>
    readStep(scope, studyExecutionId, selection.expectedCheckpointFingerprint, position));
}

export async function finishWorkspaceImprovementStudy(scope: Scope, executionId: string, request: Request) {
  const { checkpointFingerprint, arms } = readWorkspaceImprovementCollection(
    await readInstructionJson(request, parseJsonWithUniqueKeys, 4096)
  );
  const { binding, selection } = await readWorkspaceStudySelection(scope, executionId, "stepped", checkpointFingerprint);
  const grant = requireWorkspaceImprovementStudyGrant(process.env.OPEN_EVALS_IMPROVEMENT_STUDY_GRANTS, scope.workspaceId, scope.actorId, binding);
  const expected = Object.keys(selection.checkpoint.sources);
  if (arms.length !== expected.length || arms.some(item => !expected.includes(item.arm))) {
    throw new WorkspaceEngineError(422, "improvement_study_arm_invalid");
  }
  let bytes = 0;
  const completed: Record<string, { artifact: unknown; expectedFingerprint: string }> = {};
  for (const { arm, index, artifactFingerprint } of arms) {
    const { artifactBytes, result } = await readStepSource(scope, executionId, checkpointFingerprint, { arm, index });
    if (result.status !== "complete" || result.artifact.fingerprint !== artifactFingerprint) throw conflict();
    bytes += artifactBytes;
    if (bytes > IMPROVEMENT_ARTIFACT_BYTES) throw new WorkspaceEngineError(413, "improvement_study_result_too_large");
    completed[arm] = { artifact: result.artifact, expectedFingerprint: artifactFingerprint };
  }
  let record: string;
  try { record = JSON.stringify(await collectWorkspaceImprovementStudy(selection, completed)); }
  catch { throw conflict(); }
  if (Buffer.byteLength(record) > IMPROVEMENT_ARTIFACT_BYTES) throw new WorkspaceEngineError(413, "improvement_study_result_too_large");
  const draft = { ...binding, checkpointFingerprint };
  return dispatchWorkspaceCampaignRun({ ...grant, checkpointFingerprint }, draft, async () => record,
    { claim: claimWorkspaceImprovementQualification, settle: settleWorkspaceImprovementQualification });
}
