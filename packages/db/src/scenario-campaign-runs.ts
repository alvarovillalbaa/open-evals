import { SCENARIO_CAMPAIGN_ARTIFACT_BYTES, type WorkspaceScenarioCampaignRun } from "@open-evals/core";
import { workspaceBoundRunStore } from "./workspace-campaign-runs";

type ScenarioCampaignDraft = WorkspaceScenarioCampaignRun & { journalOriginFingerprint?: string };

export const { claim: claimWorkspaceScenarioCampaignRun, settle: settleWorkspaceScenarioCampaignRun,
  get: getWorkspaceScenarioCampaignRun, binding: getWorkspaceScenarioCampaignRunBinding,
  recover: recoverWorkspaceScenarioCampaignRun } = workspaceBoundRunStore<ScenarioCampaignDraft>(
    "scenario_campaign", SCENARIO_CAMPAIGN_ARTIFACT_BYTES,
    ({ executionId, campaignId, bindingFingerprint, journalOriginFingerprint }) => ({
      id: campaignId, pin: bindingFingerprint, context: journalOriginFingerprint, request: {
        executionId, campaignId, bindingFingerprint,
        ...(journalOriginFingerprint === undefined ? {} : { journalOriginFingerprint }),
      },
    }));
