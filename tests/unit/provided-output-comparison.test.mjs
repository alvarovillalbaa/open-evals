// T1: actual immutable provided-output plans, deterministic scoring and record parsing.
import assert from "node:assert/strict";
import test from "node:test";
import { prepareCustomEvalSet } from "../../packages/core/src/custom-evals.ts";
import { stableHash, stableStringify, textHash } from "../../packages/core/src/hash.ts";
import { compareGroupedProvidedOutputRunRecords, compareProvidedOutputRunRecords } from "../../packages/core/src/provided-output-comparison.ts";
import {
  compareGroupedSlicedProvidedOutputRunRecords, compareSlicedProvidedOutputRunRecords
} from "../../packages/core/src/provided-output-slices.ts";
import { prepareProvidedOutputRunRecord, resolveProvidedOutputRun } from "../../packages/core/src/provided-output-runs.ts";
import { parseJsonWithUniqueKeys } from "../../packages/core/src/strict-json.ts";

const BASELINE = "11111111-1111-4111-8111-111111111111";
const CANDIDATE = "22222222-2222-4222-8222-222222222222";
const SET = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VERSION = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ids = ["a", "b", "c", "d"];
const absent = () => ({ present: false, value: null });

function dataset(rowIds = ids) {
  return {
    dataset: { id: "owned-data", name: "Owned rows", kind: "user" },
    version: { id: "source-v1", datasetId: "owned-data", version: 1, fingerprint: "declared-v1", createdAt: "2026-11-19T00:00:00.000Z" },
    rows: rowIds.map(id => ({ id, rowKey: id, input: { text: id }, expectedOutput: absent(), context: absent(),
      history: absent(), traceFixture: absent(), metadata: {}, reviewStatus: "synthetic" }))
  };
}

function record(runId, passing, { workspaceId = "paired", source = dataset(), threshold = 75,
                                  contains = "accepted", versionId = VERSION } = {}) {
  const contract = prepareCustomEvalSet({
    schemaVersion: "custom-eval-set-draft-v1", setId: SET, versionId, version: 1,
    expectedVersionId: null, name: "Decision marker", contains, datasetPassRateThreshold: threshold
  }).contract;
  const item = contract.itemVersions[0].item;
  const evalSet = { contract, members: [{ evalSetVersionId: versionId, evalItemVersionId: item.id,
    position: 0, weight: 1, criticality: "critical", itemFingerprint: item.fingerprint }] };
  const draft = { schemaVersion: "provided-output-run-draft-v1", runId, datasetVersionId: source.version.id,
    evalSetVersionId: contract.id, outputs: source.rows.map(({ id: rowId }) => ({
      rowId, output: passing.includes(rowId) ? "accepted" : ""
    })) };
  const plan = resolveProvidedOutputRun({ workspaceId, draft, dataset: source, evalSet });
  return prepareProvidedOutputRunRecord({
    workspaceId, dataset: source, evalSet, request: {
      schemaVersion: "provided-output-run-request-v1", draft, expectedPlanFingerprint: plan.fingerprint
    }
  });
}

test("positive paired score change can preserve an authoritative hard failure", () => {
  const baseline = record(BASELINE, ["a", "b"]), candidate = record(CANDIDATE, ["a", "b", "c"]);
  const compared = compareProvidedOutputRunRecords(baseline, candidate);
  assert.equal(compared.deltaPassingRows, 1);
  assert.equal(compared.deltaPassRatePercentagePoints, 25);
  assert.equal(compared.baseline.datasetGate.passed, false);
  assert.equal(compared.candidate.datasetGate.passed, true);
  assert.equal(compared.candidate.runGate.decision, "hard_fail");
  assert.deepEqual(compared.counts, { improved: 1, regressed: 0, unchanged_pass: 2, unchanged_fail: 1 });
  assert.deepEqual(compared.rows.map(row => [row.rowId, row.transition]),
    [["a", "unchanged_pass"], ["b", "unchanged_pass"], ["c", "improved"], ["d", "unchanged_fail"]]);
  for (const row of compared.rows) {
    assert.equal(row.rowFingerprint, baseline.plan.rowFingerprints.find(source => source.rowId === row.rowId).fingerprint);
    assert.equal(row.candidateGateId, candidate.execution.gates.find(gate => gate.level === "row" && gate.scopeId === row.rowId).id);
  }
  const { fingerprint, ...claims } = compared;
  assert.equal(fingerprint, stableHash(claims, 64));
  assert.equal(compared.baseline.recordFingerprint, baseline.fingerprint);
  assert.equal(compared.candidate.planFingerprint, candidate.plan.fingerprint);
});

