import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { judgeFallbackErrorResponse, replayWorkspaceJudgeFallback } from "@/lib/judge-fallback";

export async function POST(request: Request, { params }: { params: Promise<{ operation: string }> }) {
  try {
    await requireCustomEvalAuth("read");
    return await replayWorkspaceJudgeFallback((await params).operation, request);
  } catch (error) {
    return judgeFallbackErrorResponse(error);
  }
}
