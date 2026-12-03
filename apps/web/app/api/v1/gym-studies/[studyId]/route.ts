import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { gymRunErrorResponse } from "@/lib/gym-runs";
import { importWorkspaceGymStudy, loadWorkspaceGymStudy } from "@/lib/gym-studies";

type Context = { params: Promise<{ studyId: string }> };

export async function POST(request: Request, { params }: Context) {
  try {
    const auth = await requireCustomEvalAuth("write");
    return await importWorkspaceGymStudy(auth, (await params).studyId, request);
  } catch (error) {
    return gymRunErrorResponse(error);
  }
}

export async function GET(_request: Request, { params }: Context) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await loadWorkspaceGymStudy(auth.workspaceId, (await params).studyId);
  } catch (error) {
    return gymRunErrorResponse(error);
  }
}
