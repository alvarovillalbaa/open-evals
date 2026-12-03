import { stableHash, stableStringify } from "./hash";
import { exactEqualGroupDelta, readProvidedOutputGrouping, summarizeProvidedOutputGroups, validateGroupingCoverage } from "./provided-output-groups";
import type { ProvidedOutputGroup } from "./provided-output-groups";
import { parseProvidedOutputRunRecord, ProvidedOutputRunError } from "./provided-output-runs";
import type { ProvidedOutputRunRecord } from "./provided-output-types";
import type { GateResult } from "./types";

type Arm = ReturnType<typeof armSummary>;
type RowTransition = "improved" | "regressed" | "unchanged_pass" | "unchanged_fail";

function gateIdentity(gate: GateResult) {
  return { id: gate.id, fingerprint: gate.fingerprint, score: gate.score, passed: gate.passed, decision: gate.decision };
}

function armSummary(record: ProvidedOutputRunRecord) {
  const gates = record.execution.gates;
  return {
    publicRunId: record.plan.publicRunId,
    planFingerprint: record.plan.fingerprint,
    recordFingerprint: record.fingerprint,
    targetFingerprint: record.plan.target.fingerprint,
    datasetGate: gateIdentity(gates.find(gate => gate.level === "dataset")!),
    runGate: gateIdentity(gates.find(gate => gate.level === "run")!)
  };
}

export interface ProvidedOutputComparison {
  schemaVersion: "provided-output-comparison-v1";
  workspaceId: string;
  datasetFingerprint: string;
  evalSetFingerprint: string;
  baseline: Arm;
  candidate: Arm;
  rows: Array<{
    rowId: string;
    rowFingerprint: string;
    baselineGateId: string;
    candidateGateId: string;
    transition: RowTransition;
  }>;
  counts: Record<RowTransition, number>;
  baselinePassingRows: number;
  candidatePassingRows: number;
  deltaPassingRows: number;
  deltaPassRatePercentagePoints: number;
  fingerprint: string;
}

/** Replay paired, already saved deterministic runs under the same frozen comparison conditions. */
export function compareProvidedOutputRunRecords(
  baselineValue: unknown, candidateValue: unknown
): ProvidedOutputComparison {
  const baseline = parseProvidedOutputRunRecord(baselineValue);
  const candidate = parseProvidedOutputRunRecord(candidateValue);
  if (baseline.workspaceId !== candidate.workspaceId) {
    throw new ProvidedOutputRunError("provided_output_comparison_workspace_mismatch");
  }
  if (baseline.plan.publicRunId === candidate.plan.publicRunId) {
    throw new ProvidedOutputRunError("provided_output_comparison_requires_distinct_runs");
  }
  if (baseline.plan.datasetFingerprint !== candidate.plan.datasetFingerprint) {
    throw new ProvidedOutputRunError("provided_output_comparison_dataset_mismatch");
  }
  if (stableStringify(baseline.plan.evalSet) !== stableStringify(candidate.plan.evalSet)) {
    throw new ProvidedOutputRunError("provided_output_comparison_eval_set_mismatch");
  }

  const rowGates = (record: ProvidedOutputRunRecord) => new Map(
    record.execution.gates.filter(gate => gate.level === "row").map(gate => [gate.scopeId, gate])
  );
  const left = rowGates(baseline), right = rowGates(candidate);
  const counts: Record<RowTransition, number> = { improved: 0, regressed: 0, unchanged_pass: 0, unchanged_fail: 0 };
  const rows = baseline.plan.rowFingerprints.map(({ rowId, fingerprint }) => {
    // Both records were replayed by the owning evaluator and have the same frozen source rows.
    const before = left.get(rowId)!;
    const after = right.get(rowId)!;
    let transition: RowTransition;
    if (before.passed) transition = after.passed ? "unchanged_pass" : "regressed";
    else transition = after.passed ? "improved" : "unchanged_fail";
    counts[transition]++;
    return { rowId, rowFingerprint: fingerprint, baselineGateId: before.id, candidateGateId: after.id, transition };
  });
  const baselinePassingRows = counts.unchanged_pass + counts.regressed;
  const candidatePassingRows = counts.unchanged_pass + counts.improved;
  const deltaPassingRows = candidatePassingRows - baselinePassingRows;
  const comparison: Omit<ProvidedOutputComparison, "fingerprint"> = {
    schemaVersion: "provided-output-comparison-v1",
    workspaceId: baseline.workspaceId,
    datasetFingerprint: baseline.plan.datasetFingerprint,
    evalSetFingerprint: baseline.plan.evalSet.contract.fingerprint,
    baseline: armSummary(baseline), candidate: armSummary(candidate), rows, counts,
    baselinePassingRows, candidatePassingRows, deltaPassingRows,
    deltaPassRatePercentagePoints: 100 * deltaPassingRows / rows.length
  };
  return { ...comparison, fingerprint: stableHash(comparison, 64) };
}

