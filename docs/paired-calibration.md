# Replay paired calibration checks

Last updated 2026-12-02

Compare two grading conditions on the same frozen evaluation cohort. Use
`open_evals_engine.calibration.paired`, the CLI or the self-hosted engine
API. The source application authorizes the evidence, runs the graders
and archives the original measurements.

| Check | Baseline and candidate | Threshold |
| --- | --- | --- |
| `golden` | The same judge scores the same output with and without the expected answer. The baseline omits the expected answer. | Maximum uplift per row, in score points. Any larger uplift fails. A sufficiently lower mean passes. Otherwise the result is inconclusive. |
| `stability` | A reference and proposed judge score the same frozen outputs. | Maximum relative shift in mean score, in percent. A zero baseline uses the absolute point shift. The per-row outlier list uses the same numeric limit in points and serves as a diagnostic. |
| `labels` | A reference and proposed scorer produce a `pass` or `fail` for every row. | Minimum percentage of exact label matches. |

For archived graph evaluations, compare the original grades with a
judge-only regrade over the saved evidence for each case.
[Compare judge policies across saved cases](system-worker.md#compare-judge-policies-across-saved-cases)

## Use native engine records

For deterministic engine plans, pass `{check, threshold, evaluator, pairs}`
to the matrix planner. Set `evaluator` to the name of one evaluator that
applies to every row. Each item in `pairs` contains a `baseline` and
`candidate` engine plan. Use distinct `eval_set` values as the reserved
run IDs. The planner derives the cohort hashes and the instrument pins
from the plans before scoring. Stability and label checks require the
same case evidence on both sides. A golden check permits only the
baseline's `expected` value to be absent and the candidate's to be
present. Choose a metric that can evaluate both views.

```sh
open-evals engine calibration-matrix-plan native-plans.json --out sealed.json
open-evals engine run baseline-plan.json --out baseline-run.json
open-evals engine run candidate-plan.json --out candidate-run.json
open-evals engine calibration-matrix-run native-records.json --out calibration.json
```

Keep the protocol fingerprint before running the matrices. Set
`native-records.json` to `{protocol, protocol_fingerprint, evaluator, pairs}`
using the sealed protocol, its fingerprint and the same evaluator name.
Replace each plan in `pairs` with `{record, fingerprint}`, using the native
run record and its separately retained fingerprint. Keep completed run
artifacts when `engine run` returns status 3. Calibration replays each
record, checks its fingerprint and matches its plan against the sealed
cohort and instrument. A missing or inconclusive measurement from the
selected evaluator makes the input invalid.

The output is the paired calibration artifact described below and
contains measurement values, opaque IDs and hashes. The source plans,
inputs, outputs and references stay with the original records.

## Compare Agents SDK and Decisions score archives

Use the [rubric score collector](../python/open_evals_engine/README.md#collect-scores-with-openai-decisions)
to compare two judge configurations. Before collecting either arm, submit
`{check, threshold, pairs}` with `check` set to `labels` or `stability`.
Each pair contains `baseline` and `candidate`. For each arm, supply a unique
`id`, its original judge score plan `request` and the separately retained
`expected_plan_fingerprint`. Repeat the pair with new IDs to measure
agreement across independent collections. Each repetition uses the same
instrument for that arm. The engine requires identical ordered cases,
scoped evidence and evaluator definitions throughout the comparison.

```sh
open-evals engine calibration-judge-scores-plan score-plans.json --out sealed.json
open-evals engine calibration-judge-scores-run score-archives.json --out comparison.json
open-evals engine calibration-judge-scores-verify verification.json
```

Retain the returned comparison fingerprint before collecting scores.
Set `score-archives.json` to `{plan, expected_plan_fingerprint, pairs}`
using the sealed comparison plan and that fingerprint. Each arm in `pairs`
supplies its reserved `id`, the original collector `archive` and `report`,
and the separately retained report pin as `expected_fingerprint`.
The engine replays each original archive and rejects reused archives or
provider response IDs. A refusal or ungraded judgment leaves the comparison
`inconclusive` and lists the affected rows in `unavailable`. Otherwise,
`paired_record` contains the standard paired calibration result.

Keep the comparison artifact on exit code 3, which indicates a failed or
inconclusive check. For `verification.json`, supply the original run
`request`, the resulting `record` and its retained `expected_fingerprint`.
The worker exposes the same commands as bearer-authenticated `POST` requests
at `/v1/calibration/judge-scores/plan`, `/run` and `/verify` under that
prefix. Plan, run and verify requests allow up to 4, 8 and 12 MiB,
respectively. Run and verify require the original archives and belong inside
the authorized data boundary. Use [held-out human references](heldout-calibration.md)
to assess whether either judge grades correctly.
[Controlled Clous rehearsal](results/2026/12-02/clous-paired-judge-calibration/README.md)

### Measure sensitivity to the judge's evidence view

Use the same plan, run and verify commands with `check: "evidence_view"`.
Reserve a `views` map keyed by `rubric_only` and one or more of
`reference_aware`, `context_aware` and `trace_forensic`. Each view takes a
distinct `id`, its original judge score plan `request` and the retained
`expected_plan_fingerprint` from score-plan preparation.

Use one provider, model, configuration, rubric, evaluator, dataset and
ordered set of row IDs, inputs and outputs. Compile each judge with its
named profile and its default grants. Supply only the matching case fields.

| View | Case fields in addition to `row_id`, `input` and `output` |
| --- | --- |
| `rubric_only` | None |
| `reference_aware` | `expected` |
| `context_aware` | `context` and optional `metadata` |
| `trace_forensic` | `trace` and optional `history` |

Set `minimum_pairs` from 2 to 128, `maximum_score_delta` from 0 to 100
points, and `maximum_verdict_flip_pct` from 0 to 100 percent. These limits
apply separately to every comparison with `rubric_only`. Seal the study
before collecting scores. Use the same score collector for all views and
retain the original report and archive for each reservation.

Set the run input to `{plan, expected_plan_fingerprint, views}`. In
`views`, supply each reserved `id`, original `archive` and `report`,
and its retained report hash as `expected_fingerprint`. The output gives
signed paired score changes, absolute maxima, verdict flips, and planned
and observed pair counts. Any ungraded row makes the study inconclusive.
Both failure and inconclusive results use CLI exit status 3 and remain
replayable with the original archives. The report carries row IDs and
measurements, so use opaque IDs where necessary.

A mixed calibration suite can require the study as a `judge-scores`
check. The release checker requires its cohort and receipts to stay
separate from the behavior evaluation. Use an authorized archive host
to replay the complete study. The host approves the view-specific
evidence and keeps references out of the common input, output and rubric.
This study measures observed differences in one collection per view.
Use repeatability and held-out labels for stability and accuracy evidence.
[Historical evaluation requirements](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891)

### Review agreement between judges

Use the same plan, run and verify commands with `check: "inter_judge"`.
Reserve two to five judges in a `judges` map keyed by alias. Each alias
takes its own collection `id`, original score plan `request` and retained
`expected_plan_fingerprint`. Use a distinct instrument for each judge and
keep the rubric, evidence view, evaluator, threshold, dataset and ordered
cases identical. Seal `minimum_cases` (2 to 128), `minimum_agreement_pct`
(0 to 100) and `minimum_pairwise_kappa` (−1 to 1) before scoring.

The `review` object takes a `cohort_id`, a `groups` map from every row ID
to its case group, and an `agreement_tolerance` for the two primary
reviewers' scores. Create the blind packet with
`calibration-judge-scores-review` or `POST /v1/calibration/judge-scores/review`.
Pass those three fields at the top level and supply the `request` and
`expected_plan_fingerprint` from the alphabetically first judge alias
as `score_plan`. Check the returned cohort pin against
`plan.reference.plan_fingerprint` before assigning reviewers. Keep the
judges' grades out of the reviewer packet.
[Human reference receipts](heldout-calibration.md)

Set the run input to `{plan, expected_plan_fingerprint, judges, reviews}`.
For each judge supply its reserved `id`, original `archive` and `report`,
and its separately retained report hash as `expected_fingerprint`. Key
the independent review receipts by row ID. Two agreeing primary reviewers
or an adjudicator after two conflicting primary reviews resolve a disputed
verdict. Submit an empty `reviews` map to inspect unresolved disagreements.

The report lists each pair's observed agreement and Cohen's kappa. Panels
of three or more also report Fleiss's kappa as a diagnostic. Both pairwise
limits are inclusive. With full case coverage, a pair below a limit fails
the check. Unavailable verdicts, unreviewed disagreements and an undefined
kappa can leave the result inconclusive. Use a held-out reference check
to measure judge accuracy.
[Cohen's paper](https://journals.sagepub.com/doi/10.1177/001316446002000104) ·
[Fleiss's paper](https://doi.org/10.1037/h0031619) ·
[Historical evaluation requirements](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891)

A mixed calibration suite can require the study as a `judge-scores` check.
Replay inside the boundary authorized to read the score archives and human
receipts. Keep the study cases and archives separate from the behavior
evaluation.

### Measure one judge across repeated collections

Use the same CLI commands and API endpoints with `check: "repeatability"`.
The plan input takes the original score plan `request` and its retained
`expected_plan_fingerprint`, 5–20 distinct `trial_ids` in collection order,
and two limits, `maximum_score_stddev` (0–50 score points) and
`maximum_decision_flip_pct` (0–100 percent). Seal the calibration plan
before collecting the first trial with the same score plan.

Run with `{plan, expected_plan_fingerprint, trials}`. Each element of
`trials` supplies the reserved `id`, original score `archive` and `report`,
and its retained `expected_fingerprint`. Keep the reserved order. The
engine checks that each archive used the same judge, settings, rubric,
evaluator and ordered cases. It rejects reused archives and response IDs.

Each complete row reports mean score, population standard deviation,
pass count, and the percentage of distinct trial pairs on opposite sides
of the frozen score threshold. A row is stable when both limits hold.
Every row must be stable for the check to pass. A refusal or ungraded verdict
makes the check inconclusive and identifies the affected trial and row.
The engine still reports rows with complete scores. Use the same verify
input to replay the result. A suite can require the result with
`kind: judge-scores`. Reserve at least ten trials when a calibrated
comparison or routed release requires the suite. Runs with five to nine
trials remain available for standalone calibration. Use held-out human
references to measure accuracy.
[Historical evaluation requirements](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891)

### Replay judge repeatability on a separate release worker

Use opaque lowercase 64-character hexadecimal row IDs when sealing the
original score plan. The archive owner can derive stable IDs with a keyed
digest of its canonical row IDs. Use the same ID namespace in the release
evaluation so reused cases can be detected. Private repository release
preparation can instead bind the opaque IDs to canonical rows in the host.

On the trusted archive host, give the projection command the same
`{request, record, expected_fingerprint}` input as the full archive
verification. It verifies those archives before emitting normalized
scores, thresholds and opaque identities. Preserve the independently
retained original calibration plan and report fingerprints with the
private archives. Retain the resulting projection fingerprint separately
in the release evidence store.

```sh
open-evals engine calibration-judge-scores-project verified-archives.json --out projection.json
open-evals engine calibration-judge-scores-replay portable-input.json --out replay.json
```

Send only `{projection, expected_projection_fingerprint}` to the release
worker. The replay recomputes score dispersion and threshold crossing
from normalized scores. It uses ordinal trial IDs such as `trial-1` for
unavailable rows. The compact evidence carries scores and opaque row IDs.
Keep it inside the audience authorized to see those measurements.
Source verification remains the archive host's responsibility.

For a mixed suite, set the `judge-scores` check's `plan_fingerprint` to
the retained projection fingerprint. Submit
`{projection, expected_projection_fingerprint, record, fingerprint}`,
where the record and fingerprint come from portable replay. Release checks
apply the same ten-trial minimum and fail on reused case IDs or source
fingerprints. The authenticated worker exposes the operations at
`POST /v1/calibration/judge-scores/project` and
`POST /v1/calibration/judge-scores/replay`.

### Use repeatability with a host's native execution archives

Reserve 5–20 provided-output calibration runs against frozen subject
outputs. Give each run its own calibration slot. Render a score-free
preview for each slot using the archive host's existing preview path.
Use the same instrument, dataset revision and opaque hexadecimal row
IDs across previews.

Seal `{previews, score_threshold, maximum_score_stddev, maximum_decision_flip_pct}`
before the first run. Each preview supplies `id`, `dataset_sha256`,
`instrument_sha256` and the `rows` map from opaque IDs to case fingerprints.

```sh
open-evals engine calibration-judge-scores-archive-plan repeatability.json --out sealed.json
```

The worker also exposes `POST /v1/calibration/judge-scores/archive-plan`.
Keep the plan fingerprint and the owner's private source bindings.
Call `collect_archived_repeatability` with that retained fingerprint and
the host's authorized archive reader. The bindings supply the selected
`evaluator`, `rows` mapping canonical IDs to opaque IDs, and `runs`
mapping slots to reserved execution IDs. Archive collection checks full
row coverage, the sealed dataset and slot, fresh responses, instrument
and evidence fingerprints, and agreement between native verdicts and the
sealed score threshold. A missing or ungraded native result blocks export.

The resulting projection uses the same portable replay and release
suite paths. A private release host can call `bind_archived_repeatability`
to rebuild the projection from its authorized archives and recover
canonical row identities for overlap checks. Those identities and the
source bindings stay inside the host.

## Freeze the comparison

For other approved sources, create `protocol.json` with these fields before
running either judge.

| Field | Value |
| --- | --- |
| `schema` | `open-evals-paired-calibration-protocol-v2` for new `stability` and `labels` comparisons. Use `open-evals-paired-calibration-protocol-v1` for `golden` and for replaying v1 comparisons. |
| `check` and `threshold` | The check and its threshold on the 0–100 scale |
| `dataset_sha256` | SHA-256 of the frozen dataset revision |
| `rows` | Map from each opaque row ID to the SHA-256 of the shared evidence for that row |
| `instruments` | Object with `baseline` and `candidate` SHA-256 pins for the graders, rubrics and configuration |
| `runs` | Ordered array of reserved `{baseline, candidate}` run IDs, one pair per repetition |

For a golden comparison, hash the common source row, including the sealed
expected output. The judge receives only the view declared for its arm.
Both arms use the same instrument pin.

Version 2 compares score changes and label agreement to their thresholds
before rounding. A score change above a zero tolerance blocks. Two
matching labels out of three fall below a minimum of 66.667%. Stability
uses the absolute score change when the baseline mean is zero. When the
relative change exceeds the numeric range of the report, the change
field is `null` and the decision still blocks. Version 1 receipts replay
with the threshold calculation they originally used.

```sh
open-evals engine calibration-pair-plan protocol.json --out sealed.json
```

Keep the returned `fingerprint` before collecting scores. The run command
accepts an object with the returned `protocol`, the retained fingerprint as
`protocol_fingerprint`, and `pairs` in the reserved order. Each pair has
`baseline` and `candidate` runs. Each run contains its reserved `id`,
`source_sha256` of the archived result, the matching `instrument_sha256`
and `rows`. In a run, `rows` maps every reserved row ID to
`{evidence_sha256, value}`. Use numeric values on the 0–100 scale for
golden and stability and `"pass"` or `"fail"` for labels.

```sh
open-evals engine calibration-pair-run collected.json --out calibration.json
open-evals engine calibration-pair-verify verification.json
```

Create `verification.json` with `record` set to `calibration.json` and
`fingerprint` set to the separately retained record fingerprint. Replay
recomputes every report. Each repetition has to pass for the overall
decision to pass. One hard failure fails the check. The run saves the
artifact and exits with code 3 for a failure or an inconclusive result.
Changed pins, substituted runs, incomplete cohorts and duplicate source
digests are invalid input.

The protocol allows up to 32 pairs and 2,048 rows within the engine's
combined 1 MiB input limit. The caller verifies hashes against the original
archives and keeps the protocol fingerprint outside the record. Replay
verifies the calculation and the recorded bindings.

### Preview and collect Promptfoo rubric measurements

For `stability` and `labels`, reserve a distinct ID for every arm and
repetition. Write it to `metadata.open_evals_calibration_run` in the
Promptfoo config. Use one named `llm-rubric` per row and disable caching
in the Promptfoo run. Keep the original score-bearing export private.

Before scoring, give `calibration-promptfoo-preview` the run `id`, the
dataset `{name, kind}`, the `instrument` and the `rows` map. The instrument
names the Promptfoo version, target prompt and provider IDs, selected
evaluator and `artifacts_sha256`. Obtain that digest from the actual runner,
grader code and configuration controlled by the source operator. Each row
contains its exact `vars`, frozen target `output`, effective `assertion` and
`judge_prompt_sha256` over the expected rendered judge prompt's UTF-8 bytes.
Use a score-free render or an independently rendered fixture to obtain that
prompt hash. The preview returns the existing source fragment format.
[Example preview input](results/2026/11-21/promptfoo-paired-calibration/baseline-1/preview-input.json)

Collect the fragments with `calibration-source-plan`, retaining its
fingerprint before scoring. After the run, [import its results](promptfoo-import.md)
and call `calibration-promptfoo-project` with `{id, check, evaluator,
artifacts_sha256, source}`. The `source` object contains `report`, `export`
and `expected_plan_fingerprint`, as in `promptfoo-verify`.

Projection checks the original export and reserved ID, recomputes the case
and instrument hashes, and requires a recorded text grading prompt. A
cached or unavailable judgment is invalid. Use the projected runs as the
`baseline` and `candidate` inputs to `calibration-pair-run`. Calibration
matches each projection to the reserved slot and its case and judge pins.
Only the selected scores or labels and their hashes are carried into the
calibration report. Keep the source archive and preview to audit collection.
[Stability report](results/2026/11-21/promptfoo-paired-calibration/stability-report.json) · [Label agreement report](results/2026/11-21/promptfoo-paired-calibration/labels-report.json)

#### Test the effect of showing the reference answer

For `golden`, use the same instrument, input and target output in both
arms. Add `golden` to each preview and projection request. Set its `view`
to `baseline` or `candidate` and supply the same `references` map of row
IDs to approved reference text in both arms. Keep this map in the source
workspace. In the preview rows, supply the score-free rendered
`judge_prompt` in place of `judge_prompt_sha256`.

Omit `vars.expected` from the baseline. In the candidate, set it to the
matching reference string. Use one rubric template whose candidate render
adds exactly two newlines, the `Reference answer:` heading, a newline
and the literal reference at the end of the baseline prompt.

```jinja
Assess the response.
Output: {{ output }}
Criterion: {{ rubric }}{% if expected %}

Reference answer:
{{ expected }}{% endif %}
```

Both previews hash the same case and reference. The engine removes the
candidate's reference section before hashing the judge prompt so that
any other instruction difference changes the instrument pin. It checks
the candidate reference and the baseline omission again against the
original Promptfoo export during collection. The reserved slots bind
which arm may supply each measurement. The paired report keeps scores,
opaque IDs and hashes.
[Baseline preview](results/2026/11-21/promptfoo-golden-calibration/baseline-1/preview-input.json) · [Candidate preview](results/2026/11-21/promptfoo-golden-calibration/candidate-1/preview-input.json) · [Golden calibration report](results/2026/11-21/promptfoo-golden-calibration/golden-report.json)

### Preview and collect Clous measurements

For a `stability` or `labels` protocol, the Clous `evals reserve` command
reserves the provided-output runs. `export_ai_eval_calibration --preview-slot`
produces a fragment for each reserved arm with `id`, `dataset_sha256`,
`instrument_sha256` and the opaque `rows` hash map. Collect the fragments
in `{check, threshold, protocol_schema, pairs}`, with each pair holding
the `baseline` and `candidate` fragments. Set `protocol_schema` to
`open-evals-paired-calibration-protocol-v2` for an exact comparison. A
request without `protocol_schema` still seals the original v1 protocol.
The source planner checks that all runs share a cohort and each arm uses
a consistent instrument across repetitions.

```sh
open-evals engine calibration-source-plan previews.json --out sealed.json
```

Retain the protocol fingerprint before starting the reserved runs.

The Clous `export_ai_eval_calibration` command produces the same
`collected.json` input for stability and label agreement. The command
uses the sealed protocol, its retained fingerprint and a separately
pinned local mapping of run slots and row aliases. It checks the
stored provided-output calibration or certification runs under the
operator's workspace permissions. It sends only the protocol, aliases,
archive hashes and selected measurements to the engine.

### Prepare a source preview from local render receipts

Python integrations can use `configure_local_preview` and
`call_preview_provider` from `open_evals_engine.calibration.local_preview`
with a trusted local Promptfoo installation. The preview provider captures
case and judge fingerprints before scoring. Use `project_local_render`
locally to check for a completed, uncached render of the selected rubric
and map source row IDs to portable aliases.

A host that stores reservations can use `calibration.source_aliases` to
validate its local row and run bindings. Supply a predicate for the host's
run ID format. Archive collection additionally checks the aliases against
the sealed protocol. The helpers in `calibration.local_preview` check
the queued reservation and its sealed dataset pin, select the reserved
rubric, resolve the expected local Promptfoo binary, and construct the
renderer environment from an explicit provider root and interpreter.
The host resolves access to reservations and governs any result reads.
[Clous preview rehearsal](results/2026/11-25/clous-calibration-preview/README.md)

If the renderer has already applied aliases and verified freshness, send
`id`, `dataset_sha256`, `expected_rows` and `captures`. List the reserved
aliases in `expected_rows`. Each capture contains `row_id`, `sha256`,
`instrument_sha256` and `view_fingerprint`. Every reserved alias must appear
once and all captures must share an instrument and evidence view. The
projector returns the source fragment used by `calibration-source-plan`.

```sh
open-evals engine calibration-render-preview captures.json --out preview.json
```

The worker accepts the same JSON at `POST /v1/calibration/sources/render-preview`
with a bearer token. Keep rendered prompts, raw responses and source row IDs
in the owner repository. The worker receives aliases and fingerprints.
[Render projection verification](results/2026/11-21/calibration-local-render/verification.json)

### Collect receipts from a governed archive

An archive adapter can call `calibration-receipts-prepare` or submit the
same JSON to the bearer-authenticated `POST /v1/calibration/receipts/prepare`.
Send `sealed_protocol`, `expected_protocol_fingerprint` and `runs`. Each
run contains `id` (the reserved slot), `source_sha256` and `rows` keyed by
the protocol's row aliases. Each row contains `passed`, `score`, `cached`,
`response_id`, `rubric_sha256`, `evidence_sha256` and `instrument_sha256`.
Use a score from 0 to 100 for stability and `null` when only labels were
measured. The owner adapter reads the authorized archive and supplies its
verified receipt fields. Keep the request inside that data boundary.

```sh
open-evals engine calibration-receipts-prepare archived-receipts.json --out collected.json
open-evals engine calibration-pair-run collected.json --out comparison.json
```

The projector matches the reserved slots, instruments and cases. It rejects
cached receipts and repeated response or source identities. The collected
output contains only the protocol, opaque row and slot IDs, source hashes
and observed scores or labels. Clous uses this projector after checking
workspace permissions, attachment integrity and the archived run's scope.
[Projection verification](results/2026/11-21/calibration-receipt-projection/verification.json)

Python adapters with a frozen `evaluation_run_result` archive can use
`project_calibration_archive` from
`open_evals_engine.calibration.archive_source`. Supply the expected
run, plan, mode and dataset identity from the owner ledger, the exact
row-to-alias mapping, and the selected evaluator and receipt source.
It requires a completed grading run with all reserved rows and one
completed rubric judgment for each row. Set `include_score=False` for a
labels protocol. Pass the projected receipts to `prepare_receipt_pair_input`
to validate freshness, cross-run uniqueness and the reserved evidence
and instrument hashes before writing the paired input. The source
adapter authorizes and verifies the archive and keeps its raw contents
inside its data boundary.
[Clous archive rehearsal](results/2026/11-25/clous-calibration-archive/README.md)

Use `collect_paired_calibration_archive` to assemble a complete paired
input directly from a host's archive reader. Supply the sealed protocol,
retained fingerprint and source aliases. The `load_archive` callback
authorizes each run and returns its verified attachment checksum,
`CalibrationArchiveIdentity` and archived result. The engine then checks
cohort coverage, source uniqueness, evidence and instrument bindings.

Use `collect_scored_reference_archive` to join an authorized human
reference cohort to its archived judge scores. Supply the sealed cohort,
its retained fingerprint, and bindings with `review_id`,
`judged_execution_id`, `evaluator`, and `rows` (portable alias to host
row ID). The host's `load_reference` callback reads the authorized human
review. The same `load_archive` contract supplies the archived judge
result and its verified attachment checksum. The engine checks that both
archives reference the same reserved rows and evidence.

Use `bind_heldout_calibration_archive` to replay a source-bound held-out
qualification against separately retained `fit` and `holdout` bindings
and a 32-byte key in `pseudonym_key_hex`. Supply a
`load_scored_reference` callback that calls the collector above with the
host's authorized readers. Both reconstructed cohorts must match the
qualification before it returns private row bindings for release checks.

Use `bind_pairwise_calibration_archive` for a blind pairwise qualification
whose machine receipts and human archive are retained separately. The
engine checks the machine receipt digest before calling `load_review` with
the review selection and pseudonym key. It rebuilds the release projection
from the returned human plan and compares the original human judgments.
The return value maps portable case aliases to the host's private row IDs.

## Check every required calibration for a target

After sealing each paired protocol, create `suite.json` with schema
`open-evals-paired-calibration-suite-plan-v1`, the target identifier in
`target` and a `protocols` map from check identifiers to independently
retained paired protocol fingerprints. Use a distinct protocol for each
required check. Seal the suite before scoring and retain its fingerprint.

```sh
open-evals engine calibration-suite-plan suite.json --out sealed-suite.json
```

Once records are available, pass `check.json` with the sealed `plan`, its
retained `plan_fingerprint` and a `results` map from the same check
identifiers to `{record, fingerprint}`. For each entry, supply the original
paired record and the record fingerprint retained at collection.

```sh
open-evals engine calibration-suite-check check.json --out suite-report.json
```

The engine replays every supplied result, checks the paired protocol pin and
passes only when every required check passes. A failed check fails the suite.
Missing or inconclusive checks produce an inconclusive suite when no check
has failed. The CLI exits 3 for either blocked decision. Unexpected checks,
substituted protocols and changed receipts invalidate the request. Retain
the paired records and external fingerprints to reproduce the report.
The report contains the decisions and hashes for each received check and
the identifiers still missing. It carries no row measurements.
[CLI and worker verification with 14 compiled instrument pins](results/2026/11-21/paired-calibration-suite/verification.json)

### Include independent human references

Use schema `open-evals-calibration-suite-plan-v2` with `target` and a
`checks` map. Each entry declares a `kind` and a `plan_fingerprint`.

| Kind | Plan fingerprint | Result record |
| --- | --- | --- |
| `paired` | The sealed paired protocol fingerprint | The original paired-calibration record |
| `heldout` | The retained threshold-fit fingerprint from `calibration-fit` | The original held-out qualification from `calibration-qualify` |
| `pairwise-qualification` | The retained plan fingerprint from `pairwise-judge-qualification-plan` | The original report from `pairwise-judge-qualify` |
| `judge-scores` | The retained fingerprint from `calibration-judge-scores-plan` | The original report from `calibration-judge-scores-run` |

Retain the threshold fit before opening the holdout. Its plan binds the
judge instrument, threshold policy and holdout manifest. Seal the suite
after all required plans have been retained. Submit `{record, fingerprint}`
for each `paired` or `heldout` check. A held-out entry requires a completed
qualification. The suite replays the fit and holdout against both retained
fingerprints. The
report's `checks` map carries each kind, plan and record fingerprint,
and decision. Use the suite as calibration evidence in
[a release comparison](release-comparison.md#require-a-calibration-suite-for-release)
or [a routed release check](release-comparison.md#check-the-release-evidence-required-by-a-change).
The source application remains responsible for collecting independent
human references. [Threshold fitting and qualification](heldout-calibration.md)

### Require calibration backed by judge score archives

Set the check's `kind` to `judge-scores` and retain the suite before
collecting either arm or the first repeated trial. Under `results`, submit `{request, record, fingerprint}`
for the check. Use the complete `calibration-judge-scores-run` input as
`request`, the saved result as `record` and its separately retained pin as
`fingerprint`. The suite replays every original archive, checks the sealed
plan and carries forward pass, fail or inconclusive.

Release checks reject shared stable case IDs or reused source fingerprints
from the observations, archives or score reports. Submit the full evidence
only inside the boundary authorized to read the case and provider data.
Apply an independent human reference check when the release policy also
requires evidence of judge accuracy.
[Controlled release rehearsal](results/2026/12-02/clous-judge-calibration-release/README.md)

### Qualify a judge revision for release

Use the score calibration plan, run and verify commands with
`check: "promotion"`. The plan pins the candidate and previous judge
under `candidate` and `previous` using each score plan's
`instrument_sha256`. That identity covers the compiled rubric, evidence
view, provider, model and provider configuration. Use the same evaluator
and score threshold for the candidate throughout. Retain the previous
judge's score-plan pin as `baseline_plan_fingerprint` and replay its
original archive on the same ordered inputs and outputs used for the
candidate's repeatability study.

| Required study key | Plan to reserve |
| --- | --- |
| `repeatability` | `check: "repeatability"` with 20 independent trials on frozen subject outputs |
| `agreement` | `check: "inter_judge"` with the candidate in the panel and independent review of every disputed verdict |
| `evidence_view` | `check: "evidence_view"` with rubric-only, reference-aware, context-aware and trace-forensic arms, including the candidate's exact view |

Set `studies` to those three plan fingerprints. Under `accuracy`, reserve
`fit` and `holdout` with a `score_plan_fingerprint` and separate
`reference_plan_fingerprint` for each. Supply the held-out calibration
`policy`, including `maximum_false_positive_rate` as a fraction. The
single value in `thresholds` is the candidate's evaluator threshold
divided by 100. The holdout shares neither row IDs nor input/output
pairs with the fit or any other required study. Retain the plan before
collecting new responses and review receipts.
[Prepare a human reference cohort](heldout-calibration.md#seal-and-replay-a-reference-cohort)

Set `fallback` to `block` to withhold a grade when the candidate is
unavailable or `previous` to specify the pinned predecessor. The
qualification records this policy. Release owners use a separate
approval to apply it and promote the candidate.
[Historical promotion rule](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891)

Submit `{plan, expected_plan_fingerprint, studies, accuracy, previous}`
to `calibration-judge-scores-run` or `POST /v1/calibration/judge-scores/run`.
Use the original run request for each study. For each accuracy split,
supply `{source, reference}` with the original score archive and verified
reference cohort input and report. The source fields are `archive`,
`report`, `expected_fingerprint` and `expected_archive_sha256`. The
previous collection uses its reserved `id`, original `archive` and
`report`, and retained `expected_fingerprint`.

A passing record requires each study, held-out accuracy and baseline
coverage. The result includes the held-out false-pass rate, study
fingerprints, the predecessor's report fingerprint, and the declared
fallback. Use the existing judge score verify command to replay it.
A release suite can require the complete qualification as a single
`judge-scores` check and reject overlap with its behavior cases.

#### Apply the pinned fallback to a score collection

After the release owner approves the judge, reserve the operational cohort
with `judge-score-fallback-plan`. Supply `{promotion, candidate, previous}`.
`promotion` is the original qualification proof with `request`, `record`
and the retained `expected_fingerprint`. The two score approvals contain
`request` and `expected_plan_fingerprint`. For `block`, set `previous`
to null. For `previous`, pin the predecessor named in the promotion
record on the same ordered cases. Its rendered evidence must fit within
the candidate's approved evidence scope and use the same values.

Collect the candidate scores with `judge-score-collect` and a pinned
provider runtime. Submit `{admission, expected_plan_fingerprint, candidate}`
to `judge-score-fallback-route`, using the retained fallback plan pin and
the candidate's `{archive, report, expected_fingerprint}`. A complete,
verified archive can route a Decisions refusal or a score below the
provider's confidence floor. The route preserves every settled numeric
grade, including failing grades. An incomplete collection must resolve
through its original collector before the route can be verified.

Resume a collection with the same approval, runtime and output directory.
The collector publishes complete reservation, observation and result files
atomically. If an interruption left a complete private observation before
publication, `--resume` revalidates it against the reserved row and publishes
it without calling the judge again. If final publication was interrupted
after the observations settled, `--resume` rebuilds the archive and report
from those observations. Conflicting staged observations or a reservation
without a complete observation require reconciliation before continuing.

When the route returns `dispatch`, pass that approval to
`judge-score-collect` using the pinned predecessor runtime. That approval
contains only the ungraded candidate cases. Keep it with the private
score inputs. For `dispatch: null`, no predecessor collection is needed.
Submit `{routing, expected_route_fingerprint, previous}` to
`judge-score-fallback-run`. Use the original route input, the retained
route pin, and the predecessor's original verified archive source or null.
The result applies the candidate plan's gates and records the grading
stage for each row and the original abstention reason. Replay the result
with `judge-score-fallback-verify` and
`{request, record, expected_fingerprint}`.

The authenticated worker serves the same stages at
`POST /v1/judges/scores/fallback/{plan,route,run,verify}`. A completed
nonpassing run returns CLI exit 3 and HTTP 200 with its native decision.

#### Replay fallback from governed archives

Hosts can call `replay_archived_judge_fallback` with their authorized
promotion-archive reader. Use schema
`open-evals-archived-judge-fallback-request-v1` with the original
`admission`, `expected_plan_fingerprint`, and `promotion_reservation`.
Pass the candidate's retained `{archive_id, artifact_sha256}` under
`candidate`. With `expected_route_fingerprint` and `previous` set to
null, the host replays the original qualification and candidate scores.
It returns `route.dispatch` for the ungraded cohort when the policy
permits it. Keep the route file with the private score inputs.

To settle the run, set `expected_route_fingerprint` to the returned
top-level fingerprint. Use the same input and fill `previous` with the
predecessor's archive reference when dispatch was needed. Retain the
predecessor on the candidate's canonical cases for those rows. The
fingerprint binds the candidate archive and the case scope to the
qualification's archive reservation. Replay rejects a changed binding
before opening the predecessor. The returned `result` is the native
fallback report.

#### Replay and retain a receipt in an Open Evals workspace

Use the same file inputs with `POST /api/v1/judge-fallback/{plan,route,run,verify}`.
A workspace reader can run all four stages. The workspace sends the original
JSON to its configured engine worker using `OPEN_EVALS_ENGINE_ORIGIN` and
`OPEN_EVALS_ENGINE_TOKEN`. These stages replay submitted evidence without
calling a model or changing a judge's promotion. Route and run responses can
contain private case details, so keep their output with the source archives.

An editor or owner can submit the same verification packet
`{request, record, expected_fingerprint}` to
`POST /api/v1/judge-fallback-receipts`. The workspace verifies it again
before storing the decision and the result, plan, route, candidate, and
optional predecessor fingerprints. The original source evidence stays with
its owner. A new receipt returns HTTP 201 and a repeated submission
returns HTTP 200 with the existing receipt. Readers can use
`GET /api/v1/judge-fallback-receipts/{resultFingerprint}` to retrieve
receipts for their own workspace.

Set `OPEN_EVALS_URL` and `OPEN_EVALS_SESSION_FILE` for the workspace CLI.
The session file must be private and contain the `open_evals_session` cookie.
The six commands write private files without replacing different contents.
A verified nonpassing run still writes its report and exits with status 3.

```bash
open-evals judge-fallback plan --file admission.json --out plan.json
open-evals judge-fallback route --file routing.json --out route.json
open-evals judge-fallback run --file run-request.json --out result.json
open-evals judge-fallback verify --file verification-packet.json --out verification.json
open-evals judge-fallback retain --file verification-packet.json --out receipt.json
open-evals judge-fallback get --record-fingerprint "$result_fingerprint" --out saved-receipt.json
```

#### Bind promotion to owner archives for repository proof

A repository release host supplies `load_promotion_archive(kind, id)`
to `bind_paired_calibration_archives`. The loader uses the host's scoped
read authority and retrieves the immutable JSON artifact together with
its stored `case_ids` map from portable aliases to canonical cases.
Store that map when the host reserves the source cases. Return
`{artifact, case_ids}` only after verifying ownership and archive integrity.

The check's reservation has schema
`open-evals-judge-promotion-archive-reservation-v1` and two maps called
`scores` and `reviews`. Both map the SHA-256 of canonical JSON bytes
to the host's archive record identifier. Reserve the original score
archive from each repeatability trial, peer, evidence view, accuracy
split and previous-judge baseline. For reviews, reserve the original
agreement cohort input and the original fit and holdout cohort inputs.
For agreement, use the `plan.reference` object together with `reviews`.
For each accuracy split, use `reference.input`.

Serialize the reservation as the check's `sources_json` and retain the
exact bytes' SHA-256 as `sources_fingerprint`. The binder replays the
promotion, checks those originals against the scoped archive, and
requires every occurrence of a case to resolve to the same canonical ID.
Two different aliases for one canonical case invalidate the binding.
Use the returned `calibration_case_ids` only inside the private repository
export. The release host rejects shared behavior cases before projecting
its case IDs. The exported plan includes opaque case tokens.

Each host supplies its own archive reader and retention policy. The Clous
repository command requires a governed loader for the original portable
score and review records before it can use this binding.

For hosts retaining portable originals, `prepare_retained_promotion_scores`
validates the original archive and derives aliases from the authorized
frozen cases. Supply only canonical `row_id`, `input` and `output` for
each case. The converter requires an exact one-to-one match, including
deduplicated content. `prepare_retained_promotion_reviews` rebuilds the
original blind cohort from the retained score archive and derives the same
case map. The host still approves the original score and review bytes and
guards their immutable storage.

### Require pairwise judge qualification

Retain the approved qualification plan fingerprint before collecting judge
and human decisions. Set the check's `kind` to `pairwise-qualification`
and its `plan_fingerprint` to that retained fingerprint. Use the same suite
commands with these fields under the check identifier in `results`.

| Field | Value |
| --- | --- |
| `record` | The report returned by `pairwise-judge-qualify` |
| `fingerprint` | The separately retained fingerprint of that report |
| `input` | The complete request to `pairwise-judge-qualify`, including its study |
| `human_review_request` | The original request to `human-review-plan` with native or captured sources |

The suite recalculates the qualification and rebuilds the blind review plan.
It maps `qualified` to `pass`, `not_qualified` to `fail` and
`inconclusive` to `inconclusive`. A release check rejects shared stable
case IDs for the same target or a reused source fingerprint. Captured
sources contribute their original result and fixture fingerprints as well
as their capture fingerprints. The suite check request still has a 4 MiB
limit. The result carries decisions and fingerprints.
[Pairwise study and qualification commands](../python/open_evals_engine/README.md#qualify-a-pairwise-judge-against-human-reviews)

#### Use pairwise qualification in a private repository release

Before collecting decisions, run `pairwise-release-project` inside the
source workspace. Supply `study` with the pinned judge scope and without
receipts, `plan` with the original approved qualification plan, and
`human_review_request` with the original native or captured review inputs.
The engine rebuilds the blind plan, verifies the qualification plan and
computes both presentation job hashes. The projection retains only
opaque row, group and view IDs, assignments, hashes and qualification
policy. Use opaque review and receipt IDs in the submitted artifacts.

```sh
open-evals engine pairwise-release-project private-plan.json --out projection.json
open-evals engine pairwise-release-replay portable-replay.json --out qualification.json
```

Retain the projection fingerprint separately before collecting decisions.
For replay, provide the `projection`, its
`expected_projection_fingerprint`, the original machine `receipts` and
`human_reviews`. The resulting qualification report matches full-study
replay byte for byte. Send the same requests to
`POST /v1/pairwise-judges/release-projection` on a trusted source worker
and `POST /v1/pairwise-judges/release-replay` on the release worker.

In a mixed suite, use the projection fingerprint as the
`pairwise-qualification` check's `plan_fingerprint`. The result entry
contains the four replay fields plus the resulting `record` and its
retained `fingerprint`. The worker verifies the sealed projection,
replays the decisions and enforces the same cohort exclusions. The host
derives the private case mapping from its authorized archives.
[Private v7 verification](results/2026/11-27/pairwise-release-projection/README.md)

#### Use archived Clous pairwise reviews

Run `export_ai_eval_references --pairwise` with an independently pinned
source bindings file. The bindings contain the original `review_id`, an
`opaque_review_id` and a `rows` map from opaque case IDs to original row
IDs. The operator needs the existing governance permission for the
completed review. Clous reads the sealed result and snapshots, verifies
the exact A/B assignment and order, and replays the votes and
adjudication. Retain the 32-byte pseudonym key for release reconciliation.
The export contains private review text and belongs in the source
workspace.

Use its `human_plan` and `human_reviews` to prepare the study, and use its
`human_review_request` to prepare the release projection. The Decisions
study runs the original and reversed presentations. Use the existing
study journal to produce the compact suite entry after collection.

```sh
open-evals system pairwise-study study.json --archive journal --replay \
  --qualification-plan qualification-plan.json --qualification-fingerprint "$qualification_pin" \
  --release-projection projection.json --projection-fingerprint "$projection_pin" \
  --qualification-evidence-out portable-evidence.json
```

Retain the canonical JSON SHA-256 of `portable-evidence.json`'s
`receipts` object from that journal replay. Include it as
`machine_receipts_sha256` in the Clous release reservation. Use
`open_evals_engine.artifacts.encode_artifact` to generate canonical bytes.

The human labels preserve the order shown in Clous. Machine evaluations
in both orders measure the judge's position sensitivity. Measuring
human position effects requires a separate human review design.
[Clous archive and journal rehearsal](results/2026/11-27/clous-pairwise-release-lineage/README.md)

The agreement gate uses a Hoeffding lower bound over independent groups.
At 95% confidence, five unanimous groups produce a lower bound of 0.393.
A policy with a 0.50 minimum therefore needs at least eight groups even
when every group agrees. Group related cases together when estimating the
sample needed for a qualification.
[Persisted review release rehearsal](results/2026/11-28/clous-persisted-release/README.md)

## Self-host

Use the [engine worker token](../python/open_evals_engine/README.md#self-host-the-engine-api).
Send the same request bodies to `POST /v1/calibration/pairs/plan`,
`POST /v1/calibration/pairs/run` and `POST /v1/calibration/pairs/verify`.
For native engine records use `POST /v1/calibration/matrix/plan` and
`POST /v1/calibration/matrix/run`. Each matrix request allows up to 1 MiB
for plans or 4 MiB for archived records.
Use `POST /v1/calibration/suites/plan` and `POST /v1/calibration/suites/check`
to apply the same suite checks. The suite plan accepts up to 128 checks.
Its check request allows up to 4 MiB.
Send the preview fragments to `POST /v1/calibration/sources/plan`.
Build a Promptfoo source fragment with `POST /v1/calibration/promptfoo/preview`
and collect its measurements with `POST /v1/calibration/promptfoo/project`.
The run route returns HTTP 200 for a completed decision, including failure
and inconclusive results.

Use [held-out human reference calibration](heldout-calibration.md)
to measure a judge's error against independently reviewed outcomes.
