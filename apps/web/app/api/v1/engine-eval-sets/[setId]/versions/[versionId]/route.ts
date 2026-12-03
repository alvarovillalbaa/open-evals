import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { loadWorkspaceEngineEvalSet } from "@/lib/engine-eval-sets";
import { engineRunErrorResponse } from "@/lib/engine-runs";

export async function GET(request: Request, { params }: { params: Promise<{ setId: string; versionId: string }> }) {
  try {
    const auth = await requireCustomEvalAuth("read");
    const { setId, versionId } = await params;
    const pins = new URL(request.url).searchParams.getAll("packageForVersion");
    if (pins.length > 1 || (pins.length === 1 && !/^[a-f0-9]{64}$/.test(pins[0]))) {
      return Response.json({ error: "engine_eval_set_package_query_invalid" }, { status: 422, headers: { "Cache-Control": "no-store" } });
    }
    return await loadWorkspaceEngineEvalSet(auth.workspaceId, setId, versionId, pins[0]);
  } catch (error) {
    return engineRunErrorResponse(error);
  }
}
