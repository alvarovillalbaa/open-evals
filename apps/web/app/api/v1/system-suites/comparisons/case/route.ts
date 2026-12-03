import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { inspectWorkspaceSystemSuiteCase, systemSuiteErrorResponse } from "@/lib/system-suites";

export async function POST(request: Request) {
  try {
    return await inspectWorkspaceSystemSuiteCase(await requireCustomEvalAuth("read"), request);
  } catch (error) {
    return systemSuiteErrorResponse(error);
  }
}
