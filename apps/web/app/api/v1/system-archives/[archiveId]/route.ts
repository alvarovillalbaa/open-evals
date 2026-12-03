import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { importWorkspaceSystemArchive, loadWorkspaceSystemArchive, systemRunErrorResponse } from "@/lib/system-runs";

type Context = { params: Promise<{ archiveId: string }> };

export async function GET(_request: Request, { params }: Context) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await loadWorkspaceSystemArchive(auth.workspaceId, (await params).archiveId);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}

export async function POST(request: Request, { params }: Context) {
  try {
    const auth = await requireCustomEvalAuth("write");
    return await importWorkspaceSystemArchive(auth, (await params).archiveId, request);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}
