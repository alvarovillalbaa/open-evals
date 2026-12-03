# A/B evidence for a prompt candidate

Prepare a fixed-horizon experiment from a verified Open Evals improvement
artifact. The optimizer must have selected a candidate that
improved on its held-out rows. The experiment plan binds that artifact's
fingerprint and the exact compiled versions. It contains prompt hashes and
version IDs. Share the compiled text and optimizer artifact only with the
trusted preparation process.

## Develop a candidate with GEPA

The optional Python package `open-evals-optimizers[gepa]` can search a single
editable prompt component. Supply separate training and search-validation
rows with unique string IDs across both sets. Retain the blind holdout for
qualification. GEPA reflects on training feedback and selects on search
validation. The evaluator returns a score between zero and one and a short
feedback string. The proposer receives the current component text and
the training score and feedback for each example in its minibatch.

```python
from open_evals_optimizers import OptimizerTask, run_gepa_official

task = OptimizerTask(
    prompt="Return the label.",
    mutable_component_ids=["format"],
    train_examples=[{"id": "train-1", "input": "Label a valid payment.",
                     "expected": {"label": "ok"}, "critical": False}],
    validation_examples=[{"id": "validation-1", "input": "Label a valid refund.",
                          "expected": {"label": "ok"}, "critical": False}],
    max_metric_calls=4,
)

def evaluate(prompt, row):
    output = "ok" if "lowercase" in prompt else "OK"
    return float(output == row["expected"]["label"]), "The label must be lowercase."

def propose(prompt, feedback):
    return prompt + " " + feedback[0]["feedback"]

search = run_gepa_official(task, evaluate=evaluate, propose=propose)
assert search["result"]["validation_score"] == 1.0
assert search["result"]["metric_calls"] == 4
qualification_search = search["qualification_search"]
```

