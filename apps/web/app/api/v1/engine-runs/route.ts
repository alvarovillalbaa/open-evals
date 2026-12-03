import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { createWorkspaceEngineRun, engineRunErrorResponse } from "@/lib/engine-runs";

export async function POST(request: Request) {
  try {
    return await createWorkspaceEngineRun(await requireCustomEvalAuth("write"), request);
  } catch (error) {
    return engineRunErrorResponse(error);
  }
}
