# Open Evals Engine

The standalone Python engine provides deterministic metric execution, evidence
views, evaluation-unit identities, hierarchical gates, calibration, and paired
comparisons. Use it with Python 3.12 or later. Runtime dependencies are empty.

```sh
python3 -m pip install ./python/open_evals_engine
```

```python
from open_evals_engine.evaluators.execution import execute_metric

result = execute_metric(
    "rouge_l", "arrival confirmed", {"reference": "arrival confirmed"}
)
assert result.passed and result.score == 1.0
```

| Modules | Use |
| --- | --- |
| `contracts` | Describe evaluation targets, rows, thresholds, sampling and trace spans. |
| `evidence` | Project each judge's allowed evidence and fingerprint its view. |
| `evaluators` | Resolve canonical metric IDs and run deterministic implementations. |
| `aggregation` | Calculate hierarchical gates and final reports. |
| `calibration`, `comparison` | Compare paired observations, grade stability and evaluate slices. |
| `comparison.release` | Apply absolute, relative and critical-row release gates to paired runs. [Guide](../../docs/release-comparison.md) |
| `comparison.repository_evidence` | Check stored repository execution receipts and prepare an opaque release comparison plan. [Guide](../../docs/release-comparison.md#compare-stored-repository-evaluations) |
| `comparison.flips` | Inspect paired verdict changes and check coverage across evaluator revisions and units. [Worked coverage example](../../docs/release-comparison.md#check-complete-coverage-before-interpreting-a-paired-rate) |
| `calibration.heldout` | Fit a judge threshold and qualify it on disjoint reviewed cases. [Guide](../../docs/heldout-calibration.md) |
| `calibration.paired` | Replay golden-answer controls, numeric drift and label agreement over reserved repetitions. [Guide](../../docs/paired-calibration.md) |
| `candidate_materialization` | Render and fingerprint reviewed prompt, description, and skill candidates. [Guide](../../docs/workspace-improvement-runs.md#materialize-a-reviewed-repository-edit) |
| `candidate_binding` | Bind evaluated content to its reserved checksum and verify it against the reviewed patch. [Guide](../../docs/workspace-improvement-runs.md#materialize-a-reviewed-repository-edit) |
| `calibration.local_preview`, `calibration.source_aliases` | Validate local calibration bindings and render receipt-only previews from reserved runs. [Guide](../../docs/paired-calibration.md#prepare-a-source-preview-from-local-render-receipts) |
| `protocols` | Implement platform adapters for targets, environments, jobs and artifacts. |
| `matrix` | Apply the canonical per-case evidence bindings and 0–100 score conversion. |
| `batching` | Decide whether an ordered evaluation can continue after an observed batch. |
| `gym_contexts` | Expand rows against authorized fixture or perturbation contexts with stable IDs. |
| `gym_episode` | Run bounded environment episodes with deterministic replay, reward and state checks. |
| `artifacts` | Execute and replay a saved deterministic plan through Python, CLI or HTTP. |

`is_core_executable` distinguishes metrics implemented here from metrics that
need a provider or runner adapter. `execute_metric` returns a native 0–1 metric
outcome and raises on unsupported metrics or missing required inputs. Run
contracts and aggregation retain their documented 0–100 score convention.

### Gym contexts

`gym_contexts.apply_gym_contexts(cases, contexts)` creates one case per
base row and context. Set a stable `gym_context_id` on each context so the
derived `row_id` is reproducible. Use a distinct `gym_context_id` for each
variant. The result keeps the base row ID, replaces the active tenant scope,
and marks the case for evaluation artifact storage. An author can set
`data_source: "adversarial"`, identify a perturbation with
`adversarial_behavior`, and optionally supply text as `adversarial_injection`.
The adapter adds that text to the target context.

The caller authorizes and selects contexts before expansion. The nested
`metadata.gym` projection replaces recognized scope IDs with opaque
references and removes recognized identity fields. Only supply fields
approved for that projection. The full case metadata still carries the
caller's scope.

For registered environments, use the [gym episode runner](../../docs/gym-episodes.md)
from Python, the CLI or the self-hosted API.

## Run and replay

```sh
open-evals engine run python/open_evals_engine/examples/deterministic-plan.json --out run.json
open-evals engine verify run.json
open-evals engine report run.json --out report.json
```

The main CLI delegates to the installed Python engine. Set
`OPEN_EVALS_PYTHON` to the Python interpreter that has the engine installed,
or use `python3.12 -m open_evals_engine` directly with the same subcommands.
Use `-` for standard input. Omitting `--out` writes JSON to stdout.
`run` returns status 0 for a passing gate and 3 for a completed failing gate.
An invalid artifact returns 2, and an I/O failure returns 1.

`report` replays a saved matrix and returns an aggregate Markdown summary in
a JSON envelope with the source fingerprint. It includes the gate decision,
score and executed and inconclusive row counts. The sealed run retains the
case content and individual results. A passing gate recommends review.

The [example plan](examples/deterministic-plan.json) grades supplied outputs and
tool traces. It pins the rows, dataset classification, metric specifications,
and thresholds. Optional parameters can bind to case fields, such as
`"observed": "$metadata.latency_ms"`. Optional `applies_when` paths constrain
the rows an evaluator grades. Each result records its metric implementation and
judge-view fingerprint. The artifact includes the plan, ordered sample manifest,
measurements, and row, evaluator, dataset and eval-set gate decisions.
`verify` reruns the complete plan and compares the resulting artifact.

Each matrix row can include an `observation_provenance` JSON object for
execution receipts, such as the capture digest and episode fingerprint.
The row manifest and run fingerprint cover it. Grader inputs and fixed
instrument settings belong in the case fields and `metadata`.
[Release comparison protocol](../../docs/release-comparison.md#prepare-the-evidence)

Use locally authorized inputs. Run records contain the supplied evidence and
belong in the same access boundary as the source data. The worker accepts
static gold, synthetic, adversarial, regression, calibration and benchmark
datasets. Provider-backed evaluators use their own runtime.

### Check literal text

Use `text_equals` for a captured classifier label or exact reply and
`text_contains` for a literal substring. Put the captured string in
`output` and the expected string in `expected`. The evaluator can also
bind `params.reference` to a case field. Both checks preserve case,
whitespace, and Unicode code points. Equality accepts an empty
reference. Containment requires a nonempty reference. Invalid references
produce an unscored execution error. Non-string outputs score zero.
The run records scores of 0 or 100 and pins the core implementation.
`string_equals` and `string_contains` identify the delegated Promptfoo
assertions on existing plans and imports.

```sh
open-evals engine run python/open_evals_engine/examples/literal-text-plan.json --out literal-run.json
open-evals engine verify literal-run.json
```

The example includes failing controls, so `run` returns status 3 and writes
the result. Submit the same plan to `POST /v1/runs` and replay the result
through `POST /v1/runs/verify`.

Use `text_field_equals` or `text_field_contains` for replies captured
inside a structured output. Set `params.path` to the dotted path relative
to `output`, for example `{"path": "output_text"}`. The rest of the
output stays available to other evaluators. A missing field produces an
unscored execution error. A present field of another type scores zero.

### Score a recorded trace span

Use `open-evals-engine-span-plan-v1` with
`unit: {"kind":"trace_span","selector":{...}}` and one or more
deterministic trajectory metrics. The selector applies to every row.
Each row supplies a complete ordered trace of up to 512 events. Events
require a unique string `id` and a string `type`. Use `type: "tool_call"`
for tool invocations, with `name` and optional object `arguments`.
Optional `agent_id`, `phase` and `parent_id` support filtering and causal
selection. Put the same `trace_id` on every event when using a trace ID.

Bounds are inclusive. The engine applies `start_event_id` and
`end_event_id` first, then intersects the nonempty filters
`include_agent_ids`, `include_tool_names`, `include_event_types` and
`phase_labels`. With `include_causal_descendants: true`, descendants of
those events are included in trace order, even outside the bounds.
A selector needs a bound or a filter, and must match at least one event.
A matched span with no tool calls can prove tool absence.

The metrics read only the selected tool calls. Their `trace` parameter
defaults to the selected calls and can be set explicitly to `"$trace"`.
The run stores each row's full source trace fingerprint and the tool
event IDs used for scoring. Replay rebuilds that selection. Release
comparisons and paired calibration pin the selector as part of the
instrument, while reviewed production snapshots verify the entire
source trace before grading its selected calls.

Run and verify the plan through `open-evals engine run` and
`open-evals engine verify`, or the authenticated worker's
`POST /v1/runs` and `POST /v1/runs/verify`.
[Runnable plan, passing and failing controls](../../docs/results/2026/11-25/trace-span-matrix/README.md)

### Check calendar dates and timestamp bounds

`temporal_within` scores a captured date or timestamp against inclusive
`minimum` and `maximum` bounds. Supply at least one bound. Use the
entire output or select a field with `params.path` in a structured
object or JSON string.

Calendar dates use `YYYY-MM-DD` and compare calendar days. Timestamps
use `YYYY-MM-DDTHH:MM:SS` with `Z` or a signed offset such as
`+01:00`. They may include one to six fractional second digits.
Timestamp comparisons use the instant represented by the offset. An
absent, malformed, or wrong-kind output fails the assertion. Mixed or
inverted bounds are configuration errors.
[Python date and time comparison](https://docs.python.org/3.12/library/datetime.html#datetime-objects) ·
[Historical Evals v4 requirement](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891)

The [appointment example](examples/temporal-bounds-plan.json) checks a
calendar-day requirement alongside an instant whose UTC date differs
from its local date.

```sh
open-evals engine run python/open_evals_engine/examples/temporal-bounds-plan.json --out temporal-run.json
open-evals engine verify temporal-run.json
```

The same plan runs through the authenticated worker's `POST /v1/runs`.
[Offline wheel and verification](../../docs/results/2026/11-28/temporal-bounds/README.md)

### Retrieval quality

Place the captured ranking in `metadata.retrieved_documents` in rank order.
For `retrieval_duplicate_rate`, each occurrence after the first of a document
ID counts as a duplicate. The result includes the raw rate in its annotation
and scores `1 - rate` so that higher scores indicate better rankings. A
captured empty ranking has zero duplicates. Use a coverage or recall gate
when the system must return results.

`retrieval_freshness` uses reviewed dates keyed by document ID, an explicit
`as_of` date and an inclusive `max_age_days` limit. Supply dates as
`YYYY-MM-DD`. Each distinct ID counts once, so repeating a current document
cannot mask an old one. A captured empty ranking scores zero. The metric
reports an execution error for missing or future dates in the measured ranking.
Both metrics accept an optional positive integer `k` for a top-k prefix and
report an execution error when the ranking is missing.

The example grades a ranking with one repeated result and two distinct
documents, one exactly 30 days old and one 31 days old. Its 0–100 scores are
66.6667 for distinctness and 50 for freshness. The run records a failed
decision at exit status 3, and the replay verifies the resulting artifact.
[Example plan](examples/retrieval-quality-plan.json) · [Evals v4 retrieval requirements](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891)

~~~sh
open-evals engine run python/open_evals_engine/examples/retrieval-quality-plan.json --out retrieval-run.json
open-evals engine verify retrieval-run.json
~~~

Submit the same plan to the authenticated worker's `POST /v1/runs`.
Replay the returned artifact with `POST /v1/runs/verify`.

### Evaluate captured embeddings

Use `embedding_cosine_from_vectors` to score a captured text pair.
The evaluator binds both UTF-8 texts and a single embedding
configuration to the retained vectors. It reports the raw cosine in
the result annotation. The gate uses the positive cosine on its 0–100
scale, with negative cosine mapped to zero. Missing or invalid evidence
leaves the metric unscored.

The OpenAI capture command sends one batch containing the answer and
reference. It requests float vectors, checks the returned model and
matches the vectors by response index. The capture file includes the
model, dimensions, request ID, token count, text digests and vectors.
Use it for an authorized pair and keep it in the evaluation's evidence
store. [OpenAI Embeddings API contract](https://developers.openai.com/api/reference/resources/embeddings/methods/create)

Create `capture.json` with this structure. The operator supplies the
exact approved model ID, supported dimension and SHA-256 of the
reviewed model configuration or deployment manifest.

~~~json
{
  "schema": "open-evals-embedding-capture-v1",
  "binding": {
    "provider": "openai",
    "model": "approved-embedding-model",
    "dimensions": 1536,
    "revision_sha256": "<reviewed configuration SHA-256>"
  },
  "output": "The transfer is confirmed for Friday.",
  "reference": "Friday transfer confirmed."
}
~~~

With `OPENAI_API_KEY` set for the approved account, run the capture
once to a fresh file. In the native matrix, use the exact captured texts
as the row's `output` and `expected` and place the returned object in
`metadata.embedding_receipt`. Set the evaluator's `params.binding` to
the independently retained approved binding.

~~~sh
open-evals engine embeddings-capture capture.json --execute --out embedding-receipt.json
open-evals engine run matrix-plan.json --out semantic-run.json
open-evals engine verify semantic-run.json
~~~

The matrix and replay also run through `POST /v1/runs` and
`POST /v1/runs/verify`. An operator using a local model can supply
the same receipt shape with its own provider, model, revision pin and
request ID. Both vectors must be from that configuration and measure
the two named texts in the same embedding space.

For a paired scenario study, the capture command can select a gate
and arm from a pinned study projection. Use `embeddings-assemble-study`
to check the complete receipt map offline before study collection.
[Study capture and assembly commands](../../docs/scenario-campaigns.md#prepare-embedding-inputs-from-the-approved-arms)

### Evaluate retrieval and citation evidence

For retrieval metrics, put the captured ranked document IDs in the row's
`metadata.retrieved_documents`. Supply `metadata.relevant_documents` for
recall, precision, hit rate, reciprocal rank and average precision. For
graded nDCG use `metadata.relevance_labels` with finite nonnegative gains
keyed by document ID. Set `k` to a positive integer when comparing a fixed
rank cutoff. The ordinary evaluator `params` can bind equivalent fields
from another captured schema.

For `retrieval_citation_coverage`, supply the extracted citation IDs in
`metadata.cited_documents` and the captured ranking separately. Coverage
counts citations that match a retrieved ID. Claim support is a separate
groundedness measure.

For `retrieval_unauthorized_rate`, supply the approved IDs for that request
in `metadata.authorized_documents`. One retrieved ID outside that list
hard-fails the run regardless of the average score. An explicit empty
ranking is valid evidence of a retrieval that returned no documents.
Missing or malformed evidence for an applicable check leaves that check
unscored and hard-fails the run, including row-batched consumer runs. Other
rows can still report their measured scores. When retrieval supplies the only
measurements and all are missing, the terminal report blocks with a null score.

These metrics use the same `open-evals engine run` and `POST /v1/runs`
entry points and replay through `verify` or `POST /v1/runs/verify`.

### Provider-backed results

Use the [Promptfoo import and replay protocol](../../docs/promptfoo-import.md)
to apply engine gates to completed Promptfoo JSON exports.
For a local instrument, use `open_evals_engine.promptfoo_runner` with a
host-approved executable and rendered Promptfoo YAML. Reserve an attempt with
`prepare_promptfoo_run_directory`, then pass its path, explicit environment
and cache policy to `run_promptfoo`. The result keeps the engine's normalized
rows, reported usage and bounded diagnostic tails. Failed assertions can
produce a completed instrument result and are evaluated against the sealed
row manifest and gates. Each retry preserves the earlier attempt's files.

Use `open_evals_engine.provider_profiles.resolve_provider_profile` to
validate a provider before rendering the Promptfoo configuration. The host
supplies lookups for its default profiles, registered profiles, and model
capabilities. For a custom transport, the host also supplies its Promptfoo
provider ID. The resolver returns the spec, requested-model attribution, and
fingerprint used to distinguish configurations in the runtime provider cache.
[Clous compatibility rehearsal](../../docs/results/2026/11-25/clous-provider-profiles/README.md)

`open_evals_engine.promptfoo_config.PromptfooConfigBuilder` builds the
configuration from an eval contract and its rows. Supply the provider resolver,
the rubric compiler, and the pinned Promptfoo version. The builder selects the
registered assertion for each applicable metric and fingerprints the compiled
grading contract. Python assertions require an explicit host isolation check.
The host can serialize the resulting configuration to YAML for the runner.
[Clous configuration replay](../../docs/results/2026/11-25/clous-promptfoo-config/README.md)

`open_evals_engine.promptfoo_evaluation.PromptfooEvaluationRunner` runs a
contract through that builder and the local Promptfoo executable. Supply the
trusted executable arguments, attempt directory, serializer, and callbacks
for the working directory and environment. It checks the runtime version
against the builder's pin and records the config and terminal result. Each
retry has its own directory. Calibration and certification disable cache
reuse.
[Clous execution replay](../../docs/results/2026/11-25/clous-promptfoo-evaluation/README.md)

To evaluate a pinned set of rows with your own target or grader, use
`open_evals_engine.batch_execution.execute_row_batches`. Supply the ordered
cases, evaluator contract, stop policy, and target and grader callbacks.
The engine reconciles provider output against the row and evaluator manifest,
adds deterministic metrics, and applies the budget to combined target and
grader usage. The host controls authorization, redaction, and persistence.
A cancelled batch retains the previously completed prefix.

Use `open_evals_engine.batch_reporting.finalize_batched_run` with that
execution result and the same manifest and contracts. It returns the
terminal verdict, evaluator and release gates, and the executed and unrun
row IDs. Supply the shadow evaluator selection and any local-only coverage
from the sealed plan so those constraints carry through to the verdict.

Use the [OpenAI Evals archive protocol](../../docs/openai-evals-archive.md)
to replay saved provider output items under a pinned local gate policy.

Use a [multi-dataset suite](../../docs/multi-dataset-suites.md) to compose
native deterministic matrices and apply agent, risk-group and CI gates.
Use a [sequenced suite](../../docs/multi-dataset-suites.md#stop-a-sequence-at-its-first-failed-suite)
to run several suite gates in order and stop at the first failed phase.
Use a [change-impact report](../../docs/change-impact.md) to select model
evaluations and judge calibrations from a declared repository diff.

### Validate an evaluation run spec

`open-evals engine run-spec-validate spec.json` and
`POST /v1/run-specs/validate` accept the same `eval_run_spec` version 1
document. Both return a normalized spec and its preview fingerprint.
For example, comma-separated row IDs become an ordered array. The
preview checks the target-kind options, execution controls, stop policy
and typed metadata.

In Python, load JSON with `EvalRunSpecV1.load(path)` or pass the
application's decoder as `yaml_loader`. Apply explicit caller overrides
with `overrides`. After resolving and authorizing the target, dataset
revision and evaluator catalog, call `build_eval_run_plan` with the
resolved dataset and provider version to construct the immutable run
snapshot. The same builder is exercised against Clous plans.
[Clous source parity](../../docs/results/2026/11-25/clous-run-spec-parity/README.md)

### Validate a saved plan against its binding

Use `open_evals_engine.bound_run_plan.validate_bound_run_plan` to check a
resolved plan loaded from storage. Pass the expected adapter, row limit,
dataset name, kind and fingerprint, calibration flag and evaluation-set
name from the authoritative run and dataset records. The validator checks
the execution and sampling fields, the single dataset reference, and the
selected evaluation unit. It raises `BoundRunPlanError` with a stable
`code`, its owning `field`, and a `member` for an invalid nested value.

The default unit vocabulary uses `thread`. Applications with an older
saved vocabulary can supply `unit_kinds`. Clous passes the vocabulary
from its model and maps each error code to the existing translated
message. [Clous validation parity](../../docs/results/2026/11-25/clous-bound-run-plan/README.md)

At submission, use `open_evals_engine.run_admission.validate_run_admission`
with the host's evaluation-set lookup, trusted dataset revision pin and
supported execution versions. It checks the stop policy, provider, adapter,
grader, calibration, evaluator selection and sampled row IDs. The returned
copy clears the submitted fingerprint so the host can seal the plan. Invalid
plans raise `RunAdmissionError` with a stable code for host error mapping.
[Clous admission rehearsal](../../docs/results/2026/11-25/clous-run-admission/README.md)

### Stop a matrix between batches

Use `open-evals-engine-batched-plan-v1` with a `stop_policy` object. The
ordered `rows` array determines batch order. The schema accepts the usual
matrix fields and an optional `eval_set_version` pin.

```sh
open-evals engine run python/open_evals_engine/examples/batched-plan.json --out batched-run.json
open-evals engine verify batched-run.json
```

Set `batch_size` and `warmup_rows` to positive integers. Both default to 30.
`zero_pass_stop` stops a run with no passes after warmup and
`math_early_stop` stops when even passing every remaining row would fall
short of `threshold`. Both switches default to true. An optional
`max_failure_rate` stops at the configured fraction, or at the equivalent
percentage when the number is greater than 1.

The report retains the full sample manifest, the executed row IDs, the
unexecuted row IDs and `batch_progress` with the stopping reason. A stopped
matrix returns `hard_fail` and carries that decision into a suite. Release
comparison and calibration require complete matrices. The example observes
two of five rows, one of which passes, so the highest possible pass rate is
80 against the required 90. Its CLI run exits 3 and saves the report.
[Example plan](examples/batched-plan.json) · [Verified report](../../docs/results/2026/11-21/batched-matrix/matrix-record.json)

The worker accepts the same plan and report on `POST /v1/runs` and
`POST /v1/runs/verify`. The native matrix spends zero provider tokens and
USD. Set `max_cost_usd` or `max_tokens` to zero to stop before the first batch.
Python provider adapters can call `EvalStopPolicy.start`, then feed the
resulting `RowBatchProgress.record_batch` observed counts and usage after
each batch. Check `can_continue` before dispatch. Reaching an enabled budget
stops the next batch, exceeding it withholds the run even on its final
batch, and missing usage with an enabled budget withholds the run.

### Resume a native matrix from a saved batch

Use `matrix-batch-plan` to validate a batched matrix plan and retain its
`plan_fingerprint`. Then give `matrix-batch-step` an object with the original
`plan`, the retained `expected_plan_fingerprint`, `max_batches`, and
`resume: null` for the first step. Each step grades at most `max_batches`
new batches and applies the plan's stop policy after each batch.

```sh
open-evals engine matrix-batch-plan batched-plan.json --out batch-pin.json
open-evals engine matrix-batch-step first-step-request.json --out step-1.json
```

A `pending` response carries a `checkpoint` with the completed measurements
and batch progress. Save it and retain its fingerprint separately. To resume,
send the same plan and put `checkpoint` and `expected_fingerprint` inside
`resume`. The engine checks the evaluator versions, restores progress and
starts grading the next batch. Work after the last saved checkpoint must
be repeated if interrupted.

A `completed` or `stopped` response carries the ordinary matrix `record`.
Pass that record to `open-evals engine verify` for an independent replay of
the measurements. Use authenticated `POST /v1/matrix/batches/plan` and
`POST /v1/matrix/batches/step` to perform the same operation in a worker.
This workflow grades provided outputs with native metrics.

[Batch continuation and full replay verification](../../docs/results/2026/11-21/native-matrix-checkpoints/verification.json)

### Cancel a saved matrix checkpoint

Give `matrix-batch-cancel` the original plan, its retained
`expected_plan_fingerprint` and the same pinned `resume` object used
to continue. Omit `max_batches`. The command seals the saved measurements
and leaves the pending rows unexecuted.

```sh
open-evals engine matrix-batch-cancel cancel-request.json --out cancelled.json
jq .record cancelled.json | open-evals engine verify -
```

The command returns status 3 with a `cancelled` response and a
`hard_fail` record. Its stop reason binds the source checkpoint fingerprint.
The verifier independently reproduces the measured prefix. The bearer
worker accepts the same request at `POST /v1/matrix/batches/cancel`.
[Local verification](../../docs/results/2026/11-24/matrix-cancellation/verification.json)

### Prepare outputs through a host adapter

Use `open_evals_engine.target_execution.materialize_target_outputs` to
prepare evaluation cases before grading. Pass the target kind and a
callable for the adapter selected by your application.

```python
from open_evals_engine.target_execution import materialize_target_outputs

cases_with_outputs = materialize_target_outputs(
    cases,
    target_kind="invoke_platform_target",
    invoke=invoke_registered_target,
    should_cancel=cancel_requested,
)
```

The engine returns existing outputs unchanged. Historical and provided
cases require an existing output. For a live target, it checks
cancellation before each row and records the invocation's latency,
reported usage and fallback status. It keeps a supplied case trace or
uses the adapter's trace when the case has none. The host supplies
adapter selection, authorization and persistence policy.

Use `frontend_operation_evidence` when a host wraps attempted JSON in a
typed response. It exposes raw fallback text to structural graders and
records the model, provider and usage. Include the case's output,
metadata and trace in a matrix plan to grade it with
`open-evals engine run` or `POST /v1/runs` and replay the saved record.

For HTTP targets, use `external_target_payload` to build the request from
an authorized, redacted case. It supports plain JSON and frontend operation
envelopes, including cases that already supply an operation. It keeps the
host's evaluation-only storage flag in the forwarded metadata.
`external_target_output` projects the returned JSON into the case output.

`post_target_with_retry` retries the host's single-request sender for
transient connection failures and HTTP statuses. It honors numeric
`Retry-After` headers, otherwise uses exponential backoff, and stops at the
configured attempt limit. The sender authorizes the destination on each
attempt and supplies the credentials, timeout and redirect policy. It
must disable automatic redirects so that the engine can reject a 3xx
response before another request is sent.

## Pin an engine distribution

`distribution-pin` checks a local wheel's metadata and RECORD entries,
then writes the wheel SHA-256 and every Python file's SHA-256. Keep the pin
with the artifact reviewed for deployment. Compare the wheel SHA-256 at
download or installation time.

```sh
open-evals engine distribution-pin "$engine_wheel" --out engine-pin.json
OPEN_EVALS_PYTHON="$deployed_python" open-evals engine distribution-attest engine-pin.json
```

Run attestation with the application's own interpreter. It checks the
distribution version, installed metadata and source bytes. It also checks
that the imported engine modules resolve inside that distribution. Record
the returned `source_sha256` with repository evaluation instrument evidence.

For a deployment that installs an approved wheel directly, use
`--require-wheel-receipt` to also check the SHA-256 in the installer's
`direct_url.json` and include `wheel_sha256` in the result.

```sh
"$deployed_python" -m open_evals_engine distribution-attest engine-pin.json \
  --require-wheel-receipt
```

Supply the exact wheel path or URL to the installer so it records the
archive origin and SHA-256. The strict check requires that receipt in
addition to exact installed metadata, source bytes and import paths. The
receipt includes the archive hash in the verification result and omits the
installation URL. [Python packaging installer provenance](https://packaging.python.org/en/latest/specifications/direct-url/)

Pass the same pin to `serve --distribution-pin engine-pin.json` to
verify wheel provenance before the built-in HTTP worker starts. Custom
WSGI hosts can use `create_app(token, distribution_pin="engine-pin.json")`.
The check covers both the server interpreter and the child environment
that will evaluate requests. The authenticated capabilities response exposes
the verified hashes for comparison with the deployer's independently retained
wheel SHA-256. [Check the remote worker](../../docs/self-hosted-workers.md#verify-the-engine-wheel-at-startup)

For a Clous source checkout, the compatibility check inventories current
consumer imports and compares their vendored core modules with the
portable source. Pass `--wheel` to require that the wheel contains the
exact current engine sources. The program returns status 3 for a wheel
with missing, extra or changed modules.

```sh
PYTHONPATH=python/open_evals_engine/src python3.12 -B \
  python/open_evals_engine/tests/check_clous_engine_cutover.py \
  --clous-root "$clous_checkout" --wheel "$engine_wheel"
```

### Match a wheel to reviewed source

Freeze the module inventory before a build. The source lock includes each
package file, the declared distribution version and the hashes of
`pyproject.toml` and `README.md` for build review. Keep it with the source
that was reviewed.

```sh
open-evals engine distribution-source-pin python/open_evals_engine --out engine-source-lock.json
open-evals engine distribution-match-source engine-source-lock.json \
  --wheel "$engine_wheel" --out engine-pin.json
```

The second command verifies the wheel's RECORD and checks that its module
inventory and version match the retained lock. Use the resulting pin to
attest the installed runtime separately.

### Attest a source deployment

Use `distribution-source-attest engine-source-lock.json` with the source
project's `src` directory on the interpreter's `PYTHONPATH`. The receipt
identifies the loaded package and contains the canonical source lock hash.
Retain that hash independently before starting the worker with
`serve --source-lock engine-source-lock.json`.
[Source worker setup and checks](../../docs/self-hosted-workers.md#verify-the-engine-source-at-startup)

## Self-host the engine API

Set `OPEN_EVALS_ENGINE_TOKEN` to an operator-managed token of at least 32 ASCII
characters. Start a loopback server with `open-evals engine serve --port 3217`.
Set `--max-jobs` to allow one to eight simultaneous jobs. The default is
one. Capability requests stay available while job slots are occupied.

```sh
curl --fail-with-body -sS http://127.0.0.1:3217/v1/runs \
  -H "Authorization: Bearer $OPEN_EVALS_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary @python/open_evals_engine/examples/deterministic-plan.json > run.json
curl --fail-with-body -sS http://127.0.0.1:3217/v1/runs/verify \
  -H "Authorization: Bearer $OPEN_EVALS_ENGINE_TOKEN" \
  -H "Content-Type: application/json" --data-binary @run.json
curl --fail-with-body -sS http://127.0.0.1:3217/v1/runs/report \
  -H "Authorization: Bearer $OPEN_EVALS_ENGINE_TOKEN" \
  -H "Content-Type: application/json" --data-binary @run.json
```

For custom infrastructure, mount
`open_evals_engine.worker_api.create_app(token, max_active_jobs=2)`
in a production WSGI server. The job limit applies independently to each
application instance. Use TLS and request limits at the ingress, and scope the token
to the deployment. The API executes bounded worker processes and returns the
same artifact as the CLI. HTTP 200 includes both passing and failing gates.
Invalid plans and modified records return HTTP 422. Clients own artifact
storage and can pass the same record to either verification entry point.

Use `open-evals workers check engine` to inspect the enabled API routes
from the calling host before submitting cases. [Self-hosted worker checks](../../docs/self-hosted-workers.md)

The [workspace engine API](../../docs/workspace-engine-runs.md) uses this
worker for saved dataset versions and persists the resulting artifact in
Open Evals.

`open-evals engine validate-evaluators evaluators.json` accepts a JSON object
with an `evaluators` array. The same validation is available at
`POST /v1/evaluator-sets/validate`. In a version 2 plan, `eval_set_version`
records the saved set identity, fingerprint and validated implementations.
The engine checks those implementations against its local registry before
execution. Both version 1 and version 2 run artifacts replay with `verify`.

Use the snapshot commands to bind a reviewed production cohort to exact
provided outputs and replay its local evaluation.
[Reviewed production snapshots](../../docs/production-snapshots.md)

## Prepare a pinned dataset

Use the engine to turn a fixture dataset into matrix rows before running
targets or graders. Supply the original JSON, JSONL, CSV, XLSX or YAML file and
its SHA-256 in the request. Each row uses the case fields `input`, `output`, `expected`,
`context`, `history`, `trace` and `metadata`, with optional `id`.

```sh
source_sha=$(shasum -a 256 cases.jsonl | cut -d ' ' -f 1)
jq -n --rawfile source cases.jsonl --arg sha "$source_sha" '{
  schema: "open-evals-dataset-preparation-request-v1",
  dataset: {name: "example", kind: "synthetic_seed"},
  source: {format: "jsonl", text: $source, sha256: $sha},
  target_scope: null,
  include_golden_output: false
}' > preparation-request.json
open-evals engine dataset-prepare preparation-request.json --out prepared.json
```

Set `target_scope` to `single_message`, `message_response_pair`, `agent_loop`,
`trace`, `conversation`, `single_agent` or `multi_agent` to prepare cases for
that evaluation unit. Agent-loop expansion retains the original case ID and
loop index in row metadata. The engine assigns unique `row_id` values and
fingerprints the ordered rows. Use `rows` in a matrix plan. If the dataset
is `golden`, supply separately captured target outputs before scoring. Its
expected answers appear only with `include_golden_output: true` and an
approved provenance state in the pinned source.

Retain the verified preparation `fingerprint` alongside the original
request. Reproduce it with `dataset-verify`, passing an object with the
original `request` and `expected_fingerprint`. The authenticated HTTP routes
are `POST /v1/datasets/prepare` and `POST /v1/datasets/verify`. Preparation
accepts up to 1 MiB per request and 1,024 rows before and after projection.

### Import tabular fixtures

For CSV, set `source.format` to `csv` and use the original UTF-8 file as
`source.text`. Set `source.delimiter` to `";"` or `"\t"` for semicolon or
tab separators. The default is a comma. Hash the original bytes, including
any BOM and line endings.

For XLSX, use `{ "format": "xlsx", "base64": "...", "sheet": "Eval Cases",
"sha256": "..." }` as `source`. Hash the workbook bytes before base64
encoding. The engine reads literal values from the named worksheet and
rejects formula cells, error cells, encrypted archives and unsafe XML.
Use text cells for displayed identifiers and dates because Excel number
formats are presentation instructions. [SpreadsheetML cell types](https://learn.microsoft.com/en-us/office/open-xml/spreadsheet/working-with-sheets)

The first row supplies headers and must include `input`. Headers may use
title case and `Expected Output` maps to `expected`. Put JSON objects in
`metadata` cells and JSON arrays in `history` and `trace` cells. Other CSV
cells remain strings by default. XLSX preserves the literal cell types.
Use `source.json_columns` to parse any of `input`, `output`, `expected` and
`context` as JSON. Blank cells omit the field. Specify `json_columns: ["input"]`
for spreadsheet exports with structured JSON inputs. The verified artifact
records the format, source digest, selected sheet or delimiter, and JSON
columns. Golden reference approval and historical-data rules apply to both
formats.
Use the reviewed snapshot workflow for production samples and archived
executions.
[Tabular fixture verification](../../docs/results/2026/11-21/tabular-dataset-preparation/verification.json)

### Import YAML fixtures

Set `source.format` to `yaml` and send the original UTF-8 file as
`source.text`. Hash its bytes before embedding it in the request. Use one
document containing a sequence of case mappings. Nested objects, arrays,
and block strings work in the case fields. Plain JSON numbers and the
literals `true`, `false`, and `null` are typed. Quote values such as
`"false"` or `"42"` to preserve them as strings. Plain dates and identifiers
with leading zeroes stay strings.

YAML preparation and verification use the optional `yaml` extra of
`open-evals-engine`. For a source worker, point `OPEN_EVALS_PYTHON` to an
interpreter with PyYAML 6 installed. The decoder rejects anchors, aliases,
explicit tags, duplicate keys, and multiple documents. The same row,
projection, provenance, and golden reference rules apply.
[PyYAML parser documentation](https://pyyaml.org/wiki/PyYAMLDocumentation) ·
[YAML example and verification](../../docs/results/2026/11-25/yaml-dataset-preparation/README.md)

To retain a verified preparation in a workspace, use
`engine dataset-workspace-draft` or the authenticated
`POST /v1/datasets/workspace-draft` endpoint. They return the workspace
draft for the supplied destination and the verified preparation pin.
[Save the draft and export inputs](../../docs/datasets-and-benchmarks.md#save-a-prepared-fixture-in-a-workspace)

## Draft a synthetic evaluation dataset

Use the engine to plan synthetic inputs, send the planned prompt through
your provider, and materialize the saved response as a `synthetic_seed`
dataset source. The engine requires an exact count of valid draft rows.

```json
{
  "schema": "open-evals-synthetic-input-request-v1",
  "target_slug": "support/chat",
  "count": 2,
  "scenarios": [{"locale": "es", "case": "account status follow-up"}],
  "persona": "support customer",
  "red_team": false,
  "multi_turn": true,
  "seed": "support-draft-1"
}
```

1. Run `open-evals engine synthetic-inputs-plan request.json --out plan.json`
   and retain the plan fingerprint separately. The plan includes the
   instructions and prompt to submit to your provider.
2. Save the reply and its SHA-256. Run
   `open-evals engine synthetic-inputs-materialize materialization.json`
   with an object containing `plan`, `expected_plan_fingerprint` and
   `response` with `text` and `sha256`. The worker exposes the same operations
   at `POST /v1/datasets/synthetic/plan` and `/materialize`.
3. Pass the returned `source` object to `dataset-prepare` with
   `dataset.kind` set to `synthetic_seed`. This assigns stable row IDs.
   Generated drafts carry synthetic provenance and have no reference answers.

Add `scenario_source` to append a pinned scenario catalog after the inline
`scenarios` array. Use `[]` for a table-only plan. CSV catalogs use
`{format, text, sha256, delimiter}` and XLSX catalogs use
`{format, base64, sha256, sheet}` with the same encoding and hash rules as
tabular evaluation fixtures. Scenario headers describe the case in your own
terms, for example `situation`, `language` and `expected_behavior`. The
synthetic request supports up to 128 total scenarios and a 64 KiB JSON
envelope. Materialization re-reads the sealed catalog and reconstructs the
planned prompt before accepting the provider reply.

[CLI and HTTP verification](../../docs/results/2026/11-21/synthetic-inputs/verification.json)
· [Scenario catalog verification](../../docs/results/2026/11-21/scenario-table-plans/verification.json)

## Replay an ordered agent chain

Use `agent-chain-plan` to seal a case with its `row_id`, initial `input`,
and ordered `agents` under schema `open-evals-agent-chain-plan-v1`. Keep
the plan fingerprint with the execution receipt.

For `agent-chain-replay`, submit `plan`, `expected_plan_fingerprint`
and `observations`. Each observation records `step` (zero-indexed),
`agent_id`, the exact text `input`, `output` (text or null), `status`,
and `conversation_id` (identifier or null). The engine verifies that
each step received the preceding non-empty output, or the initial input
when every reply so far was empty. It carries empty replies and their statuses
into the trace.

```sh
open-evals engine agent-chain-plan chain.json --out chain-plan.json
open-evals engine agent-chain-replay archive-request.json --out chain-replay.json
```

The worker provides `POST /v1/agent-chains/plan` and
`POST /v1/agent-chains/replay`. Include the returned `case` in a matrix
plan. Its trace names ordered steps as `agent:<id>`, which can be graded
with `trajectory_tool_sequence` and `trajectory_step_count`. Replay uses
archived observations. The Python `run_ordered_agent_chain` interface
accepts an invoker for execution in the host's own runtime.

[CLI, HTTP and trajectory verification](../../docs/results/2026/11-21/ordered-agent-chains/verification.json)

### Bind archived chains to a scored matrix

Use `agent-chain-matrix` with a request under schema
`open-evals-agent-chain-matrix-request-v1`. Put the ordinary matrix
settings in `matrix` and omit `rows`. For each entry in `chains`,
provide the original replay request as `source` and the independently
retained replay fingerprint as `expected_replay_fingerprint`. An optional
`expected` value pins a reference answer for the native evaluators.

The command returns a native `plan` and its `plan_fingerprint`. Each
row's `observation_provenance` holds the chain plan, observations, and
replay fingerprints. The archived inputs, outputs and trace populate
the rows in the declared order. The native matrix checks for duplicate
row identities and applies the configured evaluator and run gates.

```sh
open-evals engine agent-chain-matrix selection.json --out prepared.json
jq '.plan' prepared.json > plan.json
open-evals engine run plan.json --out run.json
open-evals engine agent-chain-matrix-verify proof.json --out receipt.json
```

For `proof.json`, include the original selection as `request`, the
native run as `record`, and the retained run pin as
`expected_record_fingerprint`. Verification reconstructs the exact
matrix from the original archives and replays its grading. A valid
receipt preserves the native decision, including a failed gate. The
receipt scope is `archived_observations`.

The authenticated engine worker exposes `POST /v1/agent-chains/matrix`
and `POST /v1/agent-chains/matrix/verify`. The existing native run and
report commands consume the prepared matrix and its record.
[Replay and release comparison](../../docs/results/2026/11-25/agent-chain-matrix/README.md)

## Draft dataset candidates from an evaluation or bug archive

Run `open-evals engine dataset-candidates request.json` or send the request
to authenticated `POST /v1/datasets/candidates`. Use schema
`open-evals-dataset-candidates-request-v1` and set `target_slug`,
`dataset_kind` (`golden` or `adversarial`), `selection` (`passed`,
`failed`, or `both`), `min_score` and `limit` (a per-group limit or
`null`). `dataset_name` can override the generated group name.

- For a native matrix run, provide `source` with `kind: "run"`, the full
  `record`, and its independently retained `expected_fingerprint`. The
  engine replays the run before selecting scored rows. `min_score` applies
  to passing rows. It skips rows with no output or unusable metrics.
- For a Promptfoo archive, provide `kind: "promptfoo"`, the original
  `export`, its imported `report`, and both retained pins
  `expected_plan_fingerprint` and `expected_fingerprint`. The engine
  reimports the export, then selects scored rows in manifest order.
  Include the case `input` in `testCase.vars` or `vars` and the observed
  answer in `response.output`. The engine requires agreement when both
  variable maps specify the same case field. It projects only known case
  fields, the observed output, and source provenance.
- For a bug file, set `selection` to `both` and provide `source` with
  `kind: "bugs"`, `format` (`json` or `jsonl`), the original UTF-8
  `text` and its `sha256`. Each case includes `input` and can include
  a bug ID, observed `failed_output`, and an authored `expected` answer.
  A case with `target_slug` must match the request.

Each result group reports how many candidates it considered and returns
canonical case rows with `provenance: "candidate"`. A passing observed
output can be a proposed golden answer. Failed golden candidates preserve
an authored reference when available and otherwise flag that a reviewer
needs to supply one. Use the reviewed revision workflow to approve rows.

[Candidate selection and replay verification](../../docs/results/2026/11-21/dataset-review-candidates/verification.json)
[Promptfoo archive verification](../../docs/results/2026/11-25/promptfoo-dataset-candidates/README.md)

### Rank candidates by one evaluator

Use `open-evals-dataset-candidates-request-v2` with the same command or
HTTP route. Add `ranking` with the evaluator name from the source plan
and the percentage in basis points. For a 1% tail, use
`"ranking": {"evaluator": "quality", "fraction_basis_points": 100}`.

- For a golden draft, set `selection` to `passed`. Rows must pass their
  row gates and meet `min_score` on the named evaluator. Higher scores
  rank first.
- For an adversarial draft, set `selection` to `failed` or `both`. The
  `failed` filter requires failure on the named evaluator. Lower scores
  rank first. When including passing rows, `min_score` still applies to
  those rows. Authored bug cases use the version 1 request.

The engine ranks rows after replaying the source evidence. Rows need
a present output and a conclusive numeric decision for the named
evaluator. The engine rounds up the fraction of eligible rows, orders
ties by row ID, and applies `limit` after ranking. The version 2 result
includes the eligible count, the quota before applying `limit`, and
each selected evaluator score. Submit the full request and draft
fingerprint through the reviewed revision workflow to approve a subset.
[Ranked candidate examples and checks](../../docs/results/2026/11-26/ranked-dataset-candidates/README.md)

### Rank several archives as one cohort

In the version 2 request, set `source.kind` to `cohort`. Its `members`
array holds 2–16 complete and independently pinned `run` or
`promptfoo` source objects in the formats above. All members must use
the same archive kind, dataset, evaluation definitions, gates and row
evaluator scope.
Promptfoo members also bind the same provider and prompt IDs. The
existing request limit still applies to the whole cohort.

The engine replays each member and rejects duplicate archive
fingerprints, overlapping row IDs and native runs that left rows
unexecuted. It computes one quota over the pooled eligible rows before
applying `limit`. Reordering members preserves the cohort and draft
fingerprints. Each proposed row carries its own source run fingerprint.
The draft also records the sorted member fingerprints and instrument
fingerprint. The same reviewed revision command replays the cohort
before approving rows or preparing a workspace draft.
[Cohort replay and review evidence](../../docs/results/2026/11-26/ranked-dataset-cohorts/README.md)

### Rank results from a system binding

Use the version 2 candidate request with the system ID as
`target_slug`, the graph check ID as `ranking.evaluator`, and a
source in this shape.

```json
{
  "kind": "system",
  "expected_binding_fingerprint": "<independently retained binding SHA-256>",
  "output_id": "final-reply",
  "members": [
    {"artifact": "<original system artifact object>", "expected_fingerprint": "<retained artifact SHA-256>"}
  ]
}
```

Supply up to 100 archived cases from the same system binding. Choose
one declared graph output and the exact path evaluated by the selected
check. Omit `output_path` when the check receives the complete output.
If it evaluates a field, set `output_path` on the source to the check's
path, for example `["messages", 0, "text"]`. The draft includes just the
value at that path, with the output ID and path in the row provenance.
For semantic checks, the path must match one of the explicit evidence
sources. The archived score can also reflect other evidence that the
judge received. For `equals` or `same_value`, use the primary `source`.
A declared handoff can identify the same value from its producing
node. Execution-only checks such as timing and tool counts cannot
supply the ranking score for an exported answer.

Duplicate case IDs or inputs, a different binding, and any member that
fails replay reject the request. Semantic checks use the archived judge
score. Structural checks use 100 for a pass and 0 for a failure. Cases
with an unavailable selected or required check, an infrastructure
failure, or a missing selected value do not enter the ranking. A golden
candidate must pass both the graph gate and the selected check. The
draft keeps the selected input and value, the check score and the source
run fingerprint. Graph events, other output fields and judge rationale
stay in the original archives.

```sh
open-evals engine dataset-candidates request.json --system-verifier "$(command -v open-evals)" --out draft.json
```

Use the same trusted verifier option with `dataset-revision-prepare`,
`dataset-revision-verify` and `dataset-revision-workspace`. Each
operation replays the original system archives before using the
approval or draft fingerprint. A running engine serves the same
operations when started with `--system-verifier`. The workspace
revision CLI uses its bundled verifier.
[System candidate verification](../../docs/results/2026/11-27/system-ranked-dataset-candidates/README.md)

## Compare outputs with blind human review

Run `open-evals engine human-review-plan request.json --out review-plan.json`
with schema `open-evals-human-review-request-v1`. Set an opaque `review_id`,
`kind` (`pairwise`, `pick_best`, or a single-output review kind such as
`rubric_scoring`), the selected `row_ids`, reviewer `instructions`,
`agreement_tolerance` from 0 to 1, and a private random 64-hex `blind_seed`.
Provide one native matrix result per source as
`{"record": ..., "expected_fingerprint": "..."}`. Comparisons need two
distinct sources that replay and match on the selected inputs and references.

Keep the resulting plan and its fingerprint with the study owner. To prepare
one reviewer view, submit `plan`, `expected_plan_fingerprint`, and the
selected `row_id` to `human-review-view`. Distribute the returned view
with its opaque ID, instructions, and labeled outputs. The engine balances
which source appears first across rows, and the view carries only the
selected outputs and the evidence hash.

After collecting judgments, submit `plan`, `expected_plan_fingerprint`,
and `reviews` keyed by the opaque view ID to `human-review-resolve`. Each
receipt has `id`, `reviewer`, `role`, `label`, `score`,
`critical_failure`, and the view's `evidence_sha256`. Use `A`, `B`, or
`tie` for comparisons and `pass` or `fail` for single-output reviews.
Two distinct primary reviewers establish agreement. A distinct adjudicator
can resolve disagreement. The report counts wins by source fingerprint
across label swaps and leaves unresolved items pending. A pending report is
saved with CLI exit status 3.

The worker exposes the same operations at authenticated
`POST /v1/human-reviews/plan`, `/view`, and `/resolve`. The source
application manages reviewer authorization and collects the original receipts.

[Blind review and adjudication verification](../../docs/results/2026/11-21/blind-human-review/verification.json)

### Review captured outputs from another evaluator

Prepare a capture from each authorized result file with the independently
retained SHA-256 of its exact UTF-8 bytes. A result uses
`executed_row_ids` and a `rows` array with unique `row_id` values and
`output` fields, as in Clous batch results. Use the same fixture SHA-256
for both arms, derived from the sealed case selection and its inputs,
context and reference answers. The producing application supplies that
fixture pin from its execution records.

```sh
open-evals engine human-review-capture baseline-result.json \
  --result-sha256 "$baseline_result_sha256" --fixture-sha256 "$fixture_sha256" \
  --row-id case-1 --row-id case-2 --out baseline-capture.json
open-evals engine human-review-capture candidate-result.json \
  --result-sha256 "$candidate_result_sha256" --fixture-sha256 "$fixture_sha256" \
  --row-id case-1 --row-id case-2 --out candidate-capture.json
```

The capture command runs locally, accepts up to 20 MiB of original result
JSON and writes the selected outputs in the requested order to a new
private file. When the row output is a structured object, add
`--output-field output_text` or the producer's named response field.
The captured text comes from that one field. Each capture binds its
original result SHA-256, fixture SHA-256, projection field, row order and
output bytes. The capture contains output evidence
and its row and source identifiers. The blind view contains the opaque
view identifier, review instructions and labeled responses.

Use `open-evals-human-review-captured-request-v1` with the normal
`human-review-plan` fields. Each `sources` entry contains `capture` and
`expected_fingerprint`. Retain the capture fingerprint beside the
capture and use it as `expected_fingerprint`. Both arms must have
distinct result digests, the same fixture pin and the exact ordered
`row_ids` requested by the plan.

```sh
open-evals engine human-review-plan captured-review.json --out human-plan.json
```

The authenticated `POST /v1/human-reviews/plan` endpoint accepts the same
captured-plan request. Its result uses the standard human plan, so the
review can continue with the existing view, consensus and automatic
pairwise study commands.
[Resume a Decisions study](#resume-a-pairwise-study)

### Check an automatic pairwise judge in both orders

Create a `pairwise` or `pick_best` human review plan from two verified
native runs or from two pinned captures. Use the same plan with the
automatic judge so each row compares the same two answers and instructions.

Create a request with `human_plan`, `expected_human_plan_fingerprint`,
and the following `judge` configuration. Choose the model available in the
provider account and keep the plan fingerprint beside the request.

```json
{
  "provider": "openai-decisions",
  "model": "<approved-model-id>",
  "minimum_confidence": 0.8,
  "input_token_ceiling": 8192,
  "output_token_ceiling": 0,
  "maximum_calls": 20
}
```

```sh
open-evals engine pairwise-judge-plan scope.json --out pairwise-plan.json
```

The plan reserves two presentations per row within `maximum_calls`.
For each presentation, extend the scope request with
`expected_plan_fingerprint`, `row_id`, and `order` (`original` or
`reversed`). The view has opaque IDs and omits the source assignments,
reference answer, and reviewer votes. The automatic judge receives only
the review instructions and the two labeled answers.

```sh
open-evals engine pairwise-judge-view original.json --out original-job.json
open-evals engine pairwise-judge-view reversed.json --out reversed-job.json
open-evals system pairwise-judge original.json --execute --out original-receipt.json
open-evals system pairwise-judge reversed.json --execute --out reversed-receipt.json
```

Set `OPENAI_API_KEY` for the two execution commands. Each command makes
one provider request and reserves a new private receipt file before
dispatch. A failed or interrupted dispatch may leave an empty file. A
retry requires a separate explicit execution with a new receipt path.

To replay the study, add `expected_plan_fingerprint`, `receipts` keyed
by each job's `view.id`, and `human_reviews` keyed by the original
human plan's view IDs to the scope request. Use an empty `human_reviews`
object when review is still pending. Run
`open-evals engine pairwise-judge-resolve results.json --out report.json`.
The worker exposes the offline operations at authenticated
`POST /v1/pairwise-judges/plan`, `/view`, and `/resolve`.

The report assigns a preference only when both orders select the same
underlying source. It records ties, position-sensitive results, abstentions
and missing evidence separately. Agreement counts include only rows with
a resolved human preference and a comparable automatic outcome. The
reported coverage makes missing or disputed rows visible. Pending machine
receipts return CLI exit 3. Replaying the same inputs reproduces the report
fingerprint.

### Resume a pairwise study

Use the same scope request with `expected_plan_fingerprint`. Include
`human_reviews` when signed-off reviews are available, or omit it to
collect automatic preferences first.

```sh
open-evals engine pairwise-judge-manifest study-scope.json --out presentations.json
open-evals system pairwise-study study.json --archive ./preference-study \
  --execute --max-new-calls 4 --concurrency 2
open-evals system pairwise-study study.json --archive ./preference-study \
  --execute --max-new-calls 4 --concurrency 2
open-evals system pairwise-study study.json --archive ./preference-study --replay
```

For the manifest command, `study-scope.json` contains the pinned scope
without `human_reviews`. The manifest lists both presentation IDs and
job fingerprints for each row. It excludes response text and source
assignments. The authenticated worker exposes the same operation at
`POST /v1/pairwise-judges/manifest`.

To project several jobs at once, add an ordered `view_ids` array of one to
eight IDs from that manifest to the pinned scope. Run
`open-evals engine pairwise-judge-views batch.json --out jobs.json` or call
the authenticated `POST /v1/pairwise-judges/views` endpoint. The response
contains the same blinded jobs, in the supplied order, as the individual
view operation.

The first execution creates a private study directory. Keep it across
invocations. The runner durably reserves each presentation before
dispatch and writes its receipt atomically. An existing reservation
prevents another dispatch for that presentation in the same archive,
including under concurrent execution. `--max-new-calls` caps the number
of new reservations in this invocation. The sealed manifest bounds the
total number of reservations across invocations.

`--concurrency` sets the number of calls in a wave for the current
invocation. It defaults to one and accepts up to eight. Every claim in
the wave is synced before dispatch. If a provider call fails, the other
calls in that wave can finish and save their receipts. The invocation
stops before starting another wave.

A reservation without a receipt appears under `in_doubt_view_ids`.
A later invocation can execute unreserved views from the same study.
`--replay` validates receipts and rebuilds the report without provider
calls. Human reviews can be supplied later and re-evaluated with the
saved receipts. Both modes emit progress and the report as JSON and use
exit status 3 while machine evidence is pending.

### Qualify a pairwise judge against human reviews

Before collecting decisions, prepare a qualification plan for the pinned
study. Supply the scope used for `pairwise-judge-manifest` as `study`.
Assign every planned row to one group. Variants sharing an underlying
case, document, user or other source of dependence belong in the same
group. The plan seals those assignments and the decision policy.

```sh
jq -n --slurpfile study study-scope.json --slurpfile groups groups.json '{
  schema: "open-evals-pairwise-qualification-request-v1",
  study: $study[0],
  groups: $groups[0],
  policy: {
    confidence_level: 0.95,
    minimum_comparable_groups: 32,
    minimum_comparable_fraction: 0.9,
    minimum_agreement_lower_bound: 0.8,
    maximum_position_sensitive_fraction: 0.05
  }
}' > qualification-request.json
open-evals engine pairwise-judge-qualification-plan qualification-request.json \
  --out qualification.json
```

Put the row-to-group mapping in `groups.json`, for example
`{"case-1":"source-a","case-2":"source-a","case-3":"source-b"}` for a
three-row study. Choose thresholds for the planned sample before reviewing
results. With the example confidence and agreement thresholds, 64
independent groups in perfect agreement yield a lower bound of about
0.830. Planning rejects a minimum comparable group count above the
number of distinct groups. It also rejects an agreement threshold above
the lower bound that unanimous agreement could achieve.

Retain the returned fingerprint alongside the preregistered policy.
Before dispatching judge jobs, supply the plan and its retained
fingerprint to check the policy against the exact study:

```sh
open-evals system pairwise-study study.json --archive ./preference-study \
  --execute --qualification-plan qualification.json \
  --qualification-fingerprint "$qualification_fingerprint"
```

The first execution records the qualification fingerprint in the study
journal before reserving any judge calls. Use the same plan and
fingerprint to resume execution or produce qualification evidence.
A plain `--replay` can report progress without the plan.

Journals started without a qualification plan support exploratory
dispatch and retrospective qualification on replay. Start a fresh
journal to collect a study under a preregistered plan.

To calculate the report from the archive and available human receipts, run:

```sh
open-evals system pairwise-study study.json --archive ./preference-study \
  --replay --qualification-plan qualification.json \
  --qualification-fingerprint "$qualification_fingerprint"
```

The report retains the raw human agreement counts and the fraction of
planned rows with comparable human and automatic outcomes. An independent
group contributes the fraction of its planned rows with verified
agreement. Disagreement, abstention, order sensitivity and missing
evidence earn zero agreement credit. The group mean therefore gives each
group equal weight. A two-sided Hoeffding interval bounds the mean using
the number of groups and the chosen confidence level. The interval
assumes groups were sampled independently. Its half-width before
clipping is `sqrt(log(2 / (1 - confidence_level)) / (2 * groups))`.
[Hoeffding's inequality, theorem 2](https://www.cs.rpi.edu/academics/courses/spring06/random/hoefding.pdf) ·
[Paired and clustered evaluation design](https://arxiv.org/abs/2411.00640)

The verdict is `inconclusive` while machine evidence is pending or
the comparable-group or row-coverage minimum is unmet. With enough
evidence the judge qualifies if the confidence lower bound reaches the
required threshold and the fraction of completed rows with an
order-sensitive decision stays within policy. Otherwise the verdict is
`not_qualified`. Both unsuccessful decisions return CLI exit status 3.
Replay preserves the outcomes and fingerprints of previously sealed plans.

The engine also accepts `pairwise-judge-qualify` with an object containing
`plan`, `expected_qualification_fingerprint` and `study`. Include the
original `receipts` and `human_reviews` inside `study`. The authenticated
worker exposes the plan and report operations at
`POST /v1/pairwise-judges/qualification-plan` and `POST /v1/pairwise-judges/qualify`.
The report binds the qualification plan and the replayed study report
fingerprints. The archive replay uses the same calculation without provider
credentials.

To submit the replay to a release calibration suite, supply the original
`human-review-plan` request and an evidence output path. The same replay
still writes the qualification report to stdout.

```sh
open-evals system pairwise-study study.json --archive ./preference-study \
  --replay --qualification-plan qualification.json \
  --qualification-fingerprint "$qualification_fingerprint" \
  --human-review-request original-review-request.json \
  --qualification-evidence-out ./qualification-evidence.json
```

The CLI verifies that the original request reconstructs the study's
blind review plan and writes the suite entry atomically with mode `0600`.
It leaves an identical private file in place on repeated replay. The
file contains source outputs and reviewer receipts. Keep it private and
place its contents under the appropriate identifier in the suite's
`results` map. The complete suite check still has a 4 MiB limit.
[Release calibration request](../../docs/paired-calibration.md#require-pairwise-judge-qualification)

### Verify stored review items against a dataset

For application-owned reviews, call `validate_review_dataset_rows` with the
sealed manifest, the authoritative row count and checksum, and a callback
that reads the integrity-checked JSONL. It checks the manifest pins before
reading the rows and requires their IDs to match in order.

Call `validate_review_item_selection` with the stored item hashes, the
validated row IDs and the pinned selection. Supply the application's existing
row ID hash function so previously stored items resolve without rehashing.
The function requires each selected hash to identify exactly one dataset row
and checks the selected count and order. Both helpers raise `ReviewSourceError`
with a stable diagnostic code.
[Clous adapter and verification](../../docs/results/2026/11-25/clous-review-membership/README.md)

## Validate dataset selection metadata

Use `open_evals_engine.dataset_selection.validate_dataset_selection` with
the committed row count, row schema and selection policy. It checks that
required, stratification and filter columns exist in the schema. It
enforces the sampling strategy's required and forbidden fields, and
preserves scalar types when checking membership filter values.

`DatasetSelectionError` exposes the first invalid field, a stable code
and the parameters needed to format a diagnostic. Clous maps those
diagnostics to its existing Django translations when sealing revisions.
[Clous parity and cutover](../../docs/results/2026/11-25/clous-dataset-selection/README.md)

## Seal a reviewed dataset revision

Use `dataset-revision-prepare` to produce the canonical JSONL and manifest
for a reviewed source. Preserve the source text and its original byte hash.
Each row needs an explicit, unique ID plus `provenance: "approved"`, a
creator, a reviewer, a timezone-aware approval timestamp and a source
reason. Golden rows also need a reference answer. The owner supplies the
source reference, revision, license and sensitivity. The response binds the
ordered row IDs, each row checksum and the two exact attachment checksums.

```sh
source_sha=$(shasum -a 256 reviewed.jsonl | cut -d ' ' -f 1)
jq -n --rawfile source reviewed.jsonl --arg sha "$source_sha" '{
  schema: "open-evals-reviewed-dataset-revision-request-v1",
  dataset_key: "reviewed-support", role: "golden", sensitivity: "internal",
  prompt_package_checksum: "",
  source: {filename: "reviewed.jsonl", text: $source, sha256: $sha,
           ref: "fixtures/reviewed.jsonl", version: "git:reviewed", license: "internal"}
}' > revision-request.json
open-evals engine dataset-revision-prepare revision-request.json --out revision.json
jq -j '.rows_jsonl' revision.json > revision.rows.jsonl
jq -j '.manifest_json' revision.json > revision.manifest.json
```

Retain the `fingerprint` independently of the artifact. Pass `request`,
`record` and `expected_fingerprint` to `dataset-revision-verify` to verify
both attachment byte sequences against the source. The authenticated
worker exposes `POST /v1/datasets/revisions/prepare` and
`POST /v1/datasets/revisions/verify`. These operations prepare evidence for
the workspace owner to commit. Use the reviewed snapshot workflow for
production samples. [Local verification](../../docs/results/2026/11-21/reviewed-dataset-revisions/verification.json)

Use the [production reference workflow](../../docs/production-snapshots.md#prepare-an-approved-golden-revision-from-selected-cases)
to bind approved golden rows to the original selected production cases.

### Export supervised fine-tuning data

Use the reviewed revision workflow above with roles `fine_tuning_train`,
`fine_tuning_validation` and `fine_tuning_holdout`. Provide a stable
`metadata.source_group` for every row. Use the same group for examples
derived from the same conversation, document or scenario. All three
revisions require an explicit reviewed `expected` value. Each example
accepts one input and one reference answer. Put any intended model-visible
context into the reviewed input. Separate context, history, traces and
captured model output are rejected. Text content is preserved and
structured values are serialized as compact JSON inside the chat messages.

| Request field | Value |
| --- | --- |
| `schema` | `open-evals-sft-data-request-v1` |
| `target_id` | Stable identifier for the task or target |
| `system_prompt` | Shared system prompt text, or `null` |
| `minimum_rows` | Positive integer minima for `train`, `validation` and `holdout` |
| `splits` | `train`, `validation` and `holdout`, each with a reviewed revision `request` and independently retained `expected_fingerprint` |

The preparer verifies the three revision pins and rejects duplicate row
IDs, a source group shared by two splits, and duplicate rendered inputs
after Unicode NFC and whitespace normalization. The original message
content is preserved in the export. These checks detect known shared
origins and duplicate prompts. Related examples with different group IDs
and different wording still require review.

```sh
umask 077
open-evals engine sft-data-prepare sft-request.json --out sft-bundle.json
jq -j '.splits.train.jsonl' sft-bundle.json > train.jsonl
jq -j '.splits.validation.jsonl' sft-bundle.json > validation.jsonl
```

The bundle contains the exact JSONL and SHA-256 for train and validation.
It records the holdout row count and revision fingerprint. Retain the
holdout source separately for later evaluation and pin the bundle
fingerprint independently. Supply `request`, `record` and
`expected_fingerprint` to `open-evals engine sft-data-verify` to replay
the exact bundle. The bearer-authenticated engine exposes equivalent
`POST /v1/datasets/sft/prepare` and `POST /v1/datasets/sft/verify` routes.
Both operations are offline and require no model or provider credentials.

Chat JSONL is a portable output format. OpenAI's legacy SFT availability
depends on the account and base model during its announced wind-down.
[OpenAI supervised fine-tuning guide](https://developers.openai.com/api/docs/guides/supervised-fine-tuning) ·
[Export verification](../../docs/results/2026/11-27/sft-data-export/README.md)

### Export preference data for DPO

Prepare reviewed revisions with roles `preference_train`,
`preference_validation` and `preference_holdout`. Give each example a
stable row ID, a source group, the review metadata, and the reviewed
input with `expected: { "chosen": …, "rejected": … }`. Both responses
must answer that same input. Text is preserved and structured values
become compact JSON text. A pair with identical rendered responses is
rejected. Role and review metadata are bound through each revision pin.

Set each revision's `prompt_package_checksum` to the SHA-256 of the
canonical JSON encoding of the reviewed `system_prompt` string or
`null`. For example, `printf '%s' null | shasum -a 256` gives the pin
for an explicitly reviewed example with no system prompt. The exporter
checks the pin in all three splits before writing a bundle.

The request uses the supervised export fields above with schema
`open-evals-dpo-data-request-v1` and a required `format`. Choose
`trl-conversational-v1` for JSONL with `prompt`, `chosen`, and
`rejected` message arrays. Choose `openai-dpo-v1` for the legacy
preference file shape with `input.messages`, `preferred_output`,
and `non_preferred_output`.
[TRL preference data](https://huggingface.co/docs/trl/dataset_formats) ·
[OpenAI fine-tuning reference](https://developers.openai.com/api/reference/resources/fine_tuning)

Each split must meet its retained row minimum. Duplicate inputs, duplicate
row IDs and source groups shared across splits are rejected. The bundle
includes train and validation JSONL and their checksums. The holdout
contributes its row count and revision fingerprint.

```sh
umask 077
open-evals engine dpo-data-prepare preference-request.json --out preference-bundle.json
jq -j '.splits.train.jsonl' preference-bundle.json > preference-train.jsonl
jq -j '.splits.validation.jsonl' preference-bundle.json > preference-validation.jsonl
```

For `trl-conversational-v1`, load the two files directly with Hugging Face
Datasets and pass the resulting splits to TRL `DPOTrainer`.

```python
from datasets import load_dataset

splits = load_dataset("json", data_files={
    "train": "preference-train.jsonl",
    "validation": "preference-validation.jsonl",
})
```

Use `splits["train"]` as `train_dataset` and `splits["validation"]` as
`eval_dataset`. Supply a tokenizer with the policy's chat template so TRL
can render the exported system, user and assistant messages. Keep the
holdout revision private until you freeze the model to evaluate.

Retain the bundle fingerprint independently. Pass `request`, `record`,
and `expected_fingerprint` to `dpo-data-verify` to regenerate the
export from its reviewed inputs. The authenticated worker serves the same
operations at `POST /v1/datasets/dpo/prepare` and
`POST /v1/datasets/dpo/verify`. The export is a local dataset preparation
step. Authorization for the training data and model job remains with its
owner.
[Verification with the installed engine](../../docs/results/2026/12-02/preference-training-export/README.md)

### Approve rows from a candidate draft

Send `open-evals-candidate-dataset-revision-request-v1` to the same
prepare command or API route. Include the original `dataset-candidates`
request as `candidate_request` and the independently retained draft
fingerprint as `expected_candidate_fingerprint`. The engine replays the
draft before accepting selections. Set `dataset_name` to the draft group
and `dataset_key` to the destination dataset key. The draft sets the role.

```sh
jq -n --slurpfile candidate candidates-request.json --arg pin "$candidate_pin" '{
  schema: "open-evals-candidate-dataset-revision-request-v1",
  candidate_request: $candidate[0], expected_candidate_fingerprint: $pin,
  dataset_name: "support", dataset_key: "reviewed-support", sensitivity: "internal",
  prompt_package_checksum: "",
  source: {ref: "reviews/support", version: "review:2026-11-25", license: "internal"},
  approval: {creator: "author-id", reviewer: "reviewer-id",
             approved_at: "2026-11-25T10:00:00Z"},
  rows: [{row_id: "case-1"}, {row_id: "case-2", expected: "Reviewed answer"}]
}' > revision-request.json
open-evals engine dataset-revision-prepare revision-request.json --out revision.json
```

The caller supplies the approval details. For native and Promptfoo drafts,
use the draft's `metadata.row_id`. For bug drafts, use `metadata.id`. Each
selection may supply a reviewed `expected` value. Golden selections need
one when the draft has no reference answer. The engine copies the selected
case data and preserves the draft and source fingerprints in
`metadata.candidate_source`. Retain the review request to replay the
revision and verify both attachments with `dataset-revision-verify`.

Use `dataset-revision-workspace` or `POST /v1/datasets/revisions/workspace-draft`
to replay a reviewed revision and prepare a workspace draft.
[Workspace commands](../../docs/datasets-and-benchmarks.md#save-a-reviewed-revision-in-a-workspace)

### Record benchmark adaptation lineage

Use `benchmark-adaptation-prepare` with a request under schema
`open-evals-benchmark-adaptation-request-v1`. For both `parent` and
`child`, supply the original reviewed revision `request` and its
independently retained `expected_fingerprint`. Provide `transformation`
with the declared code `ref` and SHA-256.

Each `lineage` entry contains `kind`, `parent_rows`, `child_rows`, and
an optional `reason`. Use the normalized stable row IDs from each
revision. Every row on both sides belongs to exactly one entry.

| Kind | Parent rows | Child rows |
| --- | ---: | ---: |
| `retained` | 1 | 1 |
| `transformed` | 1 | 1 |
| `split` | 1 | 2 or more |
| `merged` | 2 or more | 1 |
| `excluded` | 1 | 0 |
| `not_applicable` | 1 | 0 |
| `new_local_task` | 0 | 1 |

Retained rows preserve the evaluation payload and its numeric types.
Dataset names, row identities, checksums and review bookkeeping can
differ. A one-to-one change in content uses `transformed`. Counts are
per lineage entry. Every adaptation receives `non_comparable`.

```sh
open-evals engine benchmark-adaptation-prepare adaptation-request.json --out adaptation.json
open-evals engine benchmark-adaptation-verify adaptation-proof.json --out receipt.json
```

The proof contains the original `request`, the resulting `record` and
the retained `expected_fingerprint`. Verification replays both
reviewed revisions and validates their row mapping. Its scope is
`reviewed_revision_lineage`. The transformation reference and digest
are retained as declared provenance.

The authenticated worker exposes `POST /v1/benchmarks/adaptations/prepare`
and `POST /v1/benchmarks/adaptations/verify`.
[Adaptation replay evidence](../../docs/results/2026/11-25/benchmark-adaptation-lineage/README.md)

### Replay an adaptation recipe

Use schema `open-evals-benchmark-row-recipe-v1` to describe a deterministic
derivation from the reviewed parent rows. Before preparing the adaptation,
set `transformation.sha256` to the SHA-256 of the exact UTF-8 recipe file.
Keep the recipe and the adaptation proof together for replay.

```json
{
  "schema": "open-evals-benchmark-row-recipe-v1",
  "outputs": {
    "split-a": {
      "base": "original",
      "fields": {
        "input": {"ref": {"row_id": "original", "path": ["input", "parts", 0]}}
      }
    }
  }
}
```

Add an output spec for each transformed, split, merged or new local child
row. Omitted fields inherit from the optional parent `base`. Without a
base, input, output, expected and context default to null, history and trace
to empty arrays, and metadata to an empty object. Fields accept a single
expression using `literal`, `ref`, `array` of expressions or `object`
with expression values. A reference path uses object keys and zero-based
array indices. Each referenced row must be a parent in that child's lineage
entry. Each child with parents must use at least one, and every parent in
that entry must contribute to at least one child.

```sh
shasum -a 256 recipe.json
jq -n --slurpfile proof adaptation-proof.json --rawfile recipe recipe.json \
  '{proof:$proof[0],recipe_text:$recipe}' > derivation.json
open-evals engine benchmark-derivation-replay derivation.json
```

Replay verifies both sealed revisions and compares the derived evaluation
payload with the child rows, including numeric types and grading metadata.
Review provenance comes from the sealed revisions. The receipt binds the
recipe digest, adaptation fingerprint and checksum of the child rows. Its
scope is `reviewed_revision_derivation` and the adaptation remains
`non_comparable`. The authenticated worker exposes
`POST /v1/benchmarks/adaptations/derivation/replay`.
[Derivation replay evidence](../../docs/results/2026/11-25/benchmark-derivation-replay/README.md)

## Compile a scoped judge prompt

Supply your rubric text, optional blocks and a judge view in a compile
request. CLI and HTTP accept the text directly. Python integrations can
use `EvalPromptCompiler` to resolve trusted local files.

```json
{
  "schema": "open-evals-judge-compile-request-v1",
  "judge_id": "action-clarity",
  "template": "Assess whether the answer gives the requested next step. {{ block.rule }}",
  "blocks": {"rule": "Award credit only for a concrete next step."},
  "judge_view": {"profile": "rubric_only"},
  "score_mode": null
}
```

```sh
open-evals engine judge-compile rubric.json --out compiled.json
```

The response contains the compiled system text, a user message with granted
evidence placeholders, the view fingerprint and the instrument fingerprint.
`rubric_only` grants `input` and `output`. Use `reference_aware` to explicitly
include the expected answer. A `judge_view` may name `allow` and `deny`
paths, a `revision` and a `rationale`. The rationale is bound to the
source fingerprint and stays out of the model messages. The compiler
rejects ungranted variables and requires simple placeholders in the
returned template. Set `score_mode` to
`numeric` or `structured` to validate the shared score anchors and the
corresponding reply instruction. Supply `score_rubric` and optional
`score_few_shots` blocks to append the score instructions.

Retain the compiled artifact's `fingerprint`. Reproduce it by passing the
original `request` and `expected_fingerprint` to `judge-verify`. The same
operations are available at `POST /v1/judges/compile` and
`POST /v1/judges/verify`. Compilation makes no provider calls.
[Local verification](../../docs/results/2026/11-21/scoped-judge-compiler/verification.json)

### Prepare a case for the compiled judge

Use the retained `judge-verify` envelope and a native matrix row with
`row_id`, `input` and `output`. The row can come from the
[pinned dataset matrix workflow](../../docs/datasets-and-benchmarks.md#score-provided-observations-against-the-pinned-rows).

```sh
jq -n --slurpfile judge judge-proof.json --slurpfile case matrix-row.json '{
  schema: "open-evals-judge-case-request-v1", judge: $judge[0], case: $case[0]
}' > judge-case.json
open-evals engine judge-case judge-case.json --out prepared-case.json
```

The engine replays the compiled judge and renders only the granted values
as JSON in the user message. The system text must be static. The receipt
binds the row ID, compiled instrument and rendered evidence. Keep it
within the dataset's access boundary.

Retain the case receipt's fingerprint. Pass the original `request` and
`expected_fingerprint` to `judge-case-verify` to replay the view and
messages. The authenticated worker accepts the same requests at
`POST /v1/judges/case` and `POST /v1/judges/case-verify`. A separate
judge adapter can use the prepared messages to collect a score.

### Import and gate archived judge scores

Before collecting scores, send a plan request with these fields.

| Field | Value |
| --- | --- |
| `schema` | `open-evals-judge-score-plan-request-v1` |
| `judge` | Original `judge-verify` envelope |
| `provider` | `id`, `model` and `configuration_sha256` for the approved judge runtime |
| `dataset` | `name`, `kind`, `eval_set` and the run's `threshold` on a 0–100 scale |
| `evaluator` | `name`, `metric_id: "llm_rubric"`, `threshold`, and optional `critical`, `weight` and `hard_fail_below` |
| `cases` | Ordered array with each native `case` and its retained `expected_fingerprint` from `judge-case` |

```sh
open-evals engine judge-score-plan plan-request.json --out pinned-plan.json
open-evals engine judge-score-import archive.json --out judge-report.json
open-evals engine judge-score-verify verification.json
```

In the archive, include the original plan `request`, its retained
`expected_plan_fingerprint`, the `instrument_sha256` from the sealed
plan, and an `observations` array. Each observation has `row_id`,
`case_fingerprint`, a unique `response_id` and `output`. Provide
exactly one observation per admitted row.

Numeric judges accept a JSON number or decimal reply on the rubric's
0–100 scale. Structured judges accept a JSON object with `metric_key`,
the score under the evaluator's name, and `confidence_score` on that
same scale. Export these fields from the adapter. The report retains
normalized values and archive fingerprints. A malformed or incomplete
archive fails validation. A completed failing report exits with code 3.

For verification, include the original `archive`, its `report` and
the independently retained report `expected_fingerprint`. The
authenticated worker offers `POST /v1/judges/scores/plan`,
`POST /v1/judges/scores/import` and `POST /v1/judges/scores/verify`.
The receipt verifies the supplied archive and gates. Provider execution
provenance comes from the adapter's records.
[Use the report in a suite](../../docs/multi-dataset-suites.md#combine-native-matrices-and-imported-judgments)

### Collect scores with the OpenAI Agents SDK

Use the original score plan `request` and the retained
`expected_plan_fingerprint` in a dispatch request.
`judge-score-dispatch` and authenticated
`POST /v1/judges/scores/dispatch` verify the plan and project the
shared instructions and each case's granted evidence. The collector
calls this same engine operation before it opens a session.

Set the score plan's provider ID to `openai-agents`, select an approved
model and use the exact SHA-256 of `runtime.json` as
`provider.configuration_sha256`. Keep credentials in the trusted
runtime module or its environment.

```json
{
  "schema": "open-evals-agents-rubric-runtime-v1",
  "driver": {"module": "./judge-client.mjs", "sha256": "<driver SHA-256>"},
  "max_input_tokens": 16384,
  "max_output_tokens": 128,
  "timeout_ms": 30000
}
```

The module exports `loadAgentClient()` returning the configured
`apiKey`, `sdk` from `@openai/agents` and the `OpenAI` client
constructor. It can provide a `transport` for local verification.
Supply `driver.dependencies` to pin additional runtime files. The
collector verifies those file hashes before using the runtime. Use
one Responses call per admitted row, with tools disabled and
`store: false`.

```sh
open-evals engine judge-score-collect dispatch-request.json --runtime runtime.json \
  --execute --max-new-calls 8 --out collection
open-evals engine judge-score-collect dispatch-request.json --runtime runtime.json \
  --execute --max-new-calls 8 --out collection --resume
```

The output directory holds the admission, a dispatch reservation and
settled receipt for each completed row, and usage counts. A clean step
announces `pending` when more rows remain. Resume the same plan and
driver to continue from its settled rows. If a reservation lacks a
settled receipt, the collector requires reconciliation of that
provider call. A completed collection writes the importable
`archive.json` and verified `report.json`. Its exit code is 3 when
the recorded gates fail.

### Collect scores with OpenAI Decisions

Use the same pinned score plan and collector. Set the plan's
`provider.id` to `openai-decisions`, `model` to `gpt-6-luna`
and `decisions` to an object containing `minimum_confidence`
greater than 0.5 and at most 1. Retain the SHA-256 of the runtime
manifest as `configuration_sha256`.
[Decisions API reference](https://developers.openai.com/api/reference/resources/decisions/methods/create)

Use runtime schema `open-evals-decisions-rubric-runtime-v1` with the
same fields for the driver, timeout and token ceilings. The driver
exports `loadDecisionsClient()` returning a configured `key` and
an optional `transport`. A `max_output_tokens` ceiling of 0 is
allowed for Decisions. The driver makes one request per row.

The approved rubric supplies seven ordered levels. The archive
retains the response's probability distribution, confidence and
mean level index. Replay gives the row the rubric value of its most
probable level when both the level probability and reported
confidence meet the pinned floor. A refusal or a lower-confidence
answer settles the call as ungraded and makes the gate fail closed.
A malformed distribution leaves an unsettled reservation.
[Decisions score semantics](https://developers.openai.com/api/docs/guides/decisions#score-against-a-rubric)

Use [paired score calibration](../../docs/paired-calibration.md#compare-agents-sdk-and-decisions-score-archives)
to compare independently collected score archives on the same admitted cases.

## Pin context for an evaluation

Supply the policy rules and evidence already admitted for one scope. The
engine selects rules active at `snapshot_at`, rejects facts observed after
that time, and reports required domains without evidence.

```json
{
  "schema": "open-evals-context-request-v1",
  "config_id": "support-quality",
  "target_slug": "support",
  "snapshot_at": "2026-11-21T09:00:00Z",
  "scope": {"kind": "platform"},
  "mode": "gate",
  "requested_domains": ["returns"],
  "rules": [{
    "id": "return-window",
    "authority": "platform_mandatory",
    "statement": "Use the approved return window.",
    "effective_from": "2026-11-01T00:00:00Z",
    "source": {"ref": "policy/returns", "domain": "returns", "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
  }],
  "evidence": []
}
```

```sh
open-evals engine context-prepare context.json --out context-record.json
```

Use `current_company` with a `company_id` or `current_user` with both a
`company_id` and `user_id`. Include matching scope IDs on private sources.
Platform sources omit them. Each evidence item supplies `id`, `source`,
`observed_at` and `content`. The calling application authorizes those
sources and assigns the IDs on its evaluation rows.

Retain the artifact `fingerprint`. Send `request`, `record` and
`expected_fingerprint` to `context-verify` to replay the snapshot. Send
`request`, `expected_fingerprint` and `matrix_plan` to
`context-bind-matrix` to apply a complete gate snapshot. The matrix's
`eval_set` must match `config_id`, and its row metadata must match any
company and user in the scope. Use the returned `plan` with `engine run`.
The bound rows carry the selected rule text and evidence, alongside their
original dataset context. Source references stay in the context record.

The authenticated worker exposes `POST /v1/contexts/prepare`,
`POST /v1/contexts/verify` and `POST /v1/contexts/bind-matrix`.
[Local verification](../../docs/results/2026/11-21/as-of-context-packs/verification.json)

### Execute cases from an authorized context snapshot

Python hosts can use `open_evals_engine.contextual_execution` to queue
and replay context-aware runs. Call `context_request_metadata` to check
the incoming plan before looking up its requested context. After authorizing
the workspace and selecting the sources, call `pin_context_snapshot`
with the approved scope, gym contexts, context pack and scenario contracts.
Persist the returned plan with the run. Its typed metadata stores the
snapshot bytes and SHA-256 digest, including the seed used for scenario
variants.

In the worker, call `read_context_snapshot` on the persisted plan.
It checks the digest and returns the snapshot for
`prepare_contextual_cases` and `materialize_contextual_batch`.
Pass the execution's workspace to preparation and the target adapter
and cooperative cancellation callback to materialization.

Preparation derives stable row IDs for gym contexts and scenario
variants and intersects each scenario's requested evaluators with the
pinned run and row scopes. Materialize only the rows selected for the
current batch. The navigator preserves prior turns and passes the
approved public environment to the target. The host can supply a scenario
parser, navigator and cancellation error for its own runtime contract.
[Clous parity rehearsal](../../docs/results/2026/11-25/clous-contextual-execution/README.md)

## Run source checks

Run the package checks directly from source with the standard library.

```sh
PYTHONPATH=python/open_evals_engine/src python3 -B -m unittest discover \
  -s python/open_evals_engine/tests
```
