export interface PromptExperimentDesign {
  id: string;
  startsAt: string;
  assignmentEndsAt: string;
  outcomeEndsAt: string;
  candidateWeightBps: number;
  evaluatorFingerprint: string;
  minUnitsPerArm: number;
  minQualityDeltaBps: number;
  alphaBps: number;
  sampleRatioAlphaBps?: number;
  maxCostIncreaseBps: number;
  maxLatencyIncreaseBps: number;
  outcomeEvidence?: PromptExperimentSystemPolicy;
}

export interface PromptExperimentSystemPolicy {
  kind: "system";
  promptNodeId: string;
  criticalCheckIds: string[];
}

export interface PromptExperimentGraphPolicy {
  kind: "system_graph";
  systemId: string;
  promptNodeIds: string[];
  criticalCheckIds: string[];
  baselineBindingFingerprint: string;
  candidateBindingFingerprint: string;
  resourceAccounting?: GraphResourceAccounting;
}

export interface GraphResourceAccounting {
  schema: "open-evals-system-ab-resource-accounting-v1";
  rates: { provider: string; model: string; inputMicrousdPerMillion: number; outputMicrousdPerMillion: number }[];
}
interface ExperimentResources {
  costPicousd: string;
  latencyMicros: number;
}

export interface PromptExperimentVersionPin { versionId: string; promptSha256: string }
interface PromptExperimentStudyPin {
  studyFingerprint: string;
  recordFingerprint: string;
  winner: string;
}
interface PromptExperimentArtifactPin { artifactFingerprint: string; campaignId: string; bindingFingerprint: string }
export type PromptExperimentEvidence = { artifact: unknown; artifactFingerprint: string } | {
  study: { record: unknown; expectedStudyFingerprint: string; expectedRecordFingerprint: string };
};
export type PromptExperimentPlan = {
  definitionId: string;
  design: PromptExperimentDesign;
  baseline: PromptExperimentVersionPin;
  candidate: PromptExperimentVersionPin;
  fingerprint: string;
} & (
  { schema: "open-evals-prompt-ab-plan-v1"; source: PromptExperimentArtifactPin & { study?: never } } |
  { schema: "open-evals-prompt-ab-plan-v2"; source: PromptExperimentArtifactPin & { study: PromptExperimentStudyPin } } |
  { schema: "open-evals-prompt-ab-plan-v3"; source: PromptExperimentArtifactPin & { study?: PromptExperimentStudyPin } }
);
export interface PromptGraphExperimentPlan {
  schema: "open-evals-prompt-ab-plan-v4";
  definitionId: string;
  design: Omit<PromptExperimentDesign, "outcomeEvidence"> & { outcomeEvidence: PromptExperimentGraphPolicy };
  baseline: PromptExperimentVersionPin;
  candidate: PromptExperimentVersionPin;
  source: { campaignFingerprint: string; qualificationFingerprint: string };
  fingerprint: string;
}
export interface StructuralExperimentGraphPolicy {
  kind: "system_structural_graph";
  systemId: string;
  criticalCheckIds: string[];
  resourceAccounting?: GraphResourceAccounting;
}
export interface StructuralGraphExperimentPlan {
  schema: "open-evals-prompt-ab-plan-v5";
  definitionId: string;
  design: Omit<PromptExperimentDesign, "outcomeEvidence"> & { outcomeEvidence: StructuralExperimentGraphPolicy };
  baseline: PromptExperimentVersionPin & { graphBindingFingerprint: string };
  candidate: PromptExperimentVersionPin & { graphBindingFingerprint: string };
  source: { workOrderFingerprint: string; qualificationFingerprint: string };
  fingerprint: string;
}
export type AnyPromptExperimentPlan = PromptExperimentPlan | PromptGraphExperimentPlan | StructuralGraphExperimentPlan;
export interface PromptExperimentAssignment extends PromptExperimentVersionPin {
  graphBindingFingerprint?: string;
  experimentFingerprint: string;
  assignmentUnitId: string;
  assignedAt: string;
  arm: "baseline" | "candidate";
}
export interface PromptExperimentExposure extends PromptExperimentAssignment { requestId: string }
export interface PromptExperimentCohort<Plan extends AnyPromptExperimentPlan = PromptExperimentPlan> {
  schema: "open-evals-prompt-ab-cohort-v1";
  plan: Plan;
  sealedAt: string;
  exposures: PromptExperimentExposure[];
  fingerprint: string;
}
export interface PromptExperimentOutcome {
  requestId: string;
  recordedAt: string;
  promptSha256: string;
  graphBindingFingerprint?: string;
  evaluatorFingerprint: string;
  evidenceFingerprint: string;
  passed: boolean;
  criticalFailure: boolean;
  costMicrousd: number;
  latencyMs: number;
  resources?: ExperimentResources;
}
export type PromptExperimentDecision = "candidate_eligible" | "no_winner" | "inconclusive";
export type MultiArmExperimentDesign = Omit<PromptExperimentDesign, "candidateWeightBps" | "outcomeEvidence">;
interface MultiArmExperimentPlanFields {
  definitionId: string;
  design: MultiArmExperimentDesign;
  controlArm: string;
  arms: (PromptExperimentVersionPin & { id: string; weightBps: number })[];
  fingerprint: string;
}
export type MultiArmExperimentPlan = MultiArmExperimentPlanFields & (
  { schema: "open-evals-prompt-multi-arm-plan-v1"; source?: never } |
  { schema: "open-evals-prompt-multi-arm-study-plan-v1"; source: { studyFingerprint: string; recordFingerprint: string } }
);
export type MultiArmExperimentAssignment = Omit<PromptExperimentAssignment, "arm" | "graphBindingFingerprint"> & {
  arm: string;
};
export interface MultiArmExperimentCohort {
  schema: "open-evals-prompt-multi-arm-cohort-v1";
  plan: MultiArmExperimentPlan;
  sealedAt: string;
  exposures: (MultiArmExperimentAssignment & { requestId: string })[];
  fingerprint: string;
}
export type MultiArmExperimentDecision = "variant_eligible" | "no_winner" | "inconclusive";
export const PROMPT_EXPERIMENT_MAX_EXPOSURES: 4096;
export const PROMPT_EXPERIMENT_PREPARE_REQUEST_BYTES: 8192;
export const PROMPT_EXPERIMENT_SOURCE_REQUEST_BYTES: number;
interface PromptExperimentArmSummary {
  units: number;
  exposures: number;
  measured: number;
  criticalFailures: number;
  meanQuality: number | null;
  costMicrousd: number;
  latencyMs: number;
  resources?: ExperimentResources;
}
interface ExperimentSampleRatio {
  method: "exact-binomial-bonferroni-v1";
  alphaBps: number;
  totalUnits: number;
  decision: "pass" | "mismatch" | "inconclusive";
  arms: { arm: string; units: number; expectedUnits: number; adjustedPValueUpperBound: number | null; mismatch: boolean }[];
}
export interface MultiArmExperimentReport {
  schema: "open-evals-prompt-multi-arm-report-v1";
  cohort: MultiArmExperimentCohort;
  analyzedAt: string;
  outcomes: Omit<PromptExperimentOutcome, "graphBindingFingerprint" | "resources">[];
  summaries: (Omit<PromptExperimentArmSummary, "resources"> & { arm: string })[];
  sampleRatio?: ExperimentSampleRatio;
  qualityMethod: "hoeffding-bonferroni-v1";
  comparisonCount: number;
  comparisons: {
    arm: string;
    qualityEffect: { delta: number; lower: number; upper: number };
    reasons: string[];
    eligible: boolean;
  }[];
  selectedArm: string | null;
  decision: MultiArmExperimentDecision;
  reasons: string[];
  fingerprint: string;
}

