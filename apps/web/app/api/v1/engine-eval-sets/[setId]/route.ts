import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { loadWorkspaceEngineEvalSet } from "@/lib/engine-eval-sets";
import { engineRunErrorResponse } from "@/lib/engine-runs";

export async function GET(_request: Request, { params }: { params: Promise<{ setId: string }> }) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await loadWorkspaceEngineEvalSet(auth.workspaceId, (await params).setId);
  } catch (error) {
    return engineRunErrorResponse(error);
  }
}
