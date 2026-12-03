import type { ScenarioCalibrationStage, ScenarioCampaignRequest } from "./scenario-campaign-artifact.mjs";
import type { ScenarioCampaignComparison, ScenarioCampaignComparisonPlan, ScenarioSliceGate } from "./scenario-campaign-comparison.mjs";
import type { JsonValue } from "./types";

type CampaignArm = Required<ScenarioCampaignRequest>;
type TrajectoryGates = Extract<ScenarioCampaignComparisonPlan, { schema: "open-evals-scenario-campaign-comparison-plan-v2" }>["trajectoryGates"];
interface ScenarioStudyCalibrationPin {
  scenarioId: string;
  judge: { provider: string; model: string };
  panel: { memberId: string; provider: string; model: string }[];
  qualificationFingerprint: string;
  stage?: ScenarioCalibrationStage;
}
type ScenarioStudyMetricGate = {
  id: string;
  variantId: string;
  scenarioId: string;
  span: { firstTurn: number; lastTurn: number };
  reference: string;
  implementationVersion: number;
  minimumCandidateScore: number;
  maximumScoreDrop: number;
} & (
  | { metric: "rouge_l" | "rouge_n" | "bleu" | "chrf" | "levenshtein_similarity" | "jaro_winkler_similarity"
    | "token_sort_ratio" | "token_set_ratio" | "text_equals" | "text_contains" }
  | { metric: "embedding_cosine_from_vectors"; binding: { provider: string; model: string; dimensions: number; revision_sha256: string } }
);
interface ScenarioStudyMetricReport {
  evidenceFingerprint: string | null;
  gates: { id: string; baseline: number | null; candidate: number | null; matrixFingerprint: string | null;
    outcome: "pass" | "unavailable" | "threshold_failed" | "score_drop_exceeded" }[];
}
type ScenarioStudyArm = "baseline" | "candidate";
export interface ScenarioStudyEmbeddingRequest {
  plan: ScenarioStudyPlan & { metricGates: ScenarioStudyMetricGate[] };
  expectedPlanFingerprint: string;
  expectedSourceFingerprints: Record<ScenarioStudyArm, string>;
}
export interface ScenarioStudyEmbeddingInputs {
  schema: "open-evals-scenario-study-embedding-inputs-v1";
  planFingerprint: string;
  sourceFingerprints: Record<ScenarioStudyArm, string>;
  fingerprint: string;
  gates: ({ id: string } & Record<ScenarioStudyArm, {
    runId: string;
    turns: { turn: number; targetSequence: number; graphFingerprint?: string }[];
    capture: { schema: "open-evals-embedding-capture-v1"; binding: Extract<ScenarioStudyMetricGate,
      { metric: "embedding_cosine_from_vectors" }>["binding"]; output: string; reference: string };
  }>)[];
}
export type ScenarioStudyPlan = {
  baseline: CampaignArm;
  candidate: CampaignArm;
  variants: ScenarioCampaignComparisonPlan["variants"];
  minimumCandidatePassRate: number;
  maximumCaseScoreDrop: number;
  maximumStageInvocations: number;
  maximumExternalInvocations: number;
  maximumReservationMicrousd: number;
} & (
  | { schema: "open-evals-scenario-study-plan-v1" }
  | { schema: "open-evals-scenario-study-plan-v2"; calibration: ScenarioStudyCalibrationPin[] }
  | { schema: "open-evals-scenario-study-plan-v3"; trajectoryGates: TrajectoryGates; calibration?: ScenarioStudyCalibrationPin[] }
  | { schema: "open-evals-scenario-study-plan-v4"; metricGates: ScenarioStudyMetricGate[];
    trajectoryGates?: TrajectoryGates; calibration?: ScenarioStudyCalibrationPin[] }
  | { schema: "open-evals-scenario-study-plan-v5"; sliceGates: ScenarioSliceGate[]; metricGates?: ScenarioStudyMetricGate[];
    trajectoryGates?: TrajectoryGates; calibration?: ScenarioStudyCalibrationPin[] }
  | { schema: "open-evals-scenario-study-plan-v6"; requireStableJudge: true; sliceGates?: ScenarioSliceGate[];
    metricGates?: ScenarioStudyMetricGate[]; trajectoryGates?: TrajectoryGates; calibration?: ScenarioStudyCalibrationPin[] }
);
export interface WorkspaceScenarioStudyCollect {
  plan: ScenarioStudyPlan;
  expectedPlanFingerprint: string;
  calibration?: Record<string, string>;
  metricEvidence?: Record<string, { baseline: JsonValue; candidate: JsonValue }>;
}
export interface WorkspaceScenarioStudyResult {
  fingerprint: string;
  planFingerprint: string;
  decision: "pass" | "fail";
}
export interface WorkspaceScenarioStudyRecord extends WorkspaceScenarioStudyResult {
  schema: typeof SCENARIO_STUDY_RECORD_SCHEMA;
  plan: ScenarioStudyPlan;
  bounds: { stageInvocations: number; externalInvocations: number; reservationMicrousd: number };
  comparison: ScenarioCampaignComparison;
  calibration?: { scenarioId: string; qualificationFingerprint: string; stage?: ScenarioCalibrationStage; decision: "pass" }[];
  metricReport?: ScenarioStudyMetricReport;
}

export const SCENARIO_STUDY_RECORD_SCHEMA: "open-evals-scenario-study-v1";
export const SCENARIO_STUDY_PLAN_BYTES: number;
export const SCENARIO_STUDY_CALIBRATION_BYTES: number;
export const SCENARIO_STUDY_RUN_BYTES: number;
export const SCENARIO_STUDY_RECORD_BYTES: number;
export const SCENARIO_STUDY_VERIFY_BYTES: number;
export const SCENARIO_STUDY_EMBEDDING_INPUTS_BYTES: number;
export function requireScenarioStudyLimit(value: unknown, minimum: number, maximum?: number): void;
export function checkScenarioStudyEvidenceSize(calibration: unknown, metricEvidence: unknown): void;
export function sealScenarioStudyPlan(value: unknown): { plan: ScenarioStudyPlan; planFingerprint: string };
export function sealScenarioStudyComparison(plan: ScenarioStudyPlan, baselineFingerprint: string,
  candidateFingerprint: string): { plan: ScenarioCampaignComparisonPlan; planFingerprint: string };
export function readWorkspaceScenarioStudyCollect(value: unknown): WorkspaceScenarioStudyCollect;
export function readScenarioStudyEmbeddingRequest(value: unknown): ScenarioStudyEmbeddingRequest;
export function prepareScenarioStudyEmbeddingInputs(value: unknown, sources: unknown): Promise<ScenarioStudyEmbeddingInputs>;
export function readScenarioStudyEmbeddingInputs(value: unknown, approval: ScenarioStudyEmbeddingRequest): ScenarioStudyEmbeddingInputs;
export function readWorkspaceScenarioStudyResult(value: unknown, approval: WorkspaceScenarioStudyCollect): WorkspaceScenarioStudyResult;
export function projectWorkspaceScenarioStudyResult(value: unknown, approval: WorkspaceScenarioStudyCollect, sources: unknown):
  Promise<WorkspaceScenarioStudyRecord>;
