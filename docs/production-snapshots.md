# Evaluate reviewed production snapshots

Use a snapshot to measure provided outputs from a production cohort after
its custodian has authorized and reviewed the projection. The custodian
owns consent, access, deidentification, source selection and the review
receipt. Open Evals binds the supplied evidence to that receipt and scores
the saved outputs with local metrics.

## Draw a reproducible production audit sample

Start from the complete eligible population for the declared window.
The custodian applies consent and access rules and supplies only opaque
receipt IDs and SHA-256 checksums. Plan the draw before reviewing output
quality. The plan accepts up to 4,096 distinct receipts and a quota of
1–100, bounded by population size.

1. Prepare `sample-policy.json` with `window_id`, `sample_size`,
   `population` as a list of `{id, checksum}` receipts, and
   `seed_sha256`. Generate the seed as 32 random bytes encoded as
   lowercase hexadecimal. Commit to the SHA-256 of that 64-character
   string with no trailing newline.
2. Run `snapshot-sample-plan` and retain its fingerprint independently.
   The plan pins the window, quota, seed commitment, and population.
   Reordering the receipts produces the same plan.
3. Prepare `draw-request.json` with the returned `plan`, the retained
   `expected_plan_fingerprint`, the original `population`, and the
   revealed `seed`. Run `snapshot-sample-draw` and retain the draw
   fingerprint. Rank is determined by the seed and plan fingerprint.
4. Review the selected sources. Prepare `sample-review.json` with
   `sample_request` equal to the original draw request, the retained
   `expected_sample_fingerprint`, the custodian's `review_sha256`, and
   the reviewed native matrix `rows` for exactly those sources. Run
   `snapshot-sample-seal` and retain the new manifest fingerprint.

```sh
umask 077
open-evals engine snapshot-sample-plan sample-policy.json --out sample-plan.json
open-evals engine snapshot-sample-draw draw-request.json --out draw.json
open-evals engine snapshot-sample-seal sample-review.json --out manifest.json
```

The seal replays the draw and checks every reviewed row against a selected
receipt. It writes a v2 snapshot manifest carrying the draw fingerprint.
The existing snapshot run and verification commands replay that manifest
without redisclosing the full eligible population or seed. Retain the
original draw inputs separately to audit the selection later.

