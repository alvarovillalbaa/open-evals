import { stableHash, stableStringify, textHash } from "./hash";
import { compareProvidedOutputRunRecords } from "./provided-output-comparison";
import type { ProvidedOutputComparison } from "./provided-output-comparison";
import { exactEqualGroupDelta, readProvidedOutputGrouping, summarizeProvidedOutputGroups, validateGroupingCoverage } from "./provided-output-groups";
import type { ProvidedOutputGroup } from "./provided-output-groups";
import { PROVIDED_OUTPUT_LIMITS, ProvidedOutputRunError } from "./provided-output-runs";

const MAX_SLICES = 32;
const SLICE_ID = /^[a-z][a-z0-9-]{0,63}$/;

export interface ProvidedOutputSlicedComparison {
  schemaVersion: "provided-output-sliced-comparison-v1";
  comparisonFingerprint: string;
  sliceManifestSha256: string;
  coveredRows: number;
  unassignedRowIds: string[];
  multiplyAssignedRowIds: string[];
  slices: Array<{
    sliceId: string;
    rowIds: string[];
    counts: ProvidedOutputComparison["counts"];
    baselinePassingRows: number;
    candidatePassingRows: number;
    deltaPassRatePercentagePoints: number;
  }>;
  fingerprint: string;
}

export interface ProvidedOutputGroupedSlicedComparison extends
  Omit<ProvidedOutputSlicedComparison, "schemaVersion" | "slices"> {
  schemaVersion: "provided-output-grouped-sliced-comparison-v1";
  groupingSha256: string;
  slices: Array<ProvidedOutputSlicedComparison["slices"][number] & {
    groups: ProvidedOutputGroup[];
    equalGroupDeltaPercentagePoints: number;
    equalGroupDeltaPercentagePointsExact: { numerator: string; denominator: string };
  }>;
}

function exactObject(value: unknown, keys: string[]): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length &&
      keys.every(key => Object.hasOwn(value, key))) return value as Record<string, unknown>;
  throw new ProvidedOutputRunError("provided_output_slices_invalid");
}

function readSliceManifest(sliceManifestJson: string, expectedSliceManifestSha256: string) {
  const limit = PROVIDED_OUTPUT_LIMITS.datasetBytes;
  if (typeof sliceManifestJson !== "string" || sliceManifestJson.length > limit ||
      new TextEncoder().encode(sliceManifestJson).length > limit) {
    throw new ProvidedOutputRunError("provided_output_slices_invalid");
  }
  const sliceManifestSha256 = textHash(sliceManifestJson, 64);
  if (sliceManifestSha256 !== expectedSliceManifestSha256) {
    throw new ProvidedOutputRunError("provided_output_slices_digest_mismatch");
  }
  let decoded: unknown;
  try { decoded = JSON.parse(sliceManifestJson); }
  catch { throw new ProvidedOutputRunError("provided_output_slices_invalid"); }
  const { schemaVersion, datasetFingerprint, slices } = exactObject(decoded, ["schemaVersion", "datasetFingerprint", "slices"]);
  if (schemaVersion !== "provided-output-slice-manifest-v1" ||
      typeof datasetFingerprint !== "string" || !Array.isArray(slices) ||
      slices.length < 1 || slices.length > MAX_SLICES) {
    throw new ProvidedOutputRunError("provided_output_slices_invalid");
  }

  return { manifest: { schemaVersion, datasetFingerprint, slices }, sliceManifestJson, sliceManifestSha256 };
}

