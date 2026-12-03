import { previewWorkspaceStudyExperiment, promptExperimentErrorResponse, requirePromptExperimentAuth } from "@/lib/prompt-experiments";

export async function POST(request: Request) {
  try { return await previewWorkspaceStudyExperiment(await requirePromptExperimentAuth("admin"), request); }
  catch (error) { return promptExperimentErrorResponse(error); }
}
