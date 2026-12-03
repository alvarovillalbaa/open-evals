import { isDeepStrictEqual } from "node:util";
import { stableHash } from "./hash.ts";
import { systemReleaseInstrument } from "./system-run.ts";

export function projectSystemSuiteGraph(artifact, datasetId) {
  const evaluation = artifact.run.evaluation;
  if (!evaluation) throw new Error("Missing system suite evaluation");
  return {
    system_id: artifact.reference.systemId, dataset_id: datasetId, case_id: artifact.request.caseId,
    passed: evaluation.passed,
    checks: evaluation.checks.map(({ id, kind, severity, status }) => ({ id, kind, severity, status })),
  };
}

export function projectSystemSuiteGraphCase(artifact, suitePlanFingerprint) {
  const { outputs, evaluation, inputHash } = artifact.run;
  const judgments = (artifact.run.judgments ?? []).map(judgment => judgment.status === "scored"
    ? { checkId: judgment.checkId, status: judgment.status, score: judgment.receipt.score,
      rationale: judgment.receipt.rationale, citations: judgment.receipt.citations }
    : { checkId: judgment.checkId, status: judgment.status, reason: judgment.reason });
  return { suitePlanFingerprint, artifactFingerprint: artifact.fingerprint, binding: artifact.reference,
    inputHash, input: artifact.request.input, outputs, checkDefinitions: artifact.plan.checks, evaluation, judgments };
}

export const requiredSystemSuiteGraphRegression = "required_graph_check_regression";

export function pairSystemSuiteGraphs(baseline, candidate) {
  const instruments = [...baseline.bindings].map(([system_id, left]) => {
    const right = candidate.bindings.get(system_id);
    const instrument = systemReleaseInstrument(left.plan, left.reference);
    if (!right || !isDeepStrictEqual(instrument, systemReleaseInstrument(right.plan, right.reference))) {
      throw new Error("System suite comparison instrument differs between bindings");
    }
    return { system_id, instrument_fingerprint: stableHash(instrument, 64) };
  });
  const key = ({ system_id, dataset_id, case_id }) => JSON.stringify([system_id, dataset_id, case_id]);
  const after = new Map(candidate.graphs.map(item => [key(item), item]));
  const cases = baseline.graphs.map(({ checks, passed, ...row }) => {
    const right = after.get(key(row));
    if (!right) throw new Error("System suite comparison is missing a paired case");
    return {
      ...row, baseline_passed: passed, candidate_passed: right.passed,
      checks: checks.map(({ status, ...check }, index) => ({ ...check, baseline: status, candidate: right.checks[index].status })),
    };
  });
  const regressions = cases.flatMap(({ system_id, dataset_id, case_id, checks }) => checks
    .filter(check => check.severity === "required" && check.baseline === "passed" && check.candidate === "failed")
    .map(check => ({ system_id, dataset_id, case_id, check_id: check.id })));
  return { instruments, cases, regressions };
}
