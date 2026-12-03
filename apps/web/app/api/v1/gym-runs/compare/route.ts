import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { compareWorkspaceGymRuns, gymRunErrorResponse } from "@/lib/gym-runs";

export async function POST(request: Request) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await compareWorkspaceGymRuns(auth.workspaceId, request);
  } catch (error) {
    return gymRunErrorResponse(error);
  }
}
