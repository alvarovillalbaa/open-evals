import { inspectWorkspaceScenarioTrajectory, requireScenarioCampaignAuth, scenarioCampaignRunErrorResponse } from "@/lib/scenario-campaign-runs";

export async function GET(_request: Request, { params }: { params: Promise<{ executionId: string }> }) {
  try {
    const scope = await requireScenarioCampaignAuth("read");
    return await inspectWorkspaceScenarioTrajectory(scope, (await params).executionId);
  } catch (error) {
    return scenarioCampaignRunErrorResponse(error);
  }
}
