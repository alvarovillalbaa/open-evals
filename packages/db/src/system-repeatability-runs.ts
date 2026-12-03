import { WORKSPACE_REPEATABILITY_RECORD_BYTES, type WorkspaceRepeatabilityRun } from "@open-evals/core";
import { workspaceBoundRunStore } from "./workspace-campaign-runs";

export const { claim: claimWorkspaceRepeatabilityRun, settle: settleWorkspaceRepeatabilityRun, get: getWorkspaceRepeatabilityRun } =
  workspaceBoundRunStore<WorkspaceRepeatabilityRun>("system_repeatability", WORKSPACE_REPEATABILITY_RECORD_BYTES,
    ({ executionId, sourceRunId, planFingerprint }) => ({
      id: sourceRunId, pin: planFingerprint, request: { executionId, sourceRunId, planFingerprint },
    }));
