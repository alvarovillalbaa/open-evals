import { improvementStudyErrorResponse, requireImprovementStudyAuth } from "@/lib/improvement-studies";
import { finishWorkspaceImprovementStudy } from "@/lib/improvement-study-steps";

export async function POST(request: Request, { params }: { params: Promise<{ executionId: string }> }) {
  try {
    const scope = await requireImprovementStudyAuth("write");
    return await finishWorkspaceImprovementStudy(scope, (await params).executionId, request);
  } catch (error) { return improvementStudyErrorResponse(error); }
}
