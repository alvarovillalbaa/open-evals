import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { reviewWorkspaceSystemSuites, systemSuiteErrorResponse } from "@/lib/system-suites";

export async function POST(request: Request) {
  try {
    return await reviewWorkspaceSystemSuites(await requireCustomEvalAuth("write"), request);
  } catch (error) {
    return systemSuiteErrorResponse(error);
  }
}
