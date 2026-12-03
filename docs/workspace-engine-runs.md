# Workspace engine runs

The Open Evals API can evaluate supplied outputs against a saved dataset
version. It builds the plan from workspace-authorized rows, calls the
[deterministic engine worker](../python/open_evals_engine/README.md), and saves
the validated response bytes through the existing run storage.

Configure `OPEN_EVALS_ENGINE_ORIGIN` and `OPEN_EVALS_ENGINE_TOKEN` on the
application server. The origin identifies the engine worker and uses HTTPS
for non-loopback deployments. The worker and application use the same
operator-managed token.

## Save a reusable evaluator set

With a workspace session that has `evals:write`, send JSON to
`POST /api/v1/engine-eval-sets`. The worker validates the evaluator definitions
and reports the exact implementation versions.

```json
{
  "schemaVersion": "workspace-engine-eval-set-draft-v1",
  "setId": "00000000-0000-4000-8000-000000000010",
  "versionId": "00000000-0000-4000-8000-000000000011",
  "expectedVersionId": null,
  "name": "provided-confirmations",
  "threshold": 80,
  "evaluators": [{ "name": "wording", "metric_id": "rouge_l", "threshold": 80 }]
}
```

For a successor version, keep the set ID, supply a new version ID, and set
`expectedVersionId` to the current version ID. A changed head returns 409.
An exact retry returns the already saved version. Fetch the head from
`GET /api/v1/engine-eval-sets/<setId>` or an exact version from
`GET /api/v1/engine-eval-sets/<setId>/versions/<versionId>`.

### Transfer an evaluator version

