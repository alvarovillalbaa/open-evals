import { replayWorkspaceScenarioTrajectory, requireScenarioCampaignAuth, scenarioCampaignRunErrorResponse } from "@/lib/scenario-campaign-runs";

export async function POST(request: Request, { params }: { params: Promise<{ executionId: string; operation: string }> }) {
  try {
    const scope = await requireScenarioCampaignAuth("read");
    const { executionId, operation } = await params;
    return await replayWorkspaceScenarioTrajectory(scope, executionId, operation, request);
  } catch (error) {
    return scenarioCampaignRunErrorResponse(error);
  }
}
