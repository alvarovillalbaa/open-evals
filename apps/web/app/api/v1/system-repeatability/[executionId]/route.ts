import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { executeWorkspaceRepeatability, loadWorkspaceRepeatability } from "@/lib/system-repeatability";
import { systemRunErrorResponse } from "@/lib/system-runs";

type Context = { params: Promise<{ executionId: string }> };

export async function POST(request: Request, { params }: Context) {
  try {
    return await executeWorkspaceRepeatability(await requireCustomEvalAuth("write"), (await params).executionId, request);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}

export async function GET(_request: Request, { params }: Context) {
  try {
    return await loadWorkspaceRepeatability(await requireCustomEvalAuth("read"), (await params).executionId);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}
