import { getPinnedBenchmarkInputs, isDatabaseUnavailable } from "@open-evals/db";
import { requireRouteAuth } from "@/lib/auth";
import { instructionErrorResponse, instructionJson } from "@/lib/instruction-request";

export async function GET(_request: Request, { params }: { params: Promise<{ benchmarkVersionId: string }> }) {
  try {
    const auth = await requireRouteAuth("viewer", "evals:read");
    const { benchmarkVersionId } = await params;
    const result = await getPinnedBenchmarkInputs(auth.workspaceId, benchmarkVersionId);
    return result ? instructionJson(result) : instructionJson({ error: "benchmark_version_not_found" }, 404);
  } catch (error) {
    if (isDatabaseUnavailable(error)) return instructionJson({ error: "database_unavailable" }, 503);
    return instructionErrorResponse(error);
  }
}
