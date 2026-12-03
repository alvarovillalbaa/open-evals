import { improvementStudyErrorResponse, qualifyWorkspaceImprovementStudy, requireImprovementStudyAuth } from "@/lib/improvement-studies";

export async function POST(request: Request, { params }: { params: Promise<{ executionId: string }> }) {
  try {
    const scope = await requireImprovementStudyAuth("write");
    return await qualifyWorkspaceImprovementStudy(scope, (await params).executionId, request);
  } catch (error) { return improvementStudyErrorResponse(error); }
}