test("equal scores retain the row transition in each direction", () => {
  const baseline = record(BASELINE, ["a", "b"]), candidate = record(CANDIDATE, ["b", "c"]);
  const compared = compareProvidedOutputRunRecords(baseline, candidate);
  assert.equal(compared.deltaPassRatePercentagePoints, 0);
  assert.deepEqual(compared.counts, { improved: 1, regressed: 1, unchanged_pass: 1, unchanged_fail: 1 });
  assert.deepEqual(compared.rows.map(row => row.transition), ["regressed", "unchanged_pass", "improved", "unchanged_fail"]);
  const passing = compareProvidedOutputRunRecords(baseline, record(CANDIDATE, ids));
  assert.equal(passing.candidate.runGate.decision, "pass");
  assert.equal(passing.deltaPassRatePercentagePoints, 50);
  assert.equal(compareProvidedOutputRunRecords(record(BASELINE, ids), candidate).deltaPassRatePercentagePoints, -50);
});

test("valid records with different comparison conditions fail closed", () => {
  const baseline = record(BASELINE, ["a"]);
  const otherRow = dataset();
  otherRow.rows[0].input.text = "edited";
  const changedVersion = dataset();
  changedVersion.version.version = 2;
  const changes = [
    [record(CANDIDATE, ["a"], { source: otherRow }), "dataset_mismatch"],
    [record(CANDIDATE, ["a"], { source: changedVersion }), "dataset_mismatch"],
    [record(CANDIDATE, ["a"], { threshold: 74 }), "eval_set_mismatch"],
    [record(CANDIDATE, ["a"], { contains: "different" }), "eval_set_mismatch"],
    [record(CANDIDATE, ["a"], { versionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }), "eval_set_mismatch"],
    [record(CANDIDATE, ["a"], { workspaceId: "other" }), "workspace_mismatch"],
    [record(BASELINE, ["b"]), "requires_distinct_runs"]
  ];
  for (const [candidate, suffix] of changes) {
    assert.throws(() => compareProvidedOutputRunRecords(baseline, candidate),
      error => error.status === 422 && error.code === "provided_output_comparison_" + suffix);
  }
});

test("changed execution, omitted results and rehashed forged gates are rejected by the existing parser", () => {
  const baseline = record(BASELINE, ["a"]);
  for (const mutation of [
    value => value.execution.results.pop(),
    value => value.execution.gates.find(gate => gate.level === "run").passed = true,
    value => value.execution.results[0].evalItemVersionId = "wrong-version"
  ]) {
    const candidate = structuredClone(record(CANDIDATE, ["a", "b", "c"]));
    mutation(candidate);
    const { fingerprint: unusedExecution, ...execution } = candidate.execution;
    candidate.execution.fingerprint = stableHash(execution, 64);
    const { fingerprint: unusedRecord, ...contents } = candidate;
    candidate.fingerprint = stableHash(contents, 64);
    assert.throws(() => compareProvidedOutputRunRecords(baseline, candidate), /provided_output_record_invalid/);
  }
});

test("reordering source arrays and output rows preserves identities and comparisons", () => {
  const baseline = record(BASELINE, ["a", "d"]);
  const first = compareProvidedOutputRunRecords(baseline, record(CANDIDATE, ["c", "d"]));
  const source = dataset();
  source.rows.reverse();
  assert.deepEqual(compareProvidedOutputRunRecords(baseline, record(CANDIDATE, ["c", "d"], { source })), first);
  assert.deepEqual(compareProvidedOutputRunRecords(baseline, record(CANDIDATE, ["a", "d"])).counts,
    { improved: 0, regressed: 0, unchanged_pass: 2, unchanged_fail: 2 });
});

function groupingFor(baseline, groups = ["A", "A", "A", "B"], schemaVersion = "provided-output-grouping-v1") {
  return { schemaVersion, datasetFingerprint: baseline.plan.datasetFingerprint,
    memberships: baseline.plan.rowFingerprints.map(({ rowId }, index) => ({ rowId, groupId: groups[index] })) };
}

