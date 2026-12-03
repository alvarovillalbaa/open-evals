import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { compareWorkspaceEngineRuns, engineRunErrorResponse } from "@/lib/engine-runs";

export async function POST(request: Request) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await compareWorkspaceEngineRuns(auth.workspaceId, request);
  } catch (error) {
    return engineRunErrorResponse(error);
  }
}
