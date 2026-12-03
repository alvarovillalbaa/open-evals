import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { engineRunErrorResponse, previewWorkspaceEngineRun } from "@/lib/engine-runs";

export async function POST(request: Request) {
  try {
    return await previewWorkspaceEngineRun(await requireCustomEvalAuth("read"), request);
  } catch (error) {
    return engineRunErrorResponse(error);
  }
}
