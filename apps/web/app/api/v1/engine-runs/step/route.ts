import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { engineRunErrorResponse, stepWorkspaceEngineRun } from "@/lib/engine-runs";

export async function POST(request: Request) {
  try {
    return await stepWorkspaceEngineRun(await requireCustomEvalAuth("write"), request);
  } catch (error) {
    return engineRunErrorResponse(error);
  }
}
