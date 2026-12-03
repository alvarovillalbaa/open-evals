import { compareWorkspaceScenarioCampaigns, requireScenarioCampaignAuth, scenarioCampaignRunErrorResponse } from "@/lib/scenario-campaign-runs";

export async function POST(request: Request, { params }: { params: Promise<{ operation: string }> }) {
  try {
    const scope = await requireScenarioCampaignAuth("read");
    return await compareWorkspaceScenarioCampaigns(scope, (await params).operation, request);
  } catch (error) {
    return scenarioCampaignRunErrorResponse(error);
  }
}
