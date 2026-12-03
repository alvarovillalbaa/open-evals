import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { planWorkspaceSystemSuiteComparison, systemSuiteErrorResponse } from "@/lib/system-suites";

export async function POST(request: Request) {
  try {
    return await planWorkspaceSystemSuiteComparison(await requireCustomEvalAuth("read"), request);
  } catch (error) {
    return systemSuiteErrorResponse(error);
  }
}