function groupedCompare(baseline, candidate, grouping = groupingFor(baseline)) {
  const json = JSON.stringify(grouping);
  return compareGroupedProvidedOutputRunRecords(baseline, candidate, json, textHash(json, 64));
}

test("unique JSON scopes are local to objects and keys are decoded before comparison", () => {
  const separate = '{"name":[{"name" \n :"}"}, {"\\u006eame":"{ \\"x\\": false }"}]}';
  assert.deepEqual(parseJsonWithUniqueKeys(separate), JSON.parse(separate));
  for (const raw of ['{"rows":[{"":0,"":1}]}', '{"rows":[{"\\u0061":0,"a":1}]}']) {
    assert.throws(() => parseJsonWithUniqueKeys(raw), /duplicate JSON object key/);
  }
  assert.throws(() => parseJsonWithUniqueKeys('{"x":"unterminated}'), SyntaxError);
});

test("pinned grouping rejects repeated fields, including escaped aliases", () => {
  const baseline = record(BASELINE, ["d"]), candidate = record(CANDIDATE, ["a", "b", "c"]);
  const json = JSON.stringify(groupingFor(baseline));
  const alternatives = [
    json.replace('"groupId":"B"', '"groupId":"B","group\\u0049d":"A"'),
    json.replace('"rowId":"d"', '"rowId":"d","rowId":"d"'),
    json.replace('"schemaVersion":', '"schemaVersion":"ignored","schemaVersion":')
  ];
  for (const raw of alternatives) {
    assert.notEqual(raw, json);
    assert.throws(() => compareGroupedProvidedOutputRunRecords(baseline, candidate, raw, textHash(raw, 64)),
      error => error.status === 422 && error.code === "provided_output_grouping_invalid");
  }
});

test("grouping accepts formatting and treats escaped punctuation as string data", () => {
  const baseline = record(BASELINE, ["d"]), candidate = record(CANDIDATE, ["a", "b", "c"]);
  const group = '{ "groupId": "\\\\" }';
  const raw = JSON.stringify(groupingFor(baseline, [group, group, group, "B"]), null, 2) + "\n";
  const compared = compareGroupedProvidedOutputRunRecords(baseline, candidate, raw, textHash(raw, 64));
  const result = compared.groups.find(entry => entry.groupId === group);
  assert.deepEqual(result.rowIds, ["a", "b", "c"]);
  assert.equal(compared.equalGroupDeltaPercentagePoints, 0);
  assert.equal(compared.groupingSha256, textHash(raw, 64));
});

test("group weighting keeps row counts, a distinct effect, and the original replay identity", () => {
  const baseline = record(BASELINE, ["d"]), candidate = record(CANDIDATE, ["a", "b", "c"]);
  const grouping = groupingFor(baseline);
  const result = groupedCompare(baseline, candidate, grouping);
  assert.deepEqual(result.groups, [
    { groupId: "A", rowIds: ["a", "b", "c"], improvedRows: 3, regressedRows: 0, deltaPassRatePercentagePoints: 100 },
    { groupId: "B", rowIds: ["d"], improvedRows: 0, regressedRows: 1, deltaPassRatePercentagePoints: -100 }
  ]);
  assert.equal(result.rowWeightedDeltaPercentagePoints, 50);
  assert.equal(result.equalGroupDeltaPercentagePoints, 0);
  assert.deepEqual(result.signTest, { improvedGroups: 1, regressedGroups: 1, tiedGroups: 0,
    twoSidedPValue: { numerator: "4", denominator: "4" } });
  assert.equal(result.comparisonFingerprint, compareProvidedOutputRunRecords(baseline, candidate).fingerprint);
  const { fingerprint, ...claims } = result;
  assert.equal(fingerprint, stableHash(claims, 64));
  assert.deepEqual(groupedCompare(baseline, candidate, grouping), result);
  grouping.memberships.reverse();
  const reordered = groupedCompare(baseline, candidate, grouping);
  assert.deepEqual(reordered.groups, result.groups);
  assert.notEqual(reordered.groupingSha256, result.groupingSha256);
  assert.notEqual(reordered.fingerprint, result.fingerprint);
});

