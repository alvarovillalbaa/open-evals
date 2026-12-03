# Calibrate a judge against human references

Last updated 2026-12-02

The engine selects a score threshold on a calibration cohort and assesses it
on a separate holdout. It reports false positives, false negatives, abstentions,
unresolved references and coverage. The same artifacts work through Python,
the CLI and the self-hosted engine.

## Prepare a review view

Pass an opaque case `id` and `evidence` with fields `input`, `output` and
`rubric` to `calibration-review-view`. The result contains the evidence and
its SHA-256. It carries no model score, original judge verdict or reviewer
identity. Use an evidence projection authorized for independent review and
retain its fingerprint in the case manifest.

```sh
open-evals engine calibration-review-view case.json --out review-view.json
```

Each scored case has an `id`, a `group` for related cases and the
`evidence_sha256`. Add a `prediction` with the pinned `provider`, `model`
and `prompt_sha256`, along with the evidence hash, unique `request_id` and
a positive-class `score` from 0 to 1. A null score represents an abstention.
Repeat the evidence fingerprint in every review receipt.

The `reviews` array uses opaque receipt `id` and `reviewer`, `role`,
`label`, normalized `score`, `critical_failure` and `evidence_sha256`.
Two distinct `primary` reviewers can agree on the label, critical flag and
score tolerance. A distinct `adjudication` reviewer resolves disagreement.
Use labels `pass`, `fail` or `input_missing`. A resolved critical failure
counts as a negative reference. Missing consensus and input-missing cases
count toward unresolved reference coverage. The source application owns
reviewer assignment, independent collection and approval to share the evidence.

## Resolve a human reference independently

Run `open-evals engine calibration-reference reference.json` or submit the
same JSON to `POST /v1/calibration/reference`. Provide the blind view's
`id` and `evidence_sha256`, the collected `reviews` array and an
`agreement_tolerance` between 0 and 1. This operation resolves the reference
using only reviewer receipts. It requires neither a prediction nor the case
transcript.

The `open-evals-calibration-reference-v1` response returns the case and
evidence pins, applied tolerance, and `resolution`. A resolution contains
the outcome, averaged or adjudicated score, agreement score, critical
failure flag and contributing receipt IDs. A null resolution means the
receipts have yet to establish consensus. Threshold fitting still resolves
the original receipts against its pinned policy.
[Source verification](results/2026/11-21/calibration-reference/verification.json)

### Seal and replay a reference cohort

Freeze the cases before collecting reviews. Create a plan with schema
`open-evals-reference-cohort-plan-v1`, an opaque `cohort_id`,
`agreement_tolerance` and `rows`. Each row has `id`, `group` and
`evidence_sha256` from the approved review view and case assignment.
Source-bound cohorts can use the existing calibration manifest rows
with a `source_sha256` on every row.

```sh
open-evals engine calibration-reference-cohort-plan cohort.json --out sealed.json
```

Retain the returned `plan_fingerprint`. To collect a cohort, submit
`plan`, `plan_fingerprint` and `reviews`. The `reviews` map keys each
receipt array by its sealed row ID. Use the same receipt fields as for
individual reference resolution. Unknown case IDs, changed evidence
hashes and receipt IDs reused across cases invalidate the request.

```sh
open-evals engine calibration-reference-cohort-check collected.json --out references.json
open-evals engine calibration-reference-cohort-verify replay-input.json
```

The report contains each case's reference resolution and the hash of its
original receipts. A resolved critical failure yields the binary `fail`
label. Missing consensus and `input_missing` stay visible in the report
and produce an inconclusive cohort with CLI status 3. A passing cohort
means all planned cases have binary reference labels, including any
valid `fail` labels. The report omits the case evidence and reviewer
identities. Keep the original views and receipts within the source
workspace.

The replay request contains `input` with the original collection request,
`report` and the independently retained `expected_report_fingerprint`.
Fit and qualification use the source cases, recorded observations and
original reviewer receipts. The cohort report can be retained and
replayed independently of a judge or deployment decision.

The authenticated engine accepts the same input at
`POST /v1/calibration/reference-cohorts/plan`,
`POST /v1/calibration/reference-cohorts/check` and
`POST /v1/calibration/reference-cohorts/verify`.

### Assemble a reviewer packet

