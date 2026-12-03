import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { reviewWorkspaceEngineMatrix } from "@/lib/engine-matrix-review";
import { engineRunErrorResponse } from "@/lib/engine-runs";

export async function POST(request: Request) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await reviewWorkspaceEngineMatrix(auth.workspaceId, request);
  } catch (error) {
    return engineRunErrorResponse(error);
  }
}