export function readMultiArmExperimentPlan(raw: unknown, expected: string): MultiArmExperimentPlan;
export function isMultiArmExperimentPlan(raw: unknown): raw is MultiArmExperimentPlan;
interface MultiArmExperimentPreparation {
  definitionId: string;
  design: MultiArmExperimentDesign;
  controlArm: string;
  arms: { id: string; weightBps: number; versionId: string; compiledText: string }[];
}
export function prepareMultiArmExperiment(input: MultiArmExperimentPreparation): MultiArmExperimentPlan;
export function prepareMultiArmStudyExperiment(input: MultiArmExperimentPreparation & { study: unknown }): Promise<MultiArmExperimentPlan>;
export function replayMultiArmStudyExperimentPreparation(plan: unknown, planFingerprint: string, study: unknown): Promise<unknown>;
export function prepareMultiArmExperimentAssignment(input: {
  plan: MultiArmExperimentPlan;
  planFingerprint: string;
  assignmentUnitId: string;
  assignedAt: string;
}): MultiArmExperimentAssignment;
export function sealMultiArmExperimentCohort(input: {
  plan: MultiArmExperimentPlan;
  planFingerprint: string;
  sealedAt: string;
  exposures: MultiArmExperimentCohort["exposures"];
}): MultiArmExperimentCohort;
export function analyzeMultiArmExperiment(input: {
  cohort: MultiArmExperimentCohort;
  cohortFingerprint: string;
  analyzedAt: string;
  outcomes: MultiArmExperimentReport["outcomes"];
}): MultiArmExperimentReport;
export function verifyMultiArmExperiment(input: {
  report: MultiArmExperimentReport;
  planFingerprint: string;
  reportFingerprint: string;
}): { verified: true; fingerprint: string; decision: MultiArmExperimentDecision; selectedArm: string | null };
export interface PromptExperimentReport<Plan extends AnyPromptExperimentPlan = PromptExperimentPlan> {
  schema: "open-evals-prompt-ab-report-v1";
  cohort: PromptExperimentCohort<Plan>;
  analyzedAt: string;
  outcomes: PromptExperimentOutcome[];
  baseline: PromptExperimentArmSummary;
  candidate: PromptExperimentArmSummary;
  sampleRatio?: ExperimentSampleRatio;
  qualityEffect: { method: "hoeffding-two-sample-v1"; delta: number; lower: number; upper: number } | null;
  decision: PromptExperimentDecision;
  reasons: string[];
  fingerprint: string;
}

