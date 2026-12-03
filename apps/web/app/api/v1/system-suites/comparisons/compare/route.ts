import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { compareWorkspaceSystemSuites, systemSuiteErrorResponse } from "@/lib/system-suites";

export async function POST(request: Request) {
  try {
    return await compareWorkspaceSystemSuites(await requireCustomEvalAuth("read"), request);
  } catch (error) {
    return systemSuiteErrorResponse(error);
  }
}
