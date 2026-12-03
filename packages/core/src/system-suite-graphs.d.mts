import type { SystemArtifact, SystemEvaluation } from "./system-run";

type Check = SystemEvaluation["checks"][number];
type CheckKey = Pick<Check, "id" | "kind" | "severity">;
type CaseKey = { system_id: string; dataset_id: string; case_id: string };
type GraphCase = CaseKey & { passed: boolean; checks: (CheckKey & Pick<Check, "status">)[] };
type Judgment = NonNullable<SystemArtifact["run"]["judgments"]>[number];
type ScoredJudgment = Extract<Judgment, { status: "scored" }>;
type UnavailableJudgment = Extract<Judgment, { status: "unavailable" }>;
export type SystemSuiteGraphEvidence = {
  graphs: GraphCase[];
  bindings: ReadonlyMap<string, Pick<SystemArtifact, "plan" | "reference">>;
};

export const requiredSystemSuiteGraphRegression: "required_graph_check_regression";
export function projectSystemSuiteGraph(artifact: SystemArtifact, datasetId: string): GraphCase;
export function projectSystemSuiteGraphCase(artifact: SystemArtifact, suitePlanFingerprint: string): {
  suitePlanFingerprint: string;
  artifactFingerprint: string;
  binding: SystemArtifact["reference"];
  inputHash: string;
  input: SystemArtifact["request"]["input"];
  outputs: SystemArtifact["run"]["outputs"];
  checkDefinitions: SystemArtifact["plan"]["checks"];
  evaluation: SystemArtifact["run"]["evaluation"];
  judgments: (
    | (Pick<ScoredJudgment, "checkId" | "status"> & Pick<ScoredJudgment["receipt"], "score" | "rationale" | "citations">)
    | Pick<UnavailableJudgment, "checkId" | "status" | "reason">
  )[];
};
export function pairSystemSuiteGraphs(baseline: SystemSuiteGraphEvidence, candidate: SystemSuiteGraphEvidence): {
  instruments: { system_id: string; instrument_fingerprint: string }[];
  cases: (CaseKey & {
    baseline_passed: boolean;
    candidate_passed: boolean;
    checks: (CheckKey & { baseline: Check["status"]; candidate: Check["status"] })[];
  })[];
  regressions: (CaseKey & { check_id: string })[];
};
