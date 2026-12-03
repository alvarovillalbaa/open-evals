import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { systemRunErrorResponse } from "@/lib/system-runs";
import { preflightWorkspaceSystemStudy } from "@/lib/system-studies";

export async function POST(request: Request) {
  try {
    return await preflightWorkspaceSystemStudy(await requireCustomEvalAuth("write"), request);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}
