import { textHash } from "./hash";
import type { ProvidedOutputComparison } from "./provided-output-comparison";
import { PROVIDED_OUTPUT_LIMITS, ProvidedOutputRunError } from "./provided-output-runs";
import { parseJsonWithUniqueKeys } from "./strict-json";

export interface ProvidedOutputGroup {
  groupId: string;
  rowIds: string[];
  improvedRows: number;
  regressedRows: number;
  deltaPassRatePercentagePoints: number;
}

function groupingObject(value: unknown, keys: string[]): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value) &&
      Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))) {
    return value as Record<string, unknown>;
  }
  throw new ProvidedOutputRunError("provided_output_grouping_invalid");
}

function groupingId(value: unknown): string {
  if (typeof value === "string" && value.length <= PROVIDED_OUTPUT_LIMITS.identifierBytes && value.trim() &&
      !/[\u0000\uD800-\uDFFF]/u.test(value) && new TextEncoder().encode(value).length <= PROVIDED_OUTPUT_LIMITS.identifierBytes) {
    return value;
  }
  throw new ProvidedOutputRunError("provided_output_grouping_invalid");
}

export function readProvidedOutputGrouping(groupingJson: string, expectedGroupingSha256: string) {
  const groupingByteLimit = PROVIDED_OUTPUT_LIMITS.datasetBytes;
  if (typeof groupingJson !== "string" || groupingJson.length > groupingByteLimit ||
      new TextEncoder().encode(groupingJson).length > groupingByteLimit) {
    throw new ProvidedOutputRunError("provided_output_grouping_invalid");
  }
  const groupingSha256 = textHash(groupingJson, 64);
  if (groupingSha256 !== expectedGroupingSha256) {
    throw new ProvidedOutputRunError("provided_output_grouping_digest_mismatch");
  }
  let decoded: unknown;
  try { decoded = parseJsonWithUniqueKeys(groupingJson); }
  catch { throw new ProvidedOutputRunError("provided_output_grouping_invalid"); }
  const grouping = groupingObject(decoded, ["schemaVersion", "datasetFingerprint", "memberships"]);
  const exact = grouping.schemaVersion === "provided-output-grouping-v2";
  if ((!exact && grouping.schemaVersion !== "provided-output-grouping-v1") || !Array.isArray(grouping.memberships) ||
      grouping.memberships.length > PROVIDED_OUTPUT_LIMITS.rows) {
    throw new ProvidedOutputRunError("provided_output_grouping_invalid");
  }
  return { groupingSha256, exact, datasetFingerprint: grouping.datasetFingerprint, memberships: grouping.memberships };
}

export function validateGroupingCoverage(
  comparison: ProvidedOutputComparison, grouping: ReturnType<typeof readProvidedOutputGrouping>
) {
  if (grouping.datasetFingerprint !== comparison.datasetFingerprint) {
    throw new ProvidedOutputRunError("provided_output_grouping_dataset_mismatch");
  }
  const rowGroups = new Map<string, string>();
  for (const entry of grouping.memberships) {
    const membership = groupingObject(entry, ["rowId", "groupId"]);
    const rowId = groupingId(membership.rowId);
    const groupId = groupingId(membership.groupId);
    if (rowGroups.has(rowId)) throw new ProvidedOutputRunError("provided_output_grouping_coverage_invalid");
    rowGroups.set(rowId, groupId);
  }
  if (rowGroups.size !== comparison.rows.length || comparison.rows.some(row => !rowGroups.has(row.rowId))) {
    throw new ProvidedOutputRunError("provided_output_grouping_coverage_invalid");
  }
  return rowGroups;
}

export function summarizeProvidedOutputGroups(
  rows: ProvidedOutputComparison["rows"], rowGroups: ReadonlyMap<string, string>
): ProvidedOutputGroup[] {
  const counts = new Map<string, Omit<ProvidedOutputGroup, "deltaPassRatePercentagePoints">>();
  for (const row of rows) {
    const groupId = rowGroups.get(row.rowId)!;
    const group = counts.get(groupId) ?? { groupId, rowIds: [], improvedRows: 0, regressedRows: 0 };
    group.rowIds.push(row.rowId);
    if (row.transition === "improved") group.improvedRows++;
    if (row.transition === "regressed") group.regressedRows++;
    counts.set(groupId, group);
  }
  return [...counts.keys()].sort().map(groupId => {
    const group = counts.get(groupId)!;
    return { ...group, deltaPassRatePercentagePoints: 100 * (group.improvedRows - group.regressedRows) / group.rowIds.length };
  });
}

export function exactEqualGroupDelta(groups: ProvidedOutputGroup[]) {
  let numerator = 0n;
  let denominator = 1n;
  for (const group of groups) {
    const size = BigInt(group.rowIds.length);
    const net = BigInt(group.improvedRows - group.regressedRows);
    numerator = numerator * size + net * denominator;
    denominator *= size;
  }
  numerator *= 100n;
  denominator *= BigInt(groups.length);

  let divisor = numerator < 0n ? -numerator : numerator;
  let remainder = denominator;
  while (remainder !== 0n) {
    [divisor, remainder] = [remainder, divisor % remainder];
  }
  numerator /= divisor;
  denominator /= divisor;
  return {
    equalGroupDeltaPercentagePoints: Number(numerator) / Number(denominator),
    equalGroupDeltaPercentagePointsExact: { numerator: String(numerator), denominator: String(denominator) }
  };
}
