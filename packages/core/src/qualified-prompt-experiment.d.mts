import type { PromptExperimentEvidence, PromptExperimentPlan, PromptExperimentReport } from "./prompt-experiment.mjs";

export const QUALIFIED_PROMPT_EXPERIMENT_WORKSPACE_BYTES: number;

export type QualifiedPromptExperimentSource = { artifact: unknown; artifactFingerprint: string };
export type QualifiedPromptExperimentProof = { preparation: unknown; expectedLaunchFingerprint: string };
export type QualifiedPromptExperimentLaunch = {
  schema: "open-evals-qualified-prompt-ab-launch-v1";
  fingerprint: string;
  qualificationFingerprint: string;
  graph: { systemId: string; baselineBindingFingerprint: string; candidateBindingFingerprint: string };
};

export type QualifiedPromptExperimentComparison = {
  record: PromptExperimentReport;
  expected_record_fingerprint: string;
  expected_plan_fingerprint: string;
  preparation: unknown;
  sources: QualifiedPromptExperimentSource[];
};

export type QualifiedPromptExperimentVerification = {
  schema: "open-evals-qualified-prompt-ab-verification-v1";
  verified: true;
  decision: PromptExperimentReport["decision"];
  launchFingerprint: string;
  planFingerprint: string;
  qualificationFingerprint: string;
  reportFingerprint: string;
  verifiedGraphOutcomes: number;
  fingerprint: string;
};

export function prepareQualifiedPromptExperiment(input: unknown): Promise<QualifiedPromptExperimentLaunch & { plan: PromptExperimentPlan }>;
export function readQualifiedPromptExperimentProof(input: unknown): QualifiedPromptExperimentProof;
export function replayQualifiedPromptExperimentLaunch(input: unknown): Promise<{
  plan: PromptExperimentPlan; launch: QualifiedPromptExperimentLaunch; study: Extract<PromptExperimentEvidence, { study: unknown }>["study"];
}>;
export function readQualifiedPromptExperimentLaunch(input: unknown, plan: PromptExperimentPlan, expected: string): QualifiedPromptExperimentLaunch;
export function qualifiedPromptExperimentReceipt(launch: QualifiedPromptExperimentLaunch, report: PromptExperimentReport): QualifiedPromptExperimentVerification;
export function verifyQualifiedPromptExperiment(input: unknown): Promise<QualifiedPromptExperimentVerification>;
