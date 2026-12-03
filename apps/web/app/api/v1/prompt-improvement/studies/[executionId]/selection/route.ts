import { improvementStudyErrorResponse, loadWorkspaceImprovementSelection, requireImprovementStudyAuth } from "@/lib/improvement-studies";

export async function GET(_request: Request, { params }: { params: Promise<{ executionId: string }> }) {
  try {
    const scope = await requireImprovementStudyAuth("read");
    return await loadWorkspaceImprovementSelection(scope, (await params).executionId);
  } catch (error) { return improvementStudyErrorResponse(error); }
}
