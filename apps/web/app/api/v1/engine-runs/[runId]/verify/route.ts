import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { engineRunErrorResponse, verifyWorkspaceEngineRun } from "@/lib/engine-runs";

export async function POST(request: Request, { params }: { params: Promise<{ runId: string }> }) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await verifyWorkspaceEngineRun(auth.workspaceId, (await params).runId, request);
  } catch (error) {
    return engineRunErrorResponse(error);
  }
}
