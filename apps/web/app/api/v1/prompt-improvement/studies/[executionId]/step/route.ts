import { improvementStudyErrorResponse, requireImprovementStudyAuth } from "@/lib/improvement-studies";
import { advanceWorkspaceImprovementStep, loadWorkspaceImprovementStep } from "@/lib/improvement-study-steps";

export async function GET(request: Request, { params }: { params: Promise<{ executionId: string }> }) {
  try {
    const scope = await requireImprovementStudyAuth("read");
    return await loadWorkspaceImprovementStep(scope, (await params).executionId, new URL(request.url));
  } catch (error) { return improvementStudyErrorResponse(error); }
}

export async function POST(request: Request, { params }: { params: Promise<{ executionId: string }> }) {
  try {
    const scope = await requireImprovementStudyAuth("write");
    return await advanceWorkspaceImprovementStep(scope, (await params).executionId, request);
  } catch (error) { return improvementStudyErrorResponse(error); }
}
