import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { loadWorkspaceSystemSuite, stepWorkspaceSystemSuite, systemSuiteErrorResponse } from "@/lib/system-suites";

type Context = { params: Promise<{ executionId: string }> };

export async function GET(_request: Request, context: Context) {
  try {
    return await loadWorkspaceSystemSuite(await requireCustomEvalAuth("read"), (await context.params).executionId);
  } catch (error) {
    return systemSuiteErrorResponse(error);
  }
}

export async function POST(request: Request, context: Context) {
  try {
    return await stepWorkspaceSystemSuite(await requireCustomEvalAuth("write"), (await context.params).executionId, request);
  } catch (error) {
    return systemSuiteErrorResponse(error);
  }
}
