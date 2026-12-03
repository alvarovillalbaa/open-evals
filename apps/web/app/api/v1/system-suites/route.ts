import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { createWorkspaceSystemSuite, systemSuiteErrorResponse } from "@/lib/system-suites";

export async function POST(request: Request) {
  try {
    return await createWorkspaceSystemSuite(await requireCustomEvalAuth("write"), request);
  } catch (error) {
    return systemSuiteErrorResponse(error);
  }
}
