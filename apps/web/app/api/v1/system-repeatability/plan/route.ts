import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { planWorkspaceRepeatability } from "@/lib/system-repeatability";
import { systemRunErrorResponse } from "@/lib/system-runs";

export async function POST(request: Request) {
  try {
    return await planWorkspaceRepeatability(await requireCustomEvalAuth("read"), request);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}