test("exact sign tails count a group with offsetting movements as tied", () => {
  const baseline = record(BASELINE, ["a"]);
  const candidate = record(CANDIDATE, ["b", "c", "d"]);
  const grouping = groupingFor(baseline, ["overlap", "overlap", "source-c", "source-d"]);
  const result = groupedCompare(baseline, candidate, grouping);
  assert.deepEqual(result.signTest, { improvedGroups: 2, regressedGroups: 0, tiedGroups: 1,
    twoSidedPValue: { numerator: "2", denominator: "4" } });
  const overlap = result.groups[0];
  assert.deepEqual([overlap.improvedRows, overlap.regressedRows, overlap.deltaPassRatePercentagePoints], [1, 1, 0]);
  const reversed = groupedCompare(candidate, baseline, grouping);
  assert.deepEqual(reversed.signTest, { improvedGroups: 0, regressedGroups: 2, tiedGroups: 1,
    twoSidedPValue: result.signTest.twoSidedPValue });
  assert.equal(reversed.equalGroupDeltaPercentagePoints, -result.equalGroupDeltaPercentagePoints);
  assert.deepEqual(groupedCompare(baseline, record(CANDIDATE, ["a"]), grouping).signTest,
    { improvedGroups: 0, regressedGroups: 0, tiedGroups: 3, twoSidedPValue: null });
});

