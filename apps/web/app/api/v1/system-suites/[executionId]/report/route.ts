import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { reportWorkspaceSystemSuite, systemSuiteErrorResponse } from "@/lib/system-suites";

export async function POST(request: Request, context: { params: Promise<{ executionId: string }> }) {
  try {
    return await reportWorkspaceSystemSuite(await requireCustomEvalAuth("read"), (await context.params).executionId, request);
  } catch (error) {
    return systemSuiteErrorResponse(error);
  }
}
