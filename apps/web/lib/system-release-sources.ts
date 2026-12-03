import { parseJsonWithUniqueKeys, type readWorkspaceSystemRelease, SYSTEM_RELEASE_INPUT_BYTES, WorkspaceEngineError } from "@open-evals/core";
import { getWorkspaceRepeatabilityRun, getWorkspaceSystemReleaseArtifacts } from "@open-evals/db";

export async function readWorkspaceSystemReleaseSources(scope: { workspaceId: string; actorId: string },
  { runs, studies }: Pick<ReturnType<typeof readWorkspaceSystemRelease>, "runs" | "studies">) {
  const artifacts = await getWorkspaceSystemReleaseArtifacts(scope.workspaceId, runs.flatMap(({ caseId, baselineRunId, candidateRunId }) => [
    { caseId, runId: baselineRunId }, { caseId, runId: candidateRunId },
  ]));
  const archivedStudies: [string, string][] = [];
  let bytes = Array.from(artifacts.values()).reduce((total, artifact) => total + Buffer.byteLength(artifact), 0);
  for (const { planFingerprint, candidateRunId, executionId } of studies) {
    const study = await getWorkspaceRepeatabilityRun(scope, executionId);
    if (!study) throw new WorkspaceEngineError(404, "system_release_repeatability_not_found");
    if (study.state !== "completed" || study.request.sourceRunId !== candidateRunId || study.request.planFingerprint !== planFingerprint) {
      throw new WorkspaceEngineError(409, "system_release_repeatability_mismatch");
    }
    bytes += Buffer.byteLength(study.artifactJson);
    if (bytes > SYSTEM_RELEASE_INPUT_BYTES) throw new WorkspaceEngineError(413, "system_release_sources_too_large");
    archivedStudies.push([planFingerprint, study.artifactJson]);
  }
  try {
    return {
      baseline: runs.map(({ baselineRunId }) => parseJsonWithUniqueKeys(artifacts.get(baselineRunId)!)),
      candidate: runs.map(({ candidateRunId }) => parseJsonWithUniqueKeys(artifacts.get(candidateRunId)!)),
      ...(archivedStudies.length ? { repeatability: Object.fromEntries(archivedStudies.map(([pin, raw]) =>
        [pin, parseJsonWithUniqueKeys(raw)])) } : {}),
    };
  } catch {
    throw new WorkspaceEngineError(422, "invalid_system_release_evidence");
  }
}
