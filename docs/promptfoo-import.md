# Import Promptfoo results

Import a completed Promptfoo v3 JSON export to apply Open Evals row,
evaluator, dataset and eval-set gates. The same operation is available in
Python, the CLI and the self-hosted worker. Promptfoo produces this export
with `promptfoo eval --output results.json`. [Promptfoo JSON export format](https://www.promptfoo.dev/docs/integrations/ci-cd/#parsing-json-output)

## Project archived rubric receipts

After import, use `promptfoo-judge-receipts` to project prompt digests
for selected `llm-rubric` evaluators. Send a JSON object with
`schema` set to `open-evals-promptfoo-judge-receipts-request-v1`,
`source` containing `report`, `export` and `expected_plan_fingerprint`,
and `evaluator_views` mapping selected evaluator names to retained view
fingerprints. Use `null` to collect only the prompt receipt for an evaluator.

```sh
open-evals engine promptfoo-judge-receipts request.json --out receipts.json
```

The authenticated worker accepts the same object at
`POST /v1/imports/promptfoo/judge-receipts`. It replays the report and
rejects missing receipts for any requested row or evaluator. The result
contains report and plan fingerprints, row and evaluator identities,
prompt digests and cache markers.

For host-provided receipts, include `runtime` with the expected
`transport` and `receipt_source`. A runtime digest must agree with the
rendered text when a text render is present. Case and instrument digests
are retained only for an uncached text render with the requested view
fingerprint. A historical text-only receipt can be collected without a
runtime binding.
[Installed archive replay and Clous parity](results/2026/11-27/promptfoo-judge-receipts/README.md)

## Check a pinned Promptfoo runtime

Use `open-evals engine promptfoo-capabilities` or authenticated
`POST /v1/promptfoo/capabilities` with the project's declared version,
the version reported by the local executable, and the assertion types
to check.

```json
{
  "schema": "open-evals-promptfoo-capabilities-request-v1",
  "declared_version": "0.124.0",
  "runtime_version": "0.121.17",
  "assertions": ["equals", "agent-rubric"]
}
```

These are exact stable release versions. The report fails on version
drift, a type outside the adapter policy, or an assertion whose
adapter minimum is higher than the supplied runtime version. This
endpoint computes the report from the supplied values. The CLI exits
3 for a completed failed report and 2 for invalid input.

Local Python callers can pass `expected_version` to
`open_evals_engine.promptfoo_runner.run_promptfoo`. Before it writes
the evaluation configuration or starts a run, the runner obtains
`--version` from the configured executable in the same working directory.
The probe disables Promptfoo's update check so network access and newer
available releases cannot add upgrade text to the version response.
A version mismatch or unavailable probe yields a failed receipt.
Successful and mismatched probes retain the observed version.
[Portable example and Clous rehearsal](results/2026/11-25/clous-promptfoo-capabilities/README.md)

## Bind the source and manifest

Use an `open-evals-promptfoo-import-plan-v1` plan. Declare the expected
`prompt_id`, `provider_id`, dataset name and kind, eval-set name and
threshold, evaluator definitions and the exact evaluator names for each
row. A batch represents one prompt and provider combination with one
record per declared `row_id`. Promptfoo gets that ID from its test variables
as `row_id` or `metadata.row_id`. Use `assert[].metric` to name every
declared evaluator. The adapter checks each assertion type against the
registered `metric_id` and orders the results by the manifest.

Bind `source_sha256` to the SHA-256 of the export encoded with
`open_evals_engine.artifacts.encode_artifact`. Compute the plan fingerprint
using the same encoding and save it with the manifest. Export files can
contain prompts, model outputs, grader messages and configuration. Keep them
inside the authorized data boundary. The report retains IDs, measurements,
outcomes and gates. It excludes the source prompts, variables, outputs, free
text and configuration.

Promptfoo component scores on the 0–1 scale become scores on the engine's
0–100 scale. A boolean verdict supplies a score of 100 or 0 when the
component omits its score. Provider errors, failed verifiers and missing
judgments remain unavailable measurements and fail the imported report's
coverage check. Ordinary assertion failures remain scored observations.

## Import and replay a recorded run

The [recorded fixture](results/2026/11-21/promptfoo-import/manifest.json)
uses a real Promptfoo export from the built-in `echo` provider. From the
Open Evals root, with the engine available on the Python path, run:

```sh
fixture=docs/results/2026/11-21/promptfoo-import
jq -n --slurpfile plan "$fixture/manifest.json" \
  --slurpfile export "$fixture/promptfoo-export.json" \
  '{plan:$plan[0],export:$export[0]}' |
  open-evals engine promptfoo-import - --out promptfoo-report.json
```

The fixture completes with `soft_fail` and process status `3`. The CLI
still writes the report. A passing gate exits `0` and an invalid request
exits `2`.

```sh
expected_plan_fingerprint=$(python3.12 -c '
import hashlib, json, sys
from open_evals_engine.artifacts import encode_artifact
with open(sys.argv[1], encoding="utf-8") as file:
    print(hashlib.sha256(encode_artifact(json.load(file))).hexdigest())
' "$fixture/manifest.json")
jq -n --slurpfile report promptfoo-report.json \
  --slurpfile export "$fixture/promptfoo-export.json" \
  --arg pin "$expected_plan_fingerprint" \
  '{report:$report[0],export:$export[0],expected_plan_fingerprint:$pin}' |
  open-evals engine promptfoo-verify -
```

Verification recomputes the report from the retained export, checks the
independently retained plan fingerprint and compares the entire report.
The fixture scores and verdicts match the existing Clous Promptfoo parser.
[Verification receipt](results/2026/11-21/promptfoo-import/verification.json)

A second fixture uses the installed Promptfoo rubric grader with a local
fixture provider. It reports a passing provider verdict and a score of
`0.86`. Open Evals records `86` and applies the manifest's score threshold
of `90`, so the row fails its gate. [Rubric report](results/2026/11-21/promptfoo-import/rubric/report.json) · [Replay receipt](results/2026/11-21/promptfoo-import/rubric/verification.json)

## Call the self-hosted engine

Send the same JSON bodies to `POST /v1/imports/promptfoo` and
`POST /v1/imports/promptfoo/verify` using the engine bearer token. The worker
accepts up to 4 MiB for import and 8 MiB for replay. It returns HTTP 200 for
a completed gate and 422 for malformed, mismatched or modified evidence.
The Python functions `open_evals_engine.promptfoo.import_promptfoo` and
`verify_promptfoo` take the same objects.

Use a [release comparison](release-comparison.md#project-a-promptfoo-import)
to compare independently pinned imports over the same cohort.

Use [paired rubric calibration](paired-calibration.md#preview-and-collect-promptfoo-rubric-measurements)
to measure drift or label agreement on frozen outputs.

Use [held-out calibration](heldout-calibration.md#use-a-saved-promptfoo-rubric-judgment)
to assess the rubric's score threshold against independently reviewed cases.

Use a [mixed evaluation suite](multi-dataset-suites.md#combine-native-matrices-and-imported-promptfoo-judgments)
to apply agent, risk-group and CI gates to native matrices and verified imports together.

Use [prompt improvement evidence](workspace-improvement-runs.md#prepare-evidence-from-a-completed-evaluation)
to turn a complete, replayed import into a reviewable summary of the scores
and failing rows.

## Read results into a runtime adapter

`open_evals_engine.promptfoo_results` provides
`output_items_from_promptfoo_results` and `extract_usage_summary` for
adapters that already own the execution. The parser retains provider
metadata and normalizes assertions to the 0–100 score scale. Usage
reflects the totals supplied by the provider.

For a sealed run, set row IDs in the Promptfoo test variables and parse
with `allow_positional_ids=False`. Pass the result to
`open_evals_engine.result_normalization.normalize_results` with the ordered
row IDs and each row's evaluator names from the sealed plan. The engine
rejects missing or duplicate IDs and unexpected graders. It produces
measurements and row evidence in manifest order, with metric and judge
view fingerprints. Adapters that capture their own judge receipts can
supply the optional `judge_receipt` callback.

For an archived run, use the pinned import above to validate the source
and apply gates.

## Build a resolved run snapshot

In Python, `open_evals_engine.run_plan.EvalRunPlan.from_request` builds
a snapshot from an `EvalRunRequest`, a target kind and runtime options.
Populate the resolved dataset revision and ordered row IDs from the host
before calling `to_dict()`. The snapshot retains evaluator names, thresholds,
the execution provider, stop policy and typed metadata. Its authoring
fingerprint preserves the existing 24-character wire format.

Clous attaches its separate execution fingerprint after validating the
snapshot and resolving workspace, dataset and evaluator pins. Adapters
can use `decoded_plan_metadata` to recover booleans, numbers, strings and
string arrays from the saved entries.
