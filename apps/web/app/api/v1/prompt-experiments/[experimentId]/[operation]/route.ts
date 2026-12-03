import {
  actOnPromptExperiment, exportWorkspaceQualifiedExperiment, prepareWorkspacePromptContinuation, recordPromptExperimentSystemOutcome,
  requirePromptExperimentAuth, promptExperimentErrorResponse,
} from "@/lib/prompt-experiments";

export async function POST(request: Request, { params }: { params: Promise<{ experimentId: string; operation: string }> }) {
  const { experimentId, operation } = await params;
  if (operation !== "assign" && operation !== "resolve" && operation !== "outcome" && operation !== "system-outcome" &&
      operation !== "seal" && operation !== "analyze" && operation !== "continue" && operation !== "qualified-evidence") {
    return Response.json({ error: "prompt_experiment_operation_not_found" }, { status: 404 });
  }
  try {
    if (operation === "system-outcome") {
      return await recordPromptExperimentSystemOutcome(await requirePromptExperimentAuth("system"), experimentId, request);
    }
    if (operation === "qualified-evidence") {
      return await exportWorkspaceQualifiedExperiment(await requirePromptExperimentAuth("system"), experimentId, request);
    }
    const mode = operation === "resolve" ? "resolve" : operation === "assign" || operation === "outcome" ? "write" : "admin";
    const scope = await requirePromptExperimentAuth(mode);
    if (operation === "continue") return await prepareWorkspacePromptContinuation(scope, experimentId, request);
    return await actOnPromptExperiment(scope, experimentId, operation, request);
  } catch (error) { return promptExperimentErrorResponse(error); }
}
