import { prepareImprovementWorker } from "@open-evals/adapters";
import { readWorkspaceImprovementRun, requireWorkspaceImprovementGrant } from "@open-evals/core";
import { claimWorkspaceImprovementRun, getWorkspaceImprovementRun, settleWorkspaceImprovementRun } from "@open-evals/db";
import { readInstructionJson } from "./instruction-request";
import { campaignRunErrorResponse, dispatchWorkspaceCampaignRun, loadWorkspaceCampaignRun, requireCampaignAuth } from "./workspace-campaign-run";

export const requireImprovementAuth = (mode: "read" | "write") => requireCampaignAuth("improvement", mode);
type Scope = Awaited<ReturnType<typeof requireImprovementAuth>>;

export async function createWorkspaceImprovementRun(scope: Scope, request: Request) {
  const draft = readWorkspaceImprovementRun(await readInstructionJson(request));
  const grant = requireWorkspaceImprovementGrant(process.env.OPEN_EVALS_IMPROVEMENT_GRANTS, scope.workspaceId, scope.actorId, draft);
  const worker = prepareImprovementWorker({
    origin: process.env.OPEN_EVALS_SYSTEM_ORIGIN, token: process.env.OPEN_EVALS_SYSTEM_TOKEN, signal: request.signal,
  });
  return dispatchWorkspaceCampaignRun(grant, draft, worker, {
    claim: claimWorkspaceImprovementRun, settle: settleWorkspaceImprovementRun,
  });
}

export function loadWorkspaceImprovementRun(scope: Scope, executionId: string) {
  return loadWorkspaceCampaignRun("improvement", scope, executionId, getWorkspaceImprovementRun);
}

export const improvementRunErrorResponse = (error: unknown) => campaignRunErrorResponse("improvement", error);
