import { prepareWorkspaceScenarioStudyEmbeddingInputs, requireScenarioCampaignAuth, scenarioCampaignRunErrorResponse } from "@/lib/scenario-campaign-runs";

export async function POST(request: Request) {
  try {
    return await prepareWorkspaceScenarioStudyEmbeddingInputs(await requireScenarioCampaignAuth("read"), request);
  } catch (error) {
    return scenarioCampaignRunErrorResponse(error);
  }
}
