"use server";

import { parseJsonWithUniqueKeys, type ScenarioCampaignComparison } from "@open-evals/core";
import {
  readWorkspaceScenarioComparison, requireScenarioCampaignAuth, scenarioCampaignRunErrorResponse,
  WORKSPACE_SCENARIO_COMPARISON_REQUEST_BYTES,
} from "@/lib/scenario-campaign-runs";

export type ScenarioComparisonReviewState =
  | { status: "idle" }
  | { status: "error"; message: string }
  | { status: "ready"; comparison: ScenarioCampaignComparison };

export async function replayScenarioComparison(
  _previous: ScenarioComparisonReviewState,
  form: FormData,
): Promise<ScenarioComparisonReviewState> {
  try {
    const scope = await requireScenarioCampaignAuth("read");
    const file = form.get("selection");
    if (!(file instanceof File) || !file.size) {
      return { status: "error", message: "Choose an approved comparison request JSON file." };
    }
    if (file.size > WORKSPACE_SCENARIO_COMPARISON_REQUEST_BYTES) {
      return { status: "error", message: "The request exceeds the workspace comparison size limit." };
    }
    let selection: unknown;
    try {
      const contents = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      selection = parseJsonWithUniqueKeys(contents);
    } catch {
      return { status: "error", message: "Use a UTF-8 JSON request with unique keys." };
    }
    return { status: "ready", comparison: await readWorkspaceScenarioComparison(scope, selection) };
  } catch (error) {
    const status = scenarioCampaignRunErrorResponse(error).status;
    const message = status === 401 || status === 403 ? "Sign in with a workspace session that can read evaluations."
      : status === 404 ? "A selected campaign run is unavailable in this session."
        : status === 409 ? "Both campaign runs must have completed with valid saved evidence."
          : status === 422 ? "The request, pinned plan or saved campaign evidence could not be verified."
            : "The comparison could not be replayed. Try again.";
    return { status: "error", message };
  }
}
