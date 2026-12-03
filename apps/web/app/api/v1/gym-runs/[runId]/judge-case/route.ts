import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { gymRunErrorResponse, resolveWorkspaceGymJudgment } from "@/lib/gym-runs";

export async function POST(request: Request, { params }: { params: Promise<{ runId: string }> }) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await resolveWorkspaceGymJudgment(auth.workspaceId, (await params).runId, request, false);
  } catch (error) {
    return gymRunErrorResponse(error);
  }
}
