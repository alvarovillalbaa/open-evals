import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { createWorkspaceEngineEvalSet } from "@/lib/engine-eval-sets";
import { engineRunErrorResponse } from "@/lib/engine-runs";

export async function POST(request: Request) {
  try {
    return await createWorkspaceEngineEvalSet(await requireCustomEvalAuth("write"), request);
  } catch (error) {
    return engineRunErrorResponse(error);
  }
}