The bearer-authenticated worker serves the same operations at
`POST /v1/snapshots/sample/plan`, `POST /v1/snapshots/sample/draw`, and
`POST /v1/snapshots/sample/seal`. The source application schedules
audits and owns the eligibility query and review workflow.
[Historical audit sampling requirement](https://app.notion.com/p/37aa1ee8bd0680f3a7d7d181e00e6d0d) ·
[Clous scheduled-claim rehearsal](results/2026/11-28/clous-large-production-window/README.md)

### Draw from an ordered source stream

Python hosts can call `capture_production_sample` with a callable that
opens a fresh iterator over the authorized population, sorted by receipt
ID. The custodian validates that each digest binds its receipt ID.
Keep the rows within the authorized source application.

The first scan pins the population count and canonical digest. The
second scan retains the lowest-ranked receipts and checks the same
count and digest before returning a draw. Duplicate or out-of-order
IDs are rejected. A changed population aborts the claim. The accumulator
holds at most the requested sample, up to 100 receipts. Empty populations
return `None`.

For replay, pass a request with `plan`, `expected_plan_fingerprint`,
and `seed` to `draw_production_sample_from_receipts(request, receipts)`
with the original ordered population iterator. For a reviewed snapshot,
pass that same draw request as `sample_request` and call
`seal_sampled_production_snapshot(review, receipts=receipts)` with
a fresh iterator. Plans, draws, and manifests use the existing artifact
formats. The CLI and HTTP worker still accept bounded JSON requests.
[Clous scheduler and broker rehearsal](results/2026/11-28/clous-large-scheduled-broker/README.md) ·
[Clous rehearsal on the migrated schema](results/2026/11-28/clous-migrated-scheduled-broker/README.md) ·
[Clous image wheel handoff](results/2026/11-28/clous-large-image-handoff/README.md)

## Seal the reviewed cohort

Supply a JSON object with `window_id`, `review_sha256`, `sources` and
`rows`. Use an opaque window ID and the custodian's review receipt digest.
Each source has an opaque `id` and a SHA-256 `checksum`. Use one native
matrix row for each source, with the matching aliases in
`metadata.source_invocation_id` and `metadata.source_invocation_checksum`.
Each row has a unique `row_id` and includes the reviewed provided output.
Snapshots accept between one and 100 sources.

```sh
open-evals engine snapshot-seal reviewed.json --out manifest.json
```

Retain the manifest fingerprint in the trusted review record before
materializing the rows. The manifest retains IDs, source checksums and
canonical case digests. A case digest covers the input, output, expected
value, context, history, trace and reviewed metadata. The engine uses native
JSON canonicalization, including its treatment of equivalent numeric forms.

Python hosts that own dataset materialization can call
`verify_production_materialization` from
`open_evals_engine.production_evidence` before admitting the result.
Pass the reviewed and materialized `EvalCase` sequences, the source
receipts, and the approved mapping checksum. Rows may be reordered.
Only `row_checksum` and `dataset_role` may change after review.
For stored approvals made with a host-specific canonical checksum,
supply that checksum function as `fingerprint`.
[Clous materialization parity](results/2026/11-28/clous-reviewed-materialization/README.md) ·
[Clous materialization on the migrated database](results/2026/11-28/clous-migrated-reviewed-materialization/README.md) ·
[Clous scoring and duplicate delivery](results/2026/11-28/clous-migrated-reviewed-scoring/README.md) ·
[Consolidated Clous patch and amd64 wheel handoff](results/2026/11-28/clous-scored-amd64-image-handoff/README.md)

## Run and replay local metrics

To run, send `manifest`, the independently retained
`expected_manifest_fingerprint` and a complete native matrix `plan`.
Set `dataset_kind` to `real_world_snapshot` and use a local evaluator
definition or pinned evaluator set. The engine checks the one-to-one source
mapping and every reviewed case before scoring. It discards materializer
metadata `row_checksum` and `dataset_role` before scoring. Incomplete or
batched plans are rejected. Native matrix size limits apply.

Use `snapshot-preflight` with that same request to check the reviewed
content and plan before dispatching graders. It returns the manifest and
normalized plan fingerprints and the row and evaluator counts. The
normalized plan fingerprint omits the two materializer metadata fields.
[Offline wheel and preflight verification](results/2026/11-28/snapshot-preflight/README.md)

```sh
open-evals engine snapshot-preflight input.json --out preflight.json
open-evals engine snapshot-run input.json --out snapshot.json
open-evals engine snapshot-verify verification-input.json
```

The verification input contains `record` from the run and the independently
retained `expected_manifest_fingerprint`. The verifier reconstructs the
manifest and complete local run. A failing local decision exits the run
command with status 3 after writing the record. Each record has partial local
coverage and is ineligible for promotion. Store the artifact within the
case's data boundary because it includes the reviewed rows.

The bearer-authenticated worker routes are `POST /v1/snapshots/seal`,
`POST /v1/snapshots/preflight`, `POST /v1/snapshots/run`, and
`POST /v1/snapshots/verify`. The CLI and worker
use the same JSON contract. HTTP 200 includes completed runs with failed local
decisions. [Engine setup](../python/open_evals_engine/README.md#self-host-the-engine-api)

The [Clous source comparison](../python/open_evals_engine/tests/check_clous_snapshot_parity.py)
checks the receipt mapping and representative canonical row digests against
the current Clous functions. Keep the source application's original
authorization and dataset seal checks at intake.
[Local verification](results/2026/11-21/production-snapshot/verification.json)

The Python package also exposes `production_source_mapping` and
`reviewed_case_payload` for a source application that needs to keep its
existing digest encoding. The prepared Clous adapter uses these functions
with its original canonical digest.
[Packaged engine evidence](results/2026/11-21/engine-cutover/build-6/build-receipt.json)

## Select candidates for a reference dataset

Use the original archived snapshots and independently retained manifest and
run fingerprints. Send a JSON object with `snapshots`, `evaluator`,
`top_percent` and `bottom_percent`. Each snapshot entry contains `record`,
`expected_manifest_fingerprint` and `expected_snapshot_fingerprint`.
Set `top_percent` to 1 for the best one percent and choose the size of
the low-score tail with `bottom_percent`. Both percentages are positive
integers and their sum is at most 100. The operation accepts up to 16
snapshots and an 8 MiB request.

```sh
open-evals engine snapshot-candidates candidate-input.json --out review-candidates.json
```

All snapshots must replay with identical evaluator definitions and engine
versions. Use stable, opaque invocation aliases across windows. Duplicate
invocation aliases and source checksums are rejected.

The engine ranks by the named evaluator's recorded score. It rounds each
tail's quota up from the number of fully scored rows. The high tail only
contains rows that passed their full row gate. The low tail draws from the
remaining scored rows and puts a failed row first when scores are tied.
Other ties use the snapshot fingerprint and row alias. Measurements with
an evaluator error or an unavailable score appear under `unscored`.
Rows outside the selected evaluator's scope contribute to
`out_of_scope_count`.

The report contains row aliases, case hashes, archived scores and review
reasons. Reviewers retrieve the case through the source application under
its existing access rules. They apply the reference criteria independently
and approve cases before publishing a reference dataset. The selection
contains no transcripts or expected outputs and makes no publication
decision. Keep the input and report fingerprint to reproduce the selection.
The bearer-authenticated engine accepts the same input at
`POST /v1/snapshots/candidates`. [Historical calibration and dataset proposal in GEN-3348](https://app.notion.com/p/369a1ee8bd0680b98bfbc02342805c5a) · [Exact wheel verification](results/2026/11-21/engine-cutover/build-17/build-receipt.json)

### Include executions that failed before producing an output

Have the custodian review the failed invocations in the source archive.
Submit `window_id`, `review_sha256`, `eval_set` and an `invocations` array
of one to 100 reviewed failures. Each entry has an opaque `source_id`,
the archived `source_sha256` and a `failure_class` of `model`, `tool`,
`data` or `harness`. Keep error text and invocation payloads in the
owner's archive.

```sh
open-evals engine snapshot-failures-seal reviewed-failures.json --out failure-cohort.json
```

The worker also accepts this request at `POST /v1/snapshots/failures/seal`
with its bearer token. Retain the returned `fingerprint` independently
with the review receipt. Add `failure_cohorts` to the candidate request
as an array of `{cohort, expected_failure_fingerprint}` entries. All
snapshots and failure cohorts in the request must name the same `eval_set`.
An invocation alias or archive digest may appear only once in the request.

The result uses `open-evals-production-review-candidates-v2` and lists
the reviewed aliases and their failure classes in `execution_failures`.
Only recorded scores affect the high and low tail quotas. Use `snapshots: []`
when the reviewed window contains only failures. The result then reports
zero scored rows and `null` for `instrument_sha256`. Use the resulting
candidates for independent reference review before publishing a dataset.
[Failure cohort verification](results/2026/11-21/production-failure-candidates/verification.json)

### Ask a registered model to triage conversation candidates

Prepare a text-only view from a reviewed snapshot with the authorization
appropriate to the chosen model endpoint. Submit a JSON object with
`candidate_report`, its independently retained
`expected_candidate_fingerprint`, one `snapshot` entry from the original
selection request, and a `binding` containing the classifier's `systemId`
and `bindingFingerprint`. Use `scope: "multi_turn"` to select conversations
with at least two user messages containing text, including the current
request, or
`scope: "any"`. Supply `case_ids` to restrict the selection. Each plan
contains one to sixteen candidates from one snapshot.

The plan replays the original snapshot and binds each case digest. It
includes the text of user and assistant history plus the current input
and captured reply. Supply the custodian's ordered, reviewed history as
`{role, content}` messages. Each message, current input and reply can
contain a string or a list of typed content blocks. The engine joins the
`text` strings from `text` and role-appropriate `input_text` or
`output_text` blocks in order. It omits other block types and requires
text in the current input and captured reply for each selected case.
Include prior turns in the reviewed snapshot when they should count toward
the cohort. The classifier receives those messages and the
number of user turns. The projection omits archived scores and reference
answers, system and developer messages, tool evidence and row metadata.
Execution failures without a captured reply remain available in the
candidate report for separate review.

To approve an excerpt for each selected case, supply `case_ids` and a
`message_windows` object with exactly those case IDs.

```json
{
  "case_ids": ["support-042"],
  "message_windows": {"support-042": {"start": 2, "end": 6}}
}
```

Offsets are zero-based, with an inclusive start and an exclusive end,
in the text-only projection described above. The selected slice must
start with a user message and end with an assistant message.
`scope: "multi_turn"` requires at least two user messages in the slice.
The version 2 plan seals the selected messages, offsets, projected
source length and original case digest under the same plan fingerprint.
Only the selected messages and their user turn count reach the model.
Omit `message_windows` to prepare a version 1 plan with the full
reviewed transcript.

Register a graph with one input-receiving LLM node, no graph checks or tool
evidence, and one output object requiring string fields `decision` and
`reason`. Use an approved driver and rubric. The
[OpenAI Agents SDK node driver](system-worker.md#execute-graph-nodes-with-the-openai-agents-sdk)
can run an `llm` node in one turn. Configure the model to return only one
of `include`, `exclude` or `review` under `decision`, and one of
`representative`, `off_scope`, `incomplete` or `ambiguous` under
`reason`. Keep any task-specific rubric in the registered plan.

```sh
open-evals engine snapshot-triage-plan selection.json --out triage-plan.json
jq -n --slurpfile plan triage-plan.json --arg pin "$approved_plan_pin" \
  '{plan: $plan[0], expectedPlanFingerprint: $pin}' > approved.json
open-evals system snapshot-triage-run approved.json --registry registry.json --out triage.json
jq -n --slurpfile record triage.json --arg plan "$approved_plan_pin" --arg record_pin "$saved_record_pin" \
  '{record: $record[0], expectedPlanFingerprint: $plan, expectedRecordFingerprint: $record_pin}' \
  > triage-verification.json
open-evals system snapshot-triage-verify triage-verification.json
```

Retain the `fingerprint` from the plan with the approval before executing
it. Retain the result `fingerprint` separately after execution. Replay
checks both pins, the original graph receipts and the computed
recommendations. To verify the slice against its source, rerun plan
preparation with the retained selection request and the original snapshot,
then compare the resulting plan fingerprint with the approved pin.
Keep these files in the approved data boundary. The
recommendations inform the owner's review of the same original case IDs
before authoring and approving a golden revision.

Use bearer-authenticated `POST /v1/snapshots/triage/plan` on the engine
worker and `POST /v1/snapshots/triage/run` or
`POST /v1/snapshots/triage/verify` on the registered system worker for the
same contracts. A run executes the approved plan. Verification replays
the archive without calling the model.
[Historical proposal](https://app.notion.com/p/369a1ee8bd0680b98bfbc02342805c5a)
[Portable archive and local verification](results/2026/11-25/production-triage/README.md)
[Structured content verification](results/2026/11-25/production-triage-blocks/README.md)
[Historical trajectory scope review](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891)

## Prepare an approved golden revision from selected cases

Retain the fingerprint of the candidate report at selection time. Have the
dataset owner review the cases in the source archive and prepare the approved
rows using the [reviewed dataset revision format](../python/open_evals_engine/README.md#seal-a-reviewed-dataset-revision).
Each row needs a stable ID, approval metadata and an explicitly authored
`expected` answer. Approved context and conversation history can accompany
the row. The preparer rejects a captured `output` field with a non-null value.

Add a `production_candidate` object inside each row's `metadata`. Set its
`report_fingerprint` to the retained candidate report fingerprint. Use
the source fields below to fill in the other values.

| `kind` | `archive_fingerprint` | `case_id` | `case_sha256` |
| --- | --- | --- | --- |
| `highest`, `lowest`, `unscored` | `snapshot_fingerprint` | `row_id` | `content_sha256` |
| `execution_failures` | `failure_cohort_fingerprint` | `source_id` | `source_sha256` |

Set `revision_request.role` to `golden` and use the approved source's
independently recorded byte hash in `revision_request.source.sha256`.
The request can select any approved subset of the report, with one row
per original case. The engine checks that each link belongs to the pinned
report. The dataset owner authorizes the source, supplies the reviewer
metadata and decides where to publish the revision.

```sh
jq -n --slurpfile report review-candidates.json \
  --slurpfile source revision-request.json --arg pin "$candidate_pin" '{
    candidate_report: $report[0], expected_candidate_fingerprint: $pin,
    revision_request: $source[0]
  }' > reference-request.json
open-evals engine snapshot-reference-prepare reference-request.json --out reference.json
jq -j '.revision.rows_jsonl' reference.json > reference.rows.jsonl
jq -j '.revision.manifest_json' reference.json > reference.manifest.json
```

Retain the returned `fingerprint` with the review record. To verify the
saved package, submit the original `request`, the saved `record` and
the independently retained `expected_fingerprint` to
`open-evals engine snapshot-reference-verify verification-input.json`.
Verification rebuilds both attachments and checks their contents. Keep
the request and record within the approved dataset's data boundary.

Feed `reference.rows.jsonl` and `revision.plan.rows_checksum` to
[`dataset-prepare`](../python/open_evals_engine/README.md#prepare-a-pinned-dataset)
with `dataset.kind` set to `golden` and `source.format` set to `jsonl`.
Set `include_golden_output` to `false` when preparing inputs for the system
under test and export the prepared `row_id` and `input` fields. Enable
references in the evaluator's preparation. Replace the prepared `output`
and `trace` with the response and tool calls captured from the new execution
before scoring it against the approved answer.

### Save the verified revision in a workspace

Build `destination-request.json` with the original `verification` input
from above and a `destination` object. Use the ID of the workspace where
you intend to save the dataset. The public dataset and version IDs are
lowercase UUIDs. A successor keeps the dataset ID and name, uses a fresh
version ID, and supplies the previous public version ID and the next number.

```json
{
  "workspaceId": "<authorized workspace ID>",
  "datasetId": "11111111-1111-4111-8111-111111111111",
  "versionId": "22222222-2222-4222-8222-222222222222",
  "version": 1,
  "expectedVersionId": null,
  "name": "Reviewed confirmations"
}
```

Use the endpoint of the workspace and a private workspace session file.
Preview replays the source locally, submits the approved projection to the
workspace, and saves a private import intent. The CLI checks the active
session's workspace before submitting rows. Retain the printed intent
fingerprint with the review. Save is explicit and uses the independently
retained fingerprint. The CLI reads the saved version back before writing
its receipt.

```sh
open-evals dataset reference-preview --file destination-request.json \
  --endpoint "$workspace_url" --session-file "$workspace_session" --out intent.json
open-evals dataset reference-save --file intent.json --artifact-fingerprint "$intent_pin" \
  --endpoint "$workspace_url" --session-file "$workspace_session" --out receipt.json
```

If save or readback times out, retry the same intent, pin and receipt path
against the same workspace. The stored rows retain the original case links
and the reference package fingerprint. The existing workspace preview
enforces the 100-row and snapshot size limits.

Export the target inputs using the `recordFingerprint` from the save result.
The command verifies the saved version again and writes only each row ID
and input along with the version fingerprints. References and archived
traces stay in the workspace.

```sh
open-evals dataset reference-inputs --file receipt.json --artifact-fingerprint "$record_pin" \
  --endpoint "$workspace_url" --session-file "$workspace_session" --out inputs.json
```

Run the target on those inputs. Use the exported `datasetVersionId` and row
IDs in a [workspace evaluation request](workspace-engine-runs.md#run-a-saved-version).
For trajectory checks, attach the trace captured with each output. An
explicit empty array records an execution with zero tool calls.

For HTTP clients, `open-evals engine snapshot-reference-workspace` and
the bearer-authenticated `POST /v1/snapshots/reference/workspace` return
the replayed projection. Match its workspace ID against
`GET /api/v1/auth/session`. Submit its `draft` to the workspace's
`POST /api/v1/custom-datasets/preview` with a workspace session. Record
the returned preview fingerprint under `expectedPreviewFingerprint` in
the standard `custom-dataset-save-v1` request for
`POST /api/v1/custom-datasets`. Use the intended workspace ID and exact
public dataset/version IDs when reading the saved version.
[Dataset authoring API](custom-datasets.md)
[Workspace import verification](results/2026/11-25/production-reference-revision/workspace-import.md)
[Scoring and replay verification](results/2026/11-25/production-reference-revision/workspace-scoring.md)

### Prepare and verify from the worker API

The bearer-authenticated HTTP equivalents are `POST /v1/snapshots/reference/prepare`
and `POST /v1/snapshots/reference/verify`. Both accept the same JSON as
the CLI. The prepare request is limited to 2 MiB and the reviewed source
to 1 MiB. The preparation step uses the pinned selection report and approved
source file. Keep the original snapshot archives and selection inputs
if you also need to replay the ranking.
[Local verification](results/2026/11-25/production-reference-revision/README.md)
