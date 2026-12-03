import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { systemRunErrorResponse } from "@/lib/system-runs";
import { finalizeWorkspaceSystemStudy } from "@/lib/system-studies";

type Context = { params: Promise<{ studyId: string }> };

export async function POST(request: Request, { params }: Context) {
  try {
    const auth = await requireCustomEvalAuth("write");
    return await finalizeWorkspaceSystemStudy(auth, (await params).studyId, request);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}
