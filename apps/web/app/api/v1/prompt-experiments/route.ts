import { registerPromptExperiment, requirePromptExperimentAuth, promptExperimentErrorResponse } from "@/lib/prompt-experiments";

export async function POST(request: Request) {
  try { return await registerPromptExperiment(await requirePromptExperimentAuth("admin"), request); }
  catch (error) { return promptExperimentErrorResponse(error); }
}
