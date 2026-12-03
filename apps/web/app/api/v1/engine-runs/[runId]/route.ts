import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { engineRunErrorResponse, loadWorkspaceEngineRun } from "@/lib/engine-runs";

export async function GET(_request: Request, { params }: { params: Promise<{ runId: string }> }) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await loadWorkspaceEngineRun(auth.workspaceId, (await params).runId);
  } catch (error) {
    return engineRunErrorResponse(error);
  }
}
