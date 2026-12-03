# Scenario campaigns in a workspace

Register a sealed campaign with the
[scenario worker](scenario-campaigns.md#serve-a-registered-scenario-campaign).
The operator authorizes the fixed scenarios, runtime, target, judge and
budget for a workspace before granting the binding. Set
`OPEN_EVALS_SYSTEM_ORIGIN` to the worker's HTTPS or loopback origin and
set `OPEN_EVALS_SYSTEM_TOKEN` on both services.

## Approve and run a campaign

Add an entry to `OPEN_EVALS_SCENARIO_CAMPAIGN_GRANTS` for the initiating
workspace administrator. Choose a fresh UUID per approved execution.

```json
[
  {
    "workspaceId": "workspace-example",
    "actorId": "administrator-id",
    "executionId": "00000000-0000-4000-8000-000000000001",
    "campaignId": "support-campaign",
    "bindingFingerprint": "<fingerprint from the scenario registry>"
  }
]
```

Send `executionId`, `campaignId` and `bindingFingerprint` to
`POST /api/v1/scenario-campaign-runs` with a workspace administrator
session and `evals:write`. The workspace commits the claim before calling
the worker. It verifies the archive, including the binding and the exact
execution ID, before storing the original bytes.

| Response | Meaning |
| --- | --- |
| `201` | The worker's archive was verified and stored. |
| `202` | An identical execution is still running. |
| `200` | An identical retry returned the previously stored archive. |
| `502` | The worker outcome is unknown or the returned archive could not be verified. |
| `409` | The claim conflicts with the request or its outcome remains unknown. |

Use `GET /api/v1/scenario-campaign-runs/<executionId>` with `evals:read`
to retrieve the original archive or current state as the initiating actor.
Retrieval continues after the operator removes the execution grant. A
running claim without a verified response after 150 seconds reads as
`outcome_unknown`. A journal-enabled run can recover a completed archive
through the status endpoint. A new attempt requires a separate approval
and execution ID. Store the archive inside the original case data boundary.

### Recover a campaign after a lost response

Pass `--scenario-journal /path/to/journal` alongside `--scenario-registry`
when starting the system worker. Use an existing directory owned by the
worker with mode `0700`. Keep it mounted at the same worker origin across
restarts. On the workspace server, set
`OPEN_EVALS_SCENARIO_CAMPAIGN_JOURNAL_ENABLED=true` for new dispatches.

The workspace reserves the execution before dispatch. The worker writes
its private reservation before making calls and keeps running if the
client disconnects. It saves the completed archive before replying.
The workspace uses the original worker origin and reservation to recover
the archive, replays it against the approved campaign, and saves its
original bytes in one recovery event. Recovery starts no provider calls.

Use the normal status endpoint or `open-evals campaign status --run-id`
to recover an unknown outcome as the original actor. An exact retry
of the approved POST can also recover it. Status reads continue after
grant removal. If the worker never received the dispatch, or stopped before
writing the complete archive, the status remains `outcome_unknown`. Keep
the recovered archive within the original workspace boundary.
[Local recovery verification](results/2026/11-28/workspace-scenario-journal/README.md)

Verify a saved archive with `open-evals system verify archive.json`.
[Source integration checks](../tests/integration/workspace-improvement-runs.node.mjs)

### Operate the campaign from the CLI

Use a workspace administrator session to submit the approved execution and
the initiating actor's session to read it. Store the cookie header value
in a private session file with mode `0600`. The endpoint accepts HTTPS and
loopback HTTP.

```sh
export OPEN_EVALS_URL=https://evals.example.com
export OPEN_EVALS_SESSION_FILE=/private/path/workspace-session

open-evals campaign run --file approved-run.json --out archive.json
open-evals campaign status --run-id "$execution_id"
open-evals campaign export --run-id "$execution_id" \
  --artifact-fingerprint "$archive_fingerprint" --out recovered-archive.json
open-evals system verify recovered-archive.json
```

`approved-run.json` contains the granted `executionId`, `campaignId` and
`bindingFingerprint`. Repeat the same request if it is still running.
The CLI reports the pending state without creating a file. For an unknown
outcome, check status to recover any completed archive before following
the approval process for another run. On completion, the CLI checks the execution
binding by replaying the archive and writes the original response bytes
to a private file. Use the fingerprint from the completed receipt to pin
a later export. An identical retry reuses the completed result.
[Portable CLI](self-hosted-workers.md#transfer-the-headless-workers-as-source)

## Compare two saved campaigns

To fix both executions, the cohort and the limits before dispatch, start
from a paired study plan. Use the existing workspace grant for each arm
and collect the two verified exports against the approved study pin.
[Paired campaign studies](scenario-campaigns.md#approve-and-run-a-paired-campaign-study)

Use the initiating actor's workspace session with `evals:read`. Send
the IDs of two completed executions to
`POST /api/v1/scenario-campaign-runs/comparisons/plan`.

```json
{
  "baselineExecutionId": "00000000-0000-4000-8000-000000000001",
  "candidateExecutionId": "00000000-0000-4000-8000-000000000002",
  "plan": {
    "schema": "open-evals-scenario-campaign-comparison-plan-v1",
    "target": "support-campaign",
    "variants": [{"id": "support", "baseline": "support-v1", "candidate": "support-v2"}],
    "minimumCandidatePassRate": 95,
    "maximumCaseScoreDrop": 10
  }
}
```

The endpoint replays the saved campaigns to check that their scenarios
and evaluation instrument are comparable. It fills in both archive
fingerprints and returns `plan` and `planFingerprint`. Review the plan
and retain the fingerprint separately before comparison.

To require pass rates for particular cohorts, use the version 3 draft
with [scenario slice gates](scenario-campaigns.md#require-pass-rate-gates-for-scenario-slices).
The plan endpoint checks membership against both saved archives. A
registered version 5 study can use the same gates alongside its other
approved policies. Study collection and release verification replay
the slice results from the workspace's two saved campaign archives.

Send the same execution IDs, the returned `plan`, and the retained
`expectedPlanFingerprint` to
`POST /api/v1/scenario-campaign-runs/comparisons/compare`.
The JSON response uses the same comparison record as the CLI. Inspect
`decision` to distinguish a passing comparison from a measured failure.
Verify a saved comparison at
`POST /api/v1/scenario-campaign-runs/comparisons/verify` with the same
execution IDs and `expectedPlanFingerprint`, plus `record` in place of
`plan`.

Both archives stay inside the workspace read path. The comparison sends
no provider or worker requests and creates no workspace writes.
An out-of-scope or missing execution returns `404`. An unfinished
execution or conflicting stored artifact returns `409`. A mismatched
plan, selection or comparison returns `422`. All responses use
`Cache-Control: no-store`.
[Scenario comparison rules](scenario-campaigns.md#compare-paired-campaigns-for-release) ·
[Verification](results/2026/11-24/workspace-scenario-campaign-comparison/verification.json)

### Review a comparison in Evals

Open **Compare scenario campaigns** in the Evals catalog. Choose
the same approved request JSON used by the `compare` API and CLI,
with `baselineExecutionId`, `candidateExecutionId`, `plan` and
`expectedPlanFingerprint`. A workspace session with evaluation read access
can replay its own completed campaign runs.

The review shows the release decision, both pass rates and the paired
case scores. The **Pass to fail** and **Unscored** filters isolate cases
that require review. When the approved plan includes scenario slices,
the view shows the gate thresholds beside the observed rates in
the report's original order. Expand **Evidence fingerprints** to find
the approved plan, comparison and both source archive pins.

The page performs a read-only replay of saved evidence through the
comparison service. To save a comparison record for later verification,
use the CLI below.
[Local browser and workspace verification](results/2026/11-27/scenario-comparison-review/README.md)

### Compare saved campaigns from the CLI

```sh
open-evals campaign plan --file comparison-draft.json --out approved-plan.json
open-evals campaign compare --file comparison-request.json --out comparison.json
open-evals campaign verify --file verification-request.json
```

Use the same JSON inputs described above. The plan command adds both archive
fingerprints and saves the plan and its fingerprint. Review the saved plan
and retain the fingerprint independently. For the comparison request, use
the same execution IDs, the reviewed `plan`, and the retained fingerprint
as `expectedPlanFingerprint`. For verification, supply the same IDs and
fingerprint with `record` set to the contents of `comparison.json`.
`compare` saves the report before returning exit code 3 for a blocked
comparison. `verify` returns 0 for a valid replay of either decision.
Commands return 1 for request, validation or file errors.

Use the same saved execution IDs to add the comparison to a
[workspace release check](release-comparison.md#check-release-evidence-from-a-workspace-session).

## Verify a paired study from saved executions

After both arms of an approved study finish in your workspace, send
`{plan, expectedPlanFingerprint}` to
`POST /api/v1/scenario-campaign-runs/studies/collect` with your workspace
session and `evals:read`. Include the original `calibration` map if it
is required by the plan. For v4 embedding gates, include the original
`metricEvidence` map keyed by gate ID. The workspace loads both completed runs for
the actor and sends their archives to the configured system worker.
The worker checks the study without dispatching campaigns. The response
contains the original study fingerprint and the record without `sources`.

```sh
open-evals campaign study-collect --file approved-study.json --out study-record.json
```

The CLI writes a private file and returns exit 3 when a valid study
blocks release. A passing study returns exit 0 and a request or file
error returns exit 1.

Use the registered campaign ID and the study's pre-dispatch plan
fingerprint in the release evidence plan under `kind: "scenario-study"`.
Use the collected record as returned when checking the release from
your session. The release endpoint restores the original archives from
the execution IDs already sealed in `record.plan`.
[Workspace release request](release-comparison.md#check-release-evidence-from-a-workspace-session) ·
[Study planning](scenario-campaigns.md#approve-and-run-a-paired-campaign-study) ·
[Text similarity gates](scenario-campaigns.md#require-text-similarity-in-a-paired-study)

## Prepare embeddings from saved study runs

Send `{plan, expectedPlanFingerprint, expectedSourceFingerprints}`
to `POST /api/v1/scenario-campaign-runs/studies/embedding-inputs` with
the initiating actor's workspace session and `evals:read`. Use the
approved v4 study plan and the separately retained completed archive
fingerprints under `expectedSourceFingerprints.baseline` and
`expectedSourceFingerprints.candidate`. The workspace resolves and
replays both saved archives.

```sh
open-evals campaign study-embedding-inputs --file embedding-selection.json --out embedding-inputs.json
```

The CLI writes the private projection to the destination and prints
its fingerprint and capture count. The operator can use the
projection to capture the selected replies, then assemble receipts
for `campaign study-collect`.
[Capture and assemble the approved text pairs](scenario-campaigns.md#prepare-embedding-inputs-from-the-approved-arms)

## Prepare a blind calibration review

From the initiating actor's workspace session with `evals:read`, send
`POST /api/v1/scenario-campaign-runs/<executionId>/calibration-review` with
the independently retained archive fingerprint and the case's original
`results[].runId`.

```json
{
  "fingerprint": "<completed archive fingerprint>",
  "runId": "<original case run ID>"
}
```

The workspace replays the completed archive and sends the original
judge-visible objective, transcript and rubric, plus an opaque case ID, to
the Python engine. Set `OPEN_EVALS_ENGINE_ORIGIN` and
`OPEN_EVALS_ENGINE_TOKEN` for that worker. The response is an
`open-evals-calibration-review-view-v1` with an evidence SHA-256. It excludes
the original grades, vote receipts, provider details and the rest of the
archive. Preparing the view incurs no evaluator calls or workspace writes.
The execution grant may already have been removed.

An unavailable or out-of-scope execution returns `404`. A running,
unknown-outcome or inconsistent archive returns `409`. A rejected pin
or case returns `422`. The response carries `Cache-Control: no-store`.
Use the returned view to collect independent review receipts under
the original case's sharing rules.
[Held-out calibration](heldout-calibration.md) · [Source verification](results/2026/11-21/workspace-scenario-calibration-review/verification.json)

## Reserve cases and validate review receipts

Use the same workspace session and `evals:read` for the next two
`POST` routes under `/api/v1/scenario-campaign-runs/<executionId>`.

| Route suffix | Request fields | Response |
| --- | --- | --- |
| `/calibration-manifest-row` | `fingerprint`, `runId`, `group`, optionally one of `memberId`, `policy` or `stage` | Case ID, cohort group, source hash and evidence hash for the reserved manifest. |
| `/calibration-row` | The same selection plus `reviews` | The same manifest fields, the instrument pin, archived observation and validated review receipts. |

Use the case's assigned group from the calibration and holdout split.
Supply `memberId` to pin a specific original council vote. Omit it for
the individual judge or council adjudicator. Keep the same selection
for the reservation and the labeled row.

For a Decisions stage, set `stage` to `{"kind":"primary"}` or
`{"kind":"fallback","provider":"openai"}`. Use the fallback provider
configured for the campaign. For a council voter, put its `memberId`
inside the `stage` object. Send the same selector to the workspace
CLI in the case's `selection` for cohort, packet, fit and qualification.
The blind review request uses the archive fingerprint and run ID to
return the shared case evidence. If the primary judge resolved the
case directly, a reserved fallback row has `prediction: null` and
still contributes to the holdout coverage calculation.
A terminal judge failure also contributes when replay verifies the
judge invocation and original transcript. The blind view and stage
rows share the same evidence digest. A primary abstention has a receipt
with `score: null`. A fallback without a receipt has `prediction: null`.
A failed Decisions adjudicator can use the stored council handoff to
pin its stage. The reviewer receives the original transcript and rubric.
[Decisions stage projection](heldout-calibration.md#use-a-saved-scenario-campaign-judgment) ·
[Workspace verification on PostgreSQL](results/2026/11-26/scenario-council-handoff/README.md)

Reserve manifest rows before using the holdout labels or predictions.
The manifest route sends no prediction to the Python worker. The labeled
row route checks the review receipt fields, reviewer and receipt
uniqueness, roles, score range and each receipt's evidence SHA-256. It
returns `422` for invalid receipts. An empty array records an unresolved
reference. Neither route writes workspace records or runs a judge.

Use the labeled calibration rows and the reserved manifest with
`open-evals-judge-calibration-plan-v2`. Supply the completed holdout
rows after fitting. The engine resolves agreement and adjudication,
enforces disjoint cohorts and checks coverage during fit and qualification.
[Fit and qualification](heldout-calibration.md#fit-and-qualify) ·
[Workspace calibration CLI](heldout-calibration.md#calibrate-from-saved-workspace-runs) ·
[Source verification](results/2026/11-21/workspace-scenario-calibration-rows/verification.json)

## Check tool activity across a saved trajectory

Use the initiating actor's workspace session with `evals:read`. The
following routes extend `/api/v1/scenario-campaign-runs/<executionId>`.
The app finds the completed campaign and replays it locally.

| Request | Body | Response |
| --- | --- | --- |
| `GET /trajectory` | — | Source fingerprint, scored case IDs, target turn references and graph node policies |
| `POST /trajectory/plan` | A trajectory plan | The plan and its `planFingerprint` |
| `POST /trajectory/evaluate` | `{plan, planFingerprint}` | The replayed trajectory gate report |
| `POST /trajectory/verify` | `{plan, planFingerprint, report}` | Verification receipt and the replayed decision |

The GET response identifies the nodes with complete tool traces per turn
and the declared argument paths. Use those fields to select the span,
node scope and checks. The plan operation checks the original source
fingerprint, case, span and declared tool paths. Retain the resulting pin
independently. Follow the [trajectory plan example](scenario-campaigns.md#check-tool-activity-across-recorded-turns)
for count, sequence and argument rules.

For a direct target, the trajectory catalog supplies target journal
references with an empty graph node list. Use a version 2 plan to
[check text across recorded replies](scenario-campaigns.md#check-text-across-recorded-replies).
Graph campaigns can combine reply checks with the existing tool rules.

The app supplies the saved artifact. Each operation works after the
execution grant is removed and while the worker is offline. Catalogs and
reports contain identifiers, hashes and check results. Transcripts,
judge receipts and observed argument values remain in the source archive.

HTTP 200 includes passing and failing gates. An absent or out-of-scope
execution returns 404. An incomplete run or a stored artifact that
conflicts with its claim returns 409. Invalid pins, spans and verification
reports return 422. Responses use `Cache-Control: no-store`.
[Workspace trajectory verification](results/2026/11-21/workspace-scenario-trajectory/verification.json)
