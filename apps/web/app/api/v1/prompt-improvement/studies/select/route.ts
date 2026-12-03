import { createWorkspaceImprovementStudy, improvementStudyErrorResponse, requireImprovementStudyAuth } from "@/lib/improvement-studies";

export async function POST(request: Request) {
  try { return await createWorkspaceImprovementStudy(await requireImprovementStudyAuth("write"), request, "staged"); }
  catch (error) { return improvementStudyErrorResponse(error); }
}
