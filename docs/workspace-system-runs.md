# Workspace system runs

The workspace API executes a registered LLM or agent system against one
saved dataset row. It records the immutable case before dispatch and returns
the verified worker artifact. The artifact is available by run ID under the
same workspace session. The execution tables and workflow result store
already used by Open Evals hold the reservation and result.

Register a [version 5 graph](scenario-campaigns.md#judge-graph-evidence-with-a-council)
to include a council or a [version 6 graph](scenario-campaigns.md#use-openai-decisions-on-graph-evidence)
to use OpenAI Decisions. A [version 7 graph](scenario-campaigns.md#adjudicate-after-a-valid-council-abstention)
pins the minimum number of scored council votes. The binding grant and run
API save the member and adjudicator receipts alongside the graph result.

## Configure access

Start the [system worker](system-worker.md) and set
`OPEN_EVALS_SYSTEM_ORIGIN` and `OPEN_EVALS_SYSTEM_TOKEN` on the application
server. The origin must use HTTPS or loopback HTTP. Set
`OPEN_EVALS_SYSTEM_GRANTS` to a JSON array of exact workspace grants. Use
the worker's binding fingerprint for each authorized graph version.

```json
[
  {
    "workspaceId": "workspace-example",
    "systemId": "support-system",
    "bindingFingerprint": "<64-character binding fingerprint>"
  }
]
```

The workspace session must have write access to start a run and read
access to retrieve it. Pick a dataset version and its canonical row ID.
The dataset must be custom, golden or a benchmark, with uniformly synthetic
or golden rows. The system worker receives the selected row's input value,
case ID and binding. Reference answers and metadata stay in the workspace.

### Pin the worker package for workspace runs

Set `OPEN_EVALS_SYSTEM_WORKER_SOURCE_SHA256` on the application to the
approved `SHA256SUMS` digest passed to the worker's
`--worker-source-sha256` option. Each graph dispatch includes that digest
in its request. The receiving worker checks the digest before invoking
drivers. The application replays each resulting artifact and checks its
recorded manifest before saving it. The same check applies to each
successful result in a streamed suite batch.
[Portable worker setup](self-hosted-workers.md#verify-the-portable-system-worker-source)

The digest is part of the single-run idempotency fingerprint and the
saved suite approval. Rotating the setting requires a new run ID for a
new execution. A pending suite may advance while the configured digest
matches its approval. Its progress response includes the approved
`workerSourceSha256`; previously collected evidence stays available
under its original run ID. The CLI keeps the digest when reading
checkpoints and reports the artifact's recorded runtime on export.
[Workspace verification](results/2026/11-27/workspace-worker-source-admission/README.md)

## Start and read a run

Send JSON to `POST /api/v1/system-runs`.

```json
{
  "schemaVersion": "workspace-system-run-request-v1",
  "runId": "00000000-0000-4000-8000-000000000001",
  "datasetVersionId": "support-golden-v1",
  "rowId": "support-golden-01",
  "systemId": "support-system",
  "bindingFingerprint": "<64-character binding fingerprint>"
}
```

HTTP 201 returns the exact artifact on completion, including a completed
failing decision. An identical retry returns 202 while the run is in
progress, or 200 and `X-Open-Evals-Replayed: true` after completion. A
different request with the same run ID returns 409. The application
registers one dispatch per ID before opening the worker connection.

`GET /api/v1/system-runs/<runId>` returns the saved artifact or a state
of `running` or `outcome_unknown`. The latter means a claim did not yield
a verified response before a transport failure or its 150-second reservation
window. Retrying that ID returns 409 without redispatching. An original
request that is still settling can supply its verified result. The caller
can save a completed artifact and verify it offline with
`open-evals system verify <artifact.json>`.

### Use the portable CLI

Put the request above in `run.json` and use a workspace session file. A
`workspace-run` uses the saved dataset row and registered binding. The
CLI replays the completed artifact, checks the binding and case ID, and
writes the exact response bytes to a private file.

```sh
export OPEN_EVALS_URL="$workspace_url" OPEN_EVALS_SESSION_FILE="$workspace_session"
open-evals system workspace-run --file run.json --out system.json
open-evals system workspace-status --run-id "$run_id"
open-evals system workspace-export --run-id "$run_id" \
  --artifact-fingerprint "$artifact_pin" --out recovered.json
open-evals system verify recovered.json
```

Pass `--source-file inputs.json` to `workspace-run` to compare the
artifact's input with the selected row in a previously retained
[`dataset reference-inputs` export](production-snapshots.md#save-the-verified-revision-in-a-workspace).
Use its `datasetVersionId` and row ID in `run.json`. The check compares
the saved case input locally. The workspace POST contains the run request
identifiers.

A completed failing run writes its artifact and exits 3. When the run
is active, the CLI reports `running`. If the workspace reports
`outcome_unknown` on submission, the CLI exits 1 with that state and
the HTTP status. Use `workspace-status` to inspect the existing run. A
retry with the same request follows the same claim, and an exact artifact
retry can reuse the same destination path. Use the retained fingerprint
to export a completed run for local replay.
[Local verification](results/2026/11-25/workspace-system-cli/README.md)

### Run and compare from the SDKs

Use the same saved-row request and [pinned release selection](#compare-completed-runs)
from a server-side TypeScript or Python application. Supply the raw cookie
header for a workspace session with write access to start a run and read
access to retrieve or compare it. The SDKs accept HTTPS and direct loopback
HTTP and reject redirects when sending the session.

```ts
import { OpenEvalsClient } from "@open-evals/sdk";

const client = new OpenEvalsClient({ endpoint });
const options = { sessionCookie };
const submitted = await client.startSystemRun(draft, options);
const saved = await client.getSystemRun(draft.runId, options);
const comparison = await client.compareSystemRuns(pinnedSelection, options);
```

```python
from open_evals_sdk import OpenEvalsPythonClient

client = OpenEvalsPythonClient(endpoint)
submitted = client.start_system_run(draft, session_cookie=session_cookie)
saved = client.get_system_run(draft["runId"], session_cookie=session_cookie)
comparison = client.compare_system_runs(pinned_selection, session_cookie=session_cookie)
```

Inspect the submit status and the read body before comparing. A submit can
return 202 while the run is in progress. The read body carries `state`
while execution is unsettled and the original artifact after completion.
A comparison requires both saved artifacts. An HTTP 200 comparison can
carry a failing release decision, so check the report's `decision` before
using it as a release gate.

TypeScript returns the original `Response` and supports an optional abort
signal. Python returns `WorkspaceResponse` with `status`, original
`body` bytes, and `replayed` when the server supplies that header. Python
propagates HTTP failures as `HTTPError`. Retain the original artifact bytes
and keep the approved plan fingerprint separately for offline verification.
[Local SDK verification](results/2026/11-25/workspace-system-sdks.md)

### Evaluate captured tools from a graph node

For system runs saved in the same workspace as the dataset, use the
[source-bound trace request](workspace-engine-runs.md#score-a-span-from-saved-system-runs)
to submit run IDs and fingerprints directly.

Use a saved system artifact and its independently retained fingerprint to
prepare the `outputs` for a [workspace trace span run](workspace-engine-runs.md#score-a-captured-trace-span).
Pass one artifact per dataset row. All artifacts must have the same
binding and a complete tool receipt for the selected node.

```sh
jq -n --slurpfile artifact system.json --arg pin "$artifact_pin" --arg node "$node_id" \
  '{schema:"open-evals-system-span-inputs-request-v1",nodeId:$node,sources:[{artifact:$artifact[0],expectedFingerprint:$pin}]}' \
  > span-sources.json
open-evals system span-inputs span-sources.json --out span-inputs.json
jq --slurpfile capture span-inputs.json '.outputs = $capture[0].outputs' span-draft.json > span-run.json
open-evals eval run --file span-run.json
```

The draft supplies the v4 dataset, evaluator version and run pins. Use
`{"kind":"trace_span","selector":{"start_event_id":"node"}}` for the whole
selected node. The case ID maps to the saved row ID. Each trace begins with
a node marker and preserves the order of that node's calls. A complete
receipt with zero calls still has a marker. The projection assigns no
timeline across parallel nodes.

The tool-only rows carry `output: null` and omit graph prompts and node
outputs. For argument checks, each approved path appears as its JSON
array string and each recorded scalar has a `value` wrapper. For example,
`{"[\"flags\",1]":{"value":null}}` matches an explicitly recorded null.
Unrecorded arguments have no entry. The archived system fingerprint is
the trace ID.

The authenticated system worker with a registry exposes
`POST /v1/system-runs/span-inputs` with the same request. It resolves the
binding in that registry. The CLI replays the archived artifacts locally.
Keep the source artifacts and pins to reproduce the projection.
[CLI and worker evidence](results/2026/11-25/system-span-inputs/README.md)

### Import archived graph evidence

Save the original graph artifact and retain its fingerprint from
`system workspace-export`. Transfer the dataset and find its destination
`datasetVersionId` and `rowId` in the import receipt. Prepare
`destination.json` with the destination `workspaceId`, `datasetVersionId`
and `rowId`. The selected saved row must have the same input as the
artifact. Use a new archive UUID and a destination editor session.
[Dataset transfer](datasets-and-benchmarks.md#transfer-a-saved-dataset-version)

```sh
open-evals system workspace-archive-import --endpoint "$destination_url" \
  --session-file destination-editor.session --archive-id "$archive_id" \
  --file destination.json --source-file system.json \
  --artifact-fingerprint "$artifact_pin" --out archive-receipt.json
open-evals system workspace-archive-export --endpoint "$destination_url" \
  --session-file destination-reader.session --archive-id "$archive_id" \
  --artifact-fingerprint "$artifact_pin" --out recovered-system.json
```

The HTTP endpoint is `/api/v1/system-archives/<archiveId>`. For POST,
send the three destination fields plus
`schemaVersion: "workspace-system-archive-import-v1"`,
`expectedArtifactFingerprint`, and `artifactJson` as the original UTF-8
JSON text. The application replays the graph, checks the destination row,
and saves the exact bytes under a workspace-scoped archive identity.
POST returns 201 on creation and 200 on an exact retry. Reusing an archive
ID with different bytes or attachment details returns 409. GET requires
workspace read access and returns the artifact with its byte digest and
archive fingerprint in response headers.

An archive can be scored as [source-bound trace evidence](workspace-engine-runs.md#score-a-span-from-imported-system-archives).
Import uses the recorded graph and does not invoke the original drivers.
The native system-run endpoint retains its execution history separately.
[Cross-installation verification](results/2026/11-27/workspace-system-archive-spans/README.md)

### Prepare a paired study from saved rows

Submit `workspace-system-study-draft-v1` to `POST /api/v1/system-studies/preflight`
with an editor session and a workspace grant for each binding. Set `datasetVersionId`
and `rowIds` to the canonical saved identifiers, in the desired pair order.
Supply a [native study plan](system-worker.md#execute-two-bindings-on-the-same-cases)
with its `cases` field omitted. For calibrated studies, include the original
qualification map in top-level `calibration`. Set `maxSteps` to bound the first slice.

The workspace resolves the selected inputs, uses the row IDs as case IDs and
seals the native request. Reference answers and metadata stay in the workspace.
The worker preflight checks both bindings, their instrument, the invocation budget,
required qualifications, and the configured worker source pin. The response has
the saved `datasetVersionId` and `datasetFingerprint`, the native `request`, and
the worker's `admission` receipt. Preflight reads the saved data and validates the
study without invoking target or judge adapters.

```sh
open-evals system workspace-study-preflight --file draft.json --out approved.json
open-evals system study-run approved.json --registry registry.json \
  --worker-source-sha256 "$worker_manifest_pin" --out study-record.json
```

The first command writes the native request with mode 0600 and prints the receipt
summary. Keep the request within the dataset's evidence access boundary. For an
attested worker, use `admission.runtimeIdentity.sourceManifestSha256` as
`worker_manifest_pin`. Execution rechecks admission and can also run through the
authenticated worker API. See the native study contract for checkpointed runs and
release reports. [Run and resume](system-worker.md#resume-a-paired-study-from-a-checkpoint)
[PostgreSQL and portable worker rehearsal](results/2026/11-28/workspace-study-preflight/README.md)

### Run a paired study with workspace checkpoints

After preflight, choose a study UUID and submit each step to
`POST /api/v1/system-studies/<studyId>/steps/<index>`. Start the index at zero.
The body uses `schemaVersion: "workspace-system-study-step-v1"` and these fields.

- `draft` is the same workspace draft. Omit `maxSteps` or set it to `1`.
- `expectedDatasetFingerprint` and `expectedStudyFingerprint` are from preflight.
- `workerSourceSha256` is the admitted source manifest digest, or `null` for an
  unattested worker. A configured source pin must match.
- `checkpointFingerprint` is `null` for index zero and the fingerprint returned
  by the previous step for every later index.

Each step reserves one pair or one repeatability requirement before dispatch.
The workspace retrieves the checkpoint from PostgreSQL and verifies that the
worker preserves the recorded prefix. The first successful request returns
201 with the native checkpoint or completed archive. An exact retry returns
202 during execution and 200 with the exact saved bytes after completion.
The initiating user can use `GET` on the same path to recover a result after
reconnecting or restarting the application. A lost worker response leaves an
`outcome_unknown` step. Retrying it never dispatches the graph again.

To recover a lost worker result, run the system worker with a persistent
`--study-journal` directory and set `OPEN_EVALS_SYSTEM_STUDY_JOURNAL_ENABLED=true`
in the workspace before starting the study. The workspace derives a private
worker idempotency key from the original PostgreSQL reservation. Retry the
same step body as its original editor. The workspace asks the worker for
the stored response, verifies the plan, source pin and checkpoint prefix,
then saves its original bytes and a `system_study_step.recovered` event.
Concurrent retries receive the same result. The original unknown settlement
stays in the history. [System worker journal](system-worker.md#recover-a-paired-study-after-a-lost-http-response)

Successful recovery returns HTTP 200 with `X-Open-Evals-Replayed: true`.
When the worker lacks verified evidence, the step stays `outcome_unknown`
and the retry returns HTTP 409. Use the same `--file` with the CLI to request
recovery. `GET` reads PostgreSQL and can retrieve the recovered checkpoint
after it is saved.

```sh
open-evals system workspace-study-step --study-id "$study_id" --index 0 \
  --approved-file approved.json --file step-0.json --out checkpoint-0.json
```

The CLI checks the native plan and replays the result before writing a private
file. Omit `--file` to retrieve a saved result. Continue with the next index
and checkpoint fingerprint until the worker returns the completed archive.
[Workspace checkpoint rehearsal](results/2026/11-28/workspace-system-study-steps/README.md)

### Finalize a saved study for release

The editor who ran the study can submit `POST /api/v1/system-studies/<studyId>/finalize`
after the last step completes. Use the original `draft`, `expectedDatasetFingerprint`,
`expectedStudyFingerprint` and `workerSourceSha256` from the step request.
Set `schemaVersion` to `workspace-system-study-finalize-v1` and replace
`checkpointFingerprint` with `expectedTerminalFingerprint` from the last step.

The application reads the terminal archive, verifies the original context and
replays the release report. Calibrated studies use the configured engine's
offline qualification verifier. Finalization makes zero target or judge calls.
The workspace stores the report and its sources under the same study UUID.
Creation returns HTTP 201. An exact retry returns 200 with the same receipt.
Both passing and failing verdicts are saved as release evidence.

```sh
open-evals system workspace-study-finalize --study-id "$study_id" \
  --file finalize.json --out receipt.json
```

The CLI reads the saved record back and verifies it before writing the receipt.
It exits 3 for a saved failing verdict. Use `studyId`, `planFingerprint`, and
`recordFingerprint` from the receipt to select the saved comparison in the
[release evidence check](release-comparison.md#check-release-evidence-from-a-workspace-session).
[Workspace finalization rehearsal](results/2026/11-28/workspace-system-study-finalize/README.md)

### Review saved studies in Evals

Open **Evals → System studies** to see finalized and imported paired studies
in the current workspace. The list shows the saved verdict and dataset version.
Open a study to see both arms' case verdicts, pass-to-fail and unscored counts,
release blockers, calibration decisions, repeatability and evidence fingerprints.

Review replays the saved graph receipts locally. It shows identifiers and verdicts
while keeping prompts, case inputs, outputs and qualification rows in the artifact.
Workspace viewers can review saved evidence. Use the CLI or API to retrieve its
full source packet.
[Browser and PostgreSQL verification](results/2026/11-28/workspace-system-study-review/README.md)

### Import a completed paired graph study

Use `system study-release` to close the completed study. Assemble the
[release evidence packet](release-comparison.md#require-a-paired-system-study-in-the-same-release)
with the report as `record`, the full study archive under `sources.study`,
and `expected_plan_fingerprint` and `expected_record_fingerprint` from the
approved study and its release report. Include the original `calibration`
map if the study requires it. The record fingerprint pins the release report.

Transfer the dataset or identify the destination version that contains
the approved examples. Create `destination.json` with `workspaceId`,
`datasetVersionId`, and `rows`. Each row maps one original study `caseId`
to one saved `rowId`, in the sealed case order. Use the destination IDs
from the dataset transfer receipt. The import checks that each mapped row
has the original case input and belongs to a uniformly synthetic or golden
dataset version.

```sh
open-evals system workspace-study-import --study-id "$study_id" \
  --file destination.json --source-file study-evidence.json \
  --record-fingerprint "$release_report_pin" --out study-receipt.json
open-evals system workspace-study-export --study-id "$study_id" \
  --record-fingerprint "$release_report_pin" --out recovered-study.json
```

Both commands use the workspace session. The import requires an editor.
The export requires read access and verifies the downloaded packet before
writing it. The API accepts `POST /api/v1/system-studies/<studyId>` with
the destination fields, `schemaVersion: "workspace-system-study-import-v1"`,
and `evidenceJson` as the original UTF-8 JSON text. It replays the report and
saves the exact evidence bytes with the pinned row mapping. Creation returns
HTTP 201. An exact retry returns 200. Reusing the ID for different bytes or
destination evidence returns 409. `GET` returns the original JSON and its
SHA-256 in the response headers.

The workspace can use the saved study in the
[release evidence check](release-comparison.md#check-release-evidence-from-a-workspace-session).
Import, export and release replay use the archived graph and repeatability
receipts. Studies with calibration also replay the original qualification.
[Two-installation verification](results/2026/11-28/workspace-system-study-release/README.md) ·
[Calibrated council rehearsal](results/2026/11-28/workspace-calibrated-system-study/README.md)

### Pin a saved input before dispatch

On a new run, pass `--pin-source-file inputs.json` to take the input pin
from a row exported by `dataset reference-inputs`, `dataset fixture-inputs`
or `dataset revision-inputs`. The CLI checks the export's source fingerprint,
dataset version and row ID, then submits a version 2 request with the input
fingerprint. The API checks the pin against the saved row
inside its claim transaction. A mismatch returns
`409 system_dataset_input_pin_mismatch` before it reserves a run or
sends evidence to the worker. The CLI rechecks the pin on the resulting
artifact before writing it.

~~~sh
open-evals system workspace-run --file run.json --pin-source-file inputs.json --out system.json
~~~

API clients can set `schemaVersion` to
`workspace-system-run-request-v2` and add `expectedInputFingerprint`
to the request above. Compute it as `stableHash(approvedInput, 64)`
from `@open-evals/core`. The SHA-256 covers canonical JSON, with sorted
object keys and preserved array order. Retry with the same version and
pin. Use a new run ID for a different input or request version.

Use `workspace-system-run-request-v3` when the evidence already has a
case ID. Include `caseId` and `expectedInputFingerprint`, and use the
saved dataset row's ID in `rowId`. The request retains `rowId` in dataset
provenance and uses `caseId` in the replayable graph artifact. For a
gym judgment, use the projected `case.caseId` here and save
`case.input` in the dataset row's input. The workspace CLI accepts the
same v3 request and verifies both the case ID and the input fingerprint
before writing the artifact.

For a captured retrieval answer, save the reviewed question, answer,
passages and citations together in the row's `input` object. If the
judge plan uses reference-based checks, include the approved
`referenceFacts` in that object. The dataset's separate expected output,
context and metadata fields stay in workspace storage. Choose a version
9 judge-only binding for the saved input and grant it to the workspace.
[Captured-answer plan and input format](system-worker.md#judge-a-captured-answer) ·
[Dataset version authoring](custom-datasets.md) ·
[Workspace replay and pin verification](results/2026/11-25/workspace-captured-case/README.md)

## Execute a suite in the workspace

Reserve a suite with `POST /api/v1/system-suites` and a workspace editor
session. Choose an execution UUID, the registered bindings, and saved
dataset rows. The application verifies workspace grants and dataset
visibility, asks the worker to determine the maximum invocation count,
and saves the sealed plan for the initiating user.

```json
{
  "schemaVersion": "workspace-system-suite-draft-v1",
  "executionId": "00000000-0000-4000-8000-000000000101",
  "maximumInvocations": 12,
  "agents": [{
    "systemId": "support-system",
    "bindingFingerprint": "<sha256>",
    "riskProfile": "critical_risk",
    "evalSetThreshold": 90,
    "datasetPassRateThreshold": 100,
    "datasets": [{
      "id": "account-recovery",
      "datasetVersionId": "support-golden-v1",
      "threshold": 95,
      "rowIds": ["support-golden-01"]
    }]
  }],
  "policy": {
    "overallThreshold": 100,
    "ciThreshold": 90,
    "criticalityThresholds": {"critical": 100}
  }
}
```

Review and retain the returned `approvalFingerprint`. Post it as
`expectedApprovalFingerprint`, together with the most recent
`checkpointFingerprint` as `expectedCheckpointFingerprint`, to
`POST /api/v1/system-suites/<executionId>`. A version 1 step dispatches one
case. It checks the saved dataset snapshot immediately before the case
reservation. Concurrent requests share the same reservation, and an earlier
checkpoint returns the current status and fingerprint.

Read the saved plan and progress with `GET /api/v1/system-suites/<executionId>`.
`running` indicates an active case claim. `outcome_unknown` preserves a
case with an unconfirmed result and prevents redispatch. `stopped` records
the condition that ended dispatch. `ready` means all cases have verified
results. The application rebuilds progress from those persistent case
records and keeps raw inputs and judgments out of the progress response.
Each observed case includes its run ID and artifact fingerprint. Retrieve
the original JSON through `GET /api/v1/system-runs/<runId>` for offline replay.

With a `ready` suite, send
`POST /api/v1/system-suites/<executionId>/report` to reaggregate the
persisted results and retrieve the report. The report request uses the
workspace reader session and the suite owner's identity. Report assembly
accepts up to 12 MiB of archived case JSON. Above that size the report
returns HTTP 413, and the progress endpoint and individual case downloads
remain available.
[Local verification](results/2026/11-22/workspace-system-suites/verification.json)

### Operate a saved suite from the CLI

Set `OPEN_EVALS_URL` to the workspace application and pass
`--session-file PATH` or set `OPEN_EVALS_SESSION_FILE`. The session
file contains a Cookie header value and must be private. The app
accepts the same owner and workspace permissions as the HTTP routes.

```sh
open-evals suite approve --file draft.json --out approval.json
open-evals suite step --file approval.json --out first-checkpoint.json
open-evals suite status --run-id "$suite_id"
open-evals suite step --file first-checkpoint.json --out next-checkpoint.json
open-evals suite report --file next-checkpoint.json --out report.json
```

Use the approval's `executionId` as `suite_id` and the returned checkpoint
file for the next step. Each step requests one batch. `status --out PATH`
saves the current checkpoint when you
need to resume after an interruption. Use `suite cancel --file
CHECKPOINT --out PATH` to request cancellation. The report requires
`ready` status and, for a mixed suite, `--source-file PATH` with the
original Harbor sources indexed by their approved fingerprints.

Use `suite compare-plan --file selection.json --out comparison-plan.json`
to pin the [baseline and candidate](#compare-two-completed-workspace-suites).
Put the returned `comparisonFingerprint` in the comparison request as
`expectedComparisonFingerprint`, then run `suite compare --file
comparison-request.json --out comparison.json`. To export a case for
independent replay, use `suite case --run-id ID --artifact-fingerprint
SHA256 --out case.json` with both values from the saved checkpoint.
The CLI preserves the original JSON bytes in private files. Use a
new path for changed content. A blocked report or comparison still
writes its evidence and exits with status 3.
[CLI verification](results/2026/11-25/workspace-suite-cli/verification.json)

### Review a saved suite in Evals

Open **Suite reviews** under **Evals** and choose the original comparison
request and report JSON files. Enter the retained report fingerprint from
`open-evals suite compare`. The page verifies the comparison and opens the
first case that needs attention. Inspect either arm of any paired case.

A session with evaluation write access can record an accept, reject or
investigate decision with rationale. A retry sends the same review ID and
decision. Use **Reopen a saved review** to read the original verdict and
review by ID. Keep the original request and report for case inspection.

### Retain a human review of the comparison

To inspect one paired case, send `comparison`, `comparisonRecord`,
`expectedComparisonRecordFingerprint` and `case`. Use the original compare
request and report, the independently retained record fingerprint, and a
case selector containing `kind`, `systemId`, `datasetId` and `caseId`.

```sh
open-evals suite compare-case --file case-request.json --out paired-case.json
```

`POST /api/v1/system-suites/comparisons/case` uses the workspace read
session and the same suite ownership check as comparison. The app reloads
both graph artifacts from the approved checkpoints. For Harbor, supply
the original comparison's pinned source archives. The worker replays the
comparison, and the app checks that the returned graph evidence matches
the saved artifacts and that the Harbor verdict matches the report. The
CLI verifies the evidence fingerprint and saves the file with mode `0600`.
[Case evidence fields](system-worker.md#open-the-evidence-for-one-paired-case)

After obtaining a comparison, submit a review with the same workspace
editor session. Supply a new UUID as `reviewId`, the original compare
request as `comparison`, the compared report as `comparisonRecord`, and
its retained fingerprint as `expectedComparisonRecordFingerprint`.
Include a `disposition` of `accept`, `reject` or `investigate` and a
nonempty `rationale`. The app takes the reviewer identity from the
session and the worker verifies both comparison arms against their
original sources.

```sh
open-evals suite review --file review-request.json --out review.json
open-evals suite review-get --run-id "$review_id" --out reopened-review.json
```

The API uses `POST /api/v1/system-suites/comparisons/reviews` and
`GET /api/v1/system-suites/comparisons/reviews/<reviewId>`. The review
and audit entry commit together. Repeating the same request returns the
original record. Changed input for that review ID returns HTTP 409.
The author's workspace session can reopen the saved comparison, machine
decision and review directly from storage. Release decisions still use
the original comparison outcome.
[Historical reviewer workflow](https://app.notion.com/p/219a1ee8bd06805f972fdca8479e3abb) ·
[Workspace review integration](../tests/integration/workspace-system-runs.node.mjs)

### Set the aggregation policy for a workspace suite

Use `workspace-system-suite-draft-v5` with the five reducers in
`aggregation`. Use the engine's field names, including `cross_agent` and
optional `task_groups`. In task groups, use the registered system ID,
dataset ID, and original graph row IDs or Harbor task IDs. A Harbor
entry in v5 must include a sorted `taskIds` list from its approved
grading plan, with exactly `taskCount` unique IDs. Graph-only suites can
omit `harborDatasets`.

The worker compiles the policy against the declared cases and tasks
before the workspace records approval. Keep the returned
`aggregationFingerprint` alongside the approval and checkpoint
fingerprints. The progress response retains it across batches. The
archive report uses `open-evals-system-suite-run-v3` and records the
same fingerprint in `engine_suite.aggregation_fingerprint`. Release
comparison planning requires the same compiled policy on both arms and
records it in the comparison plan response and the two arm results.

Set `stopPolicy.stopOnUnreachableDataset` to `true` to stop graph
dispatch when the approved policy's task and dataset gates would fail
even if all remaining rows in the current dataset passed. Progress
reports `dataset_aggregation_impossible`, `maximumPossibleScore`,
the effective threshold, and `boundReasons`. The workspace checks the
bound against the approved aggregation fingerprint. If the worker
cannot return the bound, retry the same step after it recovers. The
workspace reads the saved cases before deciding whether to dispatch
another batch. Batch size, token limits and repeatability still apply.
[Aggregation policy format](multi-dataset-suites.md#choose-how-the-suite-aggregates-its-measurements)
[Workspace stop and retry verification](results/2026/11-27/suite-aggregation-stop/README.md)
[Workspace verification](results/2026/11-25/workspace-system-aggregation/verification.json)

### Include a Harbor benchmark in a workspace suite

Use `workspace-system-suite-draft-v4` and add `harborDatasets` to the
suite draft. Keep the registered graph agents, their graph datasets, and
the release policy. You can include a batch policy and its repeatability
requirements in the same draft.

```json
{
  "harborDatasets": [{
    "systemId": "support-system",
    "id": "tool-benchmark",
    "threshold": 95,
    "taskCount": 20,
    "planFingerprint": "<Harbor planFingerprint>",
    "sourceFingerprint": "<Harbor sourceFingerprint>"
  }]
}
```

The Harbor dataset ID, threshold and task count must match its grading
plan. The workspace saves these pins with the suite approval and returns
them in the progress response. The combined limit is 16 datasets and
128 graph cases and Harbor tasks. The invocation budget covers graph
execution. Harbor jobs are already complete when they are submitted
for grading.

After the graph cases are `ready`, the suite owner calls the existing
`POST /api/v1/system-suites/<executionId>/report` endpoint with
`{expectedApprovalFingerprint, sources}`. Index `sources` by the
approved Harbor source fingerprints and put the original Harbor
`{plan, sources}` pair in each entry. The workspace reads the graph
artifacts from its own archive. The report accepts up to 12 MiB of
Harbor request JSON and 12 MiB of archived graph JSON, subject to the
worker's 24 MiB limit for the combined request.

Configure the system worker with a registry and `--harbor`. The worker
checks the original Harbor archives and produces a single
`open-evals-system-suite-run-v2` decision. The workspace returns the
report with HTTP 200, including when a benchmark blocks the release
gate. Retain the Harbor files and download the graph artifacts for
independent CLI verification.
[Prepare and verify Harbor sources](system-worker.md#include-approved-harbor-archives-in-the-same-suite)
[Workspace and CLI verification](results/2026/11-22/workspace-harbor-system-suites/verification.json)

### Compare two completed workspace suites

Use the same workspace session that owns both approvals. Once both
suites are `ready`, read their latest approval and checkpoint
fingerprints and send the selection to
`POST /api/v1/system-suites/comparisons/plan`.

```json
{
  "schemaVersion": "workspace-system-suite-comparison-selection-v1",
  "baseline": {
    "executionId": "00000000-0000-4000-8000-000000000101",
    "expectedApprovalFingerprint": "<sha256>",
    "expectedCheckpointFingerprint": "<sha256>"
  },
  "candidate": {
    "executionId": "00000000-0000-4000-8000-000000000102",
    "expectedApprovalFingerprint": "<sha256>",
    "expectedCheckpointFingerprint": "<sha256>"
  },
  "maximumHarborRegressionRate": 0
}
```

The response includes the worker comparison plan and its
`comparisonFingerprint`. Retain that fingerprint with the selection.
Then send `{selection, expectedComparisonFingerprint, sources:
{baseline, candidate}}` to `POST /api/v1/system-suites/comparisons/compare`.
Each arm's source map contains only the approved Harbor
`{plan, sources}` entries indexed by source fingerprint. Use an empty
map for an arm without Harbor. The workspace reads the graph artifacts
from its own archive.

Both operations require a read-authorized session for the suite owner
and use the archived cases without dispatching another run. Stale
approval or checkpoint fingerprints return HTTP 409. Run the worker
with a registry and enable `--harbor` for a Harbor comparison. The
comparison accepts up to 24 MiB across the assembled request and up to
12 MiB of stored graph JSON per arm.

The API returns HTTP 200 for a completed comparison with either
decision. It reconstructs paired graph cases, check statuses, judge
instrument fingerprints and required regressions from the saved graph
artifacts. A worker response that disagrees with this evidence returns
HTTP 502. Standalone suite reports also verify their graph cases against
the archive. Retain the report and original Harbor files. Download each
graph artifact through the run read endpoint to replay the entire
comparison with the CLI.
[Worker comparison and offline verification](system-worker.md#compare-two-archived-suites-before-release)
[Workspace comparison evidence](results/2026/11-22/workspace-paired-system-suites/verification.json)
[Graph evidence replay checks](results/2026/11-22/workspace-suite-graph-replay/verification.json)
[Signed session verification](results/2026/11-22/workspace-system-suite-session-auth/verification.json)

Use `workspace-system-suite-comparison-selection-v2` to require
calibration. Add the same `calibration` pins as the worker plan to the
selection. Send the original qualifications in the compare request's
top-level `calibration` map, keyed by qualification fingerprint. Their
JSON bytes count toward the 24 MiB request limit. The same workspace
scope, stage checks and checkpoint pins apply.
[Calibration pin and evidence contract](system-worker.md#require-calibrated-graph-judges)

Use `workspace-system-suite-comparison-selection-v3` and add the
[`tokenLimits` policy](system-worker.md#limit-token-regressions-in-paired-suites)
to check token regressions against saved graph executions. This version
also accepts `calibration` pins. The workspace recomputes the worker's
reported usage and failure reasons from the saved case receipts before
returning the comparison.

Use `workspace-system-suite-comparison-selection-v4` with a
[`costPolicy`](system-worker.md#limit-estimated-cost-regressions-in-paired-suites)
to compare estimated costs. The plan pins prices and can also carry
`tokenLimits` and `calibration`. The workspace recomputes the estimates
and cost decisions from saved model identities and usage before returning
the worker's report. The `suite compare-plan` and `suite compare` commands
accept the same selection and comparison files.

Use `workspace-system-suite-comparison-selection-v5` with
[`latencyLimits`](system-worker.md#gate-paired-suites-on-measured-latency)
to compare saved version 10 graph timings. The workspace recomputes the
latency gates from the original artifacts in the two approved checkpoints.
The same selection can also carry token, cost and calibration gates.

Reuse the saved execution selection, Harbor files and qualification
submissions in the [workspace release gate](release-comparison.md#check-release-evidence-from-a-workspace-session).
The gate reads graph cases directly from the pinned checkpoints.

### Compare saved workspace configurations

Use `suite frontier` to compare a baseline and up to five candidates on
quality, estimated cost and measured latency. Each arm must be a `ready`
graph suite with a distinct binding and the same case inputs and quality
policy. Sign in to the same workspace as the owner of all suite approvals.

Build `frontier-selection.json` with
`schemaVersion: "workspace-system-suite-frontier-selection-v1"`.
Use the `baseline` cursor shown above and a `candidates` object mapping
each candidate name to a cursor with the same three fields. Supply the
shared `costPolicy` and `latencyLimits` required by the frontier plan.
The selection also accepts `tokenLimits` and `calibration`. When
calibration is required, put each retained qualification's original JSON
string in `calibrationEvidence`, keyed by its qualification fingerprint.
[Frontier policy and decision rules](system-worker.md#compare-multiple-configurations-across-quality-cost-and-latency)

```sh
open-evals suite frontier --file frontier-selection.json --out frontier-proof.json
open-evals system suite-frontier-verify frontier-proof.json
```

The CLI checks the approval and checkpoint fingerprints and replays the
archived graph artifacts. It does not dispatch runs. The output contains
the report and source artifacts for offline verification. Retain the
selection alongside the private proof to preserve the workspace execution
and checkpoint references. Exit 3 means the proof was saved and no
candidate was on the frontier.
[Signed workspace verification](results/2026/11-27/workspace-suite-configuration-frontier/README.md)
[Attested standalone build and replay](results/2026/11-27/workspace-suite-frontier-attested-standalone/README.md)
[Alpine arm64 standalone build and replay](results/2026/11-27/workspace-suite-frontier-linux-arm64/README.md)

### Run a batch per workspace step

Set `schemaVersion` to `workspace-system-suite-draft-v2` and add the
policy to the suite draft.

```json
{
  "stopPolicy": {
    "batchSize": 2,
    "stopOnUnreachableDataset": true
  }
}
```

Each step reserves the next dataset's batch of 1–8 cases in one transaction.
The worker runs them concurrently using one worker slot and sends each
finished artifact to the workspace as it becomes available. Progress can
show completed cases while others in the batch are still `running`. The
next step uses the checkpoint for the entire settled batch.

If a required result is missing or the current dataset cannot reach its
threshold, the workspace reports `stopped` with a reason and leaves later
batches unstarted. The policy and rate calculation follow the
[registered suite batch rules](system-worker.md#run-fixed-case-batches-and-stop-early).
If the stream ends before all cases have a verified result, received
artifacts remain available and unfinished claims become `outcome_unknown`.
Retrying that step returns the retained state without dispatching again.
Version 2 requires the authenticated worker route
`POST /v1/system-runs/batch`, which streams newline-delimited JSON.
[Workspace batch verification](results/2026/11-22/workspace-system-suite-batches/verification.json)

Add `maximumTokens` to `stopPolicy` to apply the
[registered suite token cap](system-worker.md#cap-the-tokens-reported-by-a-graph-suite)
to graph execution. The workspace rebuilds the usage summary from
settled case artifacts and checks the cap before reserving another batch.
Imported Harbor jobs carry their own evidence and sit outside this graph
token total. A stopped run remains available for progress and case
readback, and aggregate report requests return HTTP 409.

### Run a repeatability study in the workspace

Use a completed workspace reference run and a
[repeatability plan](system-worker.md#measure-repeatability-on-frozen-graph-evidence).
Set `sourceFingerprint` in the plan to the reference artifact's fingerprint.
The workspace loads the reference graph by run ID for both requests.

1. Send `{sourceRunId, plan}` to `POST /api/v1/system-repeatability/plan`.
   The workspace validates the archived graph and returns `planFingerprint`
   and `evidenceFingerprint` under workspace read access.
2. Choose a new UUID for `executionId`. As an editor with the system binding
   grant, send `{sourceRunId, plan, expectedPlanFingerprint}` to
   `POST /api/v1/system-repeatability/<executionId>` using the returned plan
   fingerprint. Each execution reserves the study once and runs its 5–20
   trials on the registered system worker. The API replays and saves the
   complete report before returning it with HTTP 201.
3. Read the study from `GET /api/v1/system-repeatability/<executionId>` under
   the original editor's session. While it is running, a repeated POST
   returns HTTP 202. For a completed study, a repeated POST returns the
   saved bytes. After an unverified or interrupted worker response, the
   saved status is `outcome_unknown` and a repeated POST returns HTTP 409.
4. Send `{executionId}` to
   `POST /api/v1/system-runs/<sourceRunId>/repeatability-qualification` as
   the original editor. A completed, stable study for that exact reference
   run produces the compact qualification used by the suite.

You can also submit a complete report produced through the CLI or worker.
Send `{planFingerprint, recordFingerprint, record}` to the same qualification
endpoint. Imports accept up to 2 MiB. For either method, qualification checks
the study against the original archived graph. Repeated qualification with
the same workspace, editor, run ID, and fingerprints returns the same compact
record. Retain the full study report and approved plan for independent replay.
[Workspace study verification](results/2026/11-22/workspace-system-repeatability-run/verification.json)

### Require repeatability before dispatch

Create the suite under the same editor session. Keep the version 2 batch
policy and set `schemaVersion` to `workspace-system-suite-draft-v3`. Add one
entry to `repeatability` for each study the suite requires.

```json
{
  "repeatability": [{
    "systemId": "support-graph",
    "sourceRunId": "<workspace-reference-run-uuid>",
    "planFingerprint": "<approved-study-plan-sha256>",
    "recordFingerprint": "<study-report-sha256>"
  }]
}
```

The reference case must use the same system and binding as its target and
have a different case ID and input hash from every case in that system's
suite. The API includes the references in the approved plan and progress
response. It verifies them before each batch reservation and before
building the report. Missing evidence returns HTTP 409. A study for a
different binding or overlapping case returns HTTP 422 at approval. The
suite report uses the existing aggregation schema. Use the approved plan
and the original study report to reproduce the qualification decision.
[Workspace repeatability verification](results/2026/11-22/workspace-system-suite-repeatability-gate/verification.json)

### Cancel a workspace suite

As the editor who approved the suite, send
`{expectedApprovalFingerprint}` to
`POST /api/v1/system-suites/<executionId>/cancellation-requests`. Use the
suite's approval fingerprint and the original workspace session.
The application records cancellation under the same workspace lock used
to reserve cases. A pending suite becomes `cancelled` immediately.
A batch that has already been reserved can finish, so a suite with an
active batch first reports `cancelling`. The step endpoint stops
reserving cases as soon as cancellation is recorded.

The suite progress includes `cancellationRequested` and the fingerprints
of all verified cases, including cases that finish after cancellation.
A worker result that could not be confirmed still surfaces as
`outcome_unknown`. Cancelled suites have no aggregate result. Download
individual finished artifacts through the system-run endpoint.

Repeated cancellation returns the current retained progress. A completed
suite or one already stopped by its policy returns HTTP 409. If the
active batch finishes while cancellation is checking it, read the latest
progress before retrying. This applies to both single-case and batched
workspace suites.
[Cancellation verification](results/2026/11-22/workspace-system-suite-cancellation/verification.json)

### Verify suite persistence

The PostgreSQL integration case uses the application handlers and a loopback
worker with a deterministic graph. It checks that concurrent submissions
store one plan, that the first two claims are visible on a separate
connection before their drivers finish, and that concurrent steps dispatch
only one batch. It then resumes and reproduces the report. A separate suite
checks that concurrent cancellation requests retain one durable status and
prevent a later reservation. Use the existing
[disposable PostgreSQL setup](workspace-engine-runs.md) with the workspace
dependencies and the engine's Python interpreter available.

```sh
TSX_TSCONFIG_PATH=apps/web/tsconfig.json \
OPEN_EVALS_PYTHON=python3.12 node --import tsx --test \
  --test-name-pattern='workspace system suites resume through PostgreSQL' \
  tests/integration/provided-output-runs.node.mjs
```

The suite passed on disposable PostgreSQL 17.11. It retained three cases,
dispatched each exactly once, replayed the report and preserved the
cancellation across concurrent requests.
[PostgreSQL setup and verification](results/2026/11-25/workspace-postgres-integration/README.md)

[Archive size and PostgreSQL readiness checks](results/2026/11-22/workspace-system-suites/archive-limits-and-postgres-readiness.json)

## Compare completed runs

Send `POST /api/v1/system-runs/compare` with a workspace reader session.
Use the [system release plan](system-worker.md#compare-archived-system-bindings)
to pin the baseline, candidate, required case set and original artifact
fingerprints. Pair each plan case with two completed workspace run IDs.

```json
{
  "schemaVersion": "workspace-system-release-request-v1",
  "plan": {
    "schema": "open-evals-system-release-plan-v1",
    "systemId": "support-system",
    "baselineBindingFingerprint": "<sha256>",
    "candidateBindingFingerprint": "<sha256>",
    "absoluteThreshold": 95,
    "maximumRegression": 2,
    "cases": [{
      "caseId": "support-golden-01",
      "inputHash": "<sha256>",
      "baselineFingerprint": "<sha256>",
      "candidateFingerprint": "<sha256>"
    }]
  },
  "runs": [{
    "caseId": "support-golden-01",
    "baselineRunId": "00000000-0000-4000-8000-000000000001",
    "candidateRunId": "00000000-0000-4000-8000-000000000002"
  }]
}
```

All runs must belong to the active workspace and share the same saved
dataset version and snapshot fingerprint. Each run ID may appear once.
The server retrieves the saved artifacts, checks each run against its
reserved row and reconstructs the report locally from the graph and judge
receipts. Historical comparison works after the worker is offline or the
binding is retired.

The same workspace request supports a version 4 system release plan.
It applies token, estimated cost, and latency limits to the archived
case pairs. Missing measurements for a declared limit produce a failed
release decision and identify the affected cases.
[Resource limits](system-worker.md#apply-resource-limits-to-a-system-release)

HTTP 200 returns the same release report as the CLI for a passing or
failing release. An absent or out-of-workspace run
returns 404. A run without a completed result, a mismatched row or a changed
snapshot returns 409. Invalid pins or incomplete grading evidence return
422. The saved evidence uses the same 24 MiB budget as the CLI. To verify
the report independently, use the original artifacts from the run read
API and the approved plan fingerprint with `system release-verify`.

### Compare and archive from the portable CLI

Save the workspace request as `selection.json`. Use
`open-evals system release-plan plan.json` on the reviewed `plan` and
retain its `planFingerprint` with the approval. The workspace CLI checks
that fingerprint before starting the comparison. It downloads the selected
saved artifacts and verifies the returned report with those sources before
saving one private file.

```sh
open-evals system workspace-compare --file selection.json \
  --plan-fingerprint "$approved_plan_pin" --out verification.json
open-evals system release-verify verification.json
```

A passing comparison exits 0. A completed failing comparison saves its
evidence and exits 3. The saved file includes the report, both sets of
graph artifacts and any supplied calibration or retrieved repeatability
records. Keep the file within the workspace data boundary and retain
`selection.json` with the workspace run IDs. To replay calibration
locally, configure the portable engine's Python runtime.
[Local comparison verification](results/2026/11-25/workspace-system-cli/comparison.md)

For a [calibrated v2 comparison](system-worker.md#require-held-out-calibration),
use the same workspace request schema with a v2 release plan and its
top-level `calibration` object. The workspace resolves and checks both saved
arms before replaying the private qualifications with the configured Python
engine worker. Retain the original qualification files for offline replay.

For a repeatability-qualified v3 comparison, add an optional top-level
`repeatabilityRuns` object. Its keys are the
repeatability plan fingerprints and its values are saved repeatability
execution IDs. The workspace loads each archived study under the caller's
scope and checks it against the selected candidate run and retained
fingerprints. A required study left out of the request blocks the release.
Retain the study artifacts alongside the original graph runs for offline
replay.
[System release plan](system-worker.md#require-candidate-repeatability)

## Prepare calibration from saved graph evidence

Use `POST /api/v1/system-runs/<runId>/` with one of these suffixes. Each
requires the same workspace read access as the run GET. Send the original
artifact `fingerprint` and the semantic `checkId` in every request.

| Suffix | Additional request fields | Response |
| --- | --- | --- |
| `calibration-review` | None | Case ID, scoped evidence and evidence digest for a blinded reviewer |
| `calibration-manifest-row` | `group`, optional calibration selector | Case and group IDs, artifact fingerprint and evidence digest for reserving the cohort |
| `calibration-row` | `group`, `reviews`, optional calibration selector | Calibration row with the archived prediction and submitted review receipts |

Assign an opaque group ID before choosing the calibration and holdout
cohorts. Use the same group and calibration target when assembling the row.
For manifest and row requests, select at most one of `memberId`,
`fallback: true`, `policy: true`, `cascade: true` or `stage`. Use
`stage` to produce a qualification for a specific stage's recorded
verdict, with a null score when that stage abstained. With no selector the
case measures the main judge or council adjudicator. Supply
up to three review receipts per row. A check with saved scoped evidence
and an unavailable judge can yield a row with a null prediction. The
blinded view contains the scoped evidence and rubric.

Configure `OPEN_EVALS_ENGINE_ORIGIN` and `OPEN_EVALS_ENGINE_TOKEN` for the
[Python engine worker](../python/open_evals_engine/README.md#self-host-the-engine-api).
The app replays the stored artifact and sends the selected evidence to the
engine. The system worker can be offline. An absent or out-of-workspace
run returns 404, an incomplete run returns 409, and an invalid source pin,
check or receipt returns 422.
See [calibration and qualification](heldout-calibration.md#fit-and-qualify)
or run both phases with the
[workspace calibration CLI](heldout-calibration.md#calibrate-from-saved-workspace-runs).

[Workspace integration check](../tests/integration/workspace-system-runs.node.mjs)
· [Release comparison evidence](results/2026/11-21/workspace-system-release-comparison/verification.json)
· [Calibration evidence](results/2026/11-21/workspace-system-calibration/verification.json)
