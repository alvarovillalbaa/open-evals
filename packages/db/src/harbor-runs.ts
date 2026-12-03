import { HARBOR_EXECUTION_ARTIFACT_BYTES, stableHash, type HarborExecutionRequest } from "@open-evals/core";
import { workspaceBoundRunStore } from "./workspace-campaign-runs";

type WorkspaceHarborRun = HarborExecutionRequest & { workerOriginFingerprint: string };

export const { claim: claimWorkspaceHarborRun, settle: settleWorkspaceHarborRun, binding: getWorkspaceHarborRunBinding } =
  workspaceBoundRunStore<WorkspaceHarborRun>("harbor", HARBOR_EXECUTION_ARTIFACT_BYTES,
    ({ executionId, registrationId, managedPlanFingerprint, workerOriginFingerprint }) => ({
      id: registrationId,
      pin: stableHash([managedPlanFingerprint, workerOriginFingerprint], 64),
      request: { executionId, registrationId, managedPlanFingerprint, workerOriginFingerprint },
    }));
