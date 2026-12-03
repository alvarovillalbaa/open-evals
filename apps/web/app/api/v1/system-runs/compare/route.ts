import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { compareWorkspaceSystemRuns, systemRunErrorResponse } from "@/lib/system-runs";

export async function POST(request: Request) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await compareWorkspaceSystemRuns({ workspaceId: auth.workspaceId, actorId: auth.user.id }, request);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}
