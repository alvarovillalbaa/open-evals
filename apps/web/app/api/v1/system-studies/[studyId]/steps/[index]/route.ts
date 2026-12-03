import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { systemRunErrorResponse } from "@/lib/system-runs";
import { advanceWorkspaceSystemStudyStep, loadWorkspaceSystemStudyStep } from "@/lib/system-study-steps";

type Context = { params: Promise<{ studyId: string; index: string }> };

export async function POST(request: Request, { params }: Context) {
  try {
    const auth = await requireCustomEvalAuth("write");
    const { studyId, index } = await params;
    return await advanceWorkspaceSystemStudyStep(auth, studyId, index, request);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}

export async function GET(_request: Request, { params }: Context) {
  try {
    const auth = await requireCustomEvalAuth("read");
    const { studyId, index } = await params;
    return await loadWorkspaceSystemStudyStep(auth, studyId, index);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}