Provide the sealed `plan`, retained `plan_fingerprint` and the selected
`cases`. Each case takes the same input as
`calibration-review-view`. Use the whole cohort or only the cases
assigned to the recipient. The engine recomputes every evidence digest
and checks it against the plan. A projected source case carries its
original group and, when the plan pins it, its source hash.

```sh
open-evals engine calibration-reference-packet packet-input.json --out review-packet.json
open-evals engine calibration-reference-packet-verify packet-verification.json
open-evals engine calibration-reference-packet-html packet-verification.json --out reference-review.html
```

The packet contains the view for each selected case. It carries each
opaque case ID and evidence fingerprint for the review receipt. Judge
scores, verdicts, provider receipts and the rest of the cohort manifest
stay in the source workspace. The packet itself contains evidence,
so share it only with the assigned reviewers.

For verification, send `plan`, `plan_fingerprint`, `packet` and
`expected_packet_fingerprint` from trusted storage. The engine replays
the packet against the plan before generating the optional HTML form.

Open the HTML file in a local browser. Enter the assigned reviewer ID and
role, then save each decision and export `review-receipts.json` before
closing the page. To continue later, reopen the same HTML and select that
JSON under **Resume from receipts**. Keep the HTML and exports in an
access-controlled location. The form works offline and saves decisions in
memory until the reviewer exports them.

### Seal the reviewer assignments

Before sharing the packets, prepare an issue request with the sealed
`plan`, `plan_fingerprint` and the `packets` array described below.
Each case needs two distinct primary reviewers. It can also have one
distinct adjudicator. Assignments apply to every case in their packet.
The engine replays each packet and rejects missing primaries, extra
reviewer roles, or a reviewer assigned to the same case through more
than one packet.

```sh
open-evals engine calibration-reference-assignments issue.json --out assignments.json
```

Keep the roster and its `fingerprint` in the operator's records. Give each
reviewer their packet and assignment. The roster contains opaque case
IDs, packet fingerprints and reviewer IDs. It carries no case evidence.
The same operation is available at
`POST /v1/calibration/reference-cohorts/assignments`.

### Collect reviewer exports

Build the collection request from trusted operator records and the latest
export for each assignment. The request holds `plan`, `plan_fingerprint`,
`packets` and `submissions`. List each issued packet once with its
`expected_packet_fingerprint` and `assignments`. Each assignment contains
the operator's opaque `reviewer` ID and assigned `role`. Put each browser
export in `submissions` as received. An export can cover part of a packet.
For a sealed roster, also supply the independently retained fingerprint
as `expected_assignment_fingerprint`. The engine reconstructs the roster
and checks the pin before inspecting any submitted reviews.

For example, two primary reviewers can share one issued packet. Substitute
their assigned IDs and the fingerprint retained at issue.

```sh
jq -n --slurpfile sealed sealed.json --slurpfile packet review-packet.json \
  --slurpfile first reviewer-1.json --slurpfile second reviewer-2.json \
  --arg pin "$issued_packet_fingerprint" '
  $sealed[0] + {
    packets: [{packet: $packet[0], expected_packet_fingerprint: $pin, assignments: [
      {reviewer: "reviewer-1", role: "primary"},
      {reviewer: "reviewer-2", role: "primary"}
    ]}],
    submissions: [$first[0], $second[0]]
  }' |
  open-evals engine calibration-reference-submissions - --out collected.json

open-evals engine calibration-reference-cohort-check collected.json --out references.json
```

The engine replays the issued packets against the cohort and checks each
submission's packet, case, evidence, reviewer and role. It rejects two
exports from the same assignment in one request. It returns the existing
cohort check input with no raw case evidence. Keep the input and exports
private and verify the sender's identity when receiving an export. A
partial collection can leave cases unresolved. For an adjudicated case,
include both primary receipts with the adjudicator's receipt.

The authenticated worker accepts the same requests at
`POST /v1/calibration/reference-cohorts/packet` and
`POST /v1/calibration/reference-cohorts/packet/verify`. Submit the operator's
collection request to `POST /v1/calibration/reference-cohorts/submissions`.
[Exact wheel and historical packet evidence](results/2026/11-21/engine-cutover/build-19/build-receipt.json)
· [Offline form verification](results/2026/11-21/engine-cutover/build-20/build-receipt.json)
· [Review export intake verification](results/2026/11-21/engine-cutover/build-22/build-receipt.json)

### Issue adjudication after primary disagreement

