# Compare paired provided-output runs

Last updated: 2026-11-21

`compareProvidedOutputRunRecords(baseline, candidate)` takes two saved
`provided-output-run-record-v1` values. It reconstructs each record
through the existing provided-output parser and evaluator. Both arms
must share the workspace, exact dataset snapshot, and complete Eval
Set contract, including evaluator membership and thresholds. They must
use distinct run IDs. Each arm already requires complete coverage of
its frozen source rows.

## Row transitions and run gates

For each frozen row, the comparison retains the row fingerprint, both
native gate IDs, and one transition: `improved`, `regressed`,
`unchanged_pass`, or `unchanged_fail`. The paired difference in
percentage points is

```text
100 * (improved_rows - regressed_rows) / total_frozen_rows
```

Suppose rows A and B pass in the baseline, and A, B, and C pass in the
candidate. There is one improvement across four rows, or 25 percentage
points. At a 75% dataset threshold the dataset gate passes. If row D
still fails a critical check, the native run gate remains a hard fail.

Suppose the candidate instead passes B and C. The total is still two
passing rows, with one improvement and one regression. The result
retains both changes. It measures the paired difference on the
supplied rows. Generalization or a causal claim requires an appropriate
experimental design.

## Multiple rows from one source

Use `compareGroupedProvidedOutputRunRecords(baseline, candidate,
groupingJson, expectedGroupingSha256)` when rows share a source such as
a document, conversation, or original prompt. Freeze the membership
before evaluating the outputs. The UTF-8 JSON must have `schemaVersion`
set to `provided-output-grouping-v2`, the exact `datasetFingerprint`
from the frozen plan, and a `memberships` array of `{rowId, groupId}`
entries. Every frozen row must appear exactly once. Supply the expected
SHA-256 from the frozen group plan. Changing the JSON formatting also
changes that digest.

Object field names must be unique within each object, including names that
become equal after JSON escape decoding. Spaces, indentation and field
order can vary when the supplied digest matches the exact bytes.

Each group has its own paired pass-rate change, computed as
`100 × (improved rows − regressed rows) / rows in the group`. The
row-weighted estimate treats each row equally. The equal-group estimate
averages the group changes and gives every group the same weight.
Weighting depends on the question. The first estimate describes the
frozen row mix. The second describes a typical source in that fixture.

Version 2 adds the group fractions using integers before converting the
mean to a floating-point number for display. The
`equalGroupDeltaPercentagePointsExact` field holds the reduced
`{numerator, denominator}` in percentage points as decimal strings.
The denominator is positive and a zero effect is serialized as
`{"numerator":"0","denominator":"1"}`. Use
`provided-output-grouping-v1` to reproduce v1 reports, which average
each group's floating-point percentage in group ID order.

Consider three sources with net gains of 1, 1 and −5 passing rows and
sizes of 2, 3 and 6. Across rows the net change is `−3/11`, around
−27.27 percentage points. Across sources the sum of the three changes
is `1/2 + 1/3 − 5/6 = 0`. Dividing by three still gives zero. Adding
rounded percentages can leave a small residual that depends on the
addition order. Version 2 gives exactly zero regardless of how the
sources are named. Renaming changes the membership bytes and therefore
the report's grouping digest and fingerprint.

For example, eight paraphrases of one prompt improve, and three other
sources lose their only passing row. The row-weighted change is
`100 × (8 − 3) / 11 = +45.45` percentage points. The equal-group
change is `(100 − 100 − 100 − 100) / 4 = −50` percentage points.
Overrepresenting the first source changes the direction of the measured
effect.

In that fixture, a membership with both a source D and source A value
for the same field gives two interpretations of one row. A parser that
takes the last value moves the losing row into source A. The row-weighted
change stays at +45.45 points. The equal-group change becomes about
−40.74 points because three groups remain. The digest fixes the bytes
and the unique-field check makes their interpretation unambiguous.
[Worked verification](../../lab/docs/results/2026/11-20/provided-output-unique-json.md)

