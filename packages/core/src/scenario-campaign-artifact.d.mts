export interface ScenarioCampaignRequest { campaignId: string; bindingFingerprint: string; executionId?: string }
export interface ScenarioCampaignReference {
  campaignId: string; planSha256: string; concurrency: number; bindingFingerprint: string;
}
export interface ScenarioCampaignSummary { planned: number; scored: number; reservedMicrousd: number }

export const SCENARIO_CAMPAIGN_ARTIFACT_BYTES: number;
export function isScenarioArtifact(value: unknown): boolean;
export function isScenarioCampaignId(value: unknown): value is string;
export function scenarioReference(campaignId: string, planSha256: string, concurrency: number): ScenarioCampaignReference;
export function readScenarioCampaignRequest(value: unknown): ScenarioCampaignRequest;
export function replayScenarioCampaignArtifact(value: unknown): Promise<{
  request: ScenarioCampaignRequest; reference: ScenarioCampaignReference; fingerprint: string; summary: ScenarioCampaignSummary;
}>;
export function projectScenarioFailures(selection: { artifact: unknown; fingerprint: string }): Promise<{
  schema: 'open-evals-scenario-campaign-failures-v1';
  sourceFingerprint: string;
  fingerprint: string;
  failures: ({ runId: string; superseded: boolean } & (
    | { kind: 'scored_failure'; score: number }
    | { kind: 'system_target_failure'; stage: 'target'; sequence: number; systemRunFingerprint: string }
    | { kind: 'stage_failure'; stage: 'planner' | 'navigator' | 'target' | 'judge'; sequence: number }
    | { kind: 'invalid_judge_verdict'; stage: 'judge' }
    | { kind: 'unattributed_failure' }
  ))[];
}>;
export function projectScenarioFailureCase(selection: { artifact: unknown; fingerprint: string; runId: string }): Promise<{
  id: string;
  evidence: { input: string; output: unknown; rubric: string };
}>;
export type ScenarioCalibrationStage = { kind: 'primary'; memberId?: string }
  | { kind: 'fallback'; memberId?: string; provider: string };
export function readScenarioCalibrationStage(value: unknown): ScenarioCalibrationStage;
export function projectScenarioCalibrationReview(value: unknown, selection: {
  fingerprint: string; runId: string;
}): Promise<{ id: string; evidence: { input: string; output: unknown; rubric: string } }>;
export function projectScenarioCalibrationCase(value: unknown, selection: {
  fingerprint: string; runId: string; group: string; memberId?: string; policy?: true; stage?: ScenarioCalibrationStage;
}): Promise<{
  schema: 'open-evals-scenario-calibration-case-v1'; id: string; group: string; source_sha256: string;
  instrument: { provider: string; model: string; prompt_sha256: string };
  evidence: { input: string; output: unknown; rubric: string };
  observation: { request_id: string; score: number | null } | null;
}>;
