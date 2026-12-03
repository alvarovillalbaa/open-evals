# Compare Inspect AI scores with Open Evals

Replay a saved Open Evals matrix and compare its scores with an Inspect AI
JSON log for the same text cases. Use this before relying on a second scoring
engine to make release decisions. Each row must have the same ID, input,
observed answer and reference in both archives.
[Inspect log formats](https://inspect.aisi.org.uk/eval-logs.html)

Export the Inspect run as JSON with sample logging enabled. Use one epoch
and keep the original log alongside the Open Evals run artifact. The
compatibility check supports completed version 2 logs with one text
completion and a string reference per row. It supports native matrices
using `text_equals`, `text_contains` or lexical metrics. Inspect scorers can emit
`C`/`I` or numeric values from 0 to 1, as declared in the plan.
Open Evals normalizes these scores to its 0–100 scale.

## Pin and compare the archives

Run `open-evals engine inspect-ai-pin inspect-log.json` and retain the
returned `log_fingerprint`. It identifies the canonical JSON, including
the scorer definitions. Also retain the `fingerprint` from the original
native run. Prepare `plan.json` with both retained fingerprints and one
distinct Inspect scorer per native evaluator name.

```json
{
  "schema": "open-evals-inspect-ai-parity-plan-v1",
  "inspect_log_fingerprint": "<retained Inspect log fingerprint>",
  "native_run_fingerprint": "<retained Open Evals run fingerprint>",
  "scorers": {
    "exact-answer": {"name": "literal", "encoding": "binary"},
    "word-overlap": {"name": "overlap", "encoding": "unit_interval"}
  }
}
```

```sh
umask 077
jq -n --slurpfile plan plan.json --slurpfile inspect inspect-log.json \
  --slurpfile native native-run.json \
  '{plan:$plan[0],inspect_log:$inspect[0],native_run:$native[0]}' \
  | open-evals engine inspect-ai-compare - --out parity.json
```

The report records every paired score. A difference gives decision `fail`
and exit code 3. Equal scores give decision `pass` and exit code 0,
including for rows where both scorers gave a failing grade. Read
`native_decision` for the separate native evaluation gate. Missing or
changed evidence returns exit code 2.

Retain the report fingerprint independently. To replay, send a JSON object
with `record` (the saved report), `expected_record_fingerprint`,
`inspect_log` and `native_run` to `open-evals engine inspect-ai-verify -`.
A successful replay exits 0 for either measured decision. It reruns the
native deterministic metrics and compares the score observations stored
in the pinned Inspect log.

## Use the self-hosted engine

The authenticated worker accepts the same bodies at the following POST
endpoints.

| Endpoint | Request |
| --- | --- |
| `/v1/imports/inspect-ai/pin` | Original Inspect JSON log |
| `/v1/imports/inspect-ai/compare` | Plan, original log and native run |
| `/v1/imports/inspect-ai/verify` | Saved report, retained pin and original sources |

HTTP 200 returns valid comparisons including measured score differences.
HTTP 422 rejects incompatible evidence. The engine reads the Inspect log
as data and uses its recorded scores. Keep the original logs inside their
authorized data boundary. [Engine setup](self-hosted-workers.md) ·
[Independent scoring verification](results/2026/11-28/inspect-ai-parity/README.md)

## Require parity for a release

Pair a [native baseline and candidate comparison](release-comparison.md#compare-the-original-artifacts-in-one-operation)
with a parity report for that candidate. In Inspect AI, use the same
sample IDs as the native run's row IDs. For a saved workspace dataset,
export the row IDs before generating the Inspect log.

Send `comparison_plan` and `parity_plan` from the two original reports
to `open-evals engine inspect-ai-release-plan -` or
`POST /v1/release/inspect-ai/plan`. Both plans must pin the same native
candidate. Retain the returned `plan_fingerprint` with the approved plan.

Run `open-evals engine inspect-ai-release-check -` or
`POST /v1/release/inspect-ai/check` with this envelope.

| Field | Contents |
| --- | --- |
| `plan` | Approved composite plan |
| `expected_plan_fingerprint` | Independently retained plan fingerprint |
| `comparison` | `{record, sources}` with the native paired comparison and its original baseline, candidate and any required calibration |
| `parity` | `{record, expected_record_fingerprint, inspect_log}` with the Inspect parity report, its retained fingerprint and the original log |

The engine uses the native comparison's candidate as the parity input.
The release passes when both the native gate and parity pass. The
Inspect log and parity report also participate in the calibration
overlap check. Retain the composite report's `fingerprint` for the next step.

For a [routed release](release-comparison.md#check-the-release-evidence-required-by-a-change),
choose `kind: "engine-inspect-parity"` in the v2 plan and pin the
composite plan under the native release target. In the corresponding
`comparisons` entry, use the check envelope above, replace `plan` with
`record` containing the composite report, and add its retained
`expected_record_fingerprint`.

To check saved workspace runs, set `comparison` to
`{record, workspaceRuns: true}` and include `calibration` within that
object when the native plan requires it. The workspace loads both saved
native runs from its own dataset snapshot. The `parity` object still
carries the original Inspect log. Use the existing workspace
`release evidence-check` command or `POST /api/v1/release-evidence/check`.
[Workspace gate verification](results/2026/11-28/workspace-inspect-ai-release/README.md)
