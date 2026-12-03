import { loadComponentExecutionPlan } from "@/lib/component-improvement-plan";
import { improvementRunErrorResponse, requireImprovementAuth } from "@/lib/improvement-runs";
import { instructionJson, readInstructionJson } from "@/lib/instruction-request";

export async function POST(request: Request, { params }: { params: Promise<{ definitionId: string; requestId: string }> }) {
  try {
    const scope = await requireImprovementAuth("write");
    const { definitionId, requestId } = await params;
    return instructionJson(await loadComponentExecutionPlan(scope, definitionId, requestId, await readInstructionJson(request)));
  } catch (error) {
    return improvementRunErrorResponse(error);
  }
}