When using the sealed roster, keep the adjudicator assignments in the
operator's issue record. Share the primary packets first. Build
`primary.json` in the same shape as a sealed submission request, with the
retained `expected_assignment_fingerprint` and only primary exports.

```sh
open-evals engine calibration-reference-adjudication-plan primary.json --out adjudication.json
```

Each issued packet contains only cases where two primaries disagreed and
an adjudicator was assigned. The report lists cases still waiting on
primary reviews and disagreements with no assigned adjudicator. Render
the packet for each assigned person with the [offline form](#assemble-a-reviewer-packet).
Use the report's `cohort` for the form's plan and plan fingerprint, and the
selected packet for its evidence and packet fingerprint. Share the form
with that adjudicator. It contains the original case and rubric.

Retain the original primary request and the adjudication report's
`fingerprint`. Collect with `primary` set to the original request,
`expected_adjudication_fingerprint` set to the retained pin, and
`submissions` set to the exported adjudication receipts.

```sh
open-evals engine calibration-reference-adjudication-collect intake.json --out collected.json
open-evals engine calibration-reference-cohort-check collected.json --out references.json
```

Collection replays issuance and checks the assigned reviewer and case.
Changing a primary receipt changes the issued packet pins. Use the frozen
primary request for the full adjudication round. The authenticated engine
also exposes `POST /v1/calibration/reference-cohorts/adjudication/plan` and
`POST /v1/calibration/reference-cohorts/adjudication/collect`.

## Use a saved semantic graph judgment

For a graph saved under a workspace run ID, use the authenticated
[workspace routes](workspace-system-runs.md#prepare-calibration-from-saved-graph-evidence)
to produce the review view, reserve the manifest row and join the receipts.

Project a saved system artifact with a semantic check and the fingerprint
retained at execution. This works for Agents SDK judgments, other scored
judgments and Decisions observations. When the judge is registered
separately, keep its fingerprint, semantic check and evidence contract
fixed across the cohort. For combined modules, keep the registered plan
and driver fixed. Assign related cases to the same group
before choosing the calibration and holdout cohorts. Use opaque case and
group IDs.

```sh
open-evals system calibration-case system-artifact.json \
  --fingerprint "$recorded_fingerprint" --check quality --group cohort-group-01 \
  --out private-case.json
open-evals engine calibration-review-view private-case.json --out review-view.json
open-evals engine calibration-manifest-row private-case.json --out manifest-row.json
```

Add `--member <id>` to calibrate a council member. With no member
specified, the projection uses the individual judge or council adjudicator.
It replays the graph and extracts the check's original scoped evidence.
Keep the case file private and give reviewers only `review-view.json`.
The review view excludes model scores, votes and provider metadata. Retain
the original artifact so the private projection can be reproduced.

The private projection divides an archived semantic grade by 100. For
Decisions, it uses the archived predicate probability when the selected
evidence meets the pinned confidence requirement. The calibration engine
evaluates these scores against its own threshold grid. A Decisions receipt
with insufficient support has a null score. A refusal or failed invocation without a valid
receipt has a null prediction. Both count toward abstention coverage. The
graph must contain the original scoped evidence to supply a review case.

For a graph with a Decisions fallback, the default projection uses the
primary Decisions receipt. Select `--fallback` to project the scoring
judge instead. The worker's calibration case request accepts
`"fallback": true`, as do the workspace calibration manifest and row
requests. Each stage gets its own instrument pin and uses the same blind
review evidence. When a fallback was unnecessary, its observation is null.

Use `--policy` to qualify the verdict of a configured semantic check.
Send `"policy": true` to the system worker or in workspace calibration
manifest and row requests. For checks with fallback, `--cascade` and
`"cascade": true` select the same instrument. The private case records the replayed check
verdict as `1` for pass, `0` for fail and a null prediction when the check
was unavailable. The instrument is `open-evals/system-check`, or
`open-evals/decisions-fallback` with a fallback. Its pin covers the
registered judges, check thresholds, scoped evidence contract, and any
council and quorum. Use `"thresholds": [0.5]` in the
calibration plan so the holdout assessment measures the recorded policy at
its original operating point. A different confidence or grade cutoff
requires its own evidence and qualification. Blind review uses the same
evidence across all three projections.
[Require the qualification in a release comparison](system-worker.md#require-held-out-calibration)

For a release gate on one stage, use `--stage member:<id>`,
`--stage adjudicator`, `--stage primary`, or `--stage fallback`.
Worker calibration-case requests and workspace manifest and row requests
accept the equivalent `stage` object, for example
`{"kind":"member","memberId":"first"}`. The case records the selected
stage's observed verdict as 1 or 0 using the graph's original score cutoff.
A stage with a verified abstention has a null score, including when a
fallback returned a verdict. A stage that never ran has a null observation.
Use the resulting stage-specific instrument and `"thresholds": [0.5]`
for the holdout.
[Stage qualification gates](system-worker.md#require-qualification-of-individual-judge-stages)

After reviewers submit their receipts, pass an object with `case` set to
the private projection and `reviews` set to the receipt array to
`open-evals engine calibration-row`. It checks each review's evidence
digest before producing the row. Use `open-evals-judge-calibration-plan-v2`
with these rows and the reserved manifest rows. The v2 manifest also pins
the original `source_sha256`. Use the private case's `instrument` as the
plan instrument. Its prompt pin identifies the registered binding, check
and selected calibration target. Keep the driver and its dependencies pinned.

## Use a saved scenario campaign judgment

Keep the original registered campaign archive and its independently retained
fingerprint. Select a scored case by its `results[].runId` and give it the
opaque group ID assigned before the calibration and holdout split.

For a completed CLI campaign directory, first
[import its three original files](scenario-campaigns.md#import-a-completed-cli-campaign).
Use the portable artifact's fingerprint and the run ID in the final
`results.json`. A recovered campaign replays inherited cases from the
attempt that originally judged them.

```sh
open-evals system campaign-calibration-case campaign.json \
  --fingerprint "$campaign_fingerprint" --run "$run_id" --group cohort-01 \
  --out private-case.json
open-evals engine calibration-review-view private-case.json --out review-view.json
open-evals engine calibration-manifest-row private-case.json --out manifest-row.json
```

To prepare the blind view directly from an imported campaign, give the
review command the same retained fingerprint and run ID. It returns only
the opaque case ID and evidence. The engine adds the evidence digest.

```sh
open-evals system campaign-calibration-review campaign.json \
  --fingerprint "$campaign_fingerprint" --run "$run_id" --out blind-case.json
open-evals engine calibration-review-view blind-case.json --out review-view.json
```

Both projections are available on the standalone archive worker. Keep the
private observation with the operator and give authorized reviewers the
blind view.
[HTTP archive commands](scenario-campaigns.md#verify-campaign-archives-over-http)

The projection replays the original campaign and checks that the recorded
judge received the expected objective, rubric and transcript. It uses
the individual judge or the council adjudicator. Add `--member <id>` to
select an original council vote. The instrument pins the selected role,
model, rubric, transcript format and runtime. For adjudication it also
pins the council composition. Cases can share an instrument when their
target or transcript differs and the grading configuration stays the same.

The private observation uses the archived score divided by 100.
A criterion judgment with missing input contributes a null score.
For a paired study release gate, use `--policy` or send `"policy": true`
to the worker calibration-case route or the workspace row route.
This projection uses the final judge's passing verdict and the
scenario's score threshold to record 1 or 0. Missing input still
contributes a null score. The judge's instrument includes this policy
and threshold. The study checks downstream target gates separately
when comparing campaign results.
[Calibrated scenario study](scenario-campaigns.md#require-a-held-out-judge-qualification)

To qualify a Decisions stage on a campaign case, add
`--stage primary` or `--stage fallback --fallback-provider <provider>`.
Add `--member <id>` when Decisions is a council voter. Omitting the
member selects the adjudicator or the single judge. Both workers
accept the same selection as a `stage` object. For example,
`{"kind":"fallback","provider":"openai","memberId":"decisions-voter"}`.

The primary stage reports its original verdict even when a fallback later
supplied the final grade. An abstention retains the primary receipt and a
null score. The fallback uses its own receipt and the scenario's original
pass criterion. A case that never invoked the fallback keeps its
reserved row with a null observation. Use `"thresholds": [0.5]` for these
binary verdicts. Reserve the cohort before selecting the observations so
the coverage requirement can detect stages that rarely run.
[Local stage qualification and release replay](results/2026/11-26/decisions-stage-qualification/README.md)

Stage projections also accept a failed single judge or council stage
when replay verifies the terminal judge invocation and its complete
target transcript. A primary abstention retains a receipt with a null
score. A refused or unavailable primary response or a failed fallback
without a valid receipt has a null observation. A verified council
handoff pins the ordered panel for the adjudicator's instrument.
Decisions receipts identify their voter even when other voters share
the same model. Older failed archives without a handoff cannot
supply an adjudicator row. Older voter receipts that cannot be
attributed contribute a null observation.
[Council handoff verification](results/2026/11-26/scenario-council-handoff/README.md)

Send authorized reviewers the separate blind view. It contains the
original judge-visible objective, transcript and rubric, with a case
alias and evidence digest. Keep the private observation and source
archive with the operator. Use the receipts and the version 2 fit and
qualification workflow described below.

[Archived scenario, private projections and replay](results/2026/11-21/scenario-campaign-calibration/verification.json)

The initiating actor of a completed workspace campaign can prepare the same
blind view directly from its execution ID, case ID and retained archive
fingerprint. The workspace API also prepares manifest rows and labeled
rows from the scoped archive and independently collected receipts.
[Workspace calibration endpoints](workspace-scenario-campaigns.md#reserve-cases-and-validate-review-receipts)

## Review cases from an Agents SDK or Decisions score plan

Before scoring, run `calibration-judge-scores-review` separately for the fit
and holdout cohorts. Supply `{score_plan, groups, cohort_id, agreement_tolerance}`.
`score_plan` contains the admitted `request` and retained
`expected_plan_fingerprint`. `groups` maps every stable score-plan row ID
to its case group. Reserve disjoint case IDs and groups across splits.

```sh
open-evals engine calibration-judge-scores-review fit-approval.json --out fit-review.json
open-evals engine calibration-judge-scores-review holdout-approval.json --out holdout-review.json
```

Retain `plan` and `plan_fingerprint` for each cohort. The `packet` uses the
standard offline reviewer format. It contains the compiled rubric and the
evidence fields granted by the score plan. Share it with the assigned
reviewers before collecting grades. The `instrument` identifies the compiled
judge, evaluator policy and provider configuration. Use the same instrument
for both splits. [Reviewer assignments and exports](#seal-the-reviewer-assignments)

For `calibration-cohort-fit` and `calibration-cohort-qualify`, set `cases`
to `{kind: "judge-scores", source}`. The `source` holds the collector's
`archive` and `report`, the retained report pin as `expected_fingerprint`,
and the canonical JSON archive checksum as `expected_archive_sha256`.
Provide the completed review cohort under `reference` as usual. The engine
replays the score report and reconstructs the cohort manifest from the
archived plan before fitting or evaluating its threshold.

Both judge adapters use the archived rubric value divided by 100. For
Decisions, a refusal or low-confidence result contributes a null score.
Its response identity remains bound to the row for duplicate checks.
To inspect the private projections, pass `{source, cohort}` to
`calibration-judge-scores-cases`. `cohort` contains the retained `plan`
and `plan_fingerprint`. The corresponding bearer-authenticated routes
are `POST /v1/calibration/judge-scores/review` and
`POST /v1/calibration/judge-scores/cases`.
[Controlled Clous rehearsal](results/2026/12-02/clous-judge-score-heldout/README.md)

## Use a saved Promptfoo rubric judgment

Run `calibration-promptfoo-case` with `id`, `group`, `row_id`, the selected
`evaluator`, `judge` and `source`. The source is the original Promptfoo
`export`, its imported `report` and the independently retained
`expected_plan_fingerprint`. Use an uncached run with an explicit named
`llm-rubric` and an archived target input and output. The judge is the
grader selected by the assertion. [Promptfoo import protocol](promptfoo-import.md)

Supply the judge's operator-pinned `provider`, `model`, `artifacts_sha256`
and `assertion_provider_sha256`. Hash the exact Promptfoo assertion's
`provider` value with the canonical `encode_artifact` JSON encoding for
the last field. The operator owns the pin over the grader code and runtime.
Open Evals verifies the export, the compiled rubric and configured provider
binding. It fingerprints the resolved options and the rendered judge prompt
with their respective instrument and source receipts.
[Example judge pin](results/2026/11-21/promptfoo-heldout-calibration/judge-pin.json)

```sh
open-evals engine calibration-promptfoo-case projection.json --out private-case.json
open-evals engine calibration-review-view private-case.json --out review-view.json
open-evals engine calibration-manifest-row private-case.json --out manifest-row.json
```

Share the review view with authorized reviewers. It contains the archived
input and output, rubric text and evidence fingerprint. The private case
holds the original normalized score. If the judge supplies no usable
measurement and the case evidence is present, the observation is null.
Reserve the holdout manifest independently and use the same v2
`calibration-row`, fit and qualification workflow as for a saved graph.
[Example review views](results/2026/11-21/promptfoo-heldout-calibration/holdout/review-views.json) · [Qualification report](results/2026/11-21/promptfoo-heldout-calibration/qualification.json)

## Use a saved gym trajectory judgment

Project the final verdict or a selected judge stage of a required
semantic check from a saved gym episode and its graph judgment. The
calibration case fixes the graph, check, evidence view and selected stage.
Use the source-bound workflow below with `thresholds: [0.5]`. Pin the
result in a gym release or study plan. V5 plans accept selected stages
in addition to the mandatory final verdict qualifications.
[Gym case projection and release gate](gym-episodes.md#require-held-out-calibration-for-trajectory-judgments)

## Fit and qualify

### Use a verified review cohort

Fitting and qualification can join the output of the review-cohort workflow
to original private projections from a system graph, scenario campaign,
Promptfoo or rubric score archive. Seal separate source-bound review plans for fitting
and holdout. Each manifest row pins its case ID, group, evidence digest and
original source digest. Use the same agreement tolerance in both plans and
in the fit policy.

For fitting, provide these fields in `fit-input.json`.

- `reference` is the fit cohort's replay request with `input` (the collection
  containing the original reviewer receipts), `report` and the retained
  `expected_report_fingerprint`.
- `cases` is an array with the original private projection of every fit case.
- `instrument` and `policy` are the same objects used by `calibration-fit`.
- `holdout` carries `plan` and `plan_fingerprint` from the sealed holdout
  cohort. This request accepts only the holdout manifest, so its reviews
  and predictions stay outside the fit.

```sh
open-evals engine calibration-cohort-fit fit-input.json --out fit.json
open-evals engine calibration-cohort-qualify holdout-input.json --out qualification.json
open-evals engine calibration-verify qualification.json
```

Retain the fit fingerprint before evaluating holdout predictions or reviews.
`holdout-input.json` contains the retained `fit` and `fit_fingerprint`
along with the holdout cohort's own `reference` replay request and private
`cases`. The engine replays the human reference report, checks exact case
coverage and matches each original source against its sealed row. Cases
without consensus count toward the existing coverage gates.

Both operations return the standard source-bound v2 artifacts. Keep the two
request files and independently retained pins to replay the cohort joins.
Generate private case projections from authorized original archives and
preserve them with the cohort records. Qualification verifies their pins
against the manifests, and standard artifact replay recomputes the scores and
decision from the retained rows.

The self-hosted worker exposes the same inputs at
`POST /v1/calibration/reference-cohorts/fit` and
`POST /v1/calibration/reference-cohorts/qualify`. Each accepts up to 12 MiB.
CLI status 3 and HTTP 200 with a failing or inconclusive decision preserve the
evaluation result for review.
[CLI and worker verification](results/2026/11-22/reference-cohort-calibration/verification.json)

### Import a completed Clous reference cohort

The Clous candidate can replay the immutable primary and adjudication
judgments from a completed single-output human review. The same governance
permission used for the human-review manager is required. Pass the
preapproved source-bound cohort plan and the private review and row
bindings to `export_ai_eval_references`. Clous compares each archived
review snapshot to the approved evidence hash and recomputes the stored
consensus. Use the resulting replay request as `reference` in a fit or
qualification request.

The reviewed evidence is the output shown to the human and the original
review instructions. Its `input` is null. Judge observations used for
calibration must describe this same evidence. Each case's
`source_sha256` is the canonical JSON SHA-256 of
`["open-evals-reference-archive-source-v1", result_attachment_sha256, original_row_id]`.
The source attachment is the original candidate's, recorded in the review
manifest. For the private case envelope, use
`open-evals-archive-calibration-case-v1` with the same source and evidence
fields as other source-bound calibration cases. Use opaque case and group
IDs in the cohort plan. The export
contains stable pseudonymous review receipts under a local 32-byte key.
Keep the key, snapshots and private row bindings inside Clous.
[Clous archive export and mixed-suite rehearsal](results/2026/11-27/clous-heldout-reference-archives/README.md)

For a scored Clous export, add `judged_execution_id` and `evaluator` to
the retained source bindings. The completed review must reference that
exact provided-output calibration run. Use the compiled `blind_output`
rubric as the review instructions. Fresh scoped judge receipts bind the
same output and rubric. The exporter returns `reference`, `instrument`
and `rows`, with scores normalized from 0–100 to 0–1. For
`calibration-fit`, use `open-evals-judge-calibration-plan-v2`, the fit
export's instrument and rows, a calibration policy and the preapproved
holdout manifest. Apply the retained fit to the holdout export with
`calibration-qualify`.
[Private release qualification](release-comparison.md#require-calibration-for-a-private-repository-comparison)

### Supply individual rows

For manually supplied receipts, use `open-evals-judge-calibration-plan-v1` in `schema`. Supply
`instrument` with the three identity fields above and `calibration_rows`
with the recorded predictions and reviews. Supply `holdout_manifest` with
only each reserved case's `id`, `group` and `evidence_sha256`. IDs, groups
and evidence fingerprints must be disjoint across the cohorts.

The `policy` includes `thresholds`, `minimum_labels_per_class`,
`minimum_class_coverage`, `minimum_reference_coverage`,
`maximum_false_positive_rate`, `maximum_false_negative_rate` and
`agreement_tolerance`. Eligible thresholds meet those coverage and error
gates. The fitter minimizes the sum of false-positive and false-negative
rates, then minimizes false positives, then prefers the higher threshold.
Keep the fit receipt and its fingerprint before inspecting holdout predictions
or labels.

```sh
open-evals engine calibration-fit plan.json --out fit.json
open-evals engine calibration-qualify qualification-input.json --out qualification.json
open-evals engine calibration-verify qualification.json
```

The qualification input contains the `fit` artifact, the separately retained
`fit_fingerprint` and `holdout_rows`. The labeled holdout must match the
reserved manifest exactly. Qualification applies the selected threshold once.
It reports false positives among classified negative references and false
negatives among classified positive references. Each class has a separate
coverage gate so abstentions stay visible. Insufficient references or
classified predictions produce an inconclusive decision.

Fit and qualification write their artifacts before returning status 3 for
failure or an inconclusive result. Verification reproduces either result
without calling the judge or reviewers.

### Calibrate from saved workspace runs

Use a [workspace session file](workspace-improvement-runs.md#start-and-resume-from-the-cli)
and set `OPEN_EVALS_URL` to the application that owns the archives. The
CLI projects saved cases through the workspace API and fits locally with
the Open Evals Python engine. Set `OPEN_EVALS_PYTHON` to its interpreter
when needed.

In `fit-request.json`, use an object with `instrument`, `policy`,
`calibration` and `holdout`. The instrument and policy match the
calibration plan above. Each entry in either cohort specifies `source`,
`executionId` and `selection`. Use `source: "system"` for a saved graph
run, with its workspace UUID and `{fingerprint, checkId, group}` as the
selection. Use `source: "scenario"` for a scenario campaign, with its
execution UUID and `{fingerprint, runId, group}`. Here `runId` is the
original case run ID inside the scenario archive. Include the original
optional judge selector in `selection`, when applicable.

Add `reviews` to each entry in `calibration`. During fit, entries in
`holdout` reserve only source and evidence fingerprints.

```sh
open-evals calibration fit --file fit-request.json --out fit.json
```

Retain the printed fingerprint independently. After the fit is sealed,
write `holdout-request.json` with `fit_fingerprint` and the same `holdout`
entries, now with `reviews`. Qualification replays the fit and checks
every reserved manifest against the workspace before opening the labeled
holdout rows.

```sh
open-evals calibration qualify --file holdout-request.json --fit fit.json --out qualification.json
open-evals engine calibration-verify qualification.json
```

Both commands write private, replayable artifacts. Exit 3 preserves a
failing or inconclusive result. The CLI sends no evaluator requests and
creates no workspace records.
[Workspace calibration CLI verification](results/2026/11-24/workspace-calibration-cli/verification.json)

### Issue blind packets from a workspace

Use `calibration cohort` with a draft containing `cohort_id`,
`agreement_tolerance` and `cases`. Each case uses the same
`{source, executionId, selection}` shape as the fit and holdout rows.
The command reads only manifests, seals the group and both evidence pins,
and writes `{plan, plan_fingerprint}`. Keep the sealed plan and its pin
with the operator. Reserve calibration and holdout separately with the
agreement tolerance used by the fit policy.

```sh
open-evals calibration cohort --file fit-cohort-draft.json --out fit-cohort.json
open-evals calibration cohort --file holdout-cohort-draft.json --out holdout-cohort.json
```

For each reviewer assignment, create `packet-request.json` with the
sealed `plan`, the independently retained `plan_fingerprint` and a
`cases` array containing only the assigned workspace selectors. The CLI
checks all selected manifests against the plan before requesting any
blind views. It writes the shareable packet with only those views. The
case evidence still follows the source workspace's sharing rules.

```sh
open-evals calibration packet --file packet-request.json --out packet.json
```

Retain the packet fingerprint from stdout in the assignment record.
Use the [offline review form](#assemble-a-reviewer-packet) to collect
exports. Give reviewers their assigned IDs and roles. The review form
can be rendered by the operator using the sealed cohort and the pinned
packet, then shared as its own file.

Build a submission request with `plan`, `plan_fingerprint`, `packets`
and `submissions` as described under [Collect reviewer exports](#collect-reviewer-exports).
Pass the request directly to `fit` with `--review-submissions`. Keep the
same instrument and policy in `fit-request.json`. Its `calibration` and
`holdout` each list the original workspace selectors. The native engine
checks the packet pins, reviewed evidence and assignments. The CLI
matches the sealed calibration cohort against the workspace before
retrieving any labeled calibration rows.

```sh
open-evals calibration fit --file fit-request.json \
  --review-submissions fit-submissions.json --out fit.json
```

After fitting, issue the holdout packet and collect its exports. Pass the
holdout submission request with the retained fit and selectors in
`holdout-request.json`. Qualification checks every holdout manifest
against the fit before joining the validated reviews.

```sh
open-evals calibration qualify --file holdout-request.json --fit fit.json \
  --review-submissions holdout-submissions.json --out qualification.json
open-evals engine calibration-verify qualification.json
```

With `--review-submissions`, selectors omit inline `reviews` fields.
For [staged adjudication](#issue-adjudication-after-primary-disagreement),
pass its `intake.json` as the `--review-submissions` file for the
corresponding fit or holdout cohort. The CLI verifies the issuance and
receipts before sending any workspace request. It then checks the
collected cohort against the saved workspace manifests before reading
judge observations.
The engine keeps missing reviews unresolved, and the regular coverage
policy applies. All four workspace commands ship in the
[portable CLI](self-hosted-workers.md#transfer-the-headless-workers-as-source).
[Packet workflow verification](results/2026/11-25/workspace-calibration-packets/verification.json)

## Self-hosted API

Use the usual [engine worker token](../python/open_evals_engine/README.md#self-host-the-engine-api).
The bearer-authenticated POST routes are `/v1/calibration/review-view`,
`/v1/calibration/manifest-row`, `/v1/calibration/row`, `/v1/calibration/reference`,
`/v1/calibration/fit`, `/v1/calibration/qualify` and `/v1/calibration/verify`.
They use the same JSON as the CLI. HTTP 200 includes failing and inconclusive
decisions. The artifacts contain opaque review receipts and should stay in
the evidence owner's access boundary.

For the graph projection, send `{artifact, fingerprint, checkId, group}`
to `POST /v1/system-runs/calibration-case`. To select a specific calibration
target, add one of `memberId`, `fallback: true`, `policy: true` or `cascade: true`.
The system worker checks the registered binding and returns the same
private projection as the system CLI. [System worker](system-worker.md)

For a scenario campaign, send `{artifact, fingerprint, runId, group}` with
an optional `memberId`, `policy: true` or `stage` to `POST /v1/scenario-campaign-runs/calibration-case`
on the system worker. The worker checks the registered campaign binding.
[Stage selectors in workspace calibration](workspace-scenario-campaigns.md#reserve-cases-and-validate-review-receipts)

For Promptfoo, send the `calibration-promptfoo-case` request body to
`POST /v1/calibration/promptfoo/case` on the engine worker.

[Calibration engine and loopback checks](../python/open_evals_engine/tests/test_heldout_calibration.py)
