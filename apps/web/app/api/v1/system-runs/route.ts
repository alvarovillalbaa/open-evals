import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { createWorkspaceSystemRun, systemRunErrorResponse } from "@/lib/system-runs";

export async function POST(request: Request) {
  try {
    return await createWorkspaceSystemRun(await requireCustomEvalAuth("write"), request);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}
