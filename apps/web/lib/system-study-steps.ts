import { prepareSystemStudyStepWorker, readSystemWorkerSourceSha256 } from "@open-evals/adapters";
import { parseJsonWithUniqueKeys, readWorkspaceSystemStudyStep, readWorkspaceSystemStudyStepIdentity, stableHash,
  SYSTEM_RELEASE_INPUT_BYTES, verifyWorkspaceSystemStudyStep, WorkspaceEngineError,
  workspaceSystemStudyContextFingerprint, workspaceSystemStudyStepCount } from "@open-evals/core";
import { claimWorkspaceSystemStudyStep, getWorkspaceSystemStudyStep, recoverWorkspaceSystemStudyStep,
  settleWorkspaceSystemStudyStep } from "@open-evals/db";
import type { RouteAuthContext } from "./auth";
import { readInstructionJson } from "./instruction-request";
import { requireWorkspaceSystemStudyGrants, resolveWorkspaceSystemStudy } from "./system-studies";
import { dispatchWorkspaceCampaignRun, loadWorkspaceCampaignRun } from "./workspace-campaign-run";

const scopeOf = (auth: RouteAuthContext) => ({ workspaceId: auth.workspaceId, actorId: auth.user.id });
const conflict = () => new WorkspaceEngineError(409, "system_study_step_conflict");

export async function advanceWorkspaceSystemStudyStep(auth: RouteAuthContext, studyId: string, indexText: string, request: Request) {
  const { executionId, index } = readWorkspaceSystemStudyStepIdentity(studyId, indexText);
  const selection = readWorkspaceSystemStudyStep(
    await readInstructionJson(request, parseJsonWithUniqueKeys, SYSTEM_RELEASE_INPUT_BYTES), index);
  requireWorkspaceSystemStudyGrants(auth.workspaceId, selection.draft);
  const { study, datasetFingerprint } = await resolveWorkspaceSystemStudy(auth.workspaceId, selection.draft);
  const { plan, expectedStudyFingerprint, calibration } = study;
  if (selection.expectedDatasetFingerprint !== datasetFingerprint || selection.expectedStudyFingerprint !== expectedStudyFingerprint) {
    throw conflict();
  }
  const workerSourceSha256 = selection.workerSourceSha256 ?? undefined;
  const configuredSource = readSystemWorkerSourceSha256(process.env.OPEN_EVALS_SYSTEM_WORKER_SOURCE_SHA256);
  if (configuredSource !== undefined && configuredSource !== workerSourceSha256) throw conflict();
  const totalSteps = workspaceSystemStudyStepCount(plan);
  if (index >= totalSteps) throw new WorkspaceEngineError(422, "system_study_step_identity_invalid");
  const contextFingerprint = workspaceSystemStudyContextFingerprint(datasetFingerprint, expectedStudyFingerprint, selection.workerSourceSha256, calibration);
  const scope = scopeOf(auth);
  const { checkpointFingerprint } = selection;
  let parent: ReturnType<typeof verifyWorkspaceSystemStudyStep>["checkpoint"];
  if (index > 0) {
    const previousId = readWorkspaceSystemStudyStepIdentity(studyId, String(index - 1)).executionId;
    const previous = await getWorkspaceSystemStudyStep(scope, previousId);
    if (previous?.state !== "completed" || previous.request.studyId !== studyId || previous.request.index !== index - 1 ||
        previous.request.contextFingerprint !== contextFingerprint) throw conflict();
    try {
      parent = verifyWorkspaceSystemStudyStep(parseJsonWithUniqueKeys(previous.artifactJson), plan, index - 1, workerSourceSha256).checkpoint;
    } catch { throw conflict(); }
    if (!parent || parent.fingerprint !== checkpointFingerprint) throw conflict();
  }
  const payload = { ...study, maxSteps: 1,
    ...(parent ? { resume: { record: parent, expectedFingerprint: parent.fingerprint } } : {}) };
  const journalEnabled = process.env.OPEN_EVALS_SYSTEM_STUDY_JOURNAL_ENABLED === "true";
  const send = prepareSystemStudyStepWorker(payload, { origin: process.env.OPEN_EVALS_SYSTEM_ORIGIN,
    token: process.env.OPEN_EVALS_SYSTEM_TOKEN, workerSourceSha256, signal: request.signal });
  const draft = { executionId, studyId, index, contextFingerprint, checkpointFingerprint };
  return dispatchWorkspaceCampaignRun({ ...scope, ...draft }, draft, async (_, token, operation) => {
    const key = journalEnabled ? stableHash(["workspace-system-study-step-journal-v1", token], 64) : undefined;
    const raw = await send(key, operation);
    verifyWorkspaceSystemStudyStep(parseJsonWithUniqueKeys(raw), plan, index, workerSourceSha256, parent);
    return raw;
  }, { claim: claimWorkspaceSystemStudyStep, settle: settleWorkspaceSystemStudyStep,
    recover: journalEnabled ? recoverWorkspaceSystemStudyStep : undefined }, studyId);
}

export function loadWorkspaceSystemStudyStep(auth: RouteAuthContext, studyId: string, index: string) {
  const { executionId } = readWorkspaceSystemStudyStepIdentity(studyId, index);
  return loadWorkspaceCampaignRun("system_study_step", scopeOf(auth), studyId,
    scope => getWorkspaceSystemStudyStep(scope, executionId));
}
