type CheckIdentity = {
  id: string;
  severity: 'required' | 'diagnostic';
};

type ToolCheck = CheckIdentity & (
  | { kind: 'tool_count'; nodeId?: string; tool?: string; minimum: number; maximum: number }
  | { kind: 'tool_sequence'; nodeId: string; mode: 'exact' | 'subsequence'; tools: string[] }
  | { kind: 'tool_argument_equals'; nodeId: string; tool: string; occurrence: number;
    path: (string | number)[]; expected: string | number | boolean | null }
);

type ReplyCheck = CheckIdentity & { match: 'contains' | 'equals' } & (
  | { kind: 'target_reply_count'; text: string; minimum: number; maximum: number }
  | { kind: 'target_reply_sequence'; texts: string[] }
);
type TrajectoryCheck = ToolCheck | ReplyCheck;

interface ScenarioTrajectoryIdentity {
  sourceFingerprint: string;
  runId: string;
  span: { firstTurn: number; lastTurn: number; rootNodeId?: string; includeDescendants?: boolean };
}
export type ScenarioTrajectoryPlan = ScenarioTrajectoryIdentity & (
  | { schema: 'open-evals-scenario-trajectory-plan-v1'; checks: ToolCheck[] }
  | { schema: 'open-evals-scenario-trajectory-plan-v2'; checks: TrajectoryCheck[] }
);

interface TrajectoryTurn {
  turn: number;
  targetSequence: number;
  graphFingerprint?: string;
}

export interface ScenarioTrajectoryCases {
  schema: 'open-evals-scenario-trajectory-cases-v1' | 'open-evals-scenario-trajectory-cases-v2';
  sourceFingerprint: string;
  cases: { runId: string; scenarioId: string; turns: (TrajectoryTurn & { completeToolTraceNodeIds: string[] })[] }[];
  nodes: { id: string; dependsOn: string[]; toolEvidence: { argumentPaths: { tool: string; paths: (string | number)[][] }[] } | null }[];
}

export interface ScenarioTrajectoryReport {
  schema: 'open-evals-scenario-trajectory-report-v1' | 'open-evals-scenario-trajectory-report-v2';
  sourceFingerprint: string;
  planFingerprint: string;
  runId: string;
  nodeIds: string[];
  turns: TrajectoryTurn[];
  checks: { id: string; kind: TrajectoryCheck['kind']; severity: TrajectoryCheck['severity'];
    status: 'passed' | 'failed' | 'unavailable'; observedCount?: number }[];
  decision: 'pass' | 'fail';
  fingerprint: string;
}

export type ScenarioTrajectoryPolicy = Pick<ScenarioTrajectoryPlan, 'span' | 'checks'>;
export type ScenarioTrajectoryProjection =
  | { status: 'observed'; report: ScenarioTrajectoryReport }
  | { status: 'unavailable'; code: 'target_without_graph' | 'unscored_case' | 'span_not_recorded' | 'scope_not_recorded' };

export const SCENARIO_TRAJECTORY_PLAN_BYTES: number;
export const SCENARIO_TRAJECTORY_REPLAY_BYTES: number;
export function validateScenarioTrajectoryPolicy(span: unknown, checks: unknown): void;
export function plannedScenarioTrajectoryNodeIds(
  campaign: { externalTarget?: unknown }, scenario: { execution: { max_user_turns: number } }, policy: ScenarioTrajectoryPolicy
): string[];
export function projectVerifiedScenarioTrajectory(
  archive: unknown, runId: string, policy: ScenarioTrajectoryPolicy
): ScenarioTrajectoryProjection;
export function sealScenarioTrajectoryPlan(value: unknown): { plan: ScenarioTrajectoryPlan; planFingerprint: string };
export function inspectScenarioTrajectory(artifact: unknown): Promise<ScenarioTrajectoryCases>;
export function prepareScenarioTrajectoryPlan(artifact: unknown, value: unknown): Promise<ReturnType<typeof sealScenarioTrajectoryPlan>>;
export function evaluateScenarioTrajectory(value: unknown): Promise<ScenarioTrajectoryReport>;
export function verifyScenarioTrajectory(value: unknown): Promise<{
  verified: true; fingerprint: string; decision: ScenarioTrajectoryReport['decision'];
}>;
export const scenarioTrajectoryOperations: {
  plan: typeof sealScenarioTrajectoryPlan;
  evaluate: typeof evaluateScenarioTrajectory;
  verify: typeof verifyScenarioTrajectory;
};
