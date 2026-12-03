import { IMPROVEMENT_ARTIFACT_BYTES, readWorkspaceImprovementStudyCheckpoint,
  type WorkspaceImprovementStudyRun, type WorkspaceImprovementStudyStep } from "@open-evals/core";
import { engineDigest as digest, engineStoreFail as fail } from "./engine-run-profile";
import { workspaceBoundRunStore, workspaceCampaignRunStore } from "./workspace-campaign-runs";

export const { claim: claimWorkspaceImprovementRun, settle: settleWorkspaceImprovementRun, get: getWorkspaceImprovementRun } =
  workspaceCampaignRunStore("improvement", IMPROVEMENT_ARTIFACT_BYTES);

export const { claim: claimWorkspaceImprovementStudy, settle: settleWorkspaceImprovementStudy, get: getWorkspaceImprovementStudyStart } =
  workspaceBoundRunStore<WorkspaceImprovementStudyRun>("improvement_study", IMPROVEMENT_ARTIFACT_BYTES, ({ executionId, studyFingerprint, mode }) => ({
    id: studyFingerprint + (mode === "stepped" ? "/stepped" : mode === "staged" ? "/selection" : ""),
    pin: studyFingerprint, request: { executionId, studyFingerprint, ...(mode ? { mode } : {}) },
  }));

type Qualification = WorkspaceImprovementStudyRun & { checkpointFingerprint: string };
const qualificationStore = workspaceBoundRunStore<Qualification>("improvement_study_qualification", IMPROVEMENT_ARTIFACT_BYTES,
  ({ executionId, studyFingerprint, checkpointFingerprint, mode }) => ({
    id: studyFingerprint, pin: checkpointFingerprint,
    request: { executionId, studyFingerprint, checkpointFingerprint, mode },
  }));
export const { claim: claimWorkspaceImprovementQualification, settle: settleWorkspaceImprovementQualification } = qualificationStore;

export const { claim: claimWorkspaceImprovementStep, settle: settleWorkspaceImprovementStep, get: getWorkspaceImprovementStep } =
  workspaceBoundRunStore<WorkspaceImprovementStudyStep>("improvement_study_step", IMPROVEMENT_ARTIFACT_BYTES, request => ({
    id: `${request.studyExecutionId}/${request.arm}/${request.index}`,
    pin: digest(JSON.stringify([request.checkpointFingerprint, request.progressFingerprint])),
    request,
  }));

export async function getWorkspaceImprovementStudy(scope: Parameters<typeof getWorkspaceImprovementStudyStart>[0], executionId: string) {
  const start = await getWorkspaceImprovementStudyStart(scope, executionId);
  if (start?.state !== "completed" || !start.request.mode) return start;
  let checkpointFingerprint: string;
  try {
    checkpointFingerprint = readWorkspaceImprovementStudyCheckpoint(start.artifactJson, start.request).expectedCheckpointFingerprint;
  } catch { return fail(409, "improvement_study_selection_conflict"); }
  const qualified = await qualificationStore.get(scope, executionId);
  if (qualified?.state === "completed" && (qualified.request.studyFingerprint !== start.request.studyFingerprint ||
      qualified.request.checkpointFingerprint !== checkpointFingerprint || qualified.request.mode !== start.request.mode)) {
    return fail(409, "improvement_study_selection_conflict");
  }
  return qualified ?? { state: "selected" as const, checkpointFingerprint };
}
