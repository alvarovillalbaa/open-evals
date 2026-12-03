import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { loadWorkspaceSystemSuiteReview, systemSuiteErrorResponse } from "@/lib/system-suites";

export async function GET(_request: Request, { params }: { params: Promise<{ reviewId: string }> }) {
  try {
    return await loadWorkspaceSystemSuiteReview(await requireCustomEvalAuth("read"), (await params).reviewId);
  } catch (error) {
    return systemSuiteErrorResponse(error);
  }
}