export function preparePromptExperiment(input: PromptExperimentEvidence & {
  definitionId: string;
  baseline: { versionId: string; compiledText: string }; candidate: { versionId: string; compiledText: string };
  design: PromptExperimentDesign;
}): Promise<PromptExperimentPlan>;
export function replayPromptExperimentPreparation(plan: PromptExperimentPlan, evidence: PromptExperimentEvidence): Promise<unknown>;
export function preparePromptExperimentAssignment(input: {
  plan: AnyPromptExperimentPlan; planFingerprint: string; assignmentUnitId: string; assignedAt: string;
}): PromptExperimentAssignment;
export function readPromptExperimentDesign(raw: unknown): PromptExperimentDesign;
export function readPromptExperimentPlan(raw: unknown, expected: string): PromptExperimentPlan;
export function readAnyPromptExperimentPlan(raw: unknown, expected: string): AnyPromptExperimentPlan;
export function buildPromptGraphExperimentPlan(raw: unknown): PromptGraphExperimentPlan;
export function buildStructuralGraphExperimentPlan(raw: unknown): StructuralGraphExperimentPlan;
export function readPromptExperimentOutcome(plan: AnyPromptExperimentPlan | MultiArmExperimentPlan,
  exposure: PromptExperimentExposure | (MultiArmExperimentAssignment & { requestId: string }) | undefined,
  raw: unknown): PromptExperimentOutcome;
export function sealPromptExperimentCohort<Plan extends AnyPromptExperimentPlan>(input: {
  plan: Plan; planFingerprint: string; sealedAt: string; exposures: PromptExperimentExposure[];
}): PromptExperimentCohort<Plan>;
export function analyzePromptExperiment<Plan extends AnyPromptExperimentPlan>(input: {
  cohort: PromptExperimentCohort<Plan>; cohortFingerprint: string; analyzedAt: string; outcomes: PromptExperimentOutcome[];
}): PromptExperimentReport<Plan>;
export function verifyPromptExperiment(input: unknown): { verified: true; fingerprint: string; decision: PromptExperimentDecision };
