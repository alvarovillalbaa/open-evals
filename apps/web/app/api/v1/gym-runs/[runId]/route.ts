import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { loadWorkspaceGymRun, gymRunErrorResponse } from "@/lib/gym-runs";

export async function GET(_request: Request, { params }: { params: Promise<{ runId: string }> }) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await loadWorkspaceGymRun(auth.workspaceId, (await params).runId);
  } catch (error) {
    return gymRunErrorResponse(error);
  }
}