The two-sided exact sign test asks whether improvement and regression
are equally probable among non-tied, independently sampled groups. A
group ties if it has as many improvements as regressions, and ties are
excluded from the test. Under the null, with `n` non-tied groups, the
number of positive signs follows `Binomial(n, 1/2)`. Double the smaller
tail and cap the result at one. For one positive and three negative
groups, the result is `2 × (1 + 4) / 16 = 0.625`. The report stores the
exact fraction as decimal strings and returns `null` when every group
ties. This probability concerns directions. The two percentage-point
estimates quantify magnitudes. [NIST sign test](https://www.itl.nist.gov/div898/software/dataplot/refman1/auxillar/signtest.htm)

Meaningful population inference requires independent, appropriately
sampled groups. A grouping label by itself is only a declaration of
shared source. In Lab's authored study, the sign test illustrates the
calculation. The fixture's gates and both SHA-256 bindings can be
replayed independently.
[Lab's grouped study](../../lab/docs/results/2026/11-19/grouped-provided-output-comparison.md)

## Prespecified slices can reveal a regression

Use `compareSlicedProvidedOutputRunRecords(baseline, candidate,
sliceManifestJson, expectedSliceManifestSha256)` to compare named subsets
of the same frozen row pairs. Select slice membership before looking at
the scores. A manifest has `schemaVersion` set to
`provided-output-slice-manifest-v1`, the plan's exact `datasetFingerprint`,
and a `slices` array of `{sliceId, rowIds}` objects. Serialize it with
`stableStringify(manifest) + "\n"` and retain the digest independently.
This canonical format also rejects duplicate JSON keys.

The manifest may contain one to 32 slices. Each slice ID uses a lowercase
ASCII letter followed by up to 63 lowercase letters, digits, or hyphens.
IDs are unique. A slice names one to 100 distinct known row IDs. Rows can
appear in several slices or none. The report lists uncovered and
multiply assigned row IDs, and supplies both arms' pass counts, all four
row-transition counts and the paired percentage-point delta per slice.
Slice IDs are sorted and member rows keep the order of the native comparison.

For example, a baseline passes both retention rows and neither target row.
A candidate reverses those results. The two target rows gain 100 percentage
points and the retention rows lose 100. Pooling the four rows gives zero.
If the candidate also gains two passes on two other rows, the full six-row
comparison gains `100 × 2 / 6 = 33.33` percentage points, while retention
still loses both cases.

When slices are disjoint and exhaustive, the overall change is the
row-count-weighted average of the slice changes. With overlap a row can
contribute to several slices. With incomplete coverage a row can contribute
only to the overall comparison. Summing those slice effects double counts
or omits rows. These are descriptive estimates on the selected cases.
Source grouping answers a separate question about correlated rows.
[Lab's portable model comparison](../../lab/docs/results/2026/11-20/sliced-model-comparison.md)

### Give each source equal weight within a slice

```ts
const report = compareGroupedSlicedProvidedOutputRunRecords(baseline, candidate, {
  groupingJson, expectedGroupingSha256,
  sliceManifestJson, expectedSliceManifestSha256
});
```

Use a complete `provided-output-grouping-v2` and a canonical
`provided-output-slice-manifest-v1`, each with its independent SHA-256.
They must identify the same frozen dataset as the paired runs.
`provided-output-grouped-sliced-comparison-v1` binds the paired comparison
fingerprint, both document hashes, and the slice memberships and effects.
It reports uncovered and multiply assigned rows.

Within each slice, keep the rows in the slice and count improvements
and regressions for each source represented there. A source with no row
in the slice has no weight. The row-weighted change divides net changes
by the slice's row count. The equal-group change first divides each
source's net change by its row count **in that slice**, then averages
those fractions. The report supplies group memberships, both effect
estimates, and the reduced exact equal-group fraction in percentage points.

For a slice with four improving paraphrases from source A and one
regression from each of B, C, and D, the row-weighted result is
`100 × (4 − 3) / 7`, or about +14.29 points. Each source changes by
either +100 or −100 points, so the equal-group change is −50 points.
Keeping one row per source in a second slice gives −50 points for both
estimates. The rows shared by these slices contribute to both results.

The report is descriptive. Overlapping slices can share source groups,
and different slices can represent different source mixtures. The report
contains no per-slice significance tests. Use the paired comparison for
native run decisions.
[Lab replay and controls](../../lab/docs/results/2026/11-21/grouped-slice-replay.md)

## Evidence contract

The returned `provided-output-comparison-v1` value binds the exact
baseline and candidate records, plans and targets by fingerprint.
It preserves the native dataset and run gate decisions and fingerprints
for each arm. The comparison fingerprint is a stable hash over the
returned claims. A consumer can recalculate it from the two saved
records. Source authenticity and access checks remain responsibilities
of the system providing those records.

The comparator exercises the deterministic contains evaluator over
supplied outputs. It performs no provider calls or product actions.
Independent scopes or drift in dataset and Eval Set identity produce
`ProvidedOutputRunError` with a 422 status. An altered execution is
rejected by the existing record parser before a comparison is made.
Grouped and sliced reports bind the original comparison fingerprint and
the exact membership document digest. Consumers retrieve the native
gate decisions from the original comparison. A positive slice never
changes a native gate decision.
[Lab's offline handoff](../../lab/docs/results/2026/11-19/provided-output-comparison.md)

When a caller has an independent experiment protocol, it can derive the
expected plan with `resolveProvidedOutputRun` before comparing the saved
records. The saved records can replay correctly under their own plans
even when all arms used a different gate threshold from the protocol.
Comparing the expected plan fingerprints detects differences in the
targets and evaluator settings while native record replay checks the
recorded outcomes. Lab exercises both checks against the same records.
[Protocol and native plan verification](../../lab/docs/results/2026/11-20/grouped-native-plan-binding.md)

Lab's ordinary paired study can also supply its independently pinned
protocol at replay. The adapter reconstructs the selected plans from the
protocol and then uses the Core API to recompute execution and gates. A run
for the same rows and public ID can have a different frozen output draft
and therefore a different decision.
[Worked ordinary replay example](../../lab/docs/results/2026/11-25/provided-output-protocol-replay.md)

In Lab's exact-match handoff, the adapter replays the verifier's Boolean
from the frozen request before supplying the marker that Core scores.
The native comparison then checks the immutable run records and gates.
[Adapter verification](../../lab/docs/results/2026/11-20/provided-output-verdict-replay.md)

## Run the focused tests

Use a full repository checkout or an exact source export that contains
the provided-output core modules, the test, and the loader below. The
focused lane uses the built-in Node TypeScript loader with extensionless
imports limited to the required source modules.

```sh
node --import ./packages/core/tests/register-provided-output.mjs \
  --test tests/unit/provided-output-comparison.test.mjs
```

The tests exercise positive changes with hard failures, ties with row
turnover, dataset and evaluator drift, isolated workspaces, repeated
run identities, rehashed forged results, and order independence.
Grouped cases cover unequal weights, exact sign tails, all ties, exact
cancellation across unequal source sizes, signed reduced fractions,
and altered, duplicated, foreign or incomplete memberships. They also
exercise repeated JSON fields with matching digests and distinct fields
that contain quotes or braces in their values.
Sliced cases cover mixed directions, overlap, omitted rows, stable report
ordering, stale and noncanonical manifests, foreign or duplicate members,
and rejection of an invalid native execution. Grouped slices also cover
opposite weighting directions, exact cancellation, and rejection of either
manifest when its independent binding fails.
