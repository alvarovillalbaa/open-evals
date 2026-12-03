import { exportWorkspaceHarborRun, harborRunErrorResponse, requireHarborRunAuth } from "@/lib/harbor-runs";

export async function GET(request: Request, { params }: { params: Promise<{ executionId: string }> }) {
  try { return await exportWorkspaceHarborRun(await requireHarborRunAuth("read"), (await params).executionId, request.signal); }
  catch (error) { return harborRunErrorResponse(error); }
}