The metric budget counts callback invocations, starting with the baseline's
full search-validation pass. A new round reserves enough calls to evaluate the
parent and proposal on a training minibatch and the proposal on search
validation. The result gives the chosen text, search scores and actual callback
counts. A changed winner with `input` on every development row includes
`qualification_search`. Keep the source search result for review.
[GEPA adapter contract](https://github.com/gepa-ai/gepa/blob/v0.0.27/src/gepa/core/adapter.py)
· [Local verification](results/2026/11-25/gepa-search-adapter/verification.json)

### Qualify the selected component

For a saved prompt, send `qualification_search` as `settings.search` to the
[workspace execution-plan endpoint](workspace-improvement-runs.md#prepare-a-component-execution-plan).
Set `rounds` and `minimumRounds` to 1, `reflection` to false and `ruleEdits`
to an empty array. A standalone registry takes the same settings as a
version 12 improvement plan with the baseline under `prompts.baseline` and
the editable range under `component`.

Use the exact ordered training and validation `id` and `input` pairs from
the Python run in the three-split campaign. The worker checks their digests,
the component ID and the original component's UTF-8 text hash. New holdout
rows must have separate IDs and inputs. Keep holdout rows outside the
evaluator and proposer used for GEPA. The worker verifies the development
input pins in the submitted plan. The operator owns the provenance of the
external callbacks and their access to data.

Register and run the plan through `open-evals system improve` or the
worker's `/v1/prompt-improvement/runs`. The worker replaces only the
approved component, evaluates the baseline and proposal on validation,
and qualifies the selected prompt via the independent holdout. The
resulting artifact can be replayed and used in the A/B preparation below.
Qualification accounts for worker calls. External search costs stay with
the source result, so this campaign cannot enter a worker search policy
study with a shared cost budget.
[GEPA-to-worker verification](results/2026/11-25/gepa-worker-handoff/verification.json)

### Run GEPA inside a registered campaign

Use a version 13 plan to run search and qualification under one worker
budget. On the worker host, point `OPEN_EVALS_GEPA_PYTHON` to an absolute
Python executable with `open-evals-optimizers` and GEPA 0.0.27 installed.
For a source checkout, the optimizer project's lockfile pins that engine
when synced with the `gepa` extra.

Set `search` to
`{"algorithm":"gepa","engineVersion":"0.0.27","maxMetricCalls":24,"seed":7}`.
Use a component scope, `reflection: true`, `selection: "strict"`,
`minimumRounds: 1`, and an empty `ruleEdits` array. Set `rounds` to the
maximum number of proposals from one to six. The metric budget must fund
both validation passes and two training minibatches for at least one
round. The registered call ceiling includes the search metric budget, the
proposal limit and two full holdout passes.

The Python process receives the editable text, the development row IDs and
their scores. Open Evals grades the raw target replies and supplies only
training diagnostics to the proposal model. It checks GEPA's winner
against full validation, protects previously passing critical rows, and
qualifies the selected version on the holdout.

Run through `open-evals system improve` or the registered HTTP API. A
version 13 arm can enter a [worker optimizer study](system-worker.md#compare-several-optimizer-policies).
The artifact retains the search actions and all provider receipts. Replay
rebuilds the scores, winner, guardrails and holdout verdict from those
receipts. An archived study selection can resume holdout on an instance
with the same registry and runtime driver while the Python engine is
unavailable.
[Registered GEPA verification](results/2026/11-25/gepa-registered-worker/verification.json)

### Search approved edit combinations with Optuna TPE

Use version 14 for a registered campaign with one editable component
and one to six authored `prompts.ruleEdits`. Each trial turns those
edits on or off and appends the selected edits in plan order. Set
`selection: "strict"`, `reflection: false` and `minimumRounds` equal to
`rounds`. The plan accepts three to six search trials in addition to the
baseline. Pin Optuna and a seed in `search`.

```json
{"algorithm":"tpe","engineVersion":"4.9.0","seed":7}
```

The worker scores the baseline and the first authored edit before
sampling the remaining combinations. Repeated combinations reuse the
same validation receipts. The call ceiling reserves one full validation
pass per trial and a paired holdout. The Optuna subprocess receives edit
indexes and aggregate validation scores. A critical regression gives a
trial a score below every eligible arm. The worker selects the first
strict improvement with the highest validation pass count and tests it
against the baseline on the reserved rows.
[Optuna 4.9.0 sampler](https://optuna.readthedocs.io/en/v4.9.0/reference/samplers/generated/optuna.samplers.TPESampler.html)

Install the [locked search extra](self-hosted-workers.md#install-the-optional-optimizer-engines)
and use the same registry and [CLI or HTTP commands](system-worker.md#serve-prompt-improvement-campaigns).
The artifact records each sampled combination, its prompt hash, passes
and any critical regressions. Offline verification reconstructs the
selection from the archived responses. A passing holdout qualifies the
candidate for the existing [A/B workflow](#prepare-and-assign).
[Installed verification](results/2026/11-26/registered-tpe/README.md)

### Search approved edit combinations with SMAC

Use version 15 with the same component, selection and authored-edit fields
as version 14. Set `rounds` and `minimumRounds` to the same limit from
three to six. Pin the SMAC version and seed.

```json
{"algorithm":"smac","engineVersion":"2.4.1","seed":7}
```

The worker evaluates the no-edit baseline and the first authored edit.
SMAC's ask-and-tell interface proposes the remaining configurations.
It receives Boolean edit indexes and scalar validation scores. The
worker holds the prompt, row contents and holdout. The call budget
reserves one validation pass per distinct configuration up to the
baseline plus the approved trial limit, followed by two holdout passes.
For example, one Boolean edit has only two distinct configurations.
[SMAC ask-and-tell](https://automl.github.io/SMAC3/v2.4.1/examples/1%20Basics/3_ask_and_tell/)

The worker discards critical regressions when selecting the first strict
improvement with the highest validation pass count. The artifact records
the proposed indexes and receipts under `result.smac`. Replay verifies
distinct configurations, validation scores, selection and holdout results
from the retained receipts. The same record can enter a policy study or
seed the next registered round after a measured A/B experiment.
[Worker setup](self-hosted-workers.md#install-the-optional-optimizer-engines) ·
[Installed verification](results/2026/12-02/registered-smac/README.md)

## Prepare and assign

Use a `prepare.json` object with `artifact`, the independently retained
`artifactFingerprint`, `definitionId`, and `baseline` and `candidate`
objects. Both version objects contain `versionId` and `compiledText`.
The planner requires their compiled text to match the optimizer replay.
It also checks the saved definition and baseline identity when the
component or continuation has those pins. Supply the following `design` fields.

| Field | Meaning |
| --- | --- |
| `id` | Fresh opaque experiment ID chosen before observing data. |
| `startsAt`, `assignmentEndsAt`, `outcomeEndsAt` | UTC times with millisecond precision. Exposure and outcome windows exclude their end timestamps. |
| `candidateWeightBps` | Candidate traffic weight in basis points. The baseline receives the remainder of 10,000. |
| `evaluatorFingerprint` | SHA-256 of the evaluator configuration applied to both arms. |
| `minUnitsPerArm` | Required distinct assignment units per prompt. |
| `minQualityDeltaBps`, `alphaBps` | Minimum worthwhile improvement and the two-sided error level, in basis points. |
| `sampleRatioAlphaBps` | Optional significance level from 1 to 1,000 basis points for the sealed cohort's allocation check. |
| `maxCostIncreaseBps`, `maxLatencyIncreaseBps` | Maximum observed mean cost and latency increases. Zero requires the candidate mean to stay at or below baseline. |

When the candidate comes from an [optimizer study](system-worker.md#compare-several-optimizer-policies),
replace the top-level `artifact` and `artifactFingerprint` with `study`.
Set `study.record` to the completed comparison and supply the independently
retained `study.expectedStudyFingerprint` and
`study.expectedRecordFingerprint`. Keep the same design and compiled
version fields. The planner replays the comparison, selects its unique
qualified winner and verifies that the compiled versions match that arm.
The version 2 A/B plan records the study plan and report fingerprints and
the winning arm alongside the original improvement artifact pin.

```sh
open-evals system experiment-plan prepare.json --out plan.json
open-evals system experiment-assign assignment.json --out assignment-receipt.json
```

Retain the plan fingerprint before observing results. An assignment request
contains `plan`, `planFingerprint`, `assignmentUnitId` and `assignedAt`.
Use stable opaque unit IDs. The same ID gets the same arm throughout the
window. The assignment response names the prompt version and hash. For an
approved workload, persist it with a unique `requestId` before invoking
the target. The workload owns exposure recording and executes the pinned
prompt. Use the plan's assigned version when recording the outcome.

## Seal and analyze

Send `plan`, `planFingerprint`, `sealedAt` and all `exposures` to the
cohort sealer after assignment closes. Each exposure contains its
assignment receipt fields plus `requestId`. Preserve the original cohort
fingerprint before analyzing outcomes. Open Evals checks the assignments
against the plan and sorts the receipts by request ID. The source application owns completeness
of the exposure export and the accuracy of the recorded timestamps.

```sh
open-evals system experiment-seal exposure-export.json --out cohort.json
open-evals system experiment-analyze analysis.json --out report.json
open-evals system experiment-verify report.json
```

The analysis request contains `cohort`, `cohortFingerprint`, `analyzedAt`
and `outcomes`. Each outcome contains `requestId`, `recordedAt`,
`promptSha256`, `evaluatorFingerprint`, `evidenceFingerprint`, `passed`,
`criticalFailure`, `costMicrousd` and `latencyMs`. Hash the exact compiled
text executed and scope the evidence fingerprint to the corresponding
evaluation receipt. Close the outcome window before analyzing. An
unmeasured exposure makes the result inconclusive unless a recorded
candidate critical failure already vetoes the candidate.

Each independent assignment unit contributes its mean binary quality,
even when it produced several requests. The report compares the two arm
means with a two-sided Hoeffding interval. For arm sizes `n_A` and `n_B`,
the radius is `sqrt(log(2 / alpha) * (1/n_A + 1/n_B) / 2)`. The interval
assumes independent units and one analysis at the declared horizon.
[Hoeffding, Theorem 2 and its two-sample corollary](https://www.cs.rpi.edu/academics/courses/spring06/random/hoefding.pdf)

The candidate is eligible when the lower bound exceeds the worthwhile
effect and the observed request-level cost, latency and critical-failure
checks pass. `no_winner` and `inconclusive` are recorded outcomes. The
analysis CLI writes either report before returning status 3. Replay
reconstructs the decision from the supplied receipts. Eligibility is
evidence for a separate release decision and approval.
[Require the experiment in the release gate](release-comparison.md#require-a-prompt-experiment-in-the-same-release).

### Check the recorded traffic split

Set `sampleRatioAlphaBps` before exposure starts to gate selection on the
observed split of unique assignment units. The same field works for A/B
and multi-arm experiments. The check uses sealed exposures even when some
outcomes are missing. Repeated requests by one unit count once.

For each arm, the report shows the observed and expected unit counts and
the adjusted p-value rounded up to 12 decimal places. The verifier doubles
the smaller inclusive tail of the binomial distribution at the declared
weight. For three or more arms it applies a Bonferroni correction across
the arms. The two A/B tails give one distinct contrast. Selection stops
with `sample_ratio_mismatch` when an adjusted p-value is at or below the
configured level. A recorded A/B critical failure still vetoes the
candidate. The check assumes independent assignment units and one analysis
of the full sealed cohort. It can flag a suspect split for investigation.
[NIST binomial distribution](https://www.itl.nist.gov/div898/handbook/eda/section3/eda366i.htm) ·
[Fabijan et al. on sample ratio mismatch](https://www.microsoft.com/en-us/research/publication/diagnosing-sample-ratio-mismatch-in-online-controlled-experiments-a-taxonomy-and-rules-of-thumb-for-practitioners/)

## Derive outcomes from archived graph runs

Before assigning traffic, run `open-evals system experiment-system-instrument`
with `systemPlan`, `driverSha256`, `promptNodeId` and `criticalCheckIds`. Include
`judgeSha256` when the graph uses a separate judge module. Copy the returned
`evaluatorFingerprint` into the experiment design. The fingerprint covers the
graph, runtimes and required checks selected as critical. The nominated node's
instructions may differ between the two arms. Its compiled text must match
the prompt hash assigned to the exposure.

Use a globally unique exposure `requestId` as the graph run's `caseId` and
retain the resulting artifact fingerprint with the exposure. To build the
outcome receipt, provide `plan`, `planFingerprint`, `exposure`, `artifact`,
`artifactFingerprint`, `promptNodeId`, `criticalCheckIds`, `recordedAt`,
`costMicrousd` and `latencyMs`. Open Evals replays the graph and derives the
quality verdict and critical-failure flag. It rejects changed prompt or
evaluator pins and graphs with unavailable required checks. The workload
supplies and retains the timestamp, cost and latency measurements.

```sh
open-evals system experiment-system-instrument instrument.json --out instrument-pin.json
open-evals system experiment-system-outcome outcome-source.json --out outcome.json
open-evals system experiment-system-verify report-sources.json
```

After normal analysis, verify the source evidence with `report`, its retained
`reportFingerprint`, `promptNodeId`, `criticalCheckIds` and one
`{artifact, artifactFingerprint}` entry in `sources` per reported outcome.
The command replays the report and reconstructs each outcome against its
assigned prompt. The same inputs work at `/v1/prompt-experiments/system-instrument`,
`/system-outcome` and `/system-verify` on the worker with `--experiments`.
[Graph outcome verification](results/2026/11-21/prompt-ab-graph-evidence/verification.json)

### Start A/B from a qualified graph

Prepare a launch from a passing, optimizer-backed
[graph qualification](workspace-improvement-runs.md#qualify-the-optimized-graph-on-the-protected-holdout).
Supply `qualification: {input, report, expectedReportFingerprint}`,
`definitionId`, `baselineVersionId`, `candidateVersionId`, `criticalCheckIds`,
and the usual `design` window, allocation, and decision limits. The launcher
derives `evaluatorFingerprint` and `outcomeEvidence`. Include each
review-only check from the attribution plan in `criticalCheckIds`.

```sh
open-evals system experiment-qualified-plan qualified-input.json --out launch.json
```

Retain the launch fingerprint and the enclosed version 3 plan's
fingerprint. The launch binds both graph references and the qualification.
Use the enclosed plan for assignment and outcome collection. In a workspace,
[prepare a review that pins the qualified launch](#enroll-a-qualified-workspace-experiment)
before requesting enrollment approval.

After analysis, supply `preparation` from the launch request,
`expectedLaunchFingerprint`, `report`, `reportFingerprint`, and one
`{artifact, artifactFingerprint}` in `sources` per outcome.

```sh
open-evals system experiment-qualified-verify qualified-replay.json --out qualified-result.json
```

Verification replays the original qualification and the A/B outcomes.
Each artifact must match the graph binding for its assigned arm. The
verifier checks case IDs, exact inputs and provider receipts against
diagnosis, optimizer study and qualification evidence. It also checks
response receipt uniqueness across experiment outcomes. Workload cost and
latency retain their ordinary reported-receipt semantics.

Use `POST /v1/prompt-experiments/qualified-plan` and `/qualified-verify`
on the worker with experiments enabled. The launch and verification make
zero provider calls. Traffic assignment and promotion use their existing
approvals.
[Require the qualified experiment in a release](release-comparison.md#require-ab-from-a-qualified-graph) ·
[Qualified A/B verification](results/2026/11-25/qualified-graph-ab/verification.json)

### Start whole-graph A/B from a qualified campaign

Use a passing [campaign qualification](workspace-improvement-runs.md#qualify-the-final-campaign-variant-on-the-protected-holdout)
with `experiment-campaign-plan`. Send the qualification replay input as
`qualification`, along with `definitionId`, the two version IDs,
`criticalCheckIds` and the normal experiment window and thresholds in
`design`. Include every review-only check in `criticalCheckIds`.

```sh
open-evals system experiment-campaign-plan campaign-experiment.json --out launch.json
open-evals system experiment-assign assignment.json
open-evals system experiment-system-outcome outcome-source.json
open-evals system experiment-seal cohort.json
open-evals system experiment-analyze analysis.json
open-evals system experiment-campaign-verify replay.json
```

The launch pins the campaign and qualification, the original and accumulated
graph bindings, and a version 4 experiment plan. Each arm's `promptSha256`
is the fingerprint of its complete ordered prompt bundle. The outcome policy
lists the nodes whose instructions changed and pins both graph bindings. The
evaluator fingerprint covers the rest of the graph, the checks and the
original target and judge assets.

An approved workload can record exposure assignments and use the binding in
`launch.graph` for the assigned arm. Give the graph run the exposure's
`requestId` as its case ID. Supply the archived run and its fingerprint,
the exposure, the plan and its fingerprint, `recordedAt`, and the measured
cost and latency to `experiment-system-outcome`. The plan supplies the
prompt-node and critical-check selection. Graph replay verifies the quality
outcome and arm binding. Cost and latency are retained caller measurements.

For `experiment-campaign-verify`, send `preparation` with the launch input,
the independently retained `expectedLaunchFingerprint`, `report` and its
`reportFingerprint`, and one `{artifact,artifactFingerprint}` per measured
outcome in `sources`. Replay verifies the qualification, both bindings, the
cohort and every outcome. It rejects reused diagnostic or holdout cases and
provider response IDs already seen during the campaign, qualification or
another A/B exposure.

Self-hosted workers with `--experiments` expose `campaign-plan` and
`campaign-verify` under `/v1/prompt-experiments`. These commands prepare and
verify the plan for an external workload. Traffic routing and enrollment
remain operator actions.
[Verified two-node campaign and A/B replay](results/2026/11-25/prompt-campaign-graph-ab/README.md)

Use the verified archive in the
[qualified release evidence gate](release-comparison.md#require-ab-from-a-qualified-graph).

### Compare two completed FAPO runs

Run FAPO in its own approved environment and retain the SHA-256 of each
`run_manifest.json` at collection. Open Evals compares the finished
archives offline. The following formats match the FAPO repository's
`fafo-run-bundle-manifest-v1` and `fafo-run-identity-v1` contracts.
[FAPO bundle contract](https://github.com/cisco-foundation-ai/fully-automated-prompt-optimization/blob/e03d2b403cd71d0e3bab1de27fc3b5c9755849d1/docs/references/eval_paths.md) ·
[Historical Evals v4 requirement](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891)

Each arm in the request carries the retained manifest digest and a `files`
map of the six exact UTF-8 file contents. A change to whitespace in a
source file changes its digest. Pipe the request to keep source outputs
out of the saved report.

```sh
bundle() {
  jq -n --arg pin "$2" \
    --rawfile manifest "$1/run_manifest.json" \
    --rawfile identity "$1/run_identity.json" \
    --rawfile config "$1/run_config.json" \
    --rawfile results "$1/results.jsonl" \
    --rawfile progress "$1/progress.json" \
    --rawfile summary "$1/summary.md" \
    '{expected_manifest_sha256: $pin, files: {
      "run_manifest.json": $manifest, "run_identity.json": $identity,
      "run_config.json": $config, "results.jsonl": $results,
      "progress.json": $progress, "summary.md": $summary
    }}'
}

{
  bundle "$baseline_dir" "$baseline_sha256" &&
  bundle "$candidate_dir" "$candidate_sha256"
} |
  jq -s 'if length == 2 then {
    schema: "open-evals-fapo-comparison-request-v1", baseline: .[0],
    candidate: .[1], policy: {
      row_threshold: 80, absolute_threshold: 85, maximum_regression: 0
    }} else error("Two bundles required") end' |
  open-evals engine fapo-compare - --out fapo-comparison.json
```

The engine requires complete, successful coverage of the same ordered
cases, within the same tenant, and checks dataset, split, scorer and metric
fingerprints. Any changed dimension must be declared as a variant in
both archives. The row threshold determines pass and fail flips. The
absolute threshold and maximum regression apply to the paired mean score
on the 0–100 scale. The report includes both source pins, score deltas,
flip counts and a replay fingerprint. The CLI returns 0 for pass, 3 for
a failed policy and 2 for invalid or uncontrolled evidence.

The authenticated engine worker accepts the same body at
`POST /v1/imports/fapo/compare`. Use a dedicated trusted worker because the
request includes raw output. The request limit is 8 MiB, with a 4 MiB limit
on the decoded contents of each bundle. The comparison runs no optimizer
and grants no promotion approval.
[Require this comparison for release](release-comparison.md#require-a-fapo-comparison)

### Hand off the optimizer’s final test

Run the [upstream headless optimizer](https://github.com/cisco-foundation-ai/fully-automated-prompt-optimization/blob/e03d2b403cd71d0e3bab1de27fc3b5c9755849d1/docs/processes/headless-optimization.md)
with `--final-test` when the approved experiment reaches its final test.
Retain the SHA-256 of `ledger.jsonl` and the manifest hashes of both final
test arms. Seal the release plan with those manifest hashes and the
approved thresholds. Keep its fingerprint with the release approval.

```sh
open-evals engine fapo-release-plan draft-plan.json --out approved-plan.json
jq --arg ledger "$approved_ledger_sha256" '{
    schema: "open-evals-fapo-handoff-request-v1",
    expected_ledger_sha256: $ledger,
    plan,
    expected_plan_fingerprint: .plan_fingerprint
  }' approved-plan.json |
  open-evals engine fapo-handoff - --workspace "$workspace" --out handoff.json
```

The handoff requires one completed final test for the original baseline
and an accepted candidate. It opens the two bundles selected by the
pinned ledger, checks their manifest pins, and recomputes their case
counts and scores. Keep the ledger and the selected directories under
`evals/` together when moving the workspace. Upstream IDs generated
within one second can coincide. Open Evals checks for distinct start
times within that second and distinct manifest pins in that case.

The CLI writes a new private file containing the original evaluation
outputs. Copy its `comparison` value into `comparisons[target]` in
[the routed release request](release-comparison.md#require-a-fapo-comparison).
Status 0 means the comparison passed, 3 means it failed the plan, and 2
means the evidence was invalid. The hosted release worker can replay the
exported comparison through its authenticated endpoint.

To require the optimizer ledger itself at release, use the
[optimizer release plan](release-comparison.md#require-the-fapo-optimizers-final-test).
Generate the handoff with the approved optimizer plan.

```sh
jq '{
    schema: "open-evals-fapo-handoff-request-v2",
    plan,
    expected_plan_fingerprint: .plan_fingerprint
  }' sealed-fapo-optimizer-plan.json |
  open-evals engine fapo-handoff - --workspace "$workspace" --out optimizer-handoff.json
```

Use the exported `comparison` value for the target with kind
`fapo-optimizer`. This handoff includes the exact ledger text and both
original bundles. Keep the file private and submit it only to the
approved release worker.

### Start A/B from a qualified structural repair

Send a passing [structural qualification](workspace-improvement-runs.md#qualify-a-structural-repair-on-the-protected-holdout)
as `qualification`. Use the same launch fields as a campaign experiment.
Include every required structural, safety, and evaluator review check in
`criticalCheckIds`, including checks inferred by the diagnosis policy.

```sh
open-evals system experiment-structural-plan preparation.json --out launch.json
open-evals system experiment-assign assignment.json
open-evals system experiment-system-outcome outcome-source.json
open-evals system experiment-seal cohort.json
open-evals system experiment-analyze analysis.json
open-evals system experiment-structural-verify replay.json
```

The version 5 plan pins the work order, passing qualification, and both
exact graph bindings. Both arms share the same ordered prompt bundle hash.
Each assignment and outcome also carries its arm's
`graphBindingFingerprint`. The operator uses that binding for execution
and records one archived graph run per outcome. The frozen evaluator covers
the checks, node contracts, prompt text, driver and judge. The only
differences between bindings are the scheduling or dependency edits in the
replayed work order.

Send the original `preparation`, `expectedLaunchFingerprint`, `report`,
`reportFingerprint`, and `sources` to the verifier. Replay checks the cohort
and each outcome against its assigned binding. It rejects prior diagnostic
and reserved case IDs or inputs, and reused provider receipts from diagnosis,
measurement, qualification, or another exposure. A critical failure in a
candidate outcome vetoes eligibility. Cost and latency use the caller's
recorded measurements.

Self-hosted workers started with `--experiments` expose `structural-plan` and
`structural-verify` under `/v1/prompt-experiments`. Launch preparation is
read-only. Enrollment and live dispatch require operator approval.
[Structural A/B and release evidence](results/2026/11-25/qualified-structural-graph-ab/README.md)

### Derive A/B cost and latency from graph archives

For either qualified whole-graph launch, add `resourceAccounting` to the launch
request alongside `qualification` and `design`.

```json
{
  "schema": "open-evals-system-ab-resource-accounting-v1",
  "rates": [{
    "provider": "example-provider",
    "model": "support-model",
    "inputMicrousdPerMillion": 250000,
    "outputMicrousdPerMillion": 600000
  }]
}
```

The launch seals a single rate table for both arms. Both bindings must use
version 10 graph plans and have a rate for every declared target, judge,
council member, adjudicator, and fallback. Rates are integers in
microdollars per million tokens. Use an explicit zero rate to price a
model at zero.

In `experiment-system-outcome`, send the exposure and original artifact
without `costMicrousd` or `latencyMs`. The worker adds up usage across the
target and judge receipts and uses the archived `run.timing.totalMicros`,
which includes target and judge execution. Missing usage, pricing or timing
blocks the projection. Estimated cost covers reported input and output
tokens at the sealed rates. Latency covers the recorded full-case interval.

The receipt and arm summaries carry exact `resources.costPicousd` and
`resources.latencyMicros`. The relative guardrails compare exact resource
totals per measured exposure. The familiar integer microdollar and
millisecond fields round each exposure up for display. The qualified
experiment verifier derives both amounts again from every retained artifact
before the release checker accepts the report. Archived experiments that
use caller measurements retain their original replay contract.
[Verified exact resource gates](results/2026/11-25/metered-graph-ab/README.md)

### Continue a whole-graph experiment

Use `experiment-graph-continue` after a version 4 campaign or version 5
structural experiment closes. The request contains `history` with up to
eight complete verification inputs in chronological order, plus
`diagnosticCases`, `protectedHoldout`, and `mutableComponents` in the
[diagnostic plan format](workspace-improvement-runs.md#attribute-failures-before-choosing-a-component).

```sh
open-evals system experiment-graph-continue next-cycle.json --out continuation.json
open-evals system experiment-graph-diagnosis-verify next-diagnosis-replay.json
```

An eligible candidate becomes the next baseline. A complete no-winner
result keeps the original baseline. An inconclusive comparison blocks
continuation. Each experiment after the first must pin its predecessor
through the version 2 diagnostic plan, start after the prior report,
and keep the selected graph binding, version ID, definition and review
policy. Each new cycle uses fresh diagnostic, holdout and exposure
evidence.

Use the returned `diagnostic.plan` and `diagnostic.planFingerprint` to
[diagnose the next cohort](workspace-improvement-runs.md). Register the
selected binding under the existing operator controls before measuring.
Send the same `history` and the new diagnosis verification input as
`diagnostic` to `experiment-graph-diagnosis-verify`. Planning checks the
case IDs and input pins. Verification also replays the measured inputs
and rejects aliased prior inputs and reused provider receipts. The
resulting diagnosis can feed a prompt campaign or an approved structural
work order.

Keep the replay inputs for every round. Later continuation replays the
complete sequence to check the bindings and cohort separation. The CLI
and the authenticated `/v1/prompt-experiments/{graph-continue,graph-diagnosis-verify}`
routes accept up to 64 MiB per request. Both operations replay evidence.
Evaluation dispatch, enrollment and publication follow their existing
approval requirements.
[Two-cycle verification](results/2026/11-25/whole-graph-continuation/README.md)

### Require a calibrated gym comparison in each round

Set `schema` to `open-evals-gym-gated-graph-continuation-v1` in both
continuation and diagnosis verification requests. Each `history` entry
contains `experiment`, the original whole-graph A/B verification input,
and `gym` with two fields.

- `expectedComparisonFingerprint` pins the saved version 4 gym comparison.
- `evidenceJson` contains the original UTF-8 JSON as a string. Its
  `comparison` field is the input to `gym-release-verify`. Its `actions`
  field maps `baseline` and `candidate` to row IDs. Each row holds the
  graph `policy` and the original turn `artifacts` indexed by fingerprint.
  Preserve numeric types when copying the JSON, including rewards such as `1.0`.

The engine replays the fixture, projected judge evidence, held-out
calibration, and both graphs' action archives. Each episode must include
a verified action. A/B continuation checks both graph bindings against
the replay. An eligible A/B candidate advances when the gym passes. A
fully measured gym failure keeps the baseline. Missing evidence, incomplete
judgments, and failed calibration prevent continuation. The seed includes
the gym decision and verification fingerprint, which become part of the
next diagnosis's lineage pin.

```sh
open-evals system experiment-graph-continue next-cycle.json \
  --gym-registry my_gym_registry --system-verifier "$(command -v open-evals)"
```

Use the same two options for `experiment-graph-diagnosis-verify` or when
starting `open-evals system serve --experiments`. The API uses the trusted
registry and verifier configured at startup. Each gym replay accepts up to
48,000,000 bytes of evidence within the 64 MiB continuation request limit.
[Graph gym policies](gym-episodes.md#use-a-registered-system-graph-as-the-policy)

## Start the next campaign from A/B evidence

Prepare `continuation.json` with `campaignId`, `driverSha256`, a version 6, 7 or 9–13
`plan` template, and `history`. List completed rounds from the start of the
lineage. Each entry contains `artifact`, `artifactFingerprint`, `report` and
`reportFingerprint`. Use the independently retained fingerprints.
For a study-backed round, supply the original `study` object from
preparation in place of `artifact` and `artifactFingerprint`. Continuation
replays that comparison and confirms its pins against the sealed A/B plan.
For a graph-backed round, include `systemEvidence` with `promptNodeId`,
`criticalCheckIds` and `sources`. Continuation and registry loading will
replay those outcomes before accepting the next campaign.
For a qualified launch, include `qualifiedLaunch: {preparation, expectedLaunchFingerprint}`
on that history entry in the portable CLI or system worker request. The
successor binding retains the qualified verification fingerprint and
keeps the graph holdout out of subsequent optimizer datasets.

- A `candidate_eligible` report seeds the next round with the candidate's
  compiled text and version ID.
- A complete `no_winner` report keeps the experiment's baseline text and
  version ID. Use a different search policy or rule edits to try again.
- Missing outcomes or insufficient assignment units block continuation.

Set the new plan's baseline to the selected compiled text. For a component
campaign, keep the component ID, start offset and protected prompt frame.
Use the end offset of the selected component text.

```sh
open-evals system experiment-continue continuation.json --out next-campaign.json
shasum -a 256 continuation.json
```

Open Evals replays the optimizer and A/B reports and checks that they bind the same
prompt versions. It seals a version 8 plan for templates 6 and 7 and
preserves the template version for [beam search](scenario-campaigns.md#explore-combinations-with-beam-search),
[genetic search](scenario-campaigns.md#combine-authored-edits-with-genetic-search),
[Pareto reflection](scenario-campaigns.md#explore-complementary-candidates-with-pareto-reflection),
[fixed components](#qualify-the-selected-component) and [GEPA](#run-gepa-inside-a-registered-campaign).
The new holdout must use fresh row
IDs and input texts. Prior holdout cases stay reserved across all later splits.
When a verified round carries
[`dataClassification`](scenario-campaigns.md#protect-holdout-rows-by-source-identity),
the successor must also carry it. Continuation checks the original
dataset and source row IDs against previous holdouts even if a later
revision renames the campaign row or rewrites its text. The check
also prevents a previously used source row from entering a new holdout.
With grouped classification, the same restrictions apply to every case
sharing a `groupId`, including variants from another source. Preserve
grouped classification in every successor once a round uses it. A
version 1 campaign can upgrade to grouped classification. Its earlier
rounds retain row-level checks because they have no group IDs.
The template can use a different runtime. The plan records the report and
optimizer fingerprints for up to eight prior rounds.
Study-backed preparation and continuation are available through the CLI
and the worker's `/v1/prompt-experiments/plan` and `/continue` routes. Save the
study alongside the A/B report for the next round. The continuation input
and its registry proof file each accept up to 24 MiB.

Register the returned `plan` with the normal `campaignId` and `driver` fields.
Include `continuation` with `file` set to the retained input path relative to
the registry and `sha256` set to its exact file hash. The registry checks the
input bytes and repeats the preparation before loading the runtime. Use the
returned `reference` to target the registered campaign.
[Run a registered campaign](system-worker.md#serve-prompt-improvement-campaigns)
· [Local continuation verification](results/2026/11-21/prompt-ab-continuation/verification.json)
· [Study-backed continuation verification](results/2026/11-22/study-backed-prompt-ab/verification.json)

## Record a workspace experiment

Prepare the plan with the compiled prompt versions saved in the target
workspace. Use a completed [workspace improvement run](workspace-improvement-runs.md)
or an archived optimizer study with a unique qualified winner. Approval is
tied to the workspace, experiment ID and plan fingerprint. The operator sets
`OPEN_EVALS_PROMPT_AB_GRANTS` to a JSON array of exact approved entries.

```json
[
  {"workspaceId":"workspace-example","experimentId":"support-ab","planFingerprint":"<plan fingerprint>"}
]
```

Before the assignment window opens, the workspace administrator sends
one of these bodies to `POST /api/v1/prompt-experiments`.

| Source | Body |
| --- | --- |
| Completed workspace improvement run | `{executionId, plan, planFingerprint}` with a version 1 plan or a graph-bound version 3 plan. |
| Archived optimizer study | `{study, plan, planFingerprint}` with a version 2 plan or a graph-bound version 3 plan, using the same `study` object used to prepare it. |
| Saved workspace optimizer study | `{studyExecutionId, plan, planFingerprint}` with a version 2 plan or a graph-bound version 3 plan. |

The application loads the saved prompt versions, replays the evidence and
checks the rebuilt plan against the approved fingerprint before recording
the schedule. Study enrollment saves the plan and its provenance pins. Keep
the original study archive for offline replay and campaign continuation.
The enrollment application accepts request bodies up to 12.25 MiB.

Use each of these operations under `/api/v1/prompt-experiments/<experimentId>`.

| Operation | Body | When |
| --- | --- | --- |
| `POST /assign` | `planFingerprint`, opaque `assignmentUnitId` and `requestId` | Within the approved assignment window. |
| `POST /resolve` | Same fields as `/assign` | For a workload that needs the assigned compiled prompt. |
| `POST /outcome` | `planFingerprint` and `outcome` with the fields above except `recordedAt` | After recording the exposure, within the outcome window. |
| `POST /system-outcome` | `planFingerprint`, `requestId`, `systemRunId`, `artifactFingerprint`, `costMicrousd`, `latencyMs` | After a graph-bound exposure has a completed system run in this workspace. |
| `POST /seal` | `planFingerprint` | After assignment closes. |
| `POST /analyze` | `planFingerprint` | After sealing the cohort and closing outcomes. |
| `POST /continue` | Campaign template and pinned experiment history | After the workspace has saved the final A/B report. |
| `GET` | None | Read the plan and final report under the existing workspace scope. |

The application uses the database clock to timestamp receipts, the cohort
and the report. Enrollment, cohort sealing and analysis require an admin
session. Exposure and outcome requests require `experiments:write` and
editor access, including project scope for restricted API keys. Reading
uses `prompts:read` and viewer access.

Assignment commits the exposure and returns the pinned prompt ID and hash.
The workload invokes the assigned prompt following a new `201` assignment.
An identical retry returns `200` and `replayed: true` with the original
receipt. Use that response for reconciliation. A different unit with the
same request ID is a conflict. Removing the grant stops further
assignments. Evaluator services submit outcomes with the prompt hash and
evidence fingerprint from the actual execution. Report generation uses
the saved cohort and outcomes and returns the stored report on retry.

### Resolve a prompt from approved workload code

Use `POST /api/v1/prompt-experiments/<experimentId>/resolve` with a key
scoped to the experiment's workspace and project. The route requires
`experiments:write` and `prompts:read` with editor access. It reads and
verifies the selected version's compiled text in the transaction that
records the exposure. A version conflict leaves the exposure unwritten.
The same exact plan grant controls both assignment routes.

HTTP 201 returns `{ exposure, replayed: false, prompt: { definitionId,
compiledText } }`. The exposure contains the version ID and SHA-256 of the
compiled prompt. HTTP 200 returns `{ exposure, replayed: true }` for an
already committed request ID. Treat 200 as reconciliation, including
when the first response was lost. Preserve the request ID from the
workload for each retry.

```ts
const resolved = await client.resolveExperimentPrompt(approvedPlan, {
  assignmentUnitId,
  requestId,
});
if (!resolved.replayed) {
  await executeAssignedPrompt(resolved.prompt.compiledText, resolved.exposure);
}
```

`resolveExperimentPrompt` is available on the TypeScript `OpenEvalsClient`.
It recomputes the expected assignment from the approved plan and verifies
the exact UTF-8 prompt hash before returning the compiled text. Use
the receipt's request ID, version ID and prompt hash to link actual
execution evidence and submit the evaluated outcome. Keep outcome
collection and target invocation in the approved workload.
[Local integration evidence](results/2026/11-25/workspace-experiment-prompt-resolution/verification.json)

### Prepare A/B from a saved workspace study

With an administrator session, send `studyExecutionId`, `definitionId`,
`baselineVersionId`, `candidateVersionId` and `design` to
`POST /api/v1/prompt-experiments/prepare`. The session must own the completed
[workspace study](workspace-improvement-runs.md#compare-optimizer-policies-in-a-workspace-study).
The service replays it and loads both saved prompt versions. If the study
has a unique qualified winner, the response contains the plan and the
`planFingerprint` for review.

After the normal A/B grant is in place, enroll with the saved study
execution ID and prepared plan. Enrollment stores the execution reference
and plan. The application retrieves that same archive when preparing a
successor, so the continuation request can carry just the experiment ID
and report fingerprint for that round.

### Operate the workspace experiment from the CLI

Set `OPEN_EVALS_URL` to the workspace application and use its
[private session file](workspace-improvement-runs.md#start-and-resume-from-the-cli).
The [portable CLI](self-hosted-workers.md#transfer-the-headless-workers-as-source)
supports the same commands.
Save the study preparation request described above as `study-request.json`.

```sh
open-evals experiment prepare --file study-request.json --out review.json
open-evals experiment enroll --file review.json
open-evals experiment status --experiment-id "$experiment_id"
```

Review the plan in `review.json` and authorize its exact fingerprint in
`OPEN_EVALS_PROMPT_AB_GRANTS` before enrolling. Preparation binds the
review file to the issuing application and stored study. Enrollment checks
the plan fingerprint locally and uses the workspace grant on the server.
Repeating enrollment with the same approved review returns the original
registration. Status reports the plan pin and, once available, the verified
report pin and decision.

Seal after the assignment window closes. Analyze after the outcome window
closes. Pass the same review file to both commands. They validate the endpoint
and plan, replay the returned artifact, and write it to a private file.

```sh
open-evals experiment seal --file review.json --out cohort.json
open-evals experiment analyze --file review.json --out report.json
```

For a qualified experiment, `analyze` sends the launch proof retained in
the review. The workspace verifies the proof and saved graph outcomes before
finalizing the report. Identical retries preserve the original files.
[Portable CLI verification](results/2026/11-25/portable-prompt-operations/verification.json)

Save the [continuation request](#prepare-the-next-campaign-from-saved-reports)
as `next-round.json`. Use the report pin from status in its history.

```sh
open-evals experiment continue --experiment-id "$experiment_id" \
  --file next-round.json --out continuation.json
```

The CLI replays the returned lineage and exports the worker's continuation
proof to a private file. It prints the successor binding fingerprint for
registration and review. Running the next campaign still uses its own
execution grant.
[Workspace experiment CLI verification](results/2026/11-24/workspace-experiment-cli/verification.json)

### Bind a workspace experiment to graph evidence

Prepare the graph evaluator fingerprint as described in
[Derive outcomes from archived graph runs](#derive-outcomes-from-archived-graph-runs).
Add the same selection to the preparation request as `design.outcomeEvidence`.

```json
{
  "kind": "system",
  "promptNodeId": "answer",
  "criticalCheckIds": ["policy"]
}
```

Preparation seals a version 3 plan. Enroll and assign it using the usual
approval and exposure flow. Register one graph binding per arm with the
same graph ID, runtime and checks. Change the selected node's instructions
to the compiled prompt for each arm. Use the exposure's `requestId` as the
graph case ID. A
[workspace system run](workspace-system-runs.md) uses its selected saved
row ID as the graph case ID.

Submit `/system-outcome` using a workspace editor session with
`experiments:write` and `evals:read`. Use the completed run's UUID and
retained artifact fingerprint. The application replays the saved graph
and checks that the system run was claimed at or after assignment.
It verifies the assigned prompt, evaluator fingerprint and required checks,
then derives quality and critical failure from replay.
The workload supplies cost and latency. The database sets the acceptance
time and saves the source ID together with the outcome. Identical retries
return the original receipt. Version 3 plans only accept this archive path
for workspace outcomes.

The final A/B report contains outcome receipts and their graph
fingerprints. Keep the workspace archives available for continuation.
[Workspace graph outcome verification](results/2026/11-24/workspace-graph-prompt-ab/verification.json)

### Enroll a qualified workspace experiment

With an administrator session and access to system evidence, send
`qualifiedLaunch: {preparation, expectedLaunchFingerprint}` to
`POST /api/v1/prompt-experiments/prepare`. Use the original
[qualified launch request](#start-ab-from-a-qualified-graph) for
`preparation`. The application replays it and checks both saved prompt
versions. Include `studyExecutionId` when using an actor-owned workspace
optimizer study. The saved study must reproduce the same plan.

To prepare from the workspace CLI, save that request as
`workspace-qualified.json`. The review file retains the original proof.

```sh
open-evals experiment prepare --file workspace-qualified.json --out review.json
```

Review the returned launch fingerprint and the two graph bindings. Add
`qualifiedLaunchFingerprint` alongside `workspaceId`, `experimentId` and
`planFingerprint` in the approved `OPEN_EVALS_PROMPT_AB_GRANTS` entry.
The server requires that exact grant for enrollment, assignment and prompt
resolution. The enroll API accepts `plan`, `planFingerprint`,
`qualifiedLaunch` and the optional `studyExecutionId`.

```sh
open-evals experiment enroll --file review.json
open-evals experiment status --experiment-id "$experiment_id"
```

Use the enrolled graph for each assigned arm when recording
`/system-outcome`. Use the [CLI seal and analyze commands](#operate-the-workspace-experiment-from-the-cli)
to close the experiment. When calling the API directly, include the same
`qualifiedLaunch` with `planFingerprint` after closing the outcome window in
`POST /api/v1/prompt-experiments/<experimentId>/analyze`. The report is
finalized after replay of the qualification and saved outcomes. The
stored verification receipt binds the report to the launch and is checked
when reviewing promotion. Promotion still requires the normal approvals.
[Local enrollment and analysis evidence](results/2026/11-25/qualified-workspace-enrollment/verification.json)

### Export qualified workspace evidence for a release

Use a workspace editor session with `experiments:write` and `evals:read`.
After A/B analysis, send `preparation`, `expectedLaunchFingerprint` and
the retained `reportFingerprint` to
`POST /api/v1/prompt-experiments/<experimentId>/qualified-evidence`.
The workspace loads the completed report and system runs from saved
receipts, then replays the qualification, launch and assigned graph
outcomes. Keep the response in the same private boundary as the original
graph evidence. Requests and responses have a 24 MiB limit.

With the workspace CLI, save the same request as `qualified-launch.json`.
The CLI independently replays the response and saves its comparison in
a private file.

```sh
open-evals experiment qualified-evidence --experiment-id "$experiment_id" \
  --file qualified-launch.json --out comparison.json
```

Put the exported comparison under the prompt definition in the
[mixed release evidence request](release-comparison.md#require-ab-from-a-qualified-graph).
[Workspace replay evidence](results/2026/11-25/qualified-workspace-release/verification.json)

### Prepare the next campaign from saved reports

Use a workspace administrator session to send `campaignId`,
`driverSha256`, `plan` and `history` to
`POST /api/v1/prompt-experiments/<experimentId>/continue`. Use the
[continuation template](#start-the-next-campaign-from-ab-evidence) with
only `ruleEdits` inside `plan.prompts`. The server supplies the baseline
text from the saved version selected by the final A/B report and checks
its compiled hash. For a component campaign, give the template the
component boundaries for that version.

List up to eight completed rounds in order, ending with the experiment in
the URL. Supply `experimentId` and the retained `reportFingerprint` for
each round. For a round enrolled with a portable study object, include
its original `study`. For a saved workspace study, use its owner session.
For a version 3 graph round, the workspace loads and replays the saved
system runs and includes them in the continuation proof. The session
needs `evals:read`. For earlier plans that used graph evidence, supply their
`systemEvidence` explicitly. When the round came
from a workspace improvement run, use the account that owned that
execution. The endpoint loads the stored reports and verifies the whole
lineage, including the separation of holdout cases across rounds.

For an A/B round enrolled from a qualified graph, include
`qualifiedLaunch: {preparation, expectedLaunchFingerprint}` in its history
entry. The workspace replays it with the stored report and graph outcomes
and takes an inline optimizer study from the launch proof. The next
binding retains the qualified verification fingerprint.

The response contains `plan`, `reference` and `proof`. Save the proof
in the same private boundary as the source evidence. Extract it using
`jq '.proof' continuation-response.json > continuation.json` and use
that file and its SHA-256 in the worker registry. Preparation is
read-only. Executing the registered binding uses the normal campaign
approval.
[Workspace continuation verification](results/2026/11-22/workspace-prompt-continuation/verification.json)

## Review and apply a release

The workspace API can promote an eligible A/B candidate and restore the
previous release. Enrollment records the project of the definition's
target. If the target has no project, enrollment records workspace
scope. A formerly enrolled experiment with no recorded scope can still
be analyzed and read. Starting a release requires the scope recorded
at enrollment to match current ownership. The selected
scope must already have an active release with the report's baseline
version and compiled prompt hash. Promotion publishes the candidate at
that scope.

Use an authenticated workspace administrator session for each call to
`/api/v1/prompt-experiments/<experimentId>/release-actions/<requestId>`.
Choose a UUID for each new request. Every command includes the stored
`reportFingerprint`.

| Method | Additional fields | Result |
| --- | --- | --- |
| POST | `command: "request"`, `action: "promote"`, `reason`, `promotionRequestId: null` | Records the pending request and the exact release and prompt pins. |
| GET | `reportFingerprint` as a query parameter | Returns the approval with any application receipt. |
| POST | `command: "approve"` or `"reject"`, `approvalFingerprint`, `reason` | Records the decision against the fingerprint returned with the request. |
| POST | `command: "apply"`, `approvalFingerprint` | Applies an approved change and returns its receipt. |
| POST | `command: "request"`, `action: "rollback"`, `reason`, `promotionRequestId` | Opens a new request for the prior release from the applied promotion. |

Review and apply a rollback through the same commands using its own
request ID and fingerprint. The transaction checks the active release and
prompt bytes again before switching the release. A switch or restoration
that makes an earlier approval stale returns HTTP 409. Repeating a
successful apply returns the saved receipt.

### Apply an approved release from the CLI

Set `OPEN_EVALS_URL` to the workspace application and use a
[private administrator session file](workspace-improvement-runs.md#start-and-resume-from-the-cli).
A release request file contains the experiment identity, a new request UUID,
the retained report fingerprint, and the desired action.

```json
{
  "experimentId": "support-ab",
  "requestId": "00000000-0000-4000-8000-000000000020",
  "reportFingerprint": "<retained report SHA-256>",
  "action": "promote",
  "promotionRequestId": null,
  "reason": "The A/B report meets the acceptance criteria."
}
```

```sh
open-evals release request --file release-request.json --out review.json
open-evals release status --file release-request.json
open-evals release approve --file review.json --reason "A/B evidence reviewed" --out approved.json
open-evals release apply --file approved.json --out receipt.json
```

Review the source and destination releases, prompt fingerprints and scope
in `review.json` before deciding. Use `release reject` with the same file
and a reason to record a rejection. Apply verifies the review against the
stored approval, then posts the pinned approval fingerprint. The server
rechecks the active release in its transaction.

If the connection drops, use `release status` with the original request
file to recover the current approval and receipt fingerprint. Add
`--out status.json` to save the current review. An identical apply
returns the original receipt. The CLI writes private evidence files and
preserves an existing destination with different contents.

To restore the previous release, author a new request UUID with
`action: "rollback"` and the applied promotion's UUID in
`promotionRequestId`. Keep the same report fingerprint and use the same
request, decision and apply commands with the new review file.
[Release CLI verification](results/2026/11-24/workspace-release-cli/verification.json)

## Compare several prompt versions with one control

A fixed-horizon multi-arm plan compares three to eight authored prompt
versions in one cohort. Declare the same evaluator, assignment and outcome
windows and quality, cost and latency limits before assigning traffic.
The plan request uses the A/B design fields with per-arm `weightBps` in
place of `candidateWeightBps`. Supply `definitionId`, `design`,
`controlArm` and an ordered `arms` list. Each arm has an `id`,
`versionId`, `compiledText` and integer `weightBps`. The weights total
10,000 basis points. The saved plan contains the prompt hashes.

| Operation | Input |
| --- | --- |
| `multi-arm-plan` | Design and authored arms |
| `multi-arm-assign` | `plan`, retained `planFingerprint`, `assignmentUnitId`, `assignedAt` |
| `multi-arm-seal` | `plan`, retained `planFingerprint`, `sealedAt`, and the exposure records |
| `multi-arm-analyze` | `cohort`, retained `cohortFingerprint`, `analyzedAt`, and the outcome receipts |
| `multi-arm-verify` | `report`, retained `planFingerprint`, and retained `reportFingerprint` |

Use `open-evals system experiment-<operation>` or send an authenticated
POST to `/v1/prompt-experiments/<operation>`. The assignment is stable
for a unit within the pinned plan. For each dispatched request, save a
unique `requestId` alongside its assignment. Seal those exposures after
the assignment window closes. Analyze after the outcome window closes
using the ordinary A/B outcome fields for each request. Use stable,
independent assignment units and retain all dispatched IDs.

The report averages repeated requests within an assignment unit. It compares
each variant against the predeclared control with simultaneous Hoeffding
bounds at `alphaBps / (arms.length - 1)` per contrast. The comparison
uses bounded unit outcomes and a fixed horizon. Each variant must clear the
minimum quality effect, critical failure check, and resource limits. The
eligible variant with the highest lower bound is selected. A tie gives
`no_winner`, and a missing outcome or undersized arm makes the report
`inconclusive`. The report retains every arm and its denominator.
[Hoeffding's inequality](https://doi.org/10.1080/01621459.1963.10500830)

### Run a multi-arm experiment in a workspace

A workspace admin prepares a plan from saved versions of the same prompt
definition. Send `schema: "open-evals-workspace-prompt-multi-arm-prepare-v1"`
with `definitionId`, `design`, `controlArm`, and `arms` to
`POST /api/v1/prompt-experiments/prepare`. Each arm supplies `id`,
`versionId`, and `weightBps`. The workspace reads the compiled text and
returns `plan` and `planFingerprint` for review. The CLI saves that pair in
a private file bound to the workspace endpoint.

```sh
open-evals experiment prepare --file draft.json --out review.json
open-evals experiment enroll --file review.json
open-evals experiment seal --file review.json --out cohort.json
open-evals experiment analyze --file review.json --out report.json
open-evals experiment status --experiment-id "$experiment_id"
```

The operator grants the exact `workspaceId`, `experimentId`, and
`planFingerprint` through `OPEN_EVALS_PROMPT_AB_GRANTS`. Enroll before the
assignment window opens. During the window, POST to
`/api/v1/prompt-experiments/<id>/resolve` with `planFingerprint`,
`assignmentUnitId`, and `requestId`. The first successful response saves
an exposure and returns its pinned prompt. An identical retry returns the
original receipt. Use `/assign` when the workload already has the pinned
prompt versions. Record each outcome through `/outcome` with the
`planFingerprint` and the ordinary outcome fields under `outcome`.
Seal after the assignment window and analyze after the outcome window.

The report records an eligible variant for review. The qualified A/B
workflow remains the release path for prompt promotion.
[Portable example](results/2026/11-26/multi-arm-prompt-experiments/README.md)
[Workspace verification](results/2026/11-26/workspace-multi-arm-prompt-experiments/README.md)

### Continue prompt improvement from a multi-arm report

Start with a completed version 2 optimizer study. The study may have several
offline leaders. Each experimental variant needs a distinct optimizer arm
that passed its held-out qualification. Use the optimizer arm name as the
variant ID. Use a separate ID such as `incumbent` for the experimental control
when the optimizer study's `control` policy produced a variant. The
experimental control uses the shared baseline version. A study with baseline
disagreements cannot enter this workflow.

For the portable worker, add `study` to the multi-arm plan request. Supply
`record`, `expectedStudyFingerprint`, and `expectedRecordFingerprint` in
that object. Run `open-evals system experiment-multi-arm-study-plan` or POST
to `/v1/prompt-experiments/multi-arm-study-plan`. Keep using the multi-arm
assignment, sealing, analysis, and verification commands for the resulting
plan. The plan fingerprint covers the optimizer study and every prompt hash.

In a workspace, add `studyExecutionId` to the multi-arm draft before running
`experiment prepare`. The CLI carries it into enrollment. The workspace
replays the completed study and checks every authored version. To continue,
include `experimentId`, `planFingerprint`, and `reportFingerprint` in each
multi-arm history entry for `experiment continue`. The workspace reads the
saved study and report and writes a private continuation proof. The same
proof can be replayed with `open-evals system experiment-continue`. Portable
callers can construct it directly with `study`, `planFingerprint`, `report`,
and `reportFingerprint` in each multi-arm history entry.

A complete report with an eligible variant seeds the next optimizer plan with
that exact saved version and preserves the editable component. A complete
report without a winner keeps the incumbent. An inconclusive report stops
continuation. Retain the history from the first round and supply fresh
holdout cases. The resulting plan is ready for separate campaign registration
and approval.
[Two-round replay and PostgreSQL verification](results/2026/11-26/multi-arm-study-continuation/README.md)

## Self-host

Set `OPEN_EVALS_SYSTEM_TOKEN` and run `open-evals system serve --experiments`.
Send bearer-authenticated POST requests with the CLI JSON shapes to
`/v1/prompt-experiments/plan`, `/assign`, `/seal`, `/analyze`, `/verify` and `/continue`
under the same prefix. The worker accepts completed analysis decisions as
HTTP 200, including `no_winner` and `inconclusive`. It processes supplied
artifacts, and the workload remains the owner of traffic execution and
approved release changes.

[Optimizer and experiment worker verification](../tests/integration/improvement-worker.test.mjs)

[Workspace experiment verification](../tests/integration/workspace-prompt-experiments.node.mjs)
· [Workspace enrollment from a study](results/2026/11-22/workspace-study-backed-prompt-ab/verification.json)
