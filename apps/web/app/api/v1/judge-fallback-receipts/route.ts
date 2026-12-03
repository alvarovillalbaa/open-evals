import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { judgeFallbackErrorResponse, retainWorkspaceJudgeFallback } from "@/lib/judge-fallback";

export async function POST(request: Request) {
  try {
    const auth = await requireCustomEvalAuth("write");
    return await retainWorkspaceJudgeFallback(auth, request);
  } catch (error) {
    return judgeFallbackErrorResponse(error);
  }
}
