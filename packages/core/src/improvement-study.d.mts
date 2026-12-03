import type { ImprovementRequest } from "./improvement-evidence.mjs";

type Binding = Pick<ImprovementRequest, "campaignId" | "bindingFingerprint">;
export type ImprovementStudyPlan = { maximumInvocations: number; maximumBudgetMicrousd: number } & (
  { schema: "open-evals-improvement-study-plan-v1"; control: Binding; treatment: Binding } |
  { schema: "open-evals-improvement-study-plan-v2"; arms: Record<string, Binding> }
);
export function readImprovementStudyPlan(value: unknown): ImprovementStudyPlan;
export function improvementStudyPlanFingerprint(plan: unknown): string;
export function improvementStudyEntries(plan: ImprovementStudyPlan): Array<[string, Binding]>;
export function improvementStudyArmExecutionId(executionId: string, studyFingerprint: string, arm: string): string;
export function improvementStudyStepExecutionId(executionId: string, arm: string, index: number): string;
export function verifyImprovementStudyStep(checkpoint: unknown, arm: string, previous: unknown, value: unknown): Promise<void>;
export function collectQualifiedImprovementStudy(input: {
  checkpoint: unknown; expectedStudyFingerprint: string; expectedCheckpointFingerprint: string;
  arms: Record<string, { artifact: unknown; expectedFingerprint: string }>;
}): Promise<unknown>;
export function verifyImprovementStudy(input: {
  record: unknown; expectedStudyFingerprint: string; checkpoint?: unknown; expectedCheckpointFingerprint?: string;
}): Promise<{ verified: true; studyFingerprint: string; fingerprint: string; decision: string; checkpointFingerprint?: string }>;
export function verifyImprovementStudyCheckpoint(input: {
  checkpoint: unknown; expectedStudyFingerprint: string; expectedCheckpointFingerprint: string;
}): Promise<unknown>;
