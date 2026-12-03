import { improvementRunErrorResponse, loadWorkspaceImprovementRun, requireImprovementAuth } from "@/lib/improvement-runs";

export async function GET(_request: Request, { params }: { params: Promise<{ executionId: string }> }) {
  try {
    const scope = await requireImprovementAuth("read");
    return await loadWorkspaceImprovementRun(scope, (await params).executionId);
  } catch (error) {
    return improvementRunErrorResponse(error);
  }
}