interface GroupedComparisonFields {
  comparisonFingerprint: string;
  groupingSha256: string;
  rowWeightedDeltaPercentagePoints: number;
  equalGroupDeltaPercentagePoints: number;
  groups: ProvidedOutputGroup[];
  signTest: {
    improvedGroups: number;
    regressedGroups: number;
    tiedGroups: number;
    twoSidedPValue: { numerator: string; denominator: string } | null;
  };
  fingerprint: string;
}

export type ProvidedOutputGroupedComparison =
  | (GroupedComparisonFields & { schemaVersion: "provided-output-grouped-comparison-v1" })
  | (GroupedComparisonFields & {
      schemaVersion: "provided-output-grouped-comparison-v2";
      equalGroupDeltaPercentagePointsExact: { numerator: string; denominator: string };
    });

function exactSignPValue(improved: number, regressed: number) {
  const nonTies = improved + regressed;
  if (!nonTies) return null;

  // Sum binomial coefficients in the smaller tail, then use symmetry at p=1/2.
  let coefficient = 1n;
  let tail = coefficient;
  for (let k = 1; k <= Math.min(improved, regressed); k++) {
    coefficient = coefficient * BigInt(nonTies - k + 1) / BigInt(k);
    tail += coefficient;
  }
  const total = 2n ** BigInt(nonTies);
  const twiceTail = 2n * tail;
  return { numerator: String(twiceTail > total ? total : twiceTail), denominator: String(total) };
}

/** Replay matched runs and summarize their row transitions using a separately pinned source grouping. */
export function compareGroupedProvidedOutputRunRecords(
  baselineValue: unknown, candidateValue: unknown, groupingJson: string, expectedGroupingSha256: string
): ProvidedOutputGroupedComparison {
  const grouping = readProvidedOutputGrouping(groupingJson, expectedGroupingSha256);
  const comparison = compareProvidedOutputRunRecords(baselineValue, candidateValue);
  const groups = summarizeProvidedOutputGroups(comparison.rows, validateGroupingCoverage(comparison, grouping));
  const { groupingSha256, exact } = grouping;
  const improvedGroups = groups.filter(group => group.improvedRows > group.regressedRows).length;
  const regressedGroups = groups.filter(group => group.regressedRows > group.improvedRows).length;
  const identity = { comparisonFingerprint: comparison.fingerprint, groupingSha256,
    rowWeightedDeltaPercentagePoints: comparison.deltaPassRatePercentagePoints };
  const evidence = {
    groups,
    signTest: { improvedGroups, regressedGroups, tiedGroups: groups.length - improvedGroups - regressedGroups,
      twoSidedPValue: exactSignPValue(improvedGroups, regressedGroups) }
  };
  if (exact) {
    const grouped = {
      schemaVersion: "provided-output-grouped-comparison-v2" as const, ...identity,
      ...exactEqualGroupDelta(groups),
      ...evidence
    };
    return { ...grouped, fingerprint: stableHash(grouped, 64) };
  }

  const grouped = {
    schemaVersion: "provided-output-grouped-comparison-v1" as const, ...identity,
    equalGroupDeltaPercentagePoints: groups.reduce((total, group) => total + group.deltaPassRatePercentagePoints, 0) / groups.length,
    ...evidence
  };
  return { ...grouped, fingerprint: stableHash(grouped, 64) };
}
