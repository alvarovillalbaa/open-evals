# Replay an archived OpenAI Evals run

Import the saved evaluation definition, completed run and original output
items to apply Open Evals gates to the recorded measurements. The import
reads files or request bodies and makes no provider calls. Keep the
archive in its owner's data boundary. The report includes row and
evaluator IDs, scores, decisions and fingerprints.
[Historical Clous Evals adapter](https://github.com/clous-ai/cloush-server/blob/c189f15ccbd065207c79ebad9f1704445c12f047/services/ai/evals/openai_provider.py)

## Bind the source and the policy

Make an archive object with `evaluation` from the saved eval, `run` from
the saved run and `output_items` from every page of the unfiltered list.
If the historical export already contains a flat array, use that array
directly. The declared run totals must agree with the item statuses.
Each item must carry the run and evaluation IDs, a unique output item
ID and a unique datasource item ID.

```sh
jq -s '{evaluation: .[0], run: .[1], output_items: [.[2:][] | .data[]]}' \
  evaluation.json run.json page-*.json > archive.json
open-evals engine openai-evals-pin archive.json --out archive-pin.json
```

Use the returned `source_sha256` in a plan with schema
`open-evals-openai-archive-plan-v1`. Give the plan a `dataset`,
`dataset_kind`, `eval_set` and an overall `threshold` on the 0–100
scale. List the exact stable IDs in `rows` and choose the
`row_id_path` relative to `datasource_item`. For example, use
`metadata.row_id` for the original Clous metadata.

Give each saved testing criterion one entry in `evaluators`. The local
`name` is the report's stable evaluator ID. Use the exact definition's
`provider_name` and `criterion_type`. Set `result_name` when the archived
output item uses a different name. The `score_range` is the minimum
and maximum of the recorded provider score. The importer linearly maps
it to 0–100 before applying your `threshold`. Optional controls are
`critical`, `weight` and `hard_fail_below`.

```json
{
  "name": "response-quality",
  "provider_name": "Response quality",
  "criterion_type": "score_model",
  "score_range": [1, 5],
  "threshold": 80
}
```

Provider verdicts and run totals remain available in the report.
The local gates use the normalized scores and your declared thresholds.
A failed target, an unavailable sample and a failed verifier have
distinct outcomes. An unavailable measurement blocks the local gate.

## Import and verify

Combine `plan` and `archive` in the request. Save the accepted plan
fingerprint separately for later verification.

```sh
jq -n --slurpfile plan plan.json --slurpfile archive archive.json \
  '{plan: $plan[0], archive: $archive[0]}' > import.json
open-evals engine openai-evals-import import.json --out report.json
```

Import exits 3 on a completed report whose gate failed. Invalid evidence
exits 2. For verification, send `report`, the original `archive` and the
retained `expected_plan_fingerprint` to
`open-evals engine openai-evals-verify`. The verifier reimports the archive
and compares the full report.

| Worker route | Request |
| --- | --- |
| `POST /v1/imports/openai-evals/pin` | Archive object |
| `POST /v1/imports/openai-evals` | Import request |
| `POST /v1/imports/openai-evals/verify` | Verification request |

Use the engine worker's bearer token. The pin and import requests allow
up to 4 MiB, and verification allows up to 8 MiB. An import can contain
up to 1,024 rows and 4,096 row–criterion measurements. A valid completed
report returns HTTP 200 regardless of its gate.

The same report and archive can be replayed as an
[`openai-evals` source in a version 2 suite](multi-dataset-suites.md#combine-native-matrices-and-imported-judgments).
[Verification results](results/2026/11-22/openai-evals-archive/verification.json)

For baseline and candidate runs measured on the same cohort and
instrument, use a [release comparison](release-comparison.md#compare-archived-openai-evals-runs).
