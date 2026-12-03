import { readWorkspaceReleaseRun, type WorkspaceReleasePlan, WorkspaceEngineError } from "@open-evals/core";
import { getWorkspaceEngineRun } from "@open-evals/db";

export async function readWorkspaceEngineReleaseSources(workspaceId: string, plan: WorkspaceReleasePlan) {
  const [baseline, candidate] = await Promise.all([
    getWorkspaceEngineRun(workspaceId, plan.baseline.run_id),
    getWorkspaceEngineRun(workspaceId, plan.candidate.run_id),
  ]);
  if (!baseline || !candidate) throw new WorkspaceEngineError(404, "engine_release_run_not_found");
  if (baseline.datasetVersionId !== candidate.datasetVersionId
    || baseline.datasetSnapshotFingerprint !== candidate.datasetSnapshotFingerprint) {
    throw new WorkspaceEngineError(409, "engine_release_dataset_snapshot_mismatch");
  }
  return {
    baseline: readWorkspaceReleaseRun(baseline.artifactJson, plan.baseline.result_fingerprint),
    candidate: readWorkspaceReleaseRun(candidate.artifactJson, plan.candidate.result_fingerprint),
  };
}
