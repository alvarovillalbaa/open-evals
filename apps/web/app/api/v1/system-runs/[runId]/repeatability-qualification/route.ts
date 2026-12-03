import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { qualifyWorkspaceRepeatability } from "@/lib/system-repeatability";
import { systemRunErrorResponse } from "@/lib/system-runs";

export async function POST(request: Request, { params }: { params: Promise<{ runId: string }> }) {
  try {
    return await qualifyWorkspaceRepeatability(await requireCustomEvalAuth("write"), (await params).runId, request);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}
