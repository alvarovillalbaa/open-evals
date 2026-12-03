import { collectWorkspaceScenarioStudy, requireScenarioCampaignAuth, scenarioCampaignRunErrorResponse } from "@/lib/scenario-campaign-runs";

export async function POST(request: Request) {
  try {
    return await collectWorkspaceScenarioStudy(await requireScenarioCampaignAuth("read"), request);
  } catch (error) {
    return scenarioCampaignRunErrorResponse(error);
  }
}
