import { harborRunErrorResponse, requireHarborRunAuth, startWorkspaceHarborRun } from "@/lib/harbor-runs";

export async function POST(request: Request) {
  try { return await startWorkspaceHarborRun(await requireHarborRunAuth("write"), request); }
  catch (error) { return harborRunErrorResponse(error); }
}
