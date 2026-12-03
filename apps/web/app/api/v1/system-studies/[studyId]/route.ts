import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { systemRunErrorResponse } from "@/lib/system-runs";
import { importWorkspaceSystemStudy, loadWorkspaceSystemStudy } from "@/lib/system-studies";

type Context = { params: Promise<{ studyId: string }> };

export async function POST(request: Request, { params }: Context) {
  try {
    const auth = await requireCustomEvalAuth("write");
    return await importWorkspaceSystemStudy(auth, (await params).studyId, request);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}

export async function GET(_request: Request, { params }: Context) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await loadWorkspaceSystemStudy(auth.workspaceId, (await params).studyId);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}
