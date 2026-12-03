# Datasets and Benchmarks

Dataset rows can contain input, optional expected output, context, history, trace fixtures, tool fixtures, metadata, severity, language, provenance, and review status.

To prepare reusable fixture rows from JSON, JSONL, CSV, XLSX or YAML,
use the engine's pinned preparation API or CLI.
[Prepare a pinned dataset](../python/open_evals_engine/README.md#prepare-a-pinned-dataset)

When a benchmark owner already publishes a locked composition, resolve its
logical dataset and task references at the recorded revisions. Pass each
resolved fixture and its source checksum to dataset preparation. Pass
the resolved task directories and stable IDs to the
[Harbor catalog collector](harbor-results.md#approve-a-task-catalog-before-running-harbor).
Keep the benchmark gate's configuration fingerprint with both receipts.
[Four-repository Clous rehearsal](results/2026/12-02/clous-benchmark-catalog-reuse/README.md)

### Audit references across dataset versions

Before moving task or benchmark references to another dataset, run
`open-evals engine dataset-reference-audit request.json --out report.json`.
Use schema `open-evals-dataset-reference-audit-request-v1` with
`baseline`, `candidate`, a shared evaluation dataset `kind` and an
ordered list of `row_ids` to check. Each side declares `dataset_id`,
`version` and the same pinned `source` object accepted by dataset
preparation. Include the original byte checksum and the parsing options,
such as the delimiter and JSON columns for CSV.

The audit checks authored IDs. It accepts a top-level `id` or
`metadata.row_id`, `metadata.id` and `metadata.case_id` when every
populated alias agrees. It rejects duplicate or missing authored IDs.
For each baseline reference, the audit reports `unchanged`, `changed`
or `missing` in the candidate. It compares all parsed values and metadata
apart from those ID aliases. Row order and dataset version labels do
not affect the row hash. Each report includes source pins, selected IDs,
row hashes, counts and a fingerprint that can be compared on replay.

The authenticated `POST /v1/datasets/reference-audit` engine endpoint
returns the same report. A changed or missing reference returns CLI
exit 3 and HTTP 200 with a failing decision. Invalid inputs return CLI
exit 2 or HTTP 422. Send requests to an engine authorized to receive
the source bytes. Reports omit source contents. Use a reviewed
adaptation record for deliberate replacements or splits.
[Reviewed benchmark adaptations](../python/open_evals_engine/README.md#record-benchmark-adaptation-lineage)

#### Verify a reviewed row ID change

Use schema `open-evals-dataset-reference-audit-request-v2` when the
dataset owner supplies an explicit correspondence between the two revisions.
Keep `kind`, `baseline` and `candidate` from the original request and
replace `row_ids` with `mapping`. The mapping contains an opaque
`review_ref` identifying the review record, ordered `row_links` with
`baseline_row_id` and `candidate_row_id`, and `sha256`. Compute the
digest over the UTF-8 compact JSON object containing `review_ref` and
`row_links` with object keys sorted and array order preserved.

The auditor checks each supplied pair in order. Each ID can appear
once on its side. A rename passes when the parsed case content is
equal. A missing target or a content difference fails the report even
when another candidate row has the same content. The report retains
both IDs, the review reference, the mapping digest and the row digests.
Keep the reviewed mapping and its digest with the original benchmark
or task pin. The asset owner retains approval of the correspondence.
Use benchmark adaptation lineage for intentional content changes,
splits or merges.

Use [supervised fine-tuning data export](../python/open_evals_engine/README.md#export-supervised-fine-tuning-data)
to turn reviewed train and validation revisions into chat JSONL while
keeping holdout examples in their original evaluation revision.
Use [preference data export](../python/open_evals_engine/README.md#export-preference-data-for-dpo)
when the reviewed examples contain both a preferred response and a
rejected response to the same input.

## Verify the rows selected from a prepared dataset

Use the original `dataset-prepare` request and its retained
preparation fingerprint to reproduce the cohort before running an
evaluation. Save a JSON request with these fields.

| Field | Value |
| --- | --- |
| `schema` | `open-evals-pinned-dataset-selection-request-v1` |
| `source` | The `dataset-verify` envelope with `request` and `expected_fingerprint` |
| `row_ids` | Prepared row IDs in execution order, or `[]` to preserve source order |
| `row_limit` | An integer from 1 to 1024, or `null` to keep all selected rows |

With explicit IDs, a supplied limit must equal their count. With an
empty ID list, the limit selects the first rows in the preparation.
Duplicate IDs, IDs outside the prepared scope and changes to the
retained source fingerprint cause verification to fail.

```sh
open-evals engine dataset-pinned-rows selection.json --out selection-receipt.json
```

The authenticated engine endpoint `POST /v1/datasets/pinned-rows`
accepts the same request. The receipt records the preparation
fingerprint, ordered IDs, row count and a digest over the selected
row records. Retain its `fingerprint` together with the original
verification envelope.
[Installed CLI and API verification](results/2026/11-27/pinned-run-inputs/README.md)

### Score provided observations against the pinned rows

Keep the selection request and its independently retained receipt
fingerprint. Prepare a matrix request with the following fields.

| Field | Value |
| --- | --- |
| `schema` | `open-evals-dataset-matrix-request-v1` |
| `selection` | Original `dataset-pinned-rows` request |
| `selection_fingerprint` | Fingerprint from the original selection receipt |
| `matrix` | Native engine matrix template with `rows`, `dataset` and `dataset_kind` omitted |
| `observations` | One object per selected row, each with `row_id`, a non-null `output` and an optional observed `trace` |

The engine replays the fixture source and selection. It takes the inputs
and visible references from the prepared rows, and uses the supplied
outputs and observed traces. A missing observed trace becomes empty.
The original selection determines row order. Missing, duplicate or
unselected observations cause validation to fail.

```sh
open-evals engine dataset-matrix-plan request.json --out prepared-matrix.json
jq .plan prepared-matrix.json > matrix.json
open-evals engine run matrix.json --out run.json
```

Retain the run fingerprint independently. To replay the source binding
and grading, send `request` from the first step, the completed
`record`, and `expected_record_fingerprint` to
`open-evals engine dataset-matrix-verify`. The authenticated worker
accepts the same requests at `POST /v1/datasets/matrix-plan`,
`POST /v1/runs` and `POST /v1/datasets/matrix-verify`.
Keep the requests and records under the dataset owner's access controls.
The verifier checks the supplied observations and their scores. Evidence
of how the observations were collected belongs with the target capture.
[Native matrix format](../python/open_evals_engine/README.md#run-and-replay)
[Clous fixture scoring and replay](results/2026/11-28/clous-dataset-matrix/README.md)

To send a row to a scoped judge, prepare the row with the pinned judge
and its evidence grants. [Judge case workflow](../python/open_evals_engine/README.md#prepare-a-case-for-the-compiled-judge) ·
[Clous authority judge verification](results/2026/12-02/clous-authority-judge-cases/README.md)

## Audit dataset coverage across targets

Use the runtime's target inventory to check which model calls,
agents, and systems have enough prepared rows. Send a
`dataset-coverage` request with these fields.

| Field | Value |
| --- | --- |
| `schema` | `open-evals-dataset-coverage-request-v1` |
| `inventory` | Objects with `target`, `kind` (`llm_call`, `agent`, or `system`), `minimum_rows`, `minimum_adversarial_rows`, and `minimum_reference_rows` |
| `datasets` | Objects with `target` and the original `dataset-verify` envelope as `source` |

Set at least one required row per target. The adversarial and reference
minima may be zero. The engine replays each preparation against its
retained fingerprint. It counts visible nonempty expected values as
references. Identical rows with the same prepared ID count once per
target, regardless of dataset name or row position. A conflicting row
or a repeated preparation binding invalidates the request.

```sh
open-evals engine dataset-coverage coverage.json --out coverage-report.json
```

The report exposes counts, unmet minima, unregistered dataset bindings,
and the inventory and preparation fingerprints. It omits row content.
Coverage gaps write a failing report and return CLI exit 3. The
authenticated `POST /v1/datasets/coverage` endpoint returns that same
report with HTTP 200. Invalid evidence returns HTTP 422. Use the
evaluation run records to verify execution and results.
[Evals v3 target coverage requirement](https://app.notion.com/p/35da1ee8bd0680509614ef206de2ff69)

The [example request](../python/open_evals_engine/examples/dataset-coverage-request.json)
reports a covered translation call and an assistant that needs one more
row. Run it to inspect a failing coverage report.
[Installed verification](results/2026/11-28/dataset-coverage/README.md)

The Clous candidate's pinned synthetic catalog met the row and adversarial
minima for all 74 registered targets. Four targets had reference-labelled
rows. [Clous catalog audit](results/2026/11-28/clous-dataset-coverage/README.md)

## Benchmark fixtures and imports

Seeded benchmark fixtures:

- `gsm8k-mini`: recognized text/reasoning-style fixture.
- `bfcl-mini`: recognized agent/tool-style fixture based on BFCL concepts.

Full benchmark datasets are not vendored unless licenses permit it. Import scripts or user-supplied downloads should be used for larger recognized benchmarks.

Executable importers:

- `Gsm8kImporter` accepts JSON or JSONL records with `question` and `answer` fields and creates golden reasoning rows plus a critical string-check Eval Set.
- `BfclImporter` accepts JSON or JSONL records with `prompt` and `expected_tool_call` fields and creates golden agent/tool rows plus a critical tool-call Eval Set.
- Importers reject missing rows or missing required fields instead of displaying unsupported benchmarks as functional.

## Prepare classified optimizer cohorts

Assign each fixture row its original `id` and add
`metadata.data_classification` to the source file before recording
its SHA-256. Keep `datasetId` and the original row ID through copies,
format conversions, and later versions of the dataset. This is a
training fixture row for the structured-answer optimizer.

```json
{
  "id": "support-017",
  "input": "Request access to a shared inbox.",
  "expected": {"approvalRequired": true},
  "metadata": {
    "critical": true,
    "data_classification": {
      "schema": "open-evals-fixture-data-classification-v2",
      "datasetId": "fixtures/support",
      "groupId": "support:shared-inbox-access",
      "generationMode": "synthetic_output",
      "sourceProvenance": "synthetic",
      "qualityRole": "train",
      "evidenceRole": "evaluated_subject",
      "sensitivity": "internal"
    }
  }
}
```

Prepare one or more sources with `engine dataset-prepare` and
`target_scope: null`. The cohort exporter needs rows for `train`,
`validation`, and `holdout`. Use a text input, a flat JSON answer
and a boolean `metadata.critical` for each row.
For grouped exports, use version 2 classification on every fixture row.
Keep the same `groupId` for variants of one case across sources and
assign those variants to a single split. The exporter also accepts
sources where every row uses version 1 classification.
Rows that need extra context, history or trace evidence use the
regular evaluation workflow. Golden references follow the usual
approval and `include_golden_output` checks.

For each source, keep the `dataset-verify` envelope with its original
`request` and the independently retained preparation
`expected_fingerprint`. Put the envelopes in a `preparations` array.

```sh
jq -s '{preparations: .}' training.verify.json evaluation.verify.json > cohort-sources.json
open-evals engine dataset-improvement-cohorts cohort-sources.json --out cohorts.json
jq -s '.[0] + .[1].planFields' optimizer-template.json cohorts.json > campaign-plan.json
```

The authenticated engine endpoint
`POST /v1/datasets/improvement-cohorts` accepts the same request.
It replays up to eight preparations within a 4 MiB request and
records the source and preparation digests in the export. It
derives the campaign row IDs from the dataset and original row IDs
and uses the original file SHA-256 as the source revision. A repeated
source row or duplicate input blocks export, including when two
revisions contain the same case.

Retain the export fingerprint with the original requests. Register
the merged plan using the usual campaign binding. The
[`dataClassification` rules](scenario-campaigns.md#protect-holdout-rows-by-source-identity)
carry these source pins into run evidence and subsequent A/B rounds.
[Installed CLI and API verification](results/2026/11-27/optimizer-dataset-intake/README.md)

## Save a prepared fixture in a workspace

Run `engine dataset-prepare` first and retain the preparation fingerprint
independently. Make a destination request containing `verification`,
the same object used by `engine dataset-verify`, and `destination` with
`workspaceId`, `datasetId`, `versionId`, `name`, `version`, and
`expectedVersionId`. Use new UUIDs, version 1 and a null
`expectedVersionId` for a new dataset. To append, retain the dataset ID
and name and pin the current head version.

```sh
open-evals dataset fixture-preview --file destination-request.json --out intent.json
open-evals dataset fixture-save --file intent.json --artifact-fingerprint "$intent_pin" --out receipt.json
open-evals dataset fixture-inputs --file receipt.json --artifact-fingerprint "$record_pin" --out inputs.json
```

Review the preview and retain its `fingerprint` as `intent_pin`.
After saving, retain `recordFingerprint` as `record_pin`. These commands
use the current workspace session and the existing custom dataset
preview, save, and exact-version read routes. Saving requires edit access.
The receipt confirms the saved version by reading it back. Retry the same
save if the response or receipt is lost.

Every saved row keeps its source case ID as `rowKey` and records the
source SHA-256, preparation fingerprint, and prepared rows fingerprint
in `metadata.fixture_preparation`. The workspace assigns persistent
`rowId` values. The inputs export includes the version ID, both row
identifiers, and the input values. Keep the reference answers in the
saved dataset and submit observed outputs using the exported row IDs.

The evaluator requires uniform review status within a version. An
approved golden cohort with a reference on every row saves as golden.
Other fixture cohorts save as synthetic, retaining any approved references
that survived preparation. For a golden source saved as synthetic, provide
fresh traces when evaluating tool behavior. Import uses the workspace's
100-row and 1 MiB snapshot limits with its normal 2 MiB request limit.

Use `engine dataset-workspace-draft` or
`POST /v1/datasets/workspace-draft` for the same verified draft without
saving it. The worker uses its bearer token and the workspace routes use
the workspace session. [Example and verification](results/2026/11-25/workspace-prepared-fixtures/README.md)

### Transfer a saved dataset version

Use the version's `contentFingerprint` from the workspace version list
or `record.content.fingerprint` from an exact-version read. The source
session needs dataset read access. The version can be older than the
current head.

```sh
open-evals dataset version-export --endpoint "$source_url" --session-file source.session \
  --dataset-id "$source_dataset" --version-id "$source_version" \
  --version-fingerprint "$source_pin" --out version.json
```

Retain the source fingerprint independently. The package contains the
original evaluation inputs, references, context, trace fixtures and row
metadata. Keep it and the import intent in private storage and share them
only with the authorized destination.

Make a transfer request from the exported object and the authorized
destination. Use new dataset and version UUIDs for a new dataset. To
append, use the destination dataset's current name, next version number
and current head as `expectedVersionId`.

```sh
umask 077
jq -n --slurpfile source version.json --arg pin "$source_pin" \
  --arg workspace "$destination_workspace" --arg dataset "$destination_dataset" \
  --arg version "$destination_version" '{
    schemaVersion: "custom-dataset-transfer-v1",
    source: $source[0], sourceFingerprint: $pin,
    destination: {workspaceId: $workspace, datasetId: $dataset,
      versionId: $version, version: 1, expectedVersionId: null, name: "Imported dataset"}
  }' > transfer.json
open-evals dataset version-preview --endpoint "$destination_url" --session-file destination.session \
  --file transfer.json --out intent.json
open-evals dataset version-save --endpoint "$destination_url" --session-file destination.session \
  --file intent.json --artifact-fingerprint "$intent_pin" --out receipt.json
```

After reviewing the preview, use its returned `fingerprint` as
`intent_pin`. Saving requires edit access. The CLI reads the version
back and writes a receipt with the source and destination fingerprints.
Every row keeps its `rowKey`, values, review status and presence flags.
The destination assigns its own row IDs. The receipt maps the source
row IDs to destination row IDs for submitting observed outputs. An
identical retry reuses the saved version. A conflicting destination
head or version returns 409.

The HTTP API supports the same flow. Read
`GET /api/v1/custom-datasets/<datasetId>/versions/<versionId>` and use
its `record.content` as `source`. Send the transfer request to
`POST /api/v1/custom-datasets/preview`. Send
`{schemaVersion: "custom-dataset-transfer-save-v1", transfer, expectedPreviewFingerprint}`
to `POST /api/v1/custom-datasets` using `preview.fingerprint`. Read back
the returned exact version. Keep the source package and receipt to retain
cross-installation provenance.
[Transfer verification](results/2026/11-27/workspace-dataset-version-transfer/README.md)

### Build an optimizer plan from saved fixtures

Use `dataset fixture-cohorts` after saving the datasets that supply the
training, validation and holdout rows. Keep the original verification
envelopes and the exact-version receipts. Supply each receipt with its
independently retained record fingerprint. All sources must belong to the
same workspace. Workspace read access is sufficient.

```sh
jq -n --slurpfile receipt receipt.json --slurpfile verification fixture.verify.json \
  --arg pin "$record_pin" '{
    schemaVersion: "open-evals-workspace-fixture-cohorts-request-v1",
    sources: [{
      receipt: $receipt[0], expectedRecordFingerprint: $pin, verification: $verification[0]
    }]
  }' > cohort-request.json
open-evals dataset fixture-cohorts --file cohort-request.json --out workspace-cohorts.json
```

Use a private directory for these files. The command accepts up to eight
sources and uses the same 4 MiB preparation limit as the engine exporter.
It reads each exact saved version and checks the rebuilt draft's digest
against the saved import intent. Appending a newer version leaves this
export reproducible with the retained version receipt. Duplicate source
rows, altered preparations, and a receipt from another workspace reject
the export. The private output includes both the workspace version pins
and the engine's cohort fingerprint. Retain the file and its
`fingerprint` independently. Then [bind it to the optimizer campaign](workspace-improvement-runs.md#bind-a-campaign-to-saved-workspace-fixtures).
[Standalone PostgreSQL verification](results/2026/11-27/workspace-optimizer-cohorts/README.md)

## Save a reviewed revision in a workspace

Use an [evaluator-ranked candidate draft](../python/open_evals_engine/README.md#rank-candidates-by-one-evaluator)
to identify high-scoring golden cases or low-scoring adversarial cases
from a sealed run for review. [Combine archives that share an evaluation instrument](../python/open_evals_engine/README.md#rank-several-archives-as-one-cohort)
when the percentage should apply to the entire cohort.

To rank saved agent or LLM system runs, use the
[system candidate source](../python/open_evals_engine/README.md#rank-results-from-a-system-binding).
Pin the binding and each run, then choose one graph check and the exact
output it evaluated. Set `output_path` when the check received a field
instead of the whole output. The revision commands replay the graph
archives during approval and workspace preview. The saved row keeps that
path with its provenance.
[Scoped system example](results/2026/11-27/system-candidate-output-evidence/README.md)

Prepare the revision with `engine dataset-revision-prepare`. Retain its
fingerprint independently. Use the same `verification` envelope as
`engine dataset-revision-verify` and add the workspace `destination` fields
described above. The engine replays the source and checks both attachments
before the CLI asks the workspace to preview.

```sh
open-evals dataset revision-preview --file destination-request.json --out intent.json
open-evals dataset revision-save --file intent.json --artifact-fingerprint "$intent_pin" --out receipt.json
open-evals dataset revision-inputs --file receipt.json --artifact-fingerprint "$record_pin" --out inputs.json
```

Keep the preview's `fingerprint` as `intent_pin` and the saved
`recordFingerprint` as `record_pin`. The inputs export carries the
workspace-assigned row IDs and the original case IDs as `rowKey`. Use
those workspace IDs to submit fresh observations for an evaluation.

Golden revisions save as golden rows. Other roles save as synthetic
rows and retain their original role in `metadata.reviewed_revision`.
The row metadata binds the source, revision, attachment checksums
and prompt package. Expected answers, context and history feed the
evaluation. Keep historical outputs and non-golden traces in the sealed
revision. Supply fresh traces for trajectory tests.

To get the verified draft without a workspace session, use
`engine dataset-revision-workspace` or send the same destination request
to the authenticated worker at `POST /v1/datasets/revisions/workspace-draft`.
[Example and verification](results/2026/11-25/workspace-reviewed-revisions/README.md)

## Import a pinned fixture into a workspace

Supply a UTF-8 JSON array or JSONL file from a source you have rights to use.
Record the SHA-256 from the source manifest in a separate `source.json` file.
When the publisher has no checksum, verify the file through your own intake
process before recording its SHA-256 with `shasum -a 256 data.jsonl`.

```json
{
  "family": "gsm8k",
  "sourceName": "your-source/gsm8k-fixture",
  "version": "reviewed-slice-01",
  "license": "MIT",
  "sourceSha256": "<64 lowercase hex characters>"
}
```

```sh
open-evals benchmark import --file source.json --source-file data.jsonl --out receipt.json
open-evals benchmark list
```

Local mode uses the configured workspace. Hosted mode accepts a workspace
session file or an API key with `evals:write`. The CLI requires HTTPS outside
loopback. It verifies the SHA-256 locally and the server checks it again before
writing. The digest covers the unmodified source bytes, including line endings. The workspace stores the
normalized inputs and expected outputs with their benchmark family and version.
The import supports the engine's existing 100-row, 1 MiB snapshot limits and
the HTTP request body is limited to 2 MiB.

The HTTP equivalent is `POST /api/v1/benchmarks/import` with
`Content-Type: application/json`. Send the five manifest fields plus `payload`,
the source file decoded as UTF-8. The response contains `receipt` and
`replayed`. The server returns 201 when it creates the version and 200 when it
recovers the same receipt. A changed payload or license on the same workspace,
family, source name and revision returns 409. Use a new revision for corrected
source material. Each workspace receives its own record and dataset identifiers.

Clients can retry after a failed receipt file write or a lost HTTP response
using the same manifest and source. The CLI writes the receipt without source
rows and preserves an existing file with different contents. Imports that omit
`sourceSha256` retain the older expanded API response. Existing catalogue
records remain visible under their original IDs.

## Export questions and score GSM8K

```sh
open-evals benchmark inputs --file receipt.json --out inputs.json
```

This reads the pinned revision in the current workspace and writes a private
file with the exact `datasetVersionId` and each question's `rowId`, `rowKey`
and `input`. The equivalent endpoint is
`GET /api/v1/benchmarks/<benchmarkVersionId>/inputs` with `evals:read`.
The export includes the source SHA-256 and import fingerprint. It omits the
answer key, reference metadata and traces. Invoke your model with each
exported question and ask for a final answer in the format `#### <number>`.
Record its answer under the same `rowId`.

Use those outputs and the exported dataset version in a
[`workspace-engine-run-request-v1`](workspace-engine-runs.md#preview-or-submit-from-the-general-evaluation-api)
draft. Set its `evaluators` field to the following array.

```json
[{"name":"answer","metric_id":"gsm8k_exact_match","threshold":100}]
```

The scorer compares the first marked answer in the completion with the first
marked answer in the saved reference. It removes commas and compares the
remaining characters exactly. A completion without a matching marker scores
zero. A missing or invalid answer key rejects the plan. The benchmark
evaluator takes its reference from the saved row.
[Archived GSM8K grader](https://github.com/openai/grade-school-math/blob/3101c7d5072418e28b9008a6636bde82a006892c/grade_school_math/dataset.py#L22-L39)

Run `open-evals eval run --file run.json` or submit the draft to
`POST /api/v1/eval-runs`. The standalone engine accepts the same
`gsm8k_exact_match` evaluator in a matrix plan and replays it without a
provider. To combine larger input sets, group the matrices into a
[benchmark suite](multi-dataset-suites.md). The source CLI scored and replayed
all 1,319 published test cases in 14 matrices with matching and altered
answer controls. The supplied fixture Eval Set remains available for older
plain-text fixtures.
[Scoring and replay verification](results/2026/11-24/gsm8k-reference-scoring/verification.json)

## Score structured BFCL v4 tool calls

The native engine reads the published single-turn Python files for
`simple_python`, `multiple`, `parallel`, `parallel_multiple` and their
four published live counterparts. It also handles the call-presence checks
`irrelevance`, `live_irrelevance` and `live_relevance`.
[Published categories and input format](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/README.md)

Create a JSON request with `schema: "open-evals-bfcl-prepare-v1"`, the
`category`, and a list of 1–128 chosen `case_ids`. Supply the original
question file as `questions: {sha256, text}` and its matched
`possible_answer` file as `answers: {sha256, text}`. Compute the digests
independently and include the exact UTF-8 file bytes in `text`, for
instance with `jq --rawfile`. Use `answers: null` for call-presence
categories. The engine joins the files on original case ID and preserves the
order of the chosen IDs. A mismatched digest, duplicate ID, unmatched source
row or contradictory answer key rejects preparation.

```sh
open-evals engine bfcl-prepare prepare.json --out source.json
open-evals engine bfcl-inputs sources-and-pin.json --out inputs.json
open-evals engine bfcl-matrix observed.json --out matrix.json
open-evals engine run matrix.json --out run.json
open-evals engine verify run.json
```

Retain the prepared source fingerprint independently. Send
`{source, expected_fingerprint}` to `bfcl-inputs`. Its rows include
each case's original `row_id`, messages and declared tools. Reserve
`source.json` for evaluators because it contains the reference answers.

Send `source`, `expected_fingerprint`, `dataset`, `eval_set`, `threshold`
and `outputs` to `bfcl-matrix`. Bind one output to each selected row.
Convert provider receipts to an array of objects with `name` and
`arguments`. Preserve the benchmark's original function names, including
dots when present. Record `[]` for a valid response that made no call.

```json
{"row_id":"multiple_0","output":[{"name":"rooms.lookup","arguments":{"floor":2}}]}
```

`bfcl_python_calls` checks typed arguments and accepted values using the
published Python AST checker's comparison rules. It applies required and
optional argument rules and matches parallel calls without requiring the
model's call order. It grades supplied JSON without invoking tools. Use the
original runner for other AST languages, format sensitivity and live
agentic tool execution.
[Published AST checker](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/eval_checker/ast_eval/ast_checker.py)

The bearer-authenticated Python worker accepts the same requests at
`POST /v1/imports/bfcl`, `POST /v1/imports/bfcl/inputs` and
`POST /v1/imports/bfcl/matrix`. Score and verify the generated plan through the
usual native run routes. The existing workspace fixture importer continues to
accept authored `prompt` and `expected_tool_call` rows.
[Protocol and parity evidence](results/2026/11-24/bfcl-python-scoring/verification.json)

### Bind archived provider responses

The engine can decode final JSON responses from OpenAI Responses, OpenAI Chat
Completions, Anthropic Messages and Gemini GenerateContent. Use the profile
`openai-responses`, `openai-chat-completions`, `anthropic-messages` or
`gemini-generate-content`, respectively. Set `model` to the exact identifier
reported in the response's `model` or `modelVersion` field.
[OpenAI Responses](https://developers.openai.com/api/reference/resources/responses/methods/retrieve)
[OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
[Anthropic Messages](https://platform.claude.com/docs/en/api/messages)
[Gemini GenerateContent](https://ai.google.dev/api/generate-content)

#### Generate a native HTTP request

Add `generation` to the provider plan request to generate version 2 of the
plan. The option accepts `request_model` and `max_output_tokens`, plus an
optional `temperature` for OpenAI and Gemini models that accept it.
`request_model` is the model name sent to the provider. Gemini accepts a bare
model ID. The top-level `model` still pins the identifier reported by the
response, so a request alias can resolve to an expected model version.

```json
{"generation":{"request_model":"your-model-alias","max_output_tokens":2048}}
```

Each blind row supplies `request.method`, `request.url`, `request.headers`,
`request.body_json` and `request.body_sha256`. The headers carry the content
type and, for Anthropic, API version `2026-10-21`. Add credentials through the
transport. Send the exact UTF-8 body, for example by exporting it with
`jq -jr '.rows[0].request.body_json' provider-plan.json`. The row fingerprint
pins the endpoint, headers, body, alias map and generation settings.

The renderer preserves declaration order and converts BFCL types recursively
using the published function-call mappings. It drops the BFCL-only `optional`
annotation and retains `required`. OpenAI function definitions use
`strict: false` to preserve the published optional argument contract.
Anthropic and Gemini carry leading system messages separately from the
conversation. Gemini uses the stable GenerateContent v1 endpoint.
[BFCL type mappings](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/constants/type_mappings.py)
[Claude API versions](https://platform.claude.com/docs/en/api/versioning)
[Gemini API versions](https://ai.google.dev/gemini-api/docs/api-versions)

When binding, include the same `generation` settings and add
`request_body_sha256` to every response receipt. Compute it from the bytes
observed by the transport. A different body digest rejects replay. The
matrix records it alongside the raw response digest so a scoring run can be
traced to the archived exchange. The caller is responsible for collecting
authentic request and response observations.
[Native request verification evidence](results/2026/11-24/bfcl-native-requests/verification.json)

#### Bind and verify an archive

1. Send `{source, expected_fingerprint, profile, model}` to
   `bfcl-provider-plan`. Save the plan fingerprint and each row's
   `row_id` and `request_fingerprint` with the corresponding request.
   Include `generation` for the native request above. Version 1 of the
   plan omits that option and returns each row's blind `input` and alias map
   so a custom transport can translate the messages and tool definitions.
2. Send the same source, pin, profile and model to `bfcl-provider-bind` with
   `expected_plan_fingerprint`, `dataset`, `eval_set`, `threshold` and
   `responses`. Supply one response per selected row as
   `{row_id, request_fingerprint, response_sha256, response_json}`.
   For a native request include `generation` and each receipt's
   `request_body_sha256`.
   `response_json` is the original UTF-8 JSON body as a string, up to 256 KiB.
   Compute the digest over those bytes, including any trailing whitespace.
3. Save the binding fingerprint independently. Send
   `{request, record, expected_record_fingerprint}` to
   `bfcl-provider-verify` using the original bind request and binding record.
   Extract `matrix` from the record to run and verify the BFCL scores.

~~~sh
open-evals engine bfcl-provider-plan plan-input.json --out provider-plan.json
open-evals engine bfcl-provider-bind archived-responses.json --out binding.json
open-evals engine bfcl-provider-verify verify-binding.json
jq '.matrix' binding.json > matrix.json
open-evals engine run matrix.json --out run.json
open-evals engine verify run.json
~~~

The decoder accepts single-candidate, ordinary terminal responses and returns
the client function calls in their original order. It restores benchmark tool
names and stores the profile, reported model, response ID and digests with the
matrix row. The binding omits the raw body, assistant text and thinking
content. A valid tool-free response yields an empty array. Refusals,
truncation, hosted-tool output, conflicting identifiers and malformed calls
reject the binding before scoring. Verification replays caller-supplied
archives against their pins. Authentication of the original provider exchange
belongs to the capturing client.

The bearer-authenticated worker exposes the same operations at
`POST /v1/imports/bfcl/provider/plan`, `POST /v1/imports/bfcl/provider/bind`
and `POST /v1/imports/bfcl/provider/verify`.
[Provider receipt verification evidence](results/2026/11-24/bfcl-provider-receipts/verification.json)

### Run a resumable BFCL campaign

Use a native provider plan and retain its fingerprint. Build the campaign from
the original plan input, then add the plan fingerprint, scoring settings and
transport. The built-in transport reads `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`
or `GEMINI_API_KEY` from the local operator environment.

```sh
jq -s '.[0] + {
  expected_plan_fingerprint: .[1].fingerprint,
  dataset: "bfcl-v4",
  eval_set: "single-turn-tool-calls",
  threshold: 90,
  transport: "native"
}' plan-input.json provider-plan.json > campaign.json

open-evals engine bfcl-campaign-run campaign.json --execute \
  --journal campaign.sqlite --max-rows 8 --out progress.json
```

Launch live campaigns after approval. The CLI reserves the next row in a
private local SQLite journal before sending it and commits the decoded calls
after a response. Repeat with the same campaign and journal to advance the
remaining rows. The sibling `.lock` file serializes processes using that
journal. Keep both on the same local filesystem. `--max-rows` limits dispatches
in one invocation. Use a new output filename each time.

A successful batch returns `pending` or `completed`. An uncertain dispatch
returns `reconciliation_required` with its outstanding row ID and exit code 4.
To reconcile, submit `{campaign, receipt}` with the captured terminal receipt
for that row. The receipt uses the same five fields as native archive binding
including `request_body_sha256`. Reconciliation records the response without
sending it again. A subsequent run continues after the reconciled row.

```sh
open-evals engine bfcl-campaign-reconcile recovery.json \
  --journal campaign.sqlite --out recovered.json
```

The completed result contains the campaign `record`, the normalized
observations and the standard engine scoring run. Save `record.fingerprint`
independently. Verify with `{campaign, record, expected_record_fingerprint}`
using `open-evals engine bfcl-campaign-verify` or
`POST /v1/imports/bfcl/campaign/verify` on the authenticated worker. The verifier
recomputes the binding and score from the saved calls. The journal and record
contain the original response digest and omit raw bodies and assistant
reasoning. Use `bfcl-provider-verify` when an independent archive is available
and raw response decoding also needs verification.

To use a deployment-specific transport, set `transport` to a trusted local
Python module name and pass the same name with `--transport-module`. Its
`SEND(wire)` function returns the SHA-256 of the actual sent body followed by
the terminal response bytes. Execution and reconciliation are local CLI
operations. The API accepts completed campaign evidence for offline replay.
[Campaign recovery evidence](results/2026/11-24/bfcl-managed-campaigns/verification.json)

## Replay captured BFCL multi-turn trajectories

The native engine scores captured tool responses and state for
`multi_turn_base`, `multi_turn_long_context`, `multi_turn_miss_func` and
`multi_turn_miss_param`. Submit the original BFCL question and answer JSONL
as separate `{text, sha256}` objects to `bfcl-multiturn-prepare` with
`schema: "open-evals-bfcl-multi-turn-prepare-v1"`, `category` and 1–128
selected `case_ids`. The prepared artifact preserves the original questions,
simulator setup and reference calls. Pass `question_json` to a simulator with
integer-preserving JSON decoding. Keep the reference calls with the grading
runner.
[Published datasets](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/README.md)

Capture the reference and observed trajectories in independently initialized
worlds with the same simulator and capture configuration. Each capture uses
`schema: "open-evals-bfcl-multi-turn-captures-v1"`, a `role` of `reference`
or `observed`, the prepared `source_fingerprint`, the
`environment_fingerprint` and one `{row_id, trace}` entry per selected case.
Use `schema: "open-evals-bfcl-multi-turn-trace-v1"` for each trace and provide
its ordered `turns`. Each turn has two fields.

- `steps` is a list of execution steps. Each step contains one lowercase
  SHA-256 per tool response, computed over its exact UTF-8 execution-result
  string. Preserve duplicates and step boundaries. Use `[]` for a turn with
  zero tool executions. A terminated observed trajectory can carry fewer turns.
- `state` maps simulator class names to objects of public attribute names and
  SHA-256 digests. Apply the same deterministic projection to both worlds.
  For simulator values with custom equality, such as file trees, use a
  projection that follows that equality rule. Include the simulator build and
  projection version in the environment pin.

Send both capture documents as exact UTF-8 `{text, sha256}` objects under
`reference_capture` and `observed_capture`. Also provide `source`,
`expected_fingerprint`, `expected_environment_fingerprint`, `dataset`,
`eval_set` and `threshold` to `bfcl-multiturn-matrix`. Binding requires
matching plan and environment pins, complete row coverage, and reference
execution counts and class coverage that match the published case.

```sh
open-evals engine bfcl-multiturn-prepare prepare.json --out source.json
open-evals engine bfcl-multiturn-matrix captured.json --out matrix.json
open-evals engine run matrix.json --out run.json
open-evals engine verify run.json
```

The scorer checks turn coverage, public state after turns with reference
calls, and an unordered multiset of execution responses accumulated up to
each checked turn. The pinned BFCL runner skips per-turn checks when the
published reference has zero calls. Observed results from those turns still
enter the cumulative comparison. Replay operates on the supplied digests.
Simulator execution and capture provenance belong to the environment runner.
[Published checker](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/eval_checker/multi_turn_eval/multi_turn_checker.py)
[Published evaluator entry point](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/eval_checker/eval_runner.py)

The authenticated worker supports `POST /v1/imports/bfcl/multi-turn` and
`POST /v1/imports/bfcl/multi-turn/matrix`. Use the standard run and verification
routes with the resulting matrix.
[Multi-turn verification evidence](results/2026/11-24/bfcl-multi-turn-replay/verification.json)

To reproduce the corpus comparison, place the source files and four pairs of
question and answer JSONL listed in the evidence in a disposable BFCL source
directory. Run the verifier from the Open Evals checkout with Python 3.12 and
`mpmath` 1.3.0 available.

```sh
TZ=UTC PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=python/open_evals_engine/src \
  python3.12 -B docs/results/2026/11-24/bfcl-multi-turn-replay/verify-corpus.py /path/to/bfcl_eval
```

### Capture multi-turn evidence from a gym

A registered fixture can wrap a simulator with `BfclGymEnvironment`.
Load the prepared case from the fixture registry using the task's `row_id`,
`bfcl_source_fingerprint` and `bfcl_question_sha256`. Verify those pins
before initializing the simulator. Pass the turn messages, a seeded reset
callback, a turn-specific mapping of allowed `BfclTool`s and a callback that
returns public state digests. Each tool declares its public schema and
returns the exact response string produced by the simulator. The fixture
owns tool visibility and any reveal prompt for a missing-function turn.
An execution tool can carry a `None` declaration when the simulator accepts
an explicitly registered call before displaying it to the policy.
[Published function-reveal behavior](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/model_handler/base_handler.py)

Make a reference request with `bfcl-multiturn-gym-plan`. Supply `source`,
`expected_fingerprint`, `row_id`, `fixture: {id, fingerprint}`, `seed`
and `max_steps`. The command builds a version 1 gym plan and the action
sequence from the published reference calls. Set `max_evidence_value_bytes`
when the registered fixture allows larger tool results or state captures. Function
names and literal arguments become data. Each `{calls: [{name, args, kwargs}]}` action yields
tool responses to the policy. Send `{end_turn: true}` after the last tool
step or when the policy makes no calls. The environment keeps the state
digests in its assertion record and exposes the messages, offered tools and
tool results to the policy.

```sh
open-evals engine bfcl-multiturn-gym-plan reference-input.json --out reference-actions.json
open-evals engine gym-run reference-actions.json \
  --gym-registry my_bfcl_fixtures --out reference-episode.json
open-evals engine gym-run-agent observed-plan.json \
  --gym-registry my_bfcl_fixtures --gym-agent-registry my_agents --out observed-episode.json
```

Build the observed plan from the reference action request's `plan`. Preserve
`row_id`, `fixture`, `task`, `seed`, `max_steps` and any
`max_evidence_value_bytes`, assign a fresh
`episode_id`, set `schema` to `open-evals-gym-plan-v2` and add the registered
`agent` pin. Use `gym-run` with a version 1 plan for a recorded action
sequence. Gym action and observation limits apply to this workflow.
[Gym plan and agent contract](gym-episodes.md)

Send `{source, expected_fingerprint, fixture, dataset, eval_set, threshold, cases}`
to `bfcl-multiturn-gym-matrix`. Each case supplies its `row_id` and
`reference` and `observed` envelopes with `{text, expected_fingerprint}`.
Put the original episode file in `text` and use the retained episode pin.
Load it as a string, for example with `jq --rawfile`, to preserve the
episode's numeric types. The engine verifies the published action sequence,
replays both episodes against the registered fixture, and binds their
fingerprints into the scoring matrix. Replay uses the recorded actions and
does not invoke the registered agent a second time.

```sh
open-evals engine bfcl-multiturn-gym-matrix episodes.json \
  --gym-registry my_bfcl_fixtures --out matrix.json
open-evals engine run matrix.json --out run.json
open-evals engine verify run.json
```

The authenticated worker exposes `POST /v1/imports/bfcl/multi-turn/gym/plan`.
With a gym fixture registry, it also exposes
`POST /v1/imports/bfcl/multi-turn/gym/matrix`. Keep the original gym
episodes to repeat simulator replay. The matrix suffices to reproduce the
score from the bound observations.
[Gym integration verification](results/2026/11-24/bfcl-gym-replay/verification.json)

Run the integration verifier against the same disposable source directory
used by the scorer verification above. It uses the prepared `bfcl_eval/`
module tree and the pinned `data/` JSONL. It opens fresh simulator worlds for
both episodes and the subsequent replay.

```sh
TZ=UTC PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=python/open_evals_engine/src \
  python3.12 -B docs/results/2026/11-24/bfcl-gym-replay/verify-corpus.py /path/to/bfcl_eval
```

## Score captured BFCL web search and memory responses

Use `bfcl-agentic-prepare` with `schema: "open-evals-bfcl-agentic-prepare-v1"`,
`category` of `web_search` or `memory`, and 1–128 `case_ids`.
Supply the published question and possible-answer JSONL as `questions` and
`answers`, each with the exact UTF-8 `text` and an independently computed
`sha256`. For `memory`, put each selected case's scenario prerequisite JSONL
in `memory_prerequisites`, keyed by scenario using the same envelope. For
`web_search`, send `memory_prerequisites: {}`.
[Published BFCL files](https://github.com/ShishirPatil/gorilla/tree/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data)

Keep the prepared source and its fingerprint with the evaluator. Send
`{source, expected_fingerprint}` to `bfcl-agentic-inputs` for a target-facing
projection with the selected questions and ordered memory preparation sessions.
Use those sessions to initialize each memory scenario before capturing the
target's answer. The projection omits the scoring references and citations.

Record the ordered steps of the target's query response as a trace. A tool
step is only `{"kind":"tool"}`. A chat step has `kind: "message"` and
`content` as a string or an array of strings.

```json
{"schema":"open-evals-bfcl-agentic-trace-v1","turns":[[{"kind":"tool"},{"kind":"message","content":"The North Hall."}]]}
```

Store the traces in a JSON archive with
`schema: "open-evals-bfcl-agentic-observations-v1"`, `source_fingerprint`,
`target_fingerprint` and one `{row_id, trace}` in `rows` for each selected
case. Retain the target fingerprint independently. Send the archive as
`observations: {text, sha256}` along with `source`, `expected_fingerprint`,
`expected_target_fingerprint`, `dataset`, `eval_set` and `threshold` to
`bfcl-agentic-matrix`.

```sh
open-evals engine bfcl-agentic-prepare prepare.json --out source.json
open-evals engine bfcl-agentic-inputs source-and-pin.json --out inputs.json
open-evals engine bfcl-agentic-matrix observed.json --out matrix.json
open-evals engine run matrix.json --out run.json
open-evals engine verify run.json
```

The scorer requires one response turn and grades its last chat message,
even if tool calls follow it. For an array, it grades the first string.
Matching ignores case, removes the published punctuation set, maps
apostrophes to double quotes and preserves whitespace. An accepted answer
must match at word boundaries. Missing or empty final chat messages and
response turn counts other than one fail the case. Tool execution and
classification of captured steps belong to the caller.
[Published scoring rule](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/eval_checker/agentic_eval/agentic_checker.py)
[Published response selection](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/eval_checker/eval_runner.py)

The authenticated worker exposes `POST /v1/imports/bfcl/agentic` and the
`/inputs` and `/matrix` suffixes, followed by the standard run and verification
routes. The pinned revision has 100 web search cases, 155 memory cases and
37 memory preparation sessions across five scenarios. The corpus verifier
compares controlled traces against the published evaluator with a stub tool
decoder. Place the pinned files listed in the evidence under a disposable
`bfcl_eval/` directory to reproduce the comparison.
[Agentic scoring verification](results/2026/11-24/bfcl-agentic-scoring/verification.json)

```sh
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=python/open_evals_engine/src \
  python3.12 -B docs/results/2026/11-24/bfcl-agentic-scoring/verify-corpus.py /path/to/bfcl_eval
```

### Run agentic BFCL in a registered gym

Prepare one managed episode per case with `bfcl-agentic-gym-plan`. Send
`source`, `expected_fingerprint`, `row_id`, a unique `episode_id`,
`fixture: {id, fingerprint}`, `agent: {id, fingerprint, provider, model}`,
`seed` and `max_steps`. The plan also accepts the gym's optional
`stop_policy` and `max_evidence_value_bytes`. Its task pins the public query
and its memory scenario preparation, if any.
[Managed episode and budget contracts](gym-episodes.md#run-a-registered-agent)

Register `BfclAgenticGymEnvironment(inputs, task, open_tools)` as a fixture.
Load `inputs` from the `bfcl-agentic-inputs` projection by the task's
`bfcl_source_fingerprint`. The fixture checks the selected row and the
preparation against the plan before opening tools. Implement
`open_tools(seed, material)` to return a fresh mapping of named `BfclTool`
bindings. The material includes `query` and `memory_preparation`. For
memory, initialize the fixture from the ordered sessions or their pinned
deterministic snapshot. Tools should return reproducible responses so that
replay can check them in a fresh world. A fixture can serve recorded search
results or a memory snapshot without issuing requests to an external service.
[Published memory handling](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/model_handler/base_handler.py)

The registered agent sees the query and tool declarations. It can send a
batch of `{calls: [{name, args, kwargs}]}` and receives the result strings
in call order. Its `{message: content}` action records a chat message and
continues. `{final_message: content}` records the message and ends the
episode. `{end_turn: true}` ends the episode without adding a message.

```sh
open-evals engine bfcl-agentic-gym-plan plan-request.json --out episode-plan.json
open-evals engine gym-run-agent episode-plan.json \
  --gym-registry my_bfcl_fixtures --gym-agent-registry my_policies --out episode.json
open-evals engine bfcl-agentic-gym-matrix observed-episodes.json \
  --gym-registry my_bfcl_fixtures --out matrix.json
open-evals engine run matrix.json --out run.json
open-evals engine verify run.json
```

The matrix request takes `source`, `expected_fingerprint`, `fixture`, `agent`,
`dataset`, `eval_set`, `threshold` and `cases`. Each case provides `row_id`
and `observed: {text, expected_fingerprint}`. Preserve the original episode
JSON in `text` and use the fingerprint saved from the original run.

Binding replays accepted actions against the registered fixture. The replay
uses the recorded agent receipts, so it needs no agent registry. The
resulting matrix records each episode's fingerprint, end reason and gym
decision. A rejected action fails the BFCL row. A step or token limit
leaves the scorer the chat messages recorded up to that point. Resolve
infrastructure errors before scoring.

The authenticated worker exposes `POST /v1/imports/bfcl/agentic/gym/plan`
and exposes `POST /v1/imports/bfcl/agentic/gym/matrix` when configured with
the fixture registry. Use `POST /v1/gym/agent-episodes` on a worker with both
registries to execute the planned episode.
[Registered gym verification](results/2026/11-24/bfcl-agentic-gym/verification.json)

### Compare two agents on the same BFCL gym cases

Bind and score the baseline and candidate episodes separately. Use the same
prepared source, fixture, seed, step and token limits, and grading settings
for each case. The matrix pins the episode instrument and opening
observation in the row's `metadata`, including the questions and offered
tools. It seals each agent, capture and episode fingerprint under
`observation_provenance`. These receipts can differ between arms.

Use each registered agent's fingerprint for its behavior checksum. Pass
completed run artifacts as `engine` sources to replay scoring, or pass the
original gym matrix requests as `bfcl-agentic-gym` sources to replay the
environment and scoring. Both source types use the `engine` comparison
kind in a release evidence plan.
[Release comparison workflow](release-comparison.md#compare-the-original-artifacts-in-one-operation)
[BFCL release verification](results/2026/11-24/bfcl-agentic-gym-release/verification.json)
