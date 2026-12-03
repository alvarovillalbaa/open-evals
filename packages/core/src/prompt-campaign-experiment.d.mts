import type { PromptExperimentDecision, PromptGraphExperimentPlan, StructuralGraphExperimentPlan } from "./prompt-experiment.mjs";

export interface PromptCampaignExperimentLaunch {
  schema: "open-evals-qualified-prompt-graph-ab-launch-v1";
  campaignFingerprint: string;
  qualificationFingerprint: string;
  graph: { systemId: string; baselineBindingFingerprint: string; candidateBindingFingerprint: string };
  plan: PromptGraphExperimentPlan;
  fingerprint: string;
}

export interface PromptCampaignExperimentVerification {
  schema: "open-evals-qualified-prompt-graph-ab-verification-v1";
  verified: true;
  decision: PromptExperimentDecision;
  launchFingerprint: string;
  planFingerprint: string;
  campaignFingerprint: string;
  qualificationFingerprint: string;
  reportFingerprint: string;
  verifiedGraphOutcomes: number;
  fingerprint: string;
}

export interface StructuralGraphExperimentLaunch extends Omit<PromptCampaignExperimentLaunch, "schema" | "campaignFingerprint" | "plan"> {
  schema: "open-evals-qualified-structural-graph-ab-launch-v1";
  workOrderFingerprint: string;
  plan: StructuralGraphExperimentPlan;
}

export interface StructuralGraphExperimentVerification extends Omit<PromptCampaignExperimentVerification, "schema" | "campaignFingerprint"> {
  schema: "open-evals-qualified-structural-graph-ab-verification-v1";
  workOrderFingerprint: string;
}

type VerifyCalibration = (raw: string) => Promise<unknown>;
export function preparePromptCampaignExperiment(raw: unknown, verifyCalibration?: VerifyCalibration): Promise<PromptCampaignExperimentLaunch>;
export function verifyPromptCampaignExperiment(raw: unknown, verifyCalibration?: VerifyCalibration): Promise<PromptCampaignExperimentVerification>;
export function prepareStructuralGraphExperiment(raw: unknown, verifyCalibration?: VerifyCalibration): Promise<StructuralGraphExperimentLaunch>;
export function verifyStructuralGraphExperiment(raw: unknown, verifyCalibration?: VerifyCalibration): Promise<StructuralGraphExperimentVerification>;