test("v2 cancels unequal group fractions exactly under renaming and reordering", () => {
  const source = dataset(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"]);
  const baseline = record(BASELINE, ["f", "g", "h", "i", "j"], { source });
  const candidate = record(CANDIDATE, ["a", "c"], { source });
  const labels = ["A", "A", "B", "B", "B", "C", "C", "C", "C", "C", "C"];
  const renamed = labels.map(label => ({ A: "A", B: "C", C: "B" })[label]);
  const legacy = groupedCompare(baseline, candidate, groupingFor(baseline, labels));
  assert.notEqual(legacy.equalGroupDeltaPercentagePoints, 0);
  assert.notEqual(legacy.equalGroupDeltaPercentagePoints,
    groupedCompare(baseline, candidate, groupingFor(baseline, renamed)).equalGroupDeltaPercentagePoints);
  for (const groupIds of [labels, renamed]) {
    const grouping = groupingFor(baseline, groupIds, "provided-output-grouping-v2");
    grouping.memberships.reverse();
    const result = groupedCompare(baseline, candidate, grouping);
    assert.equal(result.schemaVersion, "provided-output-grouped-comparison-v2");
    assert.equal(result.equalGroupDeltaPercentagePoints, 0);
    assert.deepEqual(result.equalGroupDeltaPercentagePointsExact, { numerator: "0", denominator: "1" });
    assert.equal(result.rowWeightedDeltaPercentagePoints, -300 / 11);
    assert.deepEqual(result.signTest, legacy.signTest);
    const { fingerprint, ...claims } = result;
    assert.equal(fingerprint, stableHash(claims, 64));
  }
});

test("v2 emits reduced signed fractions and still binds the raw membership bytes", () => {
  const baseline = record(BASELINE, []), candidate = record(CANDIDATE, ["a"]);
  const grouping = groupingFor(baseline, undefined, "provided-output-grouping-v2");
  const forward = groupedCompare(baseline, candidate, grouping);
  const reverse = groupedCompare(candidate, baseline, grouping);
  assert.deepEqual(forward.equalGroupDeltaPercentagePointsExact, { numerator: "50", denominator: "3" });
  assert.deepEqual(reverse.equalGroupDeltaPercentagePointsExact, { numerator: "-50", denominator: "3" });
  assert.equal(forward.equalGroupDeltaPercentagePoints, 50 / 3);
  assert.equal(reverse.equalGroupDeltaPercentagePoints, -50 / 3);
  const json = JSON.stringify(grouping);
  assert.throws(() => compareGroupedProvidedOutputRunRecords(baseline, candidate, json + "\n", textHash(json, 64)),
    /provided_output_grouping_digest_mismatch/);
  grouping.memberships[0].rowId = grouping.memberships[1].rowId;
  assert.throws(() => groupedCompare(baseline, candidate, grouping), /provided_output_grouping_coverage_invalid/);
});

test("grouping requires the pinned bytes and exactly one valid membership for every frozen row", () => {
  const baseline = record(BASELINE, ["a"]), candidate = record(CANDIDATE, ["b"]);
  const json = JSON.stringify(groupingFor(baseline));
  assert.throws(() => compareGroupedProvidedOutputRunRecords(baseline, candidate, json + "\n", textHash(json, 64)),
    /provided_output_grouping_digest_mismatch/);
  assert.throws(() => compareGroupedProvidedOutputRunRecords(baseline, candidate, "{", textHash("{", 64)),
    /provided_output_grouping_invalid/);
  for (const [mutate, code] of [
    [value => { value.schemaVersion = "future"; }, "invalid"],
    [value => { value.datasetFingerprint = "0".repeat(64); }, "dataset_mismatch"],
    [value => { value.memberships.pop(); }, "coverage_invalid"],
    [value => { value.memberships[0].rowId = "missing-from-dataset"; }, "coverage_invalid"],
    [value => { value.memberships[0].rowId = "b"; }, "coverage_invalid"],
    [value => { value.memberships[0].groupId = " "; }, "invalid"],
    [value => { value.memberships[0].groupId = "é".repeat(257); }, "invalid"],
    [value => { value.memberships[0].groupId = "\ud800"; }, "invalid"],
    [value => { value.memberships[0].unexpected = true; }, "invalid"]
  ]) {
    const grouping = groupingFor(baseline);
    mutate(grouping);
    assert.throws(() => groupedCompare(baseline, candidate, grouping),
      error => error.status === 422 && error.code === "provided_output_grouping_" + code);
  }
  const edited = structuredClone(candidate);
  edited.execution.gates.find(gate => gate.level === "run").passed = true;
  assert.throws(() => groupedCompare(baseline, edited), /provided_output_record_invalid/);
});

function sliceManifest(baseline) {
  return { schemaVersion: "provided-output-slice-manifest-v1", datasetFingerprint: baseline.plan.datasetFingerprint,
    slices: [{ sliceId: "target", rowIds: ["c", "b"] }, { sliceId: "retention", rowIds: ["a"] },
      { sliceId: "overlap", rowIds: ["b", "a"] }] };
}

function sliceCompare(baseline, candidate, manifest = sliceManifest(baseline)) {
  const raw = stableStringify(manifest) + "\n";
  return compareSlicedProvidedOutputRunRecords(baseline, candidate, raw, textHash(raw, 64));
}

function groupedSliceInputs(grouping, manifest) {
  const groupingJson = JSON.stringify(grouping);
  const sliceManifestJson = stableStringify(manifest) + "\n";
  return { groupingJson, expectedGroupingSha256: textHash(groupingJson, 64),
    sliceManifestJson, expectedSliceManifestSha256: textHash(sliceManifestJson, 64) };
}

test("grouped slices preserve both effects when repeated sources change direction", () => {
  const source = dataset(["a", "b", "c", "d", "e", "f", "g"]);
  const baseline = record(BASELINE, ["d", "e", "f"], { source });
  const candidate = record(CANDIDATE, ["a", "b", "c", "g"], { source });
  const grouping = groupingFor(baseline, ["A", "A", "A", "B", "C", "C", "D"], "provided-output-grouping-v2");
  const manifest = { ...sliceManifest(baseline), slices: [
    { sliceId: "overlap", rowIds: ["f", "d", "b"] }, { sliceId: "mixed", rowIds: ["e", "d", "c", "b", "a"] }
  ] };
  const pins = groupedSliceInputs(grouping, manifest);
  const report = compareGroupedSlicedProvidedOutputRunRecords(baseline, candidate, pins);
  const sliced = sliceCompare(baseline, candidate, manifest);
  assert.equal(report.schemaVersion, "provided-output-grouped-sliced-comparison-v1");
  assert.equal(report.comparisonFingerprint, sliced.comparisonFingerprint);
  assert.equal(report.groupingSha256, pins.expectedGroupingSha256);
  assert.equal(report.sliceManifestSha256, sliced.sliceManifestSha256);
  assert.equal(report.coveredRows, 6);
  assert.deepEqual(report.multiplyAssignedRowIds, ["b", "d"]);
  assert.deepEqual(report.unassignedRowIds, ["g"]);
  const [mixed, overlap] = report.slices;
  assert.equal(mixed.sliceId, "mixed");
  assert.deepEqual(mixed.rowIds, ["a", "b", "c", "d", "e"]);
  assert.equal(mixed.deltaPassRatePercentagePoints, 20);
  assert.equal(mixed.equalGroupDeltaPercentagePoints, -100 / 3);
  assert.deepEqual(mixed.equalGroupDeltaPercentagePointsExact, { numerator: "-100", denominator: "3" });
  assert.deepEqual(mixed.groups.map(group => [group.groupId, group.rowIds, group.deltaPassRatePercentagePoints]),
    [["A", ["a", "b", "c"], 100], ["B", ["d"], -100], ["C", ["e"], -100]]);
  assert.deepEqual(overlap.groups.map(group => group.rowIds), [["b"], ["d"], ["f"]]);
  assert.equal(compareProvidedOutputRunRecords(baseline, candidate).candidate.runGate.decision, "hard_fail");
  const { fingerprint, ...claims } = report;
  assert.equal(fingerprint, stableHash(claims, 64));
});

test("an all-row slice agrees exactly with grouped v2, including cancellation", () => {
  const rowIds = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"];
  const source = dataset(rowIds);
  const baseline = record(BASELINE, ["f", "g", "h", "i", "j"], { source });
  const candidate = record(CANDIDATE, ["a", "c"], { source });
  const grouping = groupingFor(baseline, ["C", "C", "A", "A", "A", "B", "B", "B", "B", "B", "B"],
    "provided-output-grouping-v2");
  const manifest = { ...sliceManifest(baseline), slices: [{ sliceId: "all-rows", rowIds }] };
  const pooled = groupedCompare(baseline, candidate, grouping);
  const pins = groupedSliceInputs(grouping, manifest);
  const report = compareGroupedSlicedProvidedOutputRunRecords(baseline, candidate, pins);
  const [slice] = report.slices;
  assert.equal(slice.deltaPassRatePercentagePoints, pooled.rowWeightedDeltaPercentagePoints);
  assert.deepEqual(slice.groups, pooled.groups);
  assert.deepEqual(slice.equalGroupDeltaPercentagePointsExact, { numerator: "0", denominator: "1" });
  assert.equal(slice.equalGroupDeltaPercentagePoints, 0);
  grouping.memberships.reverse();
  rowIds.reverse();
  const reordered = compareGroupedSlicedProvidedOutputRunRecords(baseline, candidate,
    groupedSliceInputs(grouping, manifest));
  assert.deepEqual(reordered.slices, report.slices);
  assert.notEqual(reordered.fingerprint, report.fingerprint);
});

test("grouped slices require both independent pins and complete global grouping", () => {
  const baseline = record(BASELINE, ["a"]), candidate = record(CANDIDATE, ["b"]);
  const grouping = groupingFor(baseline, ["A", "A", "B", "C"], "provided-output-grouping-v2");
  const manifest = sliceManifest(baseline);
  const pins = groupedSliceInputs(grouping, manifest);
  const compare = overrides => compareGroupedSlicedProvidedOutputRunRecords(
    baseline, candidate, { ...pins, ...overrides });
  assert.throws(() => compare({ expectedGroupingSha256: "0".repeat(64) }), /provided_output_grouping_digest_mismatch/);
  assert.throws(() => compare({ expectedSliceManifestSha256: "0".repeat(64) }), /provided_output_slices_digest_mismatch/);
  const legacy = { ...grouping, schemaVersion: "provided-output-grouping-v1" };
  assert.throws(() => compare(groupedSliceInputs(legacy, manifest)), /provided_output_grouped_slices_requires_v2/);
  const partial = { ...grouping, memberships: grouping.memberships.slice(0, -1) };
  assert.throws(() => compare(groupedSliceInputs(partial, manifest)), /provided_output_grouping_coverage_invalid/);
  const otherDataset = { ...grouping, datasetFingerprint: "0".repeat(64) };
  assert.throws(() => compare(groupedSliceInputs(otherDataset, manifest)), /provided_output_grouping_dataset_mismatch/);
  const noncanonical = pins.sliceManifestJson + " ";
  assert.throws(() => compare({ sliceManifestJson: noncanonical, expectedSliceManifestSha256: textHash(noncanonical, 64) }),
    /provided_output_slices_noncanonical/);
  const damaged = structuredClone(candidate);
  damaged.execution.gates.pop();
  const { fingerprint: unusedExecution, ...execution } = damaged.execution;
  damaged.execution.fingerprint = stableHash(execution, 64);
  const { fingerprint: unusedRecord, ...contents } = damaged;
  damaged.fingerprint = stableHash(contents, 64);
  assert.throws(() => compareGroupedSlicedProvidedOutputRunRecords(baseline, damaged, pins),
    /provided_output_record_invalid/);
});

test("slices expose heterogeneous and overlapping effects under the original native gates", () => {
  const baseline = record(BASELINE, ["a", "d"]), candidate = record(CANDIDATE, ["b", "c", "d"]);
  const comparison = compareProvidedOutputRunRecords(baseline, candidate);
  const result = sliceCompare(baseline, candidate);
  assert.equal(comparison.deltaPassRatePercentagePoints, 25);
  assert.equal(comparison.candidate.runGate.decision, "hard_fail");
  assert.equal(result.comparisonFingerprint, comparison.fingerprint);
  assert.equal(result.coveredRows, 3);
  assert.deepEqual(result.multiplyAssignedRowIds, ["a", "b"]);
  assert.deepEqual(result.unassignedRowIds, ["d"]);
  assert.deepEqual(result.slices.map(row => [row.sliceId, row.rowIds, row.baselinePassingRows, row.candidatePassingRows,
    row.deltaPassRatePercentagePoints]), [
    ["overlap", ["a", "b"], 1, 1, 0], ["retention", ["a"], 1, 0, -100], ["target", ["b", "c"], 0, 2, 100]
  ]);
  assert.deepEqual(result.slices[0].counts, { improved: 1, regressed: 1, unchanged_pass: 0, unchanged_fail: 0 });
  const { fingerprint, ...claims } = result;
  assert.equal(fingerprint, stableHash(claims, 64));
});

test("slice reports preserve native row order while raw manifest order changes the identity", () => {
  const baseline = record(BASELINE, ["a"]), candidate = record(CANDIDATE, ["c"]);
  const manifest = sliceManifest(baseline);
  const original = sliceCompare(baseline, candidate, manifest);
  manifest.slices.reverse();
  manifest.slices.forEach(slice => slice.rowIds.reverse());
  const reordered = sliceCompare(baseline, candidate, manifest);
  assert.deepEqual(reordered.slices, original.slices);
  assert.notEqual(reordered.sliceManifestSha256, original.sliceManifestSha256);
  assert.notEqual(reordered.fingerprint, original.fingerprint);
  const reversed = sliceCompare(candidate, baseline, manifest);
  assert.deepEqual(reversed.slices.map(row => row.deltaPassRatePercentagePoints),
    original.slices.map(row => 0 - row.deltaPassRatePercentagePoints));
});

test("slice manifests require pinned canonical bytes and bounded, known memberships", () => {
  const baseline = record(BASELINE, ["a"]), candidate = record(CANDIDATE, ["b"]);
  const canonical = stableStringify(sliceManifest(baseline)) + "\n";
  assert.throws(() => compareSlicedProvidedOutputRunRecords(baseline, candidate, canonical, "0".repeat(64)),
    /provided_output_slices_digest_mismatch/);
  for (const altered of [canonical.trim(), canonical.replace('"rowIds":', '"rowIds":[],"rowIds":')]) {
    assert.throws(() => compareSlicedProvidedOutputRunRecords(baseline, candidate, altered, textHash(altered, 64)),
      /provided_output_slices_noncanonical/);
  }
  const invalid = [
    [v => { v.datasetFingerprint = "0".repeat(64); }, "dataset_mismatch"],
    [v => { v.slices = []; }, "invalid"],
    [v => { v.slices = Array(33).fill(v.slices[0]); }, "invalid"],
    [v => { v.slices[0].sliceId = "__proto__"; }, "invalid"],
    [v => { v.slices[0].sliceId = v.slices[1].sliceId; }, "invalid"],
    [v => { v.slices[0].rowIds = []; }, "invalid"],
    [v => { v.slices[0].rowIds = Array(101).fill("a"); }, "invalid"],
    [v => { v.slices[0].rowIds = ["a", "a"]; }, "coverage_invalid"],
    [v => { v.slices[0].rowIds = ["foreign"]; }, "coverage_invalid"],
    [v => { v.slices[0].undeclared = true; }, "invalid"]
  ];
  for (const [mutate, code] of invalid) {
    const manifest = sliceManifest(baseline);
    mutate(manifest);
    assert.throws(() => sliceCompare(baseline, candidate, manifest),
      err => err.status === 422 && err.code === "provided_output_slices_" + code);
  }
  const forged = structuredClone(candidate);
  forged.execution.gates.find(gate => gate.level === "run").passed = true;
  assert.throws(() => sliceCompare(baseline, forged), /provided_output_record_invalid/);
});
