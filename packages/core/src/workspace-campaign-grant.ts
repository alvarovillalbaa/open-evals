import { isDeepStrictEqual } from "node:util";
import { parseJsonWithUniqueKeys } from "./strict-json.ts";
import { WorkspaceEngineError } from "./workspace-engine-run.ts";

export interface WorkspaceCampaignRun { executionId: string; campaignId: string; bindingFingerprint: string }
export type WorkspaceCampaignGrant = WorkspaceCampaignRun & { workspaceId: string; actorId: string };

function principal(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,199}$/.test(value);
}

export function requireWorkspaceCampaignGrant<Draft extends { executionId: string }>(raw: string | undefined, workspaceId: string, actorId: string,
  request: Draft, read: (value: unknown) => Draft, kind: "improvement" | "scenario_campaign" | "improvement_study" | "harbor") {
  let grants: Array<{ workspaceId: string; actorId: string; request: Draft }>;
  try {
    const input = raw && Buffer.byteLength(raw) <= 64 * 1024 ? parseJsonWithUniqueKeys(raw) : null;
    if (!Array.isArray(input) || input.length > 128) throw new Error();
    const identities = new Set<string>();
    grants = input.map(value => {
      const { workspaceId, actorId, ...draft } = value;
      if (!principal(workspaceId) || !principal(actorId)) throw new Error();
      const request = read(draft);
      if (identities.has(request.executionId)) throw new Error();
      identities.add(request.executionId);
      return { workspaceId, actorId, request };
    });
  } catch { throw new WorkspaceEngineError(503, `${kind}_grants_not_configured`); }
  const match = grants.find(grant => grant.workspaceId === workspaceId && grant.actorId === actorId &&
    isDeepStrictEqual(grant.request, request));
  if (!match) throw new WorkspaceEngineError(403, `${kind}_execution_not_approved`);
  return { ...match.request, workspaceId: match.workspaceId, actorId: match.actorId };
}
