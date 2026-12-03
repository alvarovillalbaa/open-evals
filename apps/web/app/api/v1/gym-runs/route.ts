import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { createWorkspaceGymRun, gymRunErrorResponse } from "@/lib/gym-runs";

export async function POST(request: Request) {
  try {
    return await createWorkspaceGymRun(await requireCustomEvalAuth("write"), request);
  } catch (error) {
    return gymRunErrorResponse(error);
  }
}
