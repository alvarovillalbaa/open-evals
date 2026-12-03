import { loadWorkspaceScenarioCampaignRun, requireScenarioCampaignAuth, scenarioCampaignRunErrorResponse } from "@/lib/scenario-campaign-runs";

export async function GET(request: Request, { params }: { params: Promise<{ executionId: string }> }) {
  try {
    const scope = await requireScenarioCampaignAuth("read");
    return await loadWorkspaceScenarioCampaignRun(scope, (await params).executionId, request.signal);
  } catch (error) {
    return scenarioCampaignRunErrorResponse(error);
  }
}
