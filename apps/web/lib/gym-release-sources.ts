import { parseJsonWithUniqueKeys, readGymReleaseEpisode, type readWorkspaceGymRelease,
  WORKSPACE_GYM_RELEASE_BYTES, WorkspaceEngineError } from "@open-evals/core";
import { getWorkspaceGymReleaseArtifacts, getWorkspaceSystemRun } from "@open-evals/db";

async function readWorkspaceGymReleaseSources(workspaceId: string, { plan, runs }: ReturnType<typeof readWorkspaceGymRelease>) {
  const artifacts = await getWorkspaceGymReleaseArtifacts(workspaceId, runs.flatMap(({ caseId, baselineRunId, candidateRunId }) => [
    { caseId, runId: baselineRunId }, { caseId, runId: candidateRunId },
  ]));
  return {
    baseline: runs.map(({ baselineRunId }, i) => readGymReleaseEpisode(artifacts.get(baselineRunId)!, plan.cases[i], plan.baseline_agent, "baseline")),
    candidate: runs.map(({ candidateRunId }, i) => readGymReleaseEpisode(artifacts.get(candidateRunId)!, plan.cases[i], plan.candidate_agent, "candidate")),
  };
}

export async function readWorkspaceGymReleaseEvidence(workspaceId: string,
  selection: ReturnType<typeof readWorkspaceGymRelease>, archivedJudgments: string | undefined) {
  const sources = await readWorkspaceGymReleaseSources(workspaceId, selection);
  if (!selection.judgmentRuns) return { sources, judgments: archivedJudgments };

  let bytes = [...sources.baseline, ...sources.candidate].reduce((total, item) => total + Buffer.byteLength(item), 0);
  const judgments = { baseline: [] as string[], candidate: [] as string[] };
  for (const [index, { caseId, baselineRunId, candidateRunId }] of selection.judgmentRuns.entries()) {
    for (const [arm, runId] of [["baseline", baselineRunId], ["candidate", candidateRunId]] as const) {
      const saved = await getWorkspaceSystemRun(workspaceId, runId);
      if (!saved) throw new WorkspaceEngineError(404, "gym_release_judgment_run_not_found");
      if (saved.state !== "completed") throw new WorkspaceEngineError(409, "gym_release_judgment_run_incomplete");
      bytes += Buffer.byteLength(saved.artifactJson);
      if (bytes > WORKSPACE_GYM_RELEASE_BYTES) throw new WorkspaceEngineError(413, "gym_release_evidence_too_large");

      let artifact: unknown;
      try { artifact = parseJsonWithUniqueKeys(saved.artifactJson); }
      catch { throw new WorkspaceEngineError(409, "gym_release_judgment_archive_invalid"); }
      const pin = selection.plan.cases[index][`${arm}_judgment_fingerprint`];
      if (!artifact || typeof artifact !== "object" || !("fingerprint" in artifact) || artifact.fingerprint !== pin) {
        throw new WorkspaceEngineError(422, "gym_release_judgment_pin_mismatch");
      }
      judgments[arm].push(`${JSON.stringify(caseId)}:${saved.artifactJson}`);
    }
  }
  return { sources, judgments: `{"baseline":{${judgments.baseline.join(",")}},"candidate":{${judgments.candidate.join(",")}}}` };
}
