import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { prepareWorkspaceSystemCalibration, systemRunErrorResponse } from "@/lib/system-runs";

export async function POST(request: Request, { params }: { params: Promise<{ runId: string }> }) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await prepareWorkspaceSystemCalibration(auth.workspaceId, (await params).runId, request, "manifest-row");
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}
