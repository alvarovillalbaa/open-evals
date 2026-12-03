import { improvementStudyErrorResponse, loadWorkspaceImprovementStudy, requireImprovementStudyAuth } from "@/lib/improvement-studies";

export async function GET(_request: Request, { params }: { params: Promise<{ executionId: string }> }) {
  try { return await loadWorkspaceImprovementStudy(await requireImprovementStudyAuth("read"), (await params).executionId); }
  catch (error) { return improvementStudyErrorResponse(error); }
}
