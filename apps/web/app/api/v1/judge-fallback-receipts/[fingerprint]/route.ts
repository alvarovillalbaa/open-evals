import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { judgeFallbackErrorResponse, loadWorkspaceJudgeFallbackReceipt } from "@/lib/judge-fallback";

export async function GET(_request: Request, { params }: { params: Promise<{ fingerprint: string }> }) {
  try {
    const auth = await requireCustomEvalAuth("read");
    return await loadWorkspaceJudgeFallbackReceipt(auth.workspaceId, (await params).fingerprint);
  } catch (error) {
    return judgeFallbackErrorResponse(error);
  }
}
