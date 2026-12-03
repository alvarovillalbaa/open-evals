import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { cancelWorkspaceEngineRun, engineRunErrorResponse } from "@/lib/engine-runs";

export async function POST(request: Request) {
  try {
    return await cancelWorkspaceEngineRun(await requireCustomEvalAuth("write"), request);
  } catch (error) {
    return engineRunErrorResponse(error);
  }
}
