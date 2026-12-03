import {
  SCENARIO_CAMPAIGN_ARTIFACT_BYTES, stableHash, verifyWorkspaceScenarioCampaignResponse, WorkspaceEngineError, type WorkspaceScenarioCampaignRun,
} from "@open-evals/core";
import { prepareEvalWorkerEndpoint, prepareEvalWorkerRequest, type EngineWorkerOptions } from "./engine-worker";

const path = "/v1/scenario-campaign-runs";
const profile = { prefix: "scenario_campaign", requestBytes: 1024, responseBytes: SCENARIO_CAMPAIGN_ARTIFACT_BYTES, timeoutMs: 125_000 };
const encode = ({ campaignId, bindingFingerprint, executionId }: WorkspaceScenarioCampaignRun) =>
  JSON.stringify({ campaignId, bindingFingerprint, executionId });

export function scenarioCampaignWorkerOriginFingerprint(options: EngineWorkerOptions) {
  return stableHash(prepareEvalWorkerEndpoint(path, options, profile.prefix).origin, 64);
}

export function prepareScenarioCampaignWorker(options: EngineWorkerOptions, journalOriginFingerprint?: string) {
  if (!options.token || !/^[!-~]{32,512}$/.test(options.token)) {
    throw new WorkspaceEngineError(503, "scenario_campaign_worker_not_configured");
  }
  if (journalOriginFingerprint !== undefined && scenarioCampaignWorkerOriginFingerprint(options) !== journalOriginFingerprint) {
    throw new WorkspaceEngineError(409, "scenario_campaign_worker_origin_changed");
  }
  const dispatch = prepareEvalWorkerRequest<WorkspaceScenarioCampaignRun>(
    journalOriginFingerprint === undefined ? path : `${path}/journal/run`, options, profile, encode);
  const recover = journalOriginFingerprint === undefined ? undefined
    : prepareEvalWorkerRequest(`${path}/journal/recover`, options, { ...profile, timeoutMs: 20_000 }, encode);
  return async (request: WorkspaceScenarioCampaignRun, token?: string, operation: "run" | "recover" = "run") => {
    if (journalOriginFingerprint !== undefined && token === undefined) throw new Error("Scenario campaign journal requires a claim");
    const key = token && journalOriginFingerprint !== undefined ? stableHash(["workspace-scenario-campaign-journal-v1", token], 64) : undefined;
    const send = operation === "recover" ? recover : dispatch;
    if (!send) throw new Error("Scenario campaign recovery requires a journal");
    const raw = await send(request, key === undefined ? undefined : { idempotencyKey: key });
    await verifyWorkspaceScenarioCampaignResponse(raw, request);
    return raw;
  };
}
