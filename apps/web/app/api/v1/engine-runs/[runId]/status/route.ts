import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { engineRunErrorResponse, loadWorkspaceEngineRunStatus } from "@/lib/engine-runs";

export async function GET(_request: Request, { params }: { params: Promise<{ runId: string }> }) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await loadWorkspaceEngineRunStatus(auth.workspaceId, (await params).runId);
  } catch (error) {
    return engineRunErrorResponse(error);
  }
}
