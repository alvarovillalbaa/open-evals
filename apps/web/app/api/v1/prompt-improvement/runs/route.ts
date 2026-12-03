import { createWorkspaceImprovementRun, improvementRunErrorResponse, requireImprovementAuth } from "@/lib/improvement-runs";

export async function POST(request: Request) {
  try {
    return await createWorkspaceImprovementRun(await requireImprovementAuth("write"), request);
  } catch (error) {
    return improvementRunErrorResponse(error);
  }
}
