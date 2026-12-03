import {
  prepareWorkspaceScenarioCalibration, requireScenarioCampaignAuth, scenarioCampaignRunErrorResponse,
} from "@/lib/scenario-campaign-runs";

export async function POST(request: Request, { params }: { params: Promise<{ executionId: string }> }) {
  try {
    const scope = await requireScenarioCampaignAuth("read");
    return await prepareWorkspaceScenarioCalibration(scope, (await params).executionId, request, "manifest-row");
  } catch (error) {
    return scenarioCampaignRunErrorResponse(error);
  }
}
