import type { ScenarioTrajectoryPolicy, ScenarioTrajectoryProjection } from "./scenario-trajectory.mjs";

type ScenarioComparisonDecision = "pass" | "fail";
type ScenarioComparisonOutcome = { passed: boolean; score: number } | null;
type ScenarioJudgeStability = "stable" | "unstable" | "unavailable";
type ScenarioTrajectoryGate = ScenarioTrajectoryPolicy & { id: string; variantId: string; scenarioId: string };
export type ScenarioSliceGate = { id: string; scenarioIds: string[]; variantIds?: string[];
  minimumCandidatePassRate: number; maximumPassRateDrop: number };
type ScenarioSliceReport = { id: string; caseCount: number; baselinePassRate: number | null;
  candidatePassRate: number | null; passRateDrop: number | null; decision: ScenarioComparisonDecision;
  reasons: ("unscored_cases" | "candidate_pass_rate_below_minimum" | "pass_rate_drop_exceeded")[] };

interface ScenarioCampaignComparisonFields {
  target: string;
  baselineFingerprint: string;
  candidateFingerprint: string;
  variants: { id: string; baseline: string; candidate: string }[];
  minimumCandidatePassRate: number;
  maximumCaseScoreDrop: number;
}

export type ScenarioCampaignComparisonPlan = ScenarioCampaignComparisonFields & (
  | { schema: "open-evals-scenario-campaign-comparison-plan-v1" }
  | { schema: "open-evals-scenario-campaign-comparison-plan-v2"; trajectoryGates: ScenarioTrajectoryGate[] }
  | { schema: "open-evals-scenario-campaign-comparison-plan-v3"; sliceGates: ScenarioSliceGate[]; trajectoryGates?: ScenarioTrajectoryGate[] }
  | { schema: typeof SCENARIO_REPEATABILITY_COMPARISON_PLAN_SCHEMA; requireStableJudge: true;
    sliceGates?: ScenarioSliceGate[]; trajectoryGates?: ScenarioTrajectoryGate[] }
);

export interface ScenarioCampaignComparison {
  schema: "open-evals-scenario-campaign-comparison-v1" | "open-evals-scenario-campaign-comparison-v2" |
    "open-evals-scenario-campaign-comparison-v3" | "open-evals-scenario-campaign-comparison-v4";
  plan: ScenarioCampaignComparisonPlan;
  planFingerprint: string;
  decision: ScenarioComparisonDecision;
  report: {
    baselinePassRate: number | null;
    candidatePassRate: number | null;
    cases: { variantId: string; scenarioId: string; baseline: ScenarioComparisonOutcome; candidate: ScenarioComparisonOutcome }[];
    reasons: ("unscored_scenario_cases" | "absolute_threshold_failed" | "required_case_regression" |
      "maximum_case_score_drop_exceeded" | "unavailable_trajectory_evidence" | "trajectory_scope_changed" |
      "required_trajectory_check_failed" | "scenario_slice_gate_failed" | "required_judge_repeatability_not_passed")[];
    trajectories?: { id: string; variantId: string; scenarioId: string;
      baseline: ScenarioTrajectoryProjection; candidate: ScenarioTrajectoryProjection }[];
    slices?: ScenarioSliceReport[];
    judgeRepeatability?: { variantId: string; scenarioId: string;
      baseline: ScenarioJudgeStability; candidate: ScenarioJudgeStability }[];
  };
  fingerprint: string;
}

export const SCENARIO_COMPARISON_PLAN_BYTES: number;
export const SCENARIO_COMPARISON_REPLAY_BYTES: number;
export const SCENARIO_REPEATABILITY_COMPARISON_PLAN_SCHEMA: "open-evals-scenario-campaign-comparison-plan-v4";
export function checkScenarioTrajectoryGates(value: {
  variants: ScenarioCampaignComparisonFields["variants"]; trajectoryGates: unknown;
}): void;
export function checkScenarioSliceGates(value: {
  variants: ScenarioCampaignComparisonFields["variants"]; sliceGates: unknown;
}): void;
export function checkScenarioSliceMembership(value: { sliceGates?: ScenarioSliceGate[] },
  scenarios: ReadonlyMap<string, unknown>): void;
export function evaluateScenarioSlices(value: { variants: ScenarioCampaignComparisonFields["variants"]; sliceGates: ScenarioSliceGate[] },
  cases: ScenarioCampaignComparison["report"]["cases"]): ScenarioSliceReport[];
export function sealScenarioCampaignComparison(plan: unknown): {
  plan: ScenarioCampaignComparisonPlan; planFingerprint: string;
};
export function replayScenarioCampaignComparison(value: unknown): Promise<{
  record: ScenarioCampaignComparison; caseIds: string[]; sourceFingerprints: string[];
}>;
export const scenarioComparisonOperations: {
  plan: typeof sealScenarioCampaignComparison;
  compare(value: unknown): Promise<ScenarioCampaignComparison>;
  verify(value: unknown): Promise<{
    verified: true; planFingerprint: string; fingerprint: string; decision: ScenarioComparisonDecision;
    caseIds: string[]; sourceFingerprints: string[];
  }>;
};