function summarizeSlices(
  comparison: ProvidedOutputComparison,
  { manifest, sliceManifestJson, sliceManifestSha256 }: ReturnType<typeof readSliceManifest>
) {
  if (manifest.datasetFingerprint !== comparison.datasetFingerprint) {
    throw new ProvidedOutputRunError("provided_output_slices_dataset_mismatch");
  }
  const membershipCount = new Map(comparison.rows.map(row => [row.rowId, 0]));
  const rowsBySlice = new Map<string, Set<string>>();
  for (const entry of manifest.slices) {
    const { sliceId, rowIds } = exactObject(entry, ["sliceId", "rowIds"]);
    if (typeof sliceId !== "string" || !SLICE_ID.test(sliceId) || rowsBySlice.has(sliceId) ||
        !Array.isArray(rowIds) || rowIds.length < 1 || rowIds.length > PROVIDED_OUTPUT_LIMITS.rows) {
      throw new ProvidedOutputRunError("provided_output_slices_invalid");
    }
    const members = new Set<string>();
    for (const rowId of rowIds) {
      if (typeof rowId !== "string" || !membershipCount.has(rowId) || members.has(rowId)) {
        throw new ProvidedOutputRunError("provided_output_slices_coverage_invalid");
      }
      members.add(rowId);
      membershipCount.set(rowId, membershipCount.get(rowId)! + 1);
    }
    rowsBySlice.set(sliceId, members);
  }
  // Enforce one wire representation, including rejection of duplicate object fields.
  if (stableStringify(manifest) + "\n" !== sliceManifestJson) {
    throw new ProvidedOutputRunError("provided_output_slices_noncanonical");
  }

  const slices = [...rowsBySlice.keys()].sort().map(sliceId => {
    const members = rowsBySlice.get(sliceId)!;
    const rows = comparison.rows.filter(row => members.has(row.rowId));
    const counts = { improved: 0, regressed: 0, unchanged_pass: 0, unchanged_fail: 0 };
    for (const row of rows) counts[row.transition]++;
    return { sliceId, rowIds: rows.map(row => row.rowId), counts,
      baselinePassingRows: counts.unchanged_pass + counts.regressed,
      candidatePassingRows: counts.unchanged_pass + counts.improved,
      deltaPassRatePercentagePoints: 100 * (counts.improved - counts.regressed) / rows.length };
  });
  const unassignedRowIds = comparison.rows.filter(row => membershipCount.get(row.rowId) === 0).map(row => row.rowId);
  const multiplyAssignedRowIds = comparison.rows.filter(row => membershipCount.get(row.rowId)! > 1).map(row => row.rowId);
  return {
    comparisonFingerprint: comparison.fingerprint,
    sliceManifestSha256, coveredRows: comparison.rows.length - unassignedRowIds.length,
    unassignedRowIds, multiplyAssignedRowIds, slices
  };
}

/** Report paired effects within prespecified, possibly overlapping sets of frozen rows. */
export function compareSlicedProvidedOutputRunRecords(
  baselineValue: unknown, candidateValue: unknown, sliceManifestJson: string, expectedSliceManifestSha256: string
): ProvidedOutputSlicedComparison {
  const manifest = readSliceManifest(sliceManifestJson, expectedSliceManifestSha256);
  const comparison = compareProvidedOutputRunRecords(baselineValue, candidateValue);
  const report = { schemaVersion: "provided-output-sliced-comparison-v1" as const,
    ...summarizeSlices(comparison, manifest) };
  return { ...report, fingerprint: stableHash(report, 64) };
}

/** Retain the row-weighted and exact equal-source changes within each frozen slice. */
export function compareGroupedSlicedProvidedOutputRunRecords(
  baselineValue: unknown, candidateValue: unknown,
  inputs: {
    groupingJson: string;
    expectedGroupingSha256: string;
    sliceManifestJson: string;
    expectedSliceManifestSha256: string;
  }
): ProvidedOutputGroupedSlicedComparison {
  const grouping = readProvidedOutputGrouping(inputs.groupingJson, inputs.expectedGroupingSha256);
  if (!grouping.exact) throw new ProvidedOutputRunError("provided_output_grouped_slices_requires_v2_grouping");
  const manifest = readSliceManifest(inputs.sliceManifestJson, inputs.expectedSliceManifestSha256);
  const comparison = compareProvidedOutputRunRecords(baselineValue, candidateValue);
  const rowGroups = validateGroupingCoverage(comparison, grouping);
  const { slices, ...coverage } = summarizeSlices(comparison, manifest);
  const rowsById = new Map(comparison.rows.map(row => [row.rowId, row]));
  const report = {
    schemaVersion: "provided-output-grouped-sliced-comparison-v1" as const,
    ...coverage, groupingSha256: grouping.groupingSha256,
    slices: slices.map(slice => {
      const groups = summarizeProvidedOutputGroups(slice.rowIds.map(rowId => rowsById.get(rowId)!), rowGroups);
      return { ...slice, groups, ...exactEqualGroupDelta(groups) };
    })
  };
  return { ...report, fingerprint: stableHash(report, 64) };
}
