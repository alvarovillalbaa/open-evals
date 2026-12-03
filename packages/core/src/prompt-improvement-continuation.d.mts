import type { MultiArmExperimentReport, PromptExperimentEvidence, PromptExperimentReport } from "./prompt-experiment.mjs";

export const PROMPT_IMPROVEMENT_CONTINUATION_BYTES: number;

export type PromptImprovementContinuationRound = (PromptExperimentEvidence & {
  report: PromptExperimentReport;
  reportFingerprint: string;
  systemEvidence?: unknown;
  qualifiedLaunch?: { preparation: unknown; expectedLaunchFingerprint: string };
}) | {
  study: unknown;
  report: MultiArmExperimentReport;
  planFingerprint: string;
  reportFingerprint: string;
};

export function prepareImprovementContinuation(input: {
  campaignId: string;
  driverSha256: string;
  plan: unknown;
  history: PromptImprovementContinuationRound[];
}): Promise<{
  plan: Record<string, unknown>;
  reference: {
    campaignId: string;
    driverSha256: string;
    planSha256: string;
    model: string;
    budgetMicrousd: number;
    maxCalls: number;
    bindingFingerprint: string;
  };
}>;