Export an exact saved version from the source workspace. Keep its version
fingerprint from the original save or exact-version read. The export
contains the evaluator settings, thresholds, metric implementation IDs
and versions, and the source version reference. Dataset rows and run
artifacts use their own transfer formats.
[Dataset transfer](datasets-and-benchmarks.md#transfer-a-saved-dataset-version)

```sh
open-evals eval set-export --endpoint "$source_url" --session-file source.session \
  --set-id "$source_set" --version-id "$source_version" \
  --version-fingerprint "$source_version_pin" --out evaluators.json
```

Retain the returned `packageFingerprint` independently. Prepare
`destination.json` with the following fields.

```json
{
  "workspaceId": "destination-workspace",
  "setId": "00000000-0000-4000-8000-000000000010",
  "versionId": "00000000-0000-4000-8000-000000000011",
  "expectedVersionId": null
}
```

Use new IDs when creating a set. To append a version, keep the destination
set ID and set `expectedVersionId` to its current version ID. Change the
workspace and session when importing into a different deployment.

```sh
open-evals eval set-import --endpoint "$destination_url" --session-file destination.session \
  --file evaluators.json --package-fingerprint "$package_pin" \
  --destination-file destination.json --out evaluator-receipt.json
```

The destination must match the authenticated workspace. Before saving,
its engine validates the evaluator configuration and resolves the exact
implementation pins. A metric implementation mismatch or a changed
destination head returns 409. The CLI reads the exact saved version back
before writing a receipt. An identical retry returns the same version and
receipt. Use the receipt's `evalSetVersion` with the dataset version
prepared in the destination.

For direct API use, append `?packageForVersion=<version-fingerprint>`
to the exact-version GET. It returns the package object. POST the
following fields to `/api/v1/engine-eval-sets`.

| Field | Value |
| --- | --- |
| `schemaVersion` | `workspace-engine-eval-set-import-v1` |
| `destination` | The destination object above |
| `packageFingerprint` | The independently retained export fingerprint |
| `package` | The original package object |

The import returns the saved version including `sourcePackageFingerprint`.
Keep the source version pin and package fingerprint with the receipt to
track its provenance. The fingerprint checks package integrity. Trust in
the source comes from retaining the pin through an authorized channel.
[Local transfer verification](results/2026/11-25/workspace-evaluator-transfer.md)

### Prepare a run from transferred assets

After transferring the dataset and evaluator version, use the exact
source run record and the two destination receipts to prepare a new run.
This works with saved evaluator versions in complete matrix runs, runs
with a stop policy, and captured trace spans. For a span tied to a system
run or archive, import the graph evidence and include its receipts as
described below.
[Dataset version export and receipt](datasets-and-benchmarks.md#transfer-a-saved-dataset-version)

Use the same destination workspace for both receipts and a new run UUID.
Retain the original run fingerprint independently. The input file
contains the exported source dataset version and the import receipts
returned by `dataset version-save` and `eval set-import`.

```sh
umask 077
jq -n --arg runId "$new_run_id" \
  --slurpfile source version.json --slurpfile dataset dataset-receipt.json \
  --slurpfile evaluator evaluator-receipt.json '{
    schemaVersion: "workspace-engine-run-transfer-v1",
    runId: $runId, sourceDataset: $source[0], datasetReceipt: $dataset[0],
    evaluatorReceipt: $evaluator[0]
  }' > transfer.json
open-evals eval transfer-plan --endpoint "$destination_url" --session-file destination.session \
  --file transfer.json --source-file source-run.json --artifact-fingerprint "$source_run_pin" \
  --out destination-run.json
```

The portable CLI replays the source with its local Python engine. It
reads the exact destination versions, verifies the evaluator import's
source package fingerprint, and derives the row map from both datasets.
It checks the map against the import receipt. The destination
`POST /api/v1/run-plans/resolve` must return the same inputs, outputs,
references, evaluators, implementation pins and execution settings after
substituting the destination IDs. Read access is sufficient. The result
is a private run request, and preview does not create a run.

Use an editor session to submit the request to the regular API.

```sh
open-evals eval run --endpoint "$destination_url" --session-file destination-editor.session \
  --file destination-run.json
```

The new run grades the archived observations under the imported
instrument. It does not collect fresh model or agent output. Keep the
source and destination archives when comparing their results.
[Transfer verification](results/2026/11-27/workspace-evaluation-run-transfer/README.md)

#### Prepare a source-bound span

Import one graph archive per destination row. Keep each receipt from
`system workspace-archive-import`. Use the same transfer request above
with `schemaVersion` set to `workspace-engine-run-transfer-v2` and
`archiveReceipts` set to an array of those receipts. Receipt order is
irrelevant.
[Archive import](workspace-system-runs.md#import-archived-graph-evidence)

```sh
jq -s '.' archive-receipt-*.json > archive-receipts.json
jq --slurpfile receipts archive-receipts.json \
  '.schemaVersion = "workspace-engine-run-transfer-v2" | .archiveReceipts = $receipts[0]' \
  transfer.json > span-transfer.json
open-evals eval transfer-plan --endpoint "$destination_url" --session-file destination.session \
  --file span-transfer.json --source-file source-span.json --artifact-fingerprint "$source_span_pin" \
  --out destination-span.json
```

The CLI checks each receipt against the destination row map and the graph
fingerprint in the source span. It compares the destination's resolved
v6 plan with the original, including the independently retained archive
fingerprints, system bindings, selected node and projected trace. Submit
the resulting `destination-span.json` with `eval run`.

Both native v5 spans and previously imported v6 spans can serve as the
source. For a second transfer, export the dataset and evaluator version
from the workspace that produced the v6 span. Reimport the original
graph bytes and use the new archive receipts in the next workspace.
[Native and onward transfer verification](results/2026/11-27/workspace-system-archive-transfer-plan/README.md)

## Run a saved version

Send JSON to `POST /api/v1/engine-runs`. Choose the saved dataset version and
send one output per saved row. The custom dataset version endpoint at
`/api/v1/custom-datasets/<datasetId>/versions/<versionId>` exposes canonical
row IDs. Copy the set ID, version ID, and fingerprint from the evaluator set
response into `evalSetVersion`.

```json
{
  "schemaVersion": "workspace-engine-run-request-v2",
  "runId": "00000000-0000-4000-8000-000000000001",
  "datasetVersionId": "dataset_golden_v1",
  "evalSetVersion": {
    "setId": "00000000-0000-4000-8000-000000000010",
    "versionId": "00000000-0000-4000-8000-000000000011",
    "fingerprint": "<fingerprint from the saved version>"
  },
  "outputs": [{ "rowId": "row_golden_001", "output": "Supply your observed output" }]
}
```

The plan freezes the set reference, thresholds, and metric implementation
versions. A worker with different implementations rejects it before scoring.
`workspace-engine-run-request-v1` continues to accept `evalSet`, `threshold`,
and `evaluators` inline for individual runs.

### Preview or submit from the general evaluation API

Send the same versioned request to `POST /api/v1/run-plans/resolve` with
workspace `evals:read`. The response contains `plan`, the
`datasetSnapshotFingerprint`, and the `requestFingerprint`. The preview
resolves the saved rows and evaluator version without dispatching a worker
or creating a run.

`POST /api/v1/eval-runs` uses the same handler as `POST /api/v1/engine-runs`
with workspace `evals:write`. The SDK's `evaluate()` method and the
`eval run --file` command target this path. Replace old inline `rows`
and `evalSet.itemVersions` payloads with a saved `datasetVersionId`,
row-keyed `outputs` and the evaluator configuration in the example above.
The older payload returns HTTP 422. Use `runId` for retries and read the
saved artifact at `GET /api/v1/engine-runs/<runId>`. Existing historical
batches are available through `GET /api/v1/eval-runs`.
[Local API verification](results/2026/11-24/general-evaluation-api/verification.json)

### Submit from the TypeScript or Python SDK

Pass the raw `Cookie` header value for a workspace session with
`evals:write` from server-side code. Supply HTTPS for a remote service.
Direct loopback HTTP is supported for local development. Each SDK sends
the workspace session on the evaluation request and rejects redirects.

```ts
import { evaluate } from "@open-evals/sdk";

const response = await evaluate(draft, { endpoint, sessionCookie });
if (!response.ok) throw new Error(`Workspace evaluation failed (${response.status})`);
const artifact = new Uint8Array(await response.arrayBuffer());
```

`OpenEvalsClient.evaluate(draft, { sessionCookie, signal })` exposes the
same `Response`. Both entry points accept an optional abort signal. Use the
status and `X-Open-Evals-Replayed` header to distinguish a newly saved run
from a replay.

```python
from open_evals_sdk import OpenEvalsPythonClient

artifact = OpenEvalsPythonClient(endpoint).evaluate(draft, session_cookie=session_cookie)
```

Python returns the original artifact bytes for both success statuses and
raises `HTTPError` for HTTP failures. Both examples can save the bytes for
`open-evals engine verify`.
[SDK transport and CLI verification](results/2026/11-25/workspace-evaluation-sdks.md)

### Observed output and replay

Each supplied output can include a `trace` array when grading observed tool
calls. The server reads the reference and metadata from the authorized dataset
version. The route accepts custom, golden and benchmark datasets whose rows
are uniformly synthetic or uniformly golden. A historical, mixed, or
reviewed-only dataset fails admission before the worker receives evidence.

For a golden row selected for trajectory checks, include the trace captured
alongside its output. Send `trace: []` when the execution made no tool calls.
The stored `traceFixture` remains reference evidence and is excluded from
the run plan. Trajectory evaluators can bind `"$trace"` or use the default
binding. Missing traces or other trace overrides return 422 for selected
golden rows. Synthetic rows can still use their stored fixtures.

### Observed retrieval and citations

For retrieval checks, attach the captured document IDs to the corresponding
output. Keep citations from the response separate from the ranked retrieval.

```json
{
  "rowId": "row_golden_001",
  "output": "The policy covers this request.",
  "retrieval": { "retrievedDocuments": ["policy-current"], "citedDocuments": ["policy-current"] }
}
```

Send `retrievedDocuments: []` for a capture that returned no documents.
Include `citedDocuments: []` when an observed response contains no citations.
The saved dataset supplies reference fields such as `authorized_documents`
and `relevant_documents`. For golden rows in a retrieval check, the server
discards any ranking or citation IDs in the saved fixture. An applicable
check with missing evidence produces an unscored result and blocks the run.
Synthetic rows can still score their stored fixture when the request omits
`retrieval`.

Use the default bindings, `$metadata.retrieved_documents` and
`$metadata.cited_documents`, or paths in the submitted `output` when it
already contains the captured data. For observed retrieval checks the
workspace rejects evaluator overrides that substitute literals or reference
fields for the capture. `eval transfer-plan` carries the observed IDs from
the sealed source artifact to the mapped rows and checks the destination
preview before writing the request.

The response body is the engine artifact. HTTP 201 identifies a new record.
HTTP 200 with `X-Open-Evals-Replayed: true` returns the existing record for the
same run ID and equivalent request, even if output rows arrived in a different
order. HTTP 409 indicates conflicting reuse or a dataset change during the
run. A failing evaluation still returns its completed artifact.

Retrieve the artifact with an authorized workspace session via
`GET /api/v1/engine-runs/<runId>`. Save the response body and run
`open-evals engine verify run.json` to reproduce the decision. The artifact
contains the supplied outputs and dataset evidence, so keep it in the
workspace data boundary. Project API keys use their existing project-scoped
surfaces.

### Score a captured trace span

Use `workspace-engine-run-request-v4` with the saved dataset and evaluator
version fields from v2. Add `unit: {"kind":"trace_span","selector":{...}}`
and supply the captured `trace` on every output row. Each trace contains
1–512 ordered events. The dataset's reference trace stays out of the plan
for both golden and synthetic rows.

```json
{
  "unit": {
    "kind": "trace_span",
    "selector": {"include_event_types": ["tool_call"], "phase_labels": ["lookup"]}
  },
  "outputs": [{
    "rowId": "row_golden_001",
    "output": "Status confirmed.",
    "trace": [{
      "id": "event-01",
      "type": "tool_call",
      "name": "lookup_status",
      "phase": "lookup"
    }]
  }]
}
```

The saved evaluator version must use deterministic trajectory metrics.
Their `trace` parameter uses the selected evidence by default and also
accepts `"$trace"`. The preview freezes the selector and evidence before
dispatch. The engine resolves the selector against each trace when the
run is submitted.
[Native selector and event contract](../python/open_evals_engine/README.md#score-a-recorded-trace-span)

```sh
open-evals eval run --file run.json
open-evals eval verify --run-id "$run_id" --artifact-fingerprint "$artifact_pin"
open-evals eval export --run-id "$run_id" --artifact-fingerprint "$artifact_pin" --out run-record.json
open-evals engine verify run-record.json
```

The stored `open-evals-engine-span-run-v1` includes the source trace
fingerprint and selected tool event IDs for each row. Identical retries
reuse its bytes, and changing the selector on the same run ID returns
409. This complete-run request uses the standard preview, submission,
read and verification endpoints. Batch checkpoints use the v3 request.
[Workspace CLI and API verification](results/2026/11-25/workspace-trace-span/README.md)

### Score a span from saved system runs

Use `workspace-engine-run-request-v5` to derive the traces from completed
system runs in the same workspace. The body carries the same dataset,
evaluator version and unit pins as v4 and replaces `outputs` with a
`systemSource` object.

```json
{
  "schemaVersion": "workspace-engine-run-request-v5",
  "runId": "00000000-0000-4000-8000-000000000088",
  "datasetVersionId": "dataset_golden_v1",
  "evalSetVersion": {
    "setId": "00000000-0000-4000-8000-000000000010",
    "versionId": "00000000-0000-4000-8000-000000000011",
    "fingerprint": "<fingerprint of the evaluator version>"
  },
  "unit": {"kind": "trace_span", "selector": {"start_event_id": "node"}},
  "systemSource": {
    "nodeId": "inspect",
    "runs": [{
      "runId": "00000000-0000-4000-8000-000000000085",
      "expectedArtifactFingerprint": "<retained system artifact fingerprint>"
    }]
  }
}
```

Supply one system run for every row in the saved dataset. The service checks
the original dataset snapshot and input, replays each pinned artifact, and
requires a complete tool receipt for the selected node under the same system
binding. Use the usual preview endpoint or submit with
`open-evals eval run --file run.json`. Reordering the source run list
preserves the request identity.

The sealed matrix records each source run ID, artifact fingerprint,
binding, node and projection fingerprint. The save transaction rechecks
each settled source under the workspace write lock. A source that changes
or disappears during scoring returns 409 before any run is saved.
Workspace verification loads those same sources and regenerates the traces
before replaying the scores.
An exported matrix can replay its scores offline. Rechecking provenance
also requires the original system artifacts.
[Source-bound workspace verification](results/2026/11-25/workspace-system-span/README.md)

### Score a span from imported system archives

Use `workspace-engine-run-request-v6` with the destination dataset,
evaluator version, and span selector. Include one [imported system archive](workspace-system-runs.md#import-archived-graph-evidence)
per dataset row. Replace the native request's `systemSource` with this
selection, using the archive receipt for each ID and artifact fingerprint.

```json
{
  "systemArchive": {
    "nodeId": "inspect",
    "archives": [{
      "archiveId": "00000000-0000-4000-8000-000000000085",
      "expectedArtifactFingerprint": "<fingerprint of the original graph artifact>"
    }]
  }
}
```

Use the normal preview, submission and verification endpoints.
They derive the selected node's tool events from the original artifacts.
Every source must bind to the requested dataset snapshot and share the
same system binding. The plan records the imported archive identity, its
archive fingerprint and the original artifact fingerprint. The save
transaction rechecks the archives if scoring succeeds. Verification
rebuilds the traces from them before replaying the saved score.
[Workspace evidence](results/2026/11-27/workspace-system-archive-spans/README.md)

## Run the saved version in batches

Use `workspace-engine-run-request-v3` with the same dataset, output and
evaluator-version fields as v2. Add `stopPolicy` using the native engine
field names. For example, use `"stopPolicy": { "batch_size": 1 }` to
evaluate one row at a time. [Batch policy options](../python/open_evals_engine/README.md#stop-a-matrix-between-batches)

Supply outputs for the full saved dataset. The server evaluates in saved
dataset order, even if the request lists the outputs in a different order.
The run pins the policy and records an `open-evals-engine-batched-run-v1`
artifact. Retrieve it from the same `GET` endpoint or replay it through the
engine CLI. It records `executed_row_ids`, `unexecuted_row_ids` and
`batch_progress`. A stopped run is saved with a `hard_fail` decision, and
zero budget stops before the first row. The full plan remains part of the
artifact.

Retries with the same run ID and policy return the original artifact. A
changed policy on that run ID returns 409. The application checks that
the reported row order matches the saved plan and that measurements and
row gates refer only to executed rows before it stores the artifact.

### Resume a run across worker restarts

With `evals:write`, send the v3 request under `run` to
`POST /api/v1/engine-runs/step`. Set `expectedCheckpointFingerprint` to
`null` on the first request and set `maxBatches` to an integer from 1 to
128. Each request performs up to that many additional batches under the run's
stop policy.

HTTP 202 returns `{ status, checkpointFingerprint, observedRows, totalRows,
batchCount }` with `status: "pending"`. Submit the same `run` with the returned
fingerprint to continue. An earlier fingerprint or a repeated start returns
the latest saved progress for the same run with `X-Open-Evals-Replayed: true`.
If two requests reach the worker with the same fingerprint, only one can
advance it. The other may receive HTTP 409 and can repeat its request to
retrieve the latest progress. A failed step can be retried with the last
saved fingerprint.

The application keeps the checkpoint in its workspace database. A replacement
worker can continue with the same engine build and evaluator implementations.
Changing the run request or its pinned dataset snapshot prevents continuation.
The regular `POST /api/v1/engine-runs` returns 409 for a pending run.

Completion or a stop returns the standard engine artifact with HTTP 201.
Retries return HTTP 200 with the saved artifact. The usual GET route exposes
the artifact once it is complete, and the CLI can replay it from scratch.

### Cancel a pending run

Send the original v3 `run` request and the latest
`expectedCheckpointFingerprint` to `POST /api/v1/engine-runs/cancel`
with workspace `evals:write`. The worker seals the saved measurements without
grading any new rows. The response includes `batch_progress.stop_reason.type`
set to `cancelled` and the fingerprint of the checkpoint it closed.

The workspace saves the terminal record and clears the checkpoint in the
same transaction. The first accepted cancellation returns HTTP 201. An
identical retry and subsequent steps return the exact stored artifact.
A stale checkpoint, mismatched request or a run that completed first returns
HTTP 409. A missing checkpoint returns HTTP 404. Read the archived record
through the usual GET route.
[Engine CLI and transport verification](results/2026/11-24/matrix-cancellation/verification.json)

### Inspect and operate from the CLI

Use `GET /api/v1/engine-runs/<runId>/status` with workspace `evals:read`.
HTTP 200 returns the run ID and one of these states.

- `pending` includes `checkpointFingerprint`, `observedRows`, `totalRows`
  and `batchCount`. Use the fingerprint for the next step or cancellation.
- `completed`, `stopped` and `cancelled` include `decision` and
  `artifactFingerprint`. A stop or cancellation also includes `stopReason`.

A missing or out-of-workspace run returns HTTP 404. Status reads use stored
state without dispatching a worker. The artifact endpoint remains available
for terminal runs and returns the original engine bytes.

```bash
open-evals eval run --file run.json
open-evals eval step --file step.json
open-evals eval status --run-id "$RUN_ID"
open-evals eval cancel --file cancel.json
open-evals eval verify --run-id "$RUN_ID" --artifact-fingerprint "$ARTIFACT_FINGERPRINT"
open-evals eval export --run-id "$RUN_ID" --artifact-fingerprint "$ARTIFACT_FINGERPRINT" --out evidence.json
open-evals engine verify evidence.json
```

`run.json` contains the run request. `step.json` contains `run`,
`expectedCheckpointFingerprint` and `maxBatches`. `cancel.json` contains
`run` and `expectedCheckpointFingerprint`. Update the step file's fingerprint
before advancing a pending run. Export creates an owner-only file and
accepts an exact retry. A destination with different contents returns an
error. The optional artifact fingerprint checks the terminal result pin
before writing.

The CLI checks JSON syntax and rejects duplicate object keys before
submitting a request file. It sends the original valid file text to the
workspace API, including any leading UTF-8 byte order mark.

Use `OPEN_EVALS_URL` or `--endpoint` to select the application. For a hosted
workspace, point `--session-file` or `OPEN_EVALS_SESSION_FILE` at a private
regular file (mode 0600) containing the value of the existing workspace
session's `Cookie` header on one line. Use that file only with the issuing
application. The CLI requires HTTPS for remote session requests and rejects
redirects. Local mode can use the default loopback endpoint.
[Portable CLI](self-hosted-workers.md#transfer-the-headless-workers-as-source) ·
[Workspace CLI verification](results/2026/11-24/workspace-eval-cli/verification.json)

### Replay a saved artifact through the application

With workspace `evals:read`, send
`{ "expectedArtifactFingerprint": "<64-character lowercase SHA-256>" }`
to `POST /api/v1/engine-runs/<runId>/verify`. Supply the fingerprint from
the original terminal result. The CLI's `eval verify` sends the same
request. The application replays the original stored bytes at its configured
engine worker and returns `{ runId, artifactFingerprint, decision, verified }`.
A reproducible failure or cancellation returns `verified: true` with its
original failing decision.

A pending, missing or out-of-workspace run returns HTTP 404. A mismatched
fingerprint returns 409 before worker dispatch. The endpoint returns no
row evidence and creates no new evaluation records.
[Workspace replay verification](results/2026/11-24/workspace-hosted-replay/verification.json)

## Compare two saved runs for release

With a workspace session that has `evals:read`, use
`POST /api/v1/engine-runs/compare`. Send the
[`open-evals-release-source-plan-v1` plan](release-comparison.md#compare-the-original-artifacts-in-one-operation)
as the request body. Set both arms to `kind: "engine"`. Use the saved run ID
as `run_id` and the run artifact's `fingerprint` as `result_fingerprint`.
Keep the plan fingerprint separately for replay. Supply the behavior and
instrument pins from the system that authorized the executions.

The server loads both saved artifacts from the active workspace and
requires the same dataset snapshot. It sends the original records to the
configured worker for source replay and comparison. An inaccessible run
returns 404. A changed result pin or dataset snapshot returns 409. An
incomplete run returns 422. A completed comparison returns HTTP 200
with `decision: "pass"` or `decision: "fail"`.

### Compare and replay from the portable CLI

Put the same request in `release-request.json`. The CLI uses the
Python engine's canonical encoding for the plan fingerprint. Review the
plan and retain the fingerprint independently before comparison. Select
the workspace through the same session and endpoint settings as the other
`eval` commands.

```sh
open-evals eval comparison-pin --file release-request.json
open-evals eval compare --file release-request.json \
  --plan-fingerprint "$approved_plan_fingerprint" --out comparison.json
open-evals eval export --run-id "$baseline_id" \
  --artifact-fingerprint "$baseline_result_fingerprint" --out baseline.json
open-evals eval export --run-id "$candidate_id" \
  --artifact-fingerprint "$candidate_result_fingerprint" --out candidate.json
open-evals eval replay-comparison --file release-request.json \
  --plan-fingerprint "$approved_plan_fingerprint" --report comparison.json \
  --baseline baseline.json --candidate candidate.json
```

The comparison saves the response before returning status 3 for a blocked
release. The offline command replays the original archived bytes and returns
0 for either verified decision. Request, file and verification errors return 1.
Keep all three artifacts and the original request within the source data
boundary. Use the same commands with a calibrated request or a plan with
named cohorts. The comparison is read-only. Promotion and rollback use
their separate controls.
[Portable comparison verification](results/2026/11-25/workspace-eval-comparison-cli/verification.json)

### Review paired evaluator verdicts

Open **Evals → Release review** and paste the request used to compare the
two saved runs. Supply the approved release plan fingerprint. The matrix
shows one cell per row and evaluator. Select a cell to see each arm's
verdict and score. Select **Regressions** or **Critical regressions** to
start at the first matching verdict across the entire comparison.
The counters continue to summarize the entire comparison.

Send `{ "plan": ..., "page": { "offset": 0, "limit": 50 } }` to
`POST /api/v1/engine-runs/review` with the same `evals:read` session and
release plan. Include the original `calibration` field for calibrated
plans. The worker replays both artifacts and returns their comparison
fingerprint and the unchanged release decision.

Cells are ordered by row ID and evaluator name. Each cell shows the
baseline and candidate verdict, numeric score when available, and whether
the verdict regressed, improved or stayed stable. An evaluator that applies
to only one arm appears as `baseline_only` or `candidate_only`. The
response includes counts for the entire comparison. Use the returned
`next_offset` for the next page, or stop when it is null. A page contains
1–200 requested cells and excludes original inputs, outputs and traces.
Set `page.filter` to `"regressions"` or `"critical_regressions"` to filter
before pagination. Filtered pages use
`open-evals-release-matrix-review-v2` and add the selected `filter` and
`matched_cells`. Their offsets address the filtered results. The same
comparison and plan fingerprints apply across views. Omit the field for
the unfiltered v1 response.

Save the workspace request, including its `page`, as `review-request.json`.
With the approved plan fingerprint, the workspace CLI writes only the
review to a private file.

```sh
open-evals eval review --file review-request.json \
  --plan-fingerprint "$approved_plan_fingerprint" --out review.json
```

For a saved native pair, build the same request locally using both original
artifacts. The authenticated engine worker accepts the same envelope at
`POST /v1/release/matrix/review`.

```sh
jq -n --slurpfile plan release-request.json --slurpfile baseline baseline.json \
  --slurpfile candidate candidate.json \
  '{plan: $plan[0], sources: {baseline: $baseline[0], candidate: $candidate[0]}, page: {offset: 0, limit: 50}}' \
  | open-evals engine release-matrix-review - --out review.json
```

The CLI returns status 0 when a review is produced, including when the
replayed release decision is `fail`. For a calibrated plan, use the inner
`plan` and add the original calibration evidence under `sources.calibration`.
[Evals v4.0 operator review requirement](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891)

### Require calibration for a saved-run comparison

Use the same endpoint with an envelope containing `plan` and `calibration`.
Set `plan.schema` to `open-evals-release-source-plan-v2` and set its
`calibration_plan_fingerprint` to the retained calibration suite
plan fingerprint for the target. Send the [suite check input](paired-calibration.md#check-every-required-calibration-for-a-target)
as `calibration`. The version 2 suite can require both paired results
and held-out qualifications against human references. Use `null` when
the suite evidence is unavailable.

The workspace supplies both saved run artifacts. The worker replays those
artifacts and the supplied calibration records. It returns a passing
release decision only when both checks pass. The `calibration.decision`
field distinguishes passing, missing, inconclusive and failing evidence.
The endpoint validates the suite target and supplied pin before contacting
the worker. The maximum request body is 4 MiB plus 4 KiB for plan fields.

Keep the original calibration input with the release plan fingerprint.
For CLI replay, include it under `sources.calibration` alongside the
two saved run artifacts. Use the engine worker that supports the version
2 source comparison contract.

### Require named cohorts for a saved-run comparison

Prepare the cohort catalog using the paired `comparison.plan` from a
saved-run comparison. Copy the returned `plan.slices` into the approved
saved-run plan, set its schema to
`open-evals-release-source-plan-v3`, and retain its new fingerprint.
Keep the original `kind: "engine"` arms so the workspace can load both
artifacts by their saved IDs. Use the same comparison endpoint. If the
plan has a `calibration_plan_fingerprint`, use the envelope with
`calibration` as above.

The workspace replays the saved runs through the configured worker. It
checks the pinned cohort membership and reports cohort metrics for both
runs. The comparison is read-only, and a failing candidate cohort returns
HTTP 200 with `decision: "fail"` even if the aggregate comparison passes.
[Prepare and approve cohort membership](release-comparison.md#gate-the-release-on-named-row-cohorts)

### Require minimum evidence for a saved-run comparison

Set `paired_statistics` in the approved native source plan. The
workspace accepts it on the basic plan, a calibrated plan, and a plan
with named cohorts. Apply the same approved plan fingerprint when
comparing saved runs, reviewing their verdicts, or replaying the
comparison from exported artifacts.

The comparison returns the measurements under
`comparison.report.paired_statistics` and the reason codes under
`comparison.report.reasons`. A statistical failure returns HTTP 200
with a blocked release decision. The portable CLI saves the comparison
and exits 3. If both runs omit the same pair, the expected pair count
still blocks release. A missing or malformed statistics section in the
worker response is rejected.
[Policy fields and measurements](release-comparison.md#require-minimum-evidence-for-a-paired-release)

## Verification

With Node 26 and Python 3.12, the focused source check exercises the application
handlers and a loopback engine worker with a substitute transaction driver.
It restarts the Python worker while a run is pending, resumes from the saved
fingerprint, and compares the final bytes with an uninterrupted run.

```sh
OPEN_EVALS_PYTHON=python3.12 node --test \
  tests/integration/workspace-engine-runs.node.mjs
```

The guarded PostgreSQL suite in
`tests/integration/provided-output-runs.node.mjs` includes the engine profile
case for byte-preserving readback and generic history isolation. It also
has a calibrated release case that saves both runs, reads them through the
application comparison handler and replays each decision with the CLI.
The case checks workspace isolation and the fixture run and audit counts.
The source-bound span case exercises PostgreSQL settlement, a change
between scoring and persistence, concurrent retries and saved replay.
[Persistence and PostgreSQL readiness](results/2026/11-25/workspace-system-span-persistence/README.md)

With the workspace dependencies available, set `PROVIDED_OUTPUT_TEST_ALLOW`
to `local-disposable` and point `PROVIDED_OUTPUT_TEST_DATABASE_URL` at the
owner-prepared loopback database. The harness checks its ownership, marker
and schema before creating its temporary fixtures.

```sh
TSX_TSCONFIG_PATH=apps/web/tsconfig.json \
OPEN_EVALS_TEST_ENGINE_PATH="$approved_engine_wheel" node --import tsx --test \
  --test-name-pattern='engine calibrated release replays PostgreSQL' \
  tests/integration/provided-output-runs.node.mjs
```

The calibrated release and source-bound span cases passed on disposable
PostgreSQL 17.11 with the Build 34 wheel. The full owner-SQL suite passed
all 20 cases. [PostgreSQL setup and verification](results/2026/11-25/workspace-postgres-integration/README.md)

The batched source check exercises completion, zero budget, an early stop,
retries, workspace isolation and rejection of measurements for unexecuted
rows before storage. It also replays the stored stopped artifact in the
Python CLI. [Verification receipt](results/2026/11-21/workspace-batched-runs/verification.json)

The same source harness exercises the workspace comparison route and its
handoff to the original-artifact worker replay. [Comparison verification](results/2026/11-21/workspace-release-comparison/verification.json)

Set `OPEN_EVALS_TEST_ENGINE_PATH` to the exact build 10 wheel to run the
workspace source checks against the packaged engine.
[Calibrated comparison verification](results/2026/11-21/workspace-calibrated-release/verification.json)
