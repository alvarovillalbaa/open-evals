import type { GraphResourceAccounting, PromptExperimentExposure, PromptExperimentGraphPolicy, PromptExperimentOutcome,
  PromptExperimentPlan, PromptGraphExperimentPlan, StructuralExperimentGraphPolicy, StructuralGraphExperimentPlan } from "./prompt-experiment.mjs";
import type { SystemPlan } from "./system-run.ts";

export function preparePromptExperimentSystemInstrument(input: unknown): { evaluatorFingerprint: string };
export function promptGraphBundleFingerprint(plan: SystemPlan): string;
export function promptGraphExperimentInstrument(plan: SystemPlan,
  reference: { driverSha256: string; judgeSha256?: string }, policy: PromptExperimentGraphPolicy): string;
export function structuralGraphExperimentInstrument(plan: SystemPlan,
  reference: { driverSha256: string; judgeSha256?: string }, policy: StructuralExperimentGraphPolicy): string;
export function assertGraphResourceCoverage(plan: SystemPlan, accounting: GraphResourceAccounting): void;
export function preparePromptExperimentSystemOutcome(input: ({
  plan: PromptExperimentPlan; promptNodeId: string; criticalCheckIds: string[];
} | { plan: PromptGraphExperimentPlan | StructuralGraphExperimentPlan }) & {
  planFingerprint: string;
  exposure: PromptExperimentExposure | undefined;
  artifact: unknown;
  artifactFingerprint: string;
  recordedAt: string;
  costMicrousd?: number;
  latencyMs?: number;
}): PromptExperimentOutcome;
export function verifyPromptExperimentSystemEvidence(input: unknown): {
  verified: true; fingerprint: string; decision: "candidate_eligible" | "no_winner" | "inconclusive"; verifiedGraphOutcomes: number;
};
