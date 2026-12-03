import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { loadWorkspaceSystemRun, systemRunErrorResponse } from "@/lib/system-runs";

export async function GET(_request: Request, { params }: { params: Promise<{ runId: string }> }) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await loadWorkspaceSystemRun(auth.workspaceId, (await params).runId);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}
