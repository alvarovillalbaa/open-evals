import { isDeepStrictEqual } from "node:util";
import { readImprovementRequest, replayImprovementArtifact } from "./improvement-evidence.mjs";
import { parseJsonWithUniqueKeys } from "./strict-json.ts";
import { requireWorkspaceCampaignGrant, type WorkspaceCampaignGrant, type WorkspaceCampaignRun } from "./workspace-campaign-grant.ts";
import { WorkspaceEngineError } from "./workspace-engine-run.ts";

export const IMPROVEMENT_ARTIFACT_BYTES = 12 * 1024 * 1024;
export type WorkspaceImprovementRun = WorkspaceCampaignRun;
export type WorkspaceImprovementGrant = WorkspaceCampaignGrant;

export function readWorkspaceImprovementRun(value: unknown): WorkspaceImprovementRun {
  try {
    const request = readImprovementRequest(value);
    if (request.executionId) return { ...request, executionId: request.executionId };
  } catch { /* Return the public validation error. */ }
  throw new WorkspaceEngineError(422, "improvement_request_invalid");
}

export function requireWorkspaceImprovementGrant(raw: string | undefined, workspaceId: string, actorId: string,
  request: WorkspaceImprovementRun): WorkspaceImprovementGrant {
  return requireWorkspaceCampaignGrant(raw, workspaceId, actorId, request, readWorkspaceImprovementRun, "improvement");
}

export async function verifyWorkspaceImprovementResponse(raw: string, request: WorkspaceImprovementRun) {
  try {
    const artifact = await replayImprovementArtifact(parseJsonWithUniqueKeys(raw));
    if (!isDeepStrictEqual(artifact.request, request)) throw new Error("Unrelated improvement execution");
    return artifact;
  } catch { throw new WorkspaceEngineError(502, "improvement_response_invalid"); }
}
