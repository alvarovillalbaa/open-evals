# Evaluate several datasets in one suite

Use a deterministic suite to apply evaluation gates across agents and
datasets. The engine grades each matrix using its native evaluators, then
applies the same dataset, evaluator, agent, risk-group, and CI calculations
available in the Python aggregation package.

To apply the same gates to archived LLM and agent graphs and Harbor jobs, use the
[system suite commands](system-worker.md#apply-suite-gates-to-archived-system-cases).

## Prepare the plan

Use schema `open-evals-suite-plan-v1` with `suite_id`, `agents` and `policy`.
Each agent contains `id`, `risk_profile`, `eval_set_threshold`,
`dataset_pass_rate_threshold` and `datasets`, an array of native engine
plans. Set each matrix's `eval_set` to the agent ID and give its `dataset`
a name unique to that agent. Versioned evaluator sets must use the same pin
across an agent's datasets. An evaluator name carries one definition within
each agent. Activate evaluators by selecting the appropriate set in each
matrix and using the native evaluator applicability rules.
[Native matrix plans](../python/open_evals_engine/README.md#run-and-replay)

Set `risk_profile` to `critical_risk`, `high_risk` or
`low_medium_risk_default`. These map to `critical`, `high` and `standard`.
The `policy` sets `overall_threshold`, `ci_threshold` and an object
`criticality_thresholds` with any declared group pass rates. The critical
group defaults to a required pass rate of 100%. Thresholds use the 0–100
scale. A suite accepts up to 16 dataset matrices and 4,096 declared
row/evaluator pairs within the 1 MiB plan limit.
[Example plan](results/2026/11-21/multi-dataset-suites/plan.json)

Each dataset uses its own row pass-rate threshold. The agent gate checks
the fraction of passing datasets and evaluates its measurements together.
A hard failure in any matrix remains a hard failure in the suite. The suite
also checks the run-level agent and risk-group pass rates independently of
the CI score. The more severe gate decision determines the suite result.
[Example report](results/2026/11-21/multi-dataset-suites/suite-report.json)

A native batched matrix retains its executed and unexecuted row IDs and its
stop reason in the suite report. If its policy stops execution, the matrix
hard failure carries into the aggregate. [Batched matrix plans](../python/open_evals_engine/README.md#stop-a-matrix-between-batches)

## Choose how the suite aggregates its measurements

Use `open-evals-suite-plan-v3` for native matrices or
`open-evals-suite-plan-v4` for mixed native and imported matrices. Keep the
same agent and suite fields and add a top-level `aggregation` object.

```json
{
  "row": {
    "reducer": "weighted_mean",
    "threshold": 80,
    "require_all": ["output_schema"],
    "hard_fail_metrics": ["authorization"]
  },
  "task": {"reducer": "min", "threshold": 80},
  "dataset": {"reducer": "pass_rate", "threshold": 90, "score_floor": 78},
  "agent": {
    "reducer": "weighted_mean",
    "weights": {"golden": 0.5, "adversarial": 0.3, "synthetic_seed": 0.2}
  },
  "cross_agent": {"reducer": "lower_confidence_bound", "confidence": 0.95}
}
```

All score thresholds use a 0–100 scale. Every level accepts `min`,
`mean`, `pass_rate` and `lower_confidence_bound`. The confidence bound
is the one-sided Wilson lower bound on the proportion of passing inputs.
Set `confidence` between 0.5 and 0.999. Use `minimum_inputs` to
require a sample size at any level. Insufficient or required unscored
evidence fails closed.
The score reducers operate on input scores. Pass-rate reducers and the
confidence bound operate on input verdicts. For example, a task using
`pass_rate` with threshold `100` requires all its row verdicts to pass.

- Rows use the verified evaluator decisions and scores. Weighted means
  use the existing evaluator weights. A row fails when a named
  `require_all` evaluator fails or is absent. A failed or missing named
  `hard_fail_metrics` evaluator is a hard failure for the suite.
- Tasks group declared matrix rows. By default each row is its own task.
  To combine rows, add `task_groups` mapping agent ID to dataset ID to
  task ID to row ID array. Each supplied dataset partition must contain
  every declared row exactly once.
- Datasets reduce task observations. Omit `threshold` to inherit the
  matrix threshold. `score_floor` sets the minimum for every task score.
- Agents reduce dataset observations and use the agent's
  `eval_set_threshold`. For `weighted_mean`, supply positive weights
  keyed by every dataset kind in the suite. The agent's required
  dataset pass rate still applies.
- The cross-agent reducer sets the CI score against `ci_threshold`.
  For `weighted_mean`, supply positive weights for every agent ID.
  The run gate still enforces the declared overall and risk-group pass
  rates.

A hard matrix failure or critical evaluator failure stays binding.
The suite report retains the declared policy, the
`aggregation_fingerprint` of the reducer configuration and resolved task
membership, and each dataset's row, task and dataset observations.
The suite plan fingerprint also binds matrix evaluator weights, matrix
thresholds and agent and CI thresholds. Verify both through the existing
suite replay routes. The v3 and v4 plans also work in ordered sequences
and when a release requires a verified engine suite.
[Historical aggregation requirement](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891) ·
[Verification](results/2026/11-25/suite-aggregation-policy/verification.json)

Validate a policy before running cases with
`open-evals engine suite-aggregation-plan` or authenticated
`POST /v1/suites/aggregation/plan`. Supply `aggregation` and `matrices`.
`matrices` maps agent IDs to arrays of manifest objects containing
`dataset`, `dataset_kind`, `evaluators` with a `name` per entry and
`rows` with the exact row IDs. The response contains
`aggregation_fingerprint` for the compiled policy and task partition.
The command performs no grading. The system worker uses this command for
both archived and registered graph suites.
[System suite policy](system-worker.md#apply-a-declared-aggregation-policy)

For a registered graph suite, `open-evals engine suite-aggregation-bound`
or `POST /v1/suites/aggregation/bound` also accepts `checks`. Each check
contains `system_id`, `dataset_id`, `threshold` and the boolean
`outcomes` for an observed prefix in manifest row order. The engine
returns the compiled policy fingerprint and, if the gate is unreachable,
the index of the first such check, its best possible score, the effective
threshold and the gate reasons. The result is a dispatch decision.
Unobserved rows have no saved evaluation result.

## Execute and verify

```sh
open-evals benchmark run --file suite-plan.json --out suite-report.json
```

The default kind uses `engine suite-run`. The same command accepts
`--kind sources` for a [suite with original judgment archives](#combine-native-matrices-and-imported-judgments),
`--kind sequence` for a [sealed sequence request](#stop-a-sequence-at-its-first-failed-suite),
and `--kind harbor` for an [approved Harbor archive](harbor-results.md#evaluate-and-replay).
Supply the corresponding executor's original JSON request. Use `--file -`
to read it from standard input.
[Local CLI and worker verification](results/2026/11-24/native-file-run-commands/verification.json)

The CLI writes the report and returns status 3 for a completed failing
suite. Invalid input returns 2. Preserve the SHA-256 of the approved plan
encoded with `open_evals_engine.artifacts.encode_artifact`, the same JSON
encoding used by the engine. To verify, submit `record` with the saved report
and `expected_plan_fingerprint` with the separately retained plan hash.

```sh
jq --arg pin "$expected_plan_fingerprint" \
  '{record:.,expected_plan_fingerprint:$pin}' suite-report.json |
  open-evals engine suite-verify -
```

Verification recomputes each matrix and all aggregate gates. The suite
report contains the original evidence plan and the fingerprint of each
native matrix result. Keep it within the dataset owner's access boundary.

For the self-hosted worker send the same JSON to `POST /v1/suites/run` and
`POST /v1/suites/verify` with its bearer token. The worker limits verification
requests to 4 MiB. HTTP 200 includes completed failing decisions.

<a id="combine-native-matrices-and-imported-promptfoo-judgments"></a>

## Combine native matrices and imported judgments

Use schema `open-evals-suite-plan-v2` with the same agents and gate policy.
Each `datasets` entry identifies its source.

| `kind` | Additional fields |
| --- | --- |
| `matrix` | `plan`, containing the native engine plan |
| `promptfoo` | `fingerprint`, `plan_fingerprint` and `instrument_sha256` |
| `openai-evals` | `fingerprint`, `plan_fingerprint` and `instrument_sha256` |
| `judge-scores` | `fingerprint`, `plan_fingerprint` and `instrument_sha256` |

For Promptfoo, the first two hashes identify the approved import report
and its plan. The operator retains `instrument_sha256` for the grader,
rubric and runtime configuration. If a named evaluator spans datasets in
one agent, both its definition and its instrument pin have to match.
The Promptfoo import's `eval_set` must match the agent ID.
[Promptfoo import protocol](promptfoo-import.md)

For OpenAI Evals, use `source.instrument_sha256` from the import report.
The suite verifies it against the saved testing criteria. The import's
`eval_set` must match the agent ID.
[OpenAI Evals archive protocol](openai-evals-archive.md)

For `judge-scores`, use the instrument hash from the report's `plan`.
Its `eval_set` must match the agent ID. A score below an evaluator's
hard floor carries into the suite decision.
[Judge score archive protocol](../python/open_evals_engine/README.md#import-and-gate-archived-judge-scores) ·
[Clous authority suite verification](results/2026/12-02/clous-authority-score-archives/README.md)

Pass `{plan, sources}` to `open-evals engine suite-source-run`. Each key in
`sources` is a required import report fingerprint. For Promptfoo supply
`report` and `export`. For OpenAI Evals or judge scores supply
`report` and `archive`.
Open Evals reimports each source, compares it to the approved report and applies the same
dataset and agent gates. An unavailable required measurement can hard-fail
the suite. Repeated source fingerprints, Promptfoo evaluation IDs and
OpenAI Evals run identities are invalid.

Pass `{record, sources, expected_plan_fingerprint}` to
`open-evals engine suite-source-verify`. The saved suite retains source
references, selected measurements in aggregate gates and their fingerprints.
Keep each original archive and imported report for replay. The
native plans still carry their case evidence.
[Mixed suite plan](results/2026/11-21/mixed-source-suites/plan.json) · [Source files](results/2026/11-21/mixed-source-suites/source-files.json) · [Mixed suite report](results/2026/11-21/mixed-source-suites/suite-report.json)

For the worker, use `POST /v1/suites/sources/run` and
`POST /v1/suites/sources/verify`. The suite plan is limited to 1 MiB.
The run envelope including sources is limited to 4 MiB and verification
allows 8 MiB for the result and the same sources.

## Stop a sequence at its first failed suite

An `open-evals-suite-sequence-plan-v1` names the sequence and lists its
phases in order. Each phase contains a unique `id` and a complete `suite`
plan. Use `strategy: "smart"` for the five historical Clous phases in order
`agent_loop`, `trace`, `thread`, `single_agent`, and `multi_agent`. Use
`strategy: "ordered"` for any one to eight unique phase IDs. Supply the
datasets, row limits and evaluator definitions in each phase's suite.

```sh
open-evals engine suite-sequence-plan sequence-plan.json --out pinned.json
open-evals engine suite-sequence-run pinned.json --out sequence-report.json
```

The plan operation seals the phase order and all supplied suite plans.
Retain its `plan_fingerprint` independently. Each reached phase verifies
and grades its own suite. A `soft_fail` or `hard_fail` stops execution.
The report contains each completed suite's fingerprint and gates, the
stopping phase, and IDs of later phases marked `skipped`. The CLI returns
3 for a completed failing sequence.

A mixed phase requires its original Promptfoo sources when reached.
Add `sources` to the run envelope as an object keyed by phase ID. Each
phase value is the ordinary mixed-suite source map. A skipped phase
requires no sources. Mixed phases consume existing provider exports.

To replay, send `{record, expected_plan_fingerprint}` to
`open-evals engine suite-sequence-verify`. Include the same `sources` for
any reached mixed phases. Verification recomputes the reached suites and
the skipped suffix using the saved plan and checks the entire record.
A verified report retains its original pass or fail decision.

The self-hosted worker accepts the same bodies with its bearer token at
`POST /v1/suites/sequences/plan`, `/v1/suites/sequences/run`, and
`/v1/suites/sequences/verify`. The respective request limits are
1, 4, and 8 MiB. HTTP 200 includes completed failing decisions.
[Verification evidence](results/2026/11-21/sequenced-suites/verification.json)

## Collect one external phase at a time

Use `open-evals-suite-sequence-plan-v2` when a later phase's Promptfoo
export does not exist at approval time. Keep the same phase order and
suite structure. In a mixed suite, keep native `matrix` datasets and use
the following fields for each planned `promptfoo` dataset.

| Field | What to supply |
| --- | --- |
| `collection_id` | A stable identifier unique within the sequence |
| `instrument_sha256` | The approved instrument pin used by mixed suites |
| `manifest` | The Promptfoo import plan fields, including the provider, prompt, evaluator definitions and row manifest, with `source_sha256` omitted |
| `expected.version` | The planned Promptfoo version |
| `expected.config_sha256` | The canonical hash of the expected exported configuration with `outputPath` removed |
| `expected.runtime_sha256` | The canonical hash of the expected exported `runtimeOptions` |
| `expected.cases` | A map from each row ID to the canonical hash of its expected `{testCase, vars}` |

Derive these values from the approved inputs and the target Promptfoo
version's configuration and case format. The plan binds those inputs
before there are scores or export hashes.

```sh
open-evals engine suite-sequence-plan sequence-plan.json --out pinned.json
open-evals engine suite-sequence-schedule pinned.json --out progress.json
```

Scheduling evaluates the reached native prefix. If it reaches a phase
that needs external evidence, the report puts its ID in `next_phase`,
marks that phase `awaiting_sources`, and leaves later phases `pending`.
Collect only the returned phase in the provider runtime under the existing
authorization and budget. Save each original export and independently
retain its canonical hash. Send the pinned plan again with `sources`, a
map from reached phase IDs to maps of `collection_id` to
`{export, expected_export_fingerprint}`.

The engine matches the exports to the predeclared cases, configuration and
runtime, checks each scored assertion against its case, and runs the mixed
suite gates on the imported measurements. Export
fingerprints and Promptfoo evaluation IDs are unique within the sequence.
The first failed phase ends scheduling and marks later phases `skipped`.
Supplying an export from beyond the reached prefix invalidates the request.

The CLI exits 0 when awaiting sources or when the sequence passes, and 3
when it ends in failure. A waiting report has a `null` decision. Replay
either an intermediate or finished report with `suite-sequence-verify`
and the same retained plan fingerprint and source prefix. The replayed
decision and `next_phase` must match the saved report. The self-hosted
worker exposes scheduling at `POST /v1/suites/sequences/schedule` and
uses the existing plan and verify routes.
[Staged collection verification](results/2026/11-21/staged-suite-collection/verification.json) · [Historical sequence requirements](https://app.notion.com/p/369a1ee8bd0680b98bfbc02342805c5a)

### Continue from governed execution receipts

An application that already records authorized evaluation gates can use
a phase suite with schema `open-evals-execution-receipt-suite-v1`, a
`suite_id` and `runs`. Map each reserved execution ID to its retained plan
fingerprint. The sequence uses plan schema v2 and supports up to 32 reserved
executions per receipt phase.

When the phase is reached, the owner adapter reads the terminal run records
through its existing access checks and supplies `sources[phase_id]`. The
value maps every planned execution ID to `{plan_fingerprint,
evidence_sha256, decision}`. Use `pass`, `soft_fail` or `hard_fail`. A phase
passes only when every receipt passes. One hard failure takes precedence
over soft failures and stops later phases. The scheduler checks execution
IDs, plan fingerprints and unique evidence digests across the sequence.

For a version 1 `evaluation_run_result` archive, the host can call
`open_evals_engine.suite_sequences.project_execution_receipt` with the
reserved run ID, approved plan fingerprint, run status and archive.
The projector checks the archive identity and applies the final, agent
and CI gates. A pass requires executed rows, no withheld rows and no
pending review. Supply `archive: null` for a terminal run with no
archive, such as a cancellation. The projector records a hard failure
and hashes the run ID, plan pin and status.

For a CLI or HTTP handoff, supply `run_id`, `plan_fingerprint`,
`status`, `archive` and the independently retained
`expected_evidence_sha256`. Hash the compact UTF-8 JSON with sorted keys.
Preserve the source numeric types, including values such as `88.0`.

```sh
open-evals engine suite-sequence-receipt execution-evidence.json --out receipt.json
```

The bearer-authenticated engine worker accepts the same request at
`POST /v1/suites/sequences/receipt`. The source application authorizes
the read and establishes the archive's identity. Keep raw traces and
attachments with that application. The scheduler records the receipt
decisions and pins and verifies them against the reached plan.
[Clous command and portable verification](results/2026/11-27/clous-staged-receipt/README.md)
