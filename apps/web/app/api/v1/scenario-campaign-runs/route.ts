import { createWorkspaceScenarioCampaignRun, requireScenarioCampaignAuth, scenarioCampaignRunErrorResponse } from "@/lib/scenario-campaign-runs";

export async function POST(request: Request) {
  try {
    return await createWorkspaceScenarioCampaignRun(await requireScenarioCampaignAuth("write"), request);
  } catch (error) {
    return scenarioCampaignRunErrorResponse(error);
  }
}
