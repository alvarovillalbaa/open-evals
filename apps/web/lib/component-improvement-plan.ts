import { decodePromptVersionRow, prepareComponentImprovementPlan } from "@open-evals/core";
import { getPromptAuthoringDetail, type PromptAuthoringScope } from "@open-evals/db";
import { loadCampaignRequests } from "./campaign-request-service";
import { InstructionRequestError } from "./instruction-request";

export async function loadComponentExecutionPlan(scope: PromptAuthoringScope, definitionId: string, requestId: string, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InstructionRequestError(422, "improvement_plan_draft_invalid");
  }
  const { baselineVersionId, ...draft } = value as Record<string, unknown>;
  if (typeof baselineVersionId !== "string" || !baselineVersionId || baselineVersionId.length > 128 ||
    /[\u0000-\u001f\u007f]/u.test(baselineVersionId) || baselineVersionId.trim() !== baselineVersionId ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestId)) {
    throw new InstructionRequestError(422, "improvement_plan_draft_invalid");
  }
  const { requests } = await loadCampaignRequests(scope, definitionId, baselineVersionId, requestId);
  const [request] = requests;
  if (!request || request.requestId !== requestId) throw new InstructionRequestError(404, "campaign_request_not_found");
  if (!["pending", "approved"].includes(request.status)) throw new InstructionRequestError(409, "campaign_request_closed");
  const detail = await getPromptAuthoringDetail({ scope, definitionId, versionId: baselineVersionId });
  const baseline = detail?.selectedVersion && decodePromptVersionRow(detail.selectedVersion).version;
  if (!baseline) throw new InstructionRequestError(409, "campaign_request_baseline_unavailable");
  try {
    return prepareComponentImprovementPlan(baseline, request, draft);
  } catch {
    throw new InstructionRequestError(422, "improvement_plan_draft_invalid");
  }
}
