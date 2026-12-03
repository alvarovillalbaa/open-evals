import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { requestWorkspaceSystemSuiteCancellation, systemSuiteErrorResponse } from "@/lib/system-suites";

export async function POST(request: Request, context: { params: Promise<{ executionId: string }> }) {
  try {
    return await requestWorkspaceSystemSuiteCancellation(await requireCustomEvalAuth("write"), (await context.params).executionId, request);
  } catch (error) {
    return systemSuiteErrorResponse(error);
  }
}
