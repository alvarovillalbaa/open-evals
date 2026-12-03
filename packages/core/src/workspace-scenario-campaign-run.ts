import { isDeepStrictEqual } from "node:util";
import { readScenarioCampaignRequest, replayScenarioCampaignArtifact } from "./scenario-campaign-artifact.mjs";
import { parseJsonWithUniqueKeys } from "./strict-json";
import { requireWorkspaceCampaignGrant, type WorkspaceCampaignGrant, type WorkspaceCampaignRun } from "./workspace-campaign-grant";
import { WorkspaceEngineError } from "./workspace-engine-run";

export type WorkspaceScenarioCampaignRun = WorkspaceCampaignRun;
export type WorkspaceScenarioCampaignGrant = WorkspaceCampaignGrant;

export function readWorkspaceScenarioCampaignRun(value: unknown): WorkspaceScenarioCampaignRun {
  try {
    const request = readScenarioCampaignRequest(value);
    if (request.executionId) return { ...request, executionId: request.executionId };
  } catch { /* Return the public validation error. */ }
  throw new WorkspaceEngineError(422, "scenario_campaign_request_invalid");
}

export function requireWorkspaceScenarioCampaignGrant(raw: string | undefined, workspaceId: string, actorId: string,
  request: WorkspaceScenarioCampaignRun): WorkspaceScenarioCampaignGrant {
  return requireWorkspaceCampaignGrant(raw, workspaceId, actorId, request, readWorkspaceScenarioCampaignRun, "scenario_campaign");
}

export async function verifyWorkspaceScenarioCampaignResponse(raw: string, request: WorkspaceScenarioCampaignRun) {
  try {
    const artifact = await replayScenarioCampaignArtifact(parseJsonWithUniqueKeys(raw));
    if (!isDeepStrictEqual(artifact.request, request)) throw new Error("Unrelated scenario campaign execution");
    return artifact;
  } catch { throw new WorkspaceEngineError(502, "scenario_campaign_response_invalid"); }
}
