import { loadPromptExperiment, requirePromptExperimentAuth, promptExperimentErrorResponse } from "@/lib/prompt-experiments";

export async function GET(_request: Request, { params }: { params: Promise<{ experimentId: string }> }) {
  try { return await loadPromptExperiment(await requirePromptExperimentAuth("read"), (await params).experimentId); }
  catch (error) { return promptExperimentErrorResponse(error); }
}
