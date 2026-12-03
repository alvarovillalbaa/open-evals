# Release comparisons

Last updated 2026-12-02

For original single-agent and multi-node graph runs, compare
[archived system bindings](system-worker.md#compare-archived-system-bindings).
To apply the same release decision to graph cases and Harbor benchmarks,
compare [two archived system suites](system-worker.md#compare-two-archived-suites-before-release).
For policies that act in an environment, compare
[paired gym episodes](gym-episodes.md#compare-two-policies-on-the-same-gym-cases).

Open Evals compares a baseline and a candidate evaluated on the same rows.
The report counts changes in both directions and shows whether the candidate
clears the existing evaluation gate, the minimum score, the allowed score
drop and the critical-row check. All four checks apply independently. A
candidate scoring 91 against a baseline of 90 still fails if it breaks a
critical row that passed before.

## Check complete coverage before interpreting a paired rate

The Python `build_flip_matrix` and `mean_score_delta` helpers pair on the
full measurement key. It includes row, evaluator, evaluator revision, and
unit fingerprint. Each side can supply a key only once. If a retry emits
the same key twice, the caller must resolve which measurement to retain
before comparison. Input order should never decide the verdict.

Suppose one case improves and a second case becomes unscorable. In the
paired table only the first has two known verdicts. The second appears
under `indeterminate`. A key present on only one side appears in that
side's unpaired list. Both kinds of evidence gaps block `RegressionPolicy`
by default. `allow_unpaired=True` explicitly permits partial coverage
for this policy, provided at least one pair still has two known verdicts.
The separate release artifact always requires a verdict for every
executed row.

Among pairs with two known verdicts, divide pass-to-fail flips by the
number of baseline passes. A zero rate alongside an indeterminate case
can reflect a missing denominator. The
score delta helper similarly averages only keys with scores on both
sides. A numeric mean on that subset cannot fill a missing verdict.
[Archived release and incomplete-evidence controls](../../lab/docs/results/2026/11-21/paired-regression-coverage.md)

## Pin behavior from a Git commit

Supply the target's registered behavior sources as repository-relative file
or directory paths. Use the same source selectors for both arms. The
target's evaluator and rubric have their own instrument pin.

```json
{
  "schema": "open-evals-repository-behavior-request-v1",
  "target": "support-agent",
  "ref": "HEAD",
  "sources": ["src/support", "config/models.toml"]
}
```

```sh
open-evals engine behavior-pin request.json --repo-root "$repo" --out behavior.json
open-evals engine behavior-verify behavior.json --repo-root "$repo"
```

The pin resolves the revision to a full commit ID and records the
`behavior_checksum` consumed by the release projection. The engine
hashes the selected Git blob bytes and paths. It sorts the unique source
selectors, then sorts the files within each selector. A file reached
by two distinct selectors contributes twice, preserving the historical
Clous checksum format. A path absent at the selected commit contributes
no files.

Keep the verified pin alongside the evaluation plan. Verification reads
the exact committed objects. It works in a dirty checkout and requires the
Git objects to be available locally. The pin contains path selectors and
hashes. Staged runtime verification can check the corresponding filesystem
bytes through the Python library.
[Local verification](results/2026/11-21/repository-behavior/verification.json)

## Plan a comparison from a Git merge base

Use `behavior-pair-plan` to resolve a candidate and its upstream ref.
The plan records the exact upstream commit and uses the merge base as
the baseline. Both arms use the same behavior selectors. The instrument
selectors come from the candidate commit and must be disjoint from the
behavior selectors.

```json
{
  "schema": "open-evals-repository-pair-request-v1",
  "target": "support-agent",
  "candidate_ref": "HEAD",
  "upstream_ref": "origin/main",
  "behavior_sources": ["src/support", "config/models.toml"],
  "instrument_sources": ["evals/support", "evals/judges"]
}
```

```sh
open-evals engine behavior-pair-plan pair-request.json --repo-root "$repo" --out pair.json
jq -nc --slurpfile pair pair.json --arg pin "$pair_pin" \
  '{plan: $pair[0], expected_fingerprint: $pin}' \
  | open-evals engine behavior-pair-verify - --repo-root "$repo"
```

Retain the pair fingerprint independently as `pair_pin`. Verification
reads the recorded Git objects and recomputes the merge base and all
three checksums. Equal behavior checksums produce
`status: "behavior_unchanged"`. A missing instrument or a behavior
selection empty on both sides returns an error.

### Prepare local execution directories

Save the same verification request as `pair-proof.json`. Choose a new
staging directory under an existing parent. The stage command exports the
candidate Git archive into both arm directories, then replaces the declared
behavior files with the blobs and executable modes from each arm's commit.
It checks the declared behavior and instrument bytes before printing receipts.

```sh
open-evals engine behavior-pair-stage pair-proof.json --repo-root "$repo" \
  --destination "$stage" --out staged-pair.json
open-evals engine behavior-pair-stage-verify pair-proof.json --destination "$stage"
```

Run your trusted evaluation harness from `"$stage/baseline"` and
`"$stage/candidate"`. Use the same case data and instrument configuration
with each arm. The stage command writes local source directories and
leaves execution to the host. Recheck the staged bytes before execution
and keep the stage receipts alongside the run archives.
[Local stage and replay evidence](results/2026/11-25/repository-pair-staging/README.md)

### Stage a run authorized by a host application

Python hosts can use `stage_repository_execution` to create a readback
receipt for a single reserved evaluation. Supply a private empty directory,
the Git repository, a `RepositoryExecutionScope` with the registered behavior
and instrument paths, and the run's `RepositoryExecutionPins`. The engine
exports the instrument commit, overlays the selected behavior commit, and
checks the staged bytes and installed wheel against the receipt. Use
`verify_repository_execution` with the same scope and independently held
pins in the staged runner before it calls a provider. The host authorizes
the run and launches its own runner.
[Clous adapter and installed-wheel replay](results/2026/11-27/clous-repository-execution/README.md)

### Stage and verify one execution from the CLI

Use `behavior-execution-stage` when the host already selected the behavior
and instrument commits for a run. Use `behavior-pin` to compute the behavior
checksum for that target and the same ordered behavior sources. Build the
staging request with the two exact commits and the run's ID.

```json
{
  "schema": "open-evals-repository-execution-request-v1",
  "scope": {
    "target": "support-agent",
    "behavior_sources": ["src/support"],
    "instrument_sources": ["evals/judges"],
    "receipt_path": ".execution.json",
    "engine_pin_path": "engine.pin.json",
    "require_wheel_receipt": true
  },
  "pins": {
    "evaluation_execution_id": "eval-support-42",
    "behavior_commit": "<exact behavior commit>",
    "instrument_commit": "<exact evaluator commit>",
    "behavior_checksum": "<checksum retained from behavior-pin>"
  }
}
```

The destination must be a new directory. Keep the emitted receipt and
retain its `fingerprint` independently of the staged directory. The
staged runner can verify the files using that external fingerprint,
including when the original Git checkout is unavailable.

```sh
open-evals engine behavior-execution-stage execution.json \
  --repo-root "$repo" --destination "$stage" --out execution-receipt.json

jq -nc --slurpfile request execution.json --slurpfile receipt execution-receipt.json \
  --arg pin "$execution_receipt_pin" \
  '{request: $request[0], receipt: $receipt[0], expected_fingerprint: $pin}' \
  | open-evals engine behavior-execution-verify - --destination "$stage"
```

Keep the source selectors in the same order on replay. Set
`require_wheel_receipt` to `true` when the host requires strict wheel
attestation. It defaults to `false` for hosts that stage instrument-only
repositories with no installed-engine pin. If the repo bridges older
vendored sources, identify that directory with `vendored_engine_path`.
For a new wheel-bound release, use
`open-evals-repository-execution-request-v2` with
`require_wheel_receipt: true` and copy both selector lists from the verified
Git pair. This request hashes evaluator files in Git path order, including
directories whose names share a prefix with a file. The portable receipt
format remains `open-evals-repository-staged-execution-v1`.
After verification, launch the host's authorized runner against the
staged tree.
[Installed CLI rehearsal](results/2026/11-27/repository-execution-cli/README.md)

### Verify a staged instrument with its installed wheel

For a v2 execution request, use `behavior-execution-verify` to check
the Git-ordered instrument and the rest of the execution receipt together.
The instrument-only command uses v1 path ordering. Retain the wheel-bound
`instrument_checksum` from the approved v1 receipt and save a JSON
verification request with the same ordered source selectors.

| Field | Value |
| --- | --- |
| `schema` | `open-evals-staged-instrument-request-v1` |
| `sources` | Ordered, repository-relative evaluator source paths or directories |
| `engine_pin_path` | Repository-relative path to the exact wheel pin file |
| `expected_instrument_checksum` | The retained wheel-bound instrument checksum |
| `vendored_engine_path` | Optional repository-relative path that must be absent when the wheel pin is present |

```sh
open-evals engine behavior-instrument-verify instrument-proof.json \
  --destination "$stage/candidate" --out instrument-receipt.json
```

Run this local command in the Python environment that will execute the
evaluation. It recomputes the checksum from the staged source bytes,
the exact pin file bytes and the installed engine source digest. It
also checks the wheel digest against the installer's recorded receipt.
It returns the instrument, engine source and wheel digests. Use the
same request for each arm when both are expected to share the instrument.
[Installed wheel and Clous verification](results/2026/11-27/installed-instrument-binding/README.md)

### Bind the archived runs

The execution host supplies the observed `behavior_commit`,
`instrument_commit` and `instrument_checksum` from each arm. Put the
archived run pin in each arm's `source` field. It has `kind`,
`run_id`, `behavior_checksum` and `result_fingerprint`, with the
source-specific fields described below for Promptfoo or OpenAI Evals.
Send both arms as `baseline` and `candidate` along with `pair`,
`expected_pair_fingerprint`, `absolute_threshold` and
`maximum_regression`.

Use `engine release-repository-source-plan` or authenticated
`POST /v1/release/sources/repository-plan`. The worker checks the
retained pair fingerprint and matches the execution receipts against the
commits and checksums. The host verifies Git with `behavior-pair-verify`.
The returned v4 source comparison plan retains the Git pair. Keep its
`plan_fingerprint` with the execution receipts. Pass the plan and
original archives to `release-source-compare`, then replay with
`release-source-verify` and the retained plan fingerprint. The replay
checks that both run pins and the shared instrument still match the pair.

### Bind wheel-attested executions

For locally staged, wheel-attested evaluations, send both source pins directly
as `baseline` and `candidate`. Each `source.run_id` from the Git-only request
above becomes the corresponding arm's `run_id` and must equal that staging
request's `evaluation_execution_id`. Keep `pair`,
`expected_pair_fingerprint`, `absolute_threshold` and `maximum_regression`.
Add `staged_execution` with these fields.

| Field | Value |
| --- | --- |
| `engine_pin_sha256` | SHA-256 of the exact engine pin file bytes verified for both arms |
| `baseline` | Baseline `{request, receipt, expected_fingerprint}` accepted by `behavior-execution-verify` |
| `candidate` | Candidate `{request, receipt, expected_fingerprint}` accepted by `behavior-execution-verify` |

Use the same CLI and HTTP operations above. The v5 plan retains the raw Git
instrument hash in `repository_pair` and the wheel-bound hash in
`instrument_checksum`. Planning and replay recompute the binding from the
Git checksum, pin file hash and engine source hash, and require both receipts
to name the same wheel. A v1 execution request can supply a receipt when its
selector order and instrument checksum already match the Git pair.
Keep the plan fingerprint and both receipt fingerprints independently of
the archives. Run `behavior-execution-verify` on each staging host before
scoring. The comparison worker validates the archived proof with the
retained pins and can replay it with Git and the staging directories offline.
[Installed CLI and authenticated HTTP replay](results/2026/11-27/repository-wheel-bound-release/README.md) ·
[Linux worker archives and replay](results/2026/11-27/build71-offline-images/README.md#verification)

### Bind private host results

Hosts that keep original results private can build the wheel-bound plan
with `prepare_staged_repository_comparison` from
`open_evals_engine.comparison.repository_evidence`. The host authorizes both
runs and supplies their `RepositoryRunEvidence` plus the same Git pair and
independently retained `staged_execution` proofs. The helper requires each
receipt to match the one on the authorized saved result. It returns a v6
plan, its fingerprint and `sources` with per-export opaque row IDs, scores
and verdicts. The original observations and protocol values stay in the host.

The same `release-repository-source-plan` CLI and API also accept two
`kind: "projection"` source pins with `staged_execution`. Each pin uses the
run ID, behavior and result hashes plus the SHA-256 of the canonical projected
arm as `projection_fingerprint`. Replay uses the original projections and
the independently retained plan fingerprint. Apply the same
`release-source-compare`, `release-source-verify` and release evidence
operations.
[Clous comparison export](results/2026/11-27/clous-wheel-bound-projections/README.md) ·
[Linux role verification](results/2026/11-27/clous-build72-linux-roles/README.md#results) ·
[Offline worker images and installation check](results/2026/11-27/build72-offline-images/README.md#install-and-check-the-release)

For a host-backed run, `project_evaluator_pins` in
`open_evals_engine.evaluators.pins` projects the selected evaluator names
in plan order. It binds the registry's implementation version, rubric
reference, parameters, grader version and resolved provider fingerprint.
The host supplies the suite contract and its provider resolver. The
projection uses the evaluator's configured provider first, then the
suite's role default. The host resolves its own default when both are
empty. The saved projection identifies rubric judges separately so the
host can apply its calibration gate.

### Require calibration for a private repository comparison

To export a v7 comparison, give `prepare_staged_repository_comparison`
the two existing staging proofs and these fields in `repository_proof`.

| Field | Value |
| --- | --- |
| `calibration` | The approved portable suite request with its plan, plan fingerprint and complete results |
| `calibration_case_ids` | A map from each calibration check name to its archived case aliases and their original row IDs |

Resolve the private map from the host's authorized reservations and
results. Use the same source row identities as the behavior results.
Include every case from each check, including both the fit and holdout
cohorts for a held-out qualification. The host replays the suite, checks
coverage of the maps and rejects reused cases. The supplied portable
calibration should use aliases if its source IDs are private.

The Clous candidate derives the map from its archived calibration runs.
In the private `--open-evals-repository-proof` file, include
`calibration` and a `calibration_reservations` entry for each check.
Each reservation carries the exact UTF-8 text in `sources_json` and its
independently retained SHA-256 in `sources_fingerprint`. Preserve
whitespace and any final newline
in that string. Clous reads the reserved results under the same workspace
member as the behavior comparison. Each archive must reproduce its
approved suite input before the engine derives the opaque IDs. Clous
rejects directly supplied `calibration_case_ids`.

For paired checks, use the bindings passed to
`export_ai_eval_calibration --sources`. For a held-out check, include
`fit` and `holdout` scored reference bindings and the same 32-byte
`pseudonym_key_hex` used to export their pseudonymous votes.
Keep this proof file inside Clous. The command requires governance
authority for the human reviews and run view authority for the judge
archives. It reconstructs the source-bound rows of both splits and
compares them to the replayed qualification. For pairwise qualification,
the proof requires an independently pinned release projection. The
Clous reservation contains the pairwise export bindings in `review`,
the original `pseudonym_key_hex` and the retained canonical
`machine_receipts_sha256` from the study journal. Clous checks the
receipt hash, reconstructs the archived views and votes, and resolves
the case aliases before exporting the private plan.
[Scored reference exports](heldout-calibration.md#import-a-completed-clous-reference-cohort)
[Clous command and worker verification](results/2026/11-27/clous-heldout-release-lineage/README.md)
[Pairwise release projection](paired-calibration.md#use-pairwise-qualification-in-a-private-repository-release)
[Archived Clous pairwise workflow](paired-calibration.md#use-archived-clous-pairwise-reviews)

The export uses a fresh secret key to assign comparable opaque IDs to
the two behavior arms and the calibration cohorts. The v7 plan binds the
resulting `calibration_cohort` and the exact suite request hash. It carries
the suite input in `sources.calibration`. Original IDs, the private maps
and the secret key stay in the host. Keep the plan fingerprint separately
with the approved suite and export.

Run the usual `release-source-compare` and `release-source-verify`
operations. The engine verifies the pinned suite, checks token coverage
and rejects intersecting tokens and reused source fingerprints. A
same-target calibration supplied separately to `release-evidence-check`
must match the v7 plan's suite. Prepare a v7 plan to attach calibration to
a private repository projection. An uncalibrated v6 archive can still be
replayed.
[Clous and worker verification](results/2026/11-27/clous-private-calibration/README.md)

For a pair of archived OpenAI Evals runs, set `openai_instrument_sha256`
to the independently approved `instrument_sha256` from
`openai-evals-pin`. Use `kind: "openai-evals"` on both arms. Keep
`instrument_checksum` in the execution receipts set to the Git
instrument checksum. The worker checks the saved OpenAI testing criteria
in each replayed archive against the provider pin. The plan retains both
hashes and includes the provider pin in the comparison protocol.
[Archive replay proof](results/2026/11-25/repository-openai-archive/README.md)

Add `calibration_plan_fingerprint` to require the
[target's calibration suite](#require-a-calibration-suite-for-release).
Supply the corresponding suite in `sources.calibration`. Add a
[`slices` catalog](#gate-the-release-on-named-row-cohorts) to require
cohort gates. The plan retains the catalog hash and approved row IDs.
The comparison checks that the catalog covers the exact paired manifest.
Each configured check can block an otherwise passing comparison.

Register the v4, v5, v6 or v7 plan fingerprint as engine comparison evidence in
`release-evidence-plan`. Pass the verified comparison and its input
archives to `release-evidence-check`. Its verdict is bound to the
approved Git pair through that plan fingerprint.
[Replay a Git-bound release](results/2026/11-25/repository-release-gate/README.md)

## Prepare the evidence

For an [engine run artifact](../python/open_evals_engine/README.md#run-and-replay),
prepare a projection request with schema
`open-evals-release-projection-v1`, the stable `target`, the full `record`
and the following `origin` object.

```json
{
  "run_id": "confirmation-baseline",
  "behavior_checksum": "<64-character behavior SHA-256>",
  "instrument_commit": "instrument-release-1",
  "instrument_checksum": "<64-character instrument SHA-256>"
}
```

Use `open-evals engine release-project projection.json --out baseline.json`.
The engine replays the run, rejects unusable or uncovered evidence and keeps
only the row IDs, verdicts, scores and hashes needed for comparison. It
fingerprints every declared case input, reference, context, history, metadata
binding and evaluator setting. Supplied outputs, tool traces and row
`observation_provenance` can differ between runs. The engine seals those fields
in the result fingerprint. The aggregate score comes from the eval-set gate.

An authorized source system can supply a projected run directly. Use
distinct `run_id` and `behavior_checksum` values, bind the original result
with `result_checksum`, and use the same `target`, `protocol_checksum`,
`instrument_commit` and `instrument_checksum` on both sides. The source
system computes the protocol hash from its immutable dataset, row selection,
evaluator configuration and execution boundary. It verifies the result and
instrument receipts before projection. Supply a completed `status`
(`passed`, `soft_failed` or `failed`), a boolean `ci_passed`, a 0–100
`score`, a complete `executed_row_ids` array and `rows` with fields
`row_id`, `score`, `passed` and `critical`. A claim without a verdict for
every executed row is invalid.

## Compare stored repository evaluations

Python hosts with stored repository execution results can wrap each
authorized result in `RepositoryRunEvidence` from
`open_evals_engine.comparison.repository_evidence`. Supply the execution
identity, behavior and result checksums, instrument commit, evaluator name,
and the full set of protocol fields that must stay equal across arms.
The library verifies each execution receipt against those pins and checks
that each executed row has a comparable verdict.

Use `compare_repository_evidence` for the aggregate report or
`prepare_repository_comparison` to create a release plan for the existing
CLI and API replay. Every export assigns a fresh opaque identity to each
source row and uses the same identity for both arms. The plan carries
scores, verdicts and hashes. An application retaining an existing protocol
checksum format can pass its canonical JSON encoder to the plan builder.
[Clous comparison rehearsal](results/2026/11-25/clous-repository-comparison/README.md)

## Project a Promptfoo import

For each arm, build a request with schema
`open-evals-promptfoo-release-projection-v1`, the `target` and `origin`
described above, and a `source` object containing the original `export`,
the imported `report` and the independently retained
`expected_plan_fingerprint`. Use the same `release-project` CLI command
or `POST /v1/release/project`. The engine reruns the
[Promptfoo import](promptfoo-import.md) and checks the plan pin before
projecting. A missing judgment or grader error prevents projection.

Use the same Promptfoo version, runtime options, case inputs, effective
assertion configurations, evaluator definitions and thresholds in both
arms. The protocol checksum covers those fields. The target prompt and
provider can vary, and each import binds their exact identities. Supply
the instrument and behavior checksums from the execution authority. The
projection includes only hashes, row identities, scores and verdicts.
Keep the original reports and exports to rerun projection.

In the [recorded fixture](results/2026/11-21/promptfoo-release-comparison/),
two offline Promptfoo runs each scored 50. The candidate improved one row
and regressed on a critical row, so the comparison failed. Replay the
comparison from the recorded projections with this command.

```sh
fixture=docs/results/2026/11-21/promptfoo-release-comparison
open-evals engine release-verify "$fixture/comparison.json"
```

## Compare and replay

Create a JSON object with schema `open-evals-release-comparison-plan-v1`,
the two projected runs under `baseline` and `candidate`, and the policy
numbers `absolute_threshold` and `maximum_regression` on the 0–100 scale.

```sh
open-evals engine release-compare comparison.json --out comparison-result.json
open-evals engine release-verify comparison-result.json
```

CLI exit status 3 records a completed failing comparison. Status 2 signals
invalid evidence. The authenticated worker accepts the same JSON via
`POST /v1/release/project`, `POST /v1/release/compare` and
`POST /v1/release/verify`. Comparison and replay use projected row results
and pins. The aggregate report contains no row outputs. Keep the full
comparison artifact within the source workspace because its plan includes
row identities and verdicts. Keep the original fingerprint in trusted
storage to identify the exact archived comparison.

Python hosts with already authorized, paired measurements can use
`summarize_paired_release` from
`open_evals_engine.comparison.release`. It applies the candidate CI
verdict, absolute threshold, allowed score drop and critical regressions
to a `FlipMatrix`. The staged Clous comparator uses this calculation
after validating its workspace, instrument and archived results.
[Clous parity rehearsal](results/2026/11-25/clous-shared-release-gate/README.md)

### Require minimum evidence for a paired release

Set `paired_statistics` in the comparison plan before collecting evidence.
The existing release commands and authenticated API replay the declared
policy against the same matched rows.

```json
{
  "expected_pairs": 100,
  "minimum_pairs": 100,
  "confidence": 0.95,
  "minimum_candidate_pass_rate_lower_bound": 80,
  "minimum_mean_delta_lower_bound": -2
}
```

`expected_pairs` is the frozen cohort size and accepts 1–4096.
`minimum_pairs` accepts 2–4096 and `confidence` accepts 0.5–0.999.
The candidate pass-rate lower bound uses the one-sided Wilson method on a
0–100 scale. The mean paired score delta uses candidate minus baseline
points. Its two-sided percentile interval resamples whole row pairs with
a fixed seed and 2,048 replicates. It sorts the paired deltas before
sampling so private export tokens cannot change the measured interval.
The policy checks the interval's lower
endpoint against the configured point floor. Use a prespecified cohort
whose rows are independent sampling units.

The report includes the expected and observed denominators, missing and
unexpected pair counts, each arm's number of passes
and an exact two-sided McNemar p-value on discordant verdicts. The p-value
is diagnostic. A count below the minimum or different from the expected
denominator fails the release and leaves the bounds and p-value empty.
Unmatched or unscored original rows make the comparison ineligible.
The candidate CI gate, point thresholds and critical regression checks
still apply.

For original artifact replay or Git-bound release preparation, set
`paired_statistics` in the source plan. When using
`release-projected-plan`, put the policy inside `comparison_plan`.
The resulting source plan pins the policy and can use it alone or
alongside calibration and cohort gates. The release report records these
measurements inside its paired comparison.
[Historical evaluation requirements](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891)

Repository hosts can pass the same `paired_statistics` object to
`prepare_repository_comparison` for an authorized projection or to
`prepare_staged_repository_comparison` to bind it to independently
retained execution receipts. Keep the approved policy with the plan
and replay an archived result with its original wheel.

### Compare with a pinned local wheel

Use `release-compare-pinned` to execute an authorized release comparison
with a trusted wheel from a known source and an independently retained
SHA-256. The launcher copies the matching bytes into a private temporary
directory, runs the comparison, and requires replay from those same
bytes before returning the result. It uses the wheel directly without
installing it. This is a local operator command.

```sh
open-evals engine release-compare-pinned comparison.json \
  --wheel "$trusted_wheel" --wheel-sha256 "$wheel_sha256" --out pinned-result.json
```

Set `--calibration-plan-sha256` to require the corresponding calibration
suite for authorized row projections. Provide the suite evidence via
`--calibration-input`. Missing calibration evidence yields a verified
failed comparison. Exit status 3 represents that or another completed
gate failure. Invalid evidence or an inexact wheel pin returns 2.
Python callers can use `compare_with_pinned_engine` from
`open_evals_engine.comparison.pinned_wheel`.
[Portable example and Clous rehearsal](results/2026/11-25/clous-pinned-release/README.md)

## Compare the original artifacts in one operation

Send an object with `plan` and `sources`, each with `baseline` and
`candidate` entries. The plan uses `open-evals-release-source-plan-v1` and
includes `target`, `instrument_commit`, `instrument_checksum`,
`absolute_threshold` and `maximum_regression`. Each arm identifies its
`kind`, `run_id`, `behavior_checksum` and approved `result_fingerprint`.
Retain the plan fingerprint separately, using SHA-256 over the bytes
returned by `open_evals_engine.artifacts.encode_artifact(plan)`.

| Arm `kind` | Source entry | Additional plan field |
| --- | --- | --- |
| `engine` | The original native run artifact | — |
| `bfcl-agentic-gym` | The original BFCL agentic gym matrix request with its episode archives | — |
| `promptfoo` | An object containing the original `report` and `export` | `plan_fingerprint` for the approved Promptfoo import plan |
| `openai-evals` | An object containing the original `report` and `archive` | `plan_fingerprint` and `observation_fields` |

The source arm's `result_fingerprint` pins the native run or imported
report. Open Evals checks the pin, replays each source and applies the
same matched-cohort and release checks. The artifact includes the source
plan and the projected comparison. Keep the original sources separately
for full replay. Use the run, instrument and behavior identifiers from
the system that authorized the executions.

```sh
open-evals engine release-source-compare pair.json --out comparison.json
jq -n --slurpfile pair pair.json --slurpfile result comparison.json \
  --arg pin "$approved_plan_fingerprint" \
  '{sources: $pair[0].sources, record: $result[0], expected_plan_fingerprint: $pin}' |
  open-evals engine release-source-verify -
```

The worker accepts the same requests at `POST /v1/release/sources/compare`
and `POST /v1/release/sources/verify`. A completed rejection returns CLI
status 3 or HTTP 200 with `decision: "fail"`. Verification replays the
original evidence, rejects a substituted plan, and checks every byte of
the canonical comparison. A matrix stopped by a batch policy remains
ineligible for release comparison. [Example native request](results/2026/11-21/release-source-replay/native/request.json) · [Native and Promptfoo replay receipts](results/2026/11-21/release-source-replay/parity.json)

### Compare behavior graded by archived rubric judges

Use `kind: "judge-scores"` for both arms. Supply each collector's
`{archive, report}` in `sources`. In the source plan for each arm, retain
the authorized `run_id` and `behavior_checksum`, the score plan fingerprint
as `plan_fingerprint`, the verified report fingerprint as `result_fingerprint`,
and the SHA-256 of the canonical JSON archive as `archive_sha256`.
[Rubric score collection](../python/open_evals_engine/README.md#collect-scores-with-openai-decisions)

Both arms must use the same compiled judge, provider configuration, score
policy and dataset case inputs. The case inputs bind stable IDs, references,
context, history and metadata. Outputs, traces and observation provenance
may differ between the two runs. Keep score archives within the authorized
data boundary. The release checker replays the original scores and rejects
ungraded observations and reused provider response IDs. Calibration checks
also exclude source fingerprints and response IDs from either behavior arm.
When a required calibration uses paired judge archives or a human-reviewed
holdout, the release checker also hashes the scoped review evidence and
rubric. Reusing the exact view under a different case ID or fresh receipt
invalidates the comparison for that target.

To project one already verified score collection into release rows, use
`release-project` or `POST /v1/release/project` with schema
`open-evals-judge-score-release-projection-v1`, `target`, `origin` and
`source`. The `origin` carries `run_id`, `behavior_checksum`,
`instrument_commit` and `instrument_checksum`. The `source` carries
`archive`, `report`, `expected_fingerprint`, `expected_plan_fingerprint`
and `expected_archive_sha256` with the same retained values. For full replay
and cross-arm response checks, keep the original `judge-scores` sources.
[Clous fixture verification](results/2026/12-02/clous-judge-score-release-comparison/README.md)

A routed `engine-suite` or `scheduled-suite` can carry the same rubric
archives in its source suite. Submit the original `suite-source-verify`
inputs with the retained record fingerprint. The routed gate uses the suite's
verified review evidence, case IDs and receipt fingerprints when checking
cohort separation. [Direct and scheduled overlap checks](results/2026/12-02/clous-rubric-cohort-isolation/README.md)

### Replay original BFCL gym episodes

Use `kind: "bfcl-agentic-gym"` for source arms that require environment
replay. Under `sources`, supply each arm's original
`bfcl-agentic-gym-matrix` request, including its prepared dataset and
pinned episode archives. Use the registered agent's fingerprint as that
arm's `behavior_checksum` and the previously retained scoring run fingerprint
as its `result_fingerprint`.
[Prepare and score the episodes](datasets-and-benchmarks.md#run-agentic-bfcl-in-a-registered-gym)

Pass `--gym-registry` to `release-source-compare`, `release-source-verify`
and `release-evidence-check`, or configure it on the authenticated worker
that handles those routes. The worker opens fresh fixtures, replays the
recorded actions, rebuilds both scored matrices and checks their approved
result fingerprints. Replay uses the environment registry and recorded
receipts. It also checks that each arm uses its approved agent fingerprint.

Use the outer `engine` comparison kind in the release evidence plan.
The source comparison plan identifies which arms require fixture replay.
Calibration disjointness checks include the original episode fingerprints,
so moving an episode's evidence to a different row ID still triggers the
overlap check.
[Original episode replay verification](results/2026/11-24/bfcl-agentic-release-replay/verification.json)

### Compare archived OpenAI Evals runs

Use both accepted [archive import reports](openai-evals-archive.md) and
their original archives. Each arm's `run_id` must equal its archived
OpenAI run ID. Use the shared `source.instrument_sha256` as the release
`instrument_checksum` and the authorized behavior checksum for each arm.
Both runs must use the same evaluation ID, saved testing criteria and
data source configuration. The comparison binds the import policy and
pairs the archived case inputs, references and metadata by stable row ID.
An incomplete or unscored arm is ineligible.

Set `observation_fields` explicitly on both arms. For `jsonl` data sources,
declare any of `output`, `trace` and `agent_chain_trace` that hold the
target's observations in `datasource_item`. Use an empty array to compare
all its fields. For `responses` and `completions`, use an empty array.
The original `sample` is evidence of the target execution. The archives
must retain each case's `datasource_item.input` and an explicit row ID
outside the observation fields.

Use `release-source-compare` and `release-source-verify` or the same
authenticated worker routes. For a single arm, `release-project` accepts
schema `open-evals-openai-archive-release-projection-v1` with `target`,
`origin`, `observation_fields` and `source`. The source contains
`report`, `archive` and the retained `expected_plan_fingerprint`.
[Verification results](results/2026/11-22/openai-evals-release/verification.json)

<a id="require-a-paired-calibration-suite-for-release"></a>

### Require a calibration suite for release

Seal the [required calibration suite](paired-calibration.md#check-every-required-calibration-for-a-target)
for the same target. For a release that requires calibration, set the
source plan schema to `open-evals-release-source-plan-v2` and add
`calibration_plan_fingerprint` with the retained suite plan fingerprint.
Approve and retain the release plan fingerprint with both the release
instrument and the required suite bound to it.

Supply `sources.calibration` with the suite check input containing `plan`,
`plan_fingerprint` and `results`. Use `null` if the suite evidence is
unavailable. The source comparator replays the original calibration records
and requires both the behavior comparison and the calibration suite to
pass. Missing, inconclusive or failing calibration blocks the release
decision. A substituted suite plan, target or result record is invalid.
Use a [version 2 suite](paired-calibration.md#include-independent-human-references)
when the release requires a held-out qualification against human references,
pairwise judge qualification or replay of the original rubric score archives.
[Pairwise qualification](paired-calibration.md#require-pairwise-judge-qualification) ·
[Score archive calibration](paired-calibration.md#require-calibration-backed-by-judge-score-archives)

Use distinct stable case IDs for calibration and behavior evaluation of the
same target. The comparison rejects matching IDs in paired checks, the
threshold fit, held-out cohort or pairwise qualification study. It also
rejects a calibration source fingerprint reused from either release arm.
For Promptfoo and OpenAI Evals
imports, the comparator checks the original archive fingerprint as well as
the replayed result fingerprint. Overlap invalidates comparison and replay.
The CLI returns status 2 and the worker returns HTTP 422.

These checks compare the identities exposed by the retained artifacts.
Keep stable IDs across exports and retain the original source pins.
The evidence owner must verify cohort separation when projections use
different aliases and carry no comparable source identity. For private
repository projections, use the
[v7 calibration binding](#require-calibration-for-a-private-repository-comparison).

Use the same CLI commands and worker routes. The version 2 artifact adds
`calibration` with the suite plan fingerprint, report fingerprint and
calibration decision. It preserves the separate behavior decision in
`comparison`. Retain the source records for full replay. Version 1
comparisons retain their original contract.
[Packaged CLI and worker verification](results/2026/11-21/engine-cutover/build-10/build-receipt.json)

### Use authorized row projections with calibration

Sources such as Clous can supply the authorized projection from the source
workspace. Pass `comparison_plan` with the existing projected comparison
plan and `calibration_plan_fingerprint` with the retained suite plan pin.

```sh
open-evals engine release-projected-plan projected-request.json --out prepared.json
```

The same operation is available at `POST /v1/release/sources/projected-plan`.
It returns a version 2 source `plan`, its `plan_fingerprint` and the two
normalized projected arms under `sources`. Each arm pins the original
result checksum and the exact projection separately. Keep the approved
plan fingerprint. Add the suite check input or `null` as
`sources.calibration`, then use `release-source-compare` and
`release-source-verify` with the prepared plan and sources.

The source workspace owns access checks, result provenance and row
completeness before exporting a projection. Open Evals verifies the
retained pins, replays the projected behavior comparison and checks the
calibration suite. The original provider outputs stay in the workspace.

### Gate the release on named row cohorts

Pass a `slices` catalog to `release-projected-plan` or authenticated
`POST /v1/release/sources/projected-plan` with the paired
`comparison_plan`. The catalog contains approved row labels and one or
more named definitions.

```json
{
  "row_attributes": {
    "case-es": {"input": {"locale": "es-ES"}, "thread": {"turn_count": 25}},
    "case-en": {"input": {"locale": "en-US"}, "thread": {"turn_count": 4}}
  },
  "definitions": [
    {
      "id": "spanish",
      "where": [{"field": "input.locale", "operator": "equals", "value": "es-ES"}],
      "gates": {"pass_rate_min": 0.90, "minimum_rows": 1}
    },
    {
      "id": "long-threads",
      "where": [{"field": "thread.turn_count", "operator": "gte", "value": 20}],
      "gates": {"p10_score_min": 0.75}
    }
  ]
}
```

Supply one label object per executed row on the paired manifest. Use
approved labels and counts. Conditions use dotted paths and all conditions
in one definition must match. Use `intersects` with an array to select
tool labels, then set `critical_failures_max: 0` to require every
critical member to pass. A row marked critical on either arm stays
critical for the paired cohort. `pass_rate_min`, `mean_score_min` and
`p10_score_min` use 0–1 values. P10 uses nearest rank. A cohort with
fewer than `minimum_rows` fails. The default minimum is one.

Review and retain the returned v3 plan and its fingerprint before
comparing. The `slices` field contains the catalog fingerprint, the
selected row IDs and their gates. Keep the original catalog with the
approval if the selector needs to be audited. The release record uses the
same membership for both arms and contains no original labels. Use
`release-source-compare` with `{plan, sources}`, then retain the v3
record for `release-source-verify`. The `slices.results` field records
each arm's measurements. A failed candidate cohort blocks the release
even when the paired aggregate passes.

The direct CLI regression sends a comparison with an aggregate score of
98 against a threshold of 90. Its only Spanish row fails, so the Spanish
slice has pass rate zero against a 0.90 floor. The aggregate passes, the
release comparison exits with code 3, and `release-source-verify` still
verifies the resulting failure record. The test starts the CLI file as a
child process and runs without a worker listener. The companion HTTP
test also checks terminal commit and the report binding.
[Release slice tests](../python/open_evals_engine/tests/test_release_slices.py)

Include `calibration_plan_fingerprint` while preparing the comparison
and pass the corresponding `sources.calibration` to require calibration
as well. A missing required calibration blocks the release. Register the
v3 plan pin as ordinary engine comparison evidence for terminal review.
The outbox uses the existing comparison alert and report binding.
[Historical cohort requirement](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891) ·
[Verification](results/2026/11-25/release-slice-gates/verification.json)

#### Keep label types in the cohort definition

Equality and collection membership distinguish Boolean flags from numbers.
A label of `true` matches a Boolean selector. A numeric label of `1` or
`1.0` matches a numeric selector, and `"1"` is a string label. The
ordering operators `gte`, `lte`, `gt` and `lt` require finite numbers.
A present Boolean or string on a numeric path invalidates compilation.
An absent label stays outside the cohort for these operators.

Suppose a candidate fails the only case labeled `true` and passes a
different case labeled `1`. The pass rate for `equals true` is
`0/1`. If the numeric row were included through coercion, the rate
would become `1/2` and a 50% floor would pass. Cohort membership determines
both the numerator and the denominator. The plan freezes the selected
row IDs, and verification of a saved plan reads those IDs directly.
[Worked replay on retained Promptfoo outputs](../../lab/docs/results/2026/11-25/release-slice-label-types.md)

## Check the release evidence required by a change

Use the [change-impact report](change-impact.md) to decide which
comparisons and calibration suites the change requires. The planning
request contains `impact` with the original report under `record` and
its separately retained `expected_request_fingerprint`. Include
`comparison_plans` and `calibration_plans` as maps from the selected
target identifiers to their approved comparison and calibration suite
plan fingerprints. The maps must cover exactly the reported targets.

```sh
open-evals engine release-evidence-plan routing-input.json --out evidence-plan.json
```

Retain the returned `plan_fingerprint`. The check request contains
`plan`, the retained `plan_fingerprint`, the original `impact`, and two
maps named `comparisons` and `calibrations`. For each available comparison,
use its `release-source-verify` input under the selected target identifier.
For a projected `open-evals-release-comparison-v1` from Clous
`compare_ai_eval_runs --open-evals-artifact-out`, supply `record` with the
original artifact and `expected_plan_fingerprint` with the independently
approved SHA-256 of `encode_artifact(record["plan"])`. Use this digest
for the same target in `comparison_plans`. The projection verifies the
decision from the retained rows. The original provider outputs stay in
the source workspace. For each available calibration, use its
`calibration-suite-check` input under its selected calibration identifier.

```sh
open-evals engine release-evidence-check completed-evidence.json --out evidence-report.json
```

The evaluator replays the change report, each supplied comparison
and each supplied calibration. A passing projection still requires every
calibration suite selected by the impact report. Blocked routing, missing
evidence and any nonpassing decision block the evaluation gate. The report carries
each source fingerprint and decision, missing targets and the outstanding
static validation paths. Static validation and authorization to promote
remain with their release owners. Run the check again with the same inputs
to reproduce the report fingerprint.

The routed check also rejects shared case IDs for calibration and behavior
comparisons with the same target. A reused source fingerprint is rejected
across all comparisons and calibration checks in the request, including when
an impact policy names the model and judge separately.
[Cohort separation verification](results/2026/11-22/release-calibration-cohort/verification.json)

The authenticated worker accepts the same inputs at
`POST /v1/release/evidence/plan` and `POST /v1/release/evidence/check`.
A completed failing check returns CLI status 3 or HTTP 200 with
`decision: "fail"`.

### Require a FAPO comparison

Prepare the target's FAPO plan from the independently retained manifest
digests of the two [completed run bundles](prompt-ab-experiments.md#compare-two-completed-fapo-runs).
The plan also binds the score policy and which dimensions may change.
For a prompt-only experiment, allow only `prompts`.

```json
{
  "schema": "open-evals-fapo-release-plan-v1",
  "target": "assistant",
  "manifests": {
    "baseline": "<retained baseline manifest SHA-256>",
    "candidate": "<retained candidate manifest SHA-256>"
  },
  "allowed_variant_dimensions": ["prompts"],
  "policy": { "row_threshold": 80, "absolute_threshold": 85, "maximum_regression": 0 }
}
```

```sh
open-evals engine fapo-release-plan fapo-plan.json --out sealed-fapo-plan.json
```

Use a version 2 routed release request. Set the target in
`comparison_plans` to `{"kind":"fapo","plan_fingerprint":"<approved pin>"}`.
In the release check's `comparisons` map, submit the following fields
for that same target.

| Field | Value |
| --- | --- |
| `plan` | The sealed FAPO plan |
| `expected_plan_fingerprint` | Its approved fingerprint |
| `record` | The original `fapo-compare` report |
| `expected_record_fingerprint` | The separately retained report fingerprint |
| `sources` | A map from `baseline` and `candidate` to their original six-file maps |

The checker verifies the files against the plan, recalculates the report
and checks that the observed changes stay within the plan's allowed
dimensions. A missing or failing comparison blocks the launch. A change
to an archive, plan or report invalidates the request. The verified case
IDs for that target and the manifest, run identity, results, dataset and
split fingerprints participate in calibration overlap checks. The report
contains the comparison kind, decision and fingerprint.

The authenticated worker exposes the FAPO plan at
`POST /v1/imports/fapo/release-plan` and checks it through the existing
`POST /v1/release/evidence/check` route. Keep the original release check
request private because it contains the raw FAPO archive files.

### Require the FAPO optimizer's final test

Wrap the draft FAPO comparison plan with the SHA-256 of `ledger.jsonl`
retained at collection. The new plan pins the ledger, both final test
manifests, the release target and the score policy.

```sh
jq -n --arg ledger "$approved_ledger_sha256" \
  --slurpfile comparison fapo-plan.json '{
    schema: "open-evals-fapo-optimizer-release-plan-v1",
    ledger_sha256: $ledger,
    comparison_plan: $comparison[0]
  }' |
  open-evals engine fapo-optimizer-release-plan - --out sealed-fapo-optimizer-plan.json
```

The worker also seals this draft at
`POST /v1/imports/fapo/optimizer-release-plan`. In the routed release
plan, use kind `fapo-optimizer` with the approved optimizer plan
fingerprint. Supply `comparison` from the
[version 2 handoff](prompt-ab-experiments.md#hand-off-the-optimizers-final-test)
as that target's evidence.

`release-evidence-check` and `POST /v1/release/evidence/check` check the
ledger digest, verify that the selected candidate was accepted and named
in the completed final test, and check its recorded row counts and
scores against both replayed bundles. The release report includes the
ledger digest and accepted candidate ID. The request contains the ledger
and both original bundles and is subject to the existing release body
limit. Keep the original dataset split and optimizer configuration with
the experiment record to substantiate holdout independence.

### Require a deterministic multi-dataset suite

Use `kind: "engine-suite"` in a v2 planning request. Route the change to
the suite's `suite_id` and retain its `plan_fingerprint` in
`comparison_plans`. Retain the run's `fingerprint` separately when
archiving the approved result.

Supply `record`, `expected_plan_fingerprint` and
`expected_record_fingerprint` under that target in `comparisons`.
For a suite produced by `suite-source-run`, include the original
`sources` map of Promptfoo or OpenAI Evals archives. A native
`suite-run` record carries its matrix plans.

The gate replays the suite and uses its hierarchy of dataset, agent, risk
and CI decisions. A suite `soft_fail` or `hard_fail` blocks the release.
Its row IDs are checked against calibration for the same target, and
its matrix, import and archive fingerprints against every required
calibration in the release. The CLI, bearer worker, and workspace
release API accept the same suite evidence.
[Run multi-dataset suites](multi-dataset-suites.md) · [Verification](results/2026/11-24/release-evidence-engine-suites/verification.json)

### Require a gym comparison or study in the same release

Add `"schema": "open-evals-release-evidence-request-v2"` to the planning
request. Each entry in `comparison_plans` now declares its evidence kind
and its independently retained plan fingerprint. For example, a change
can require an engine comparison for one target and a gym study for another.

```json
{
  "comparison_plans": {
    "support-reply": {"kind": "engine", "plan_fingerprint": "<sha256>"},
    "support-navigation": {"kind": "gym-study", "plan_fingerprint": "<sha256>"}
  }
}
```

Use `kind: "gym"` to pin a plan from `gym-release-plan`, or
`kind: "gym-study"` to pin a plan from `gym-study-plan`. The plan ties each
gym fingerprint to one target selected by the change report. Supply the
original verification request under that target in `comparisons`, with
`expected_record_fingerprint` retained separately when the comparison or
study completed. Gym comparisons supply their original `sources`. Gym
studies carry the original episodes inside the study record. An `engine`
entry uses the existing verification input.

A version 3 gym comparison also requires its original `judgments` map and
the worker or CLI's `--system-verifier` configuration. A workspace
selection uses `runs` with either `judgmentRuns` or `judgments`.
The workspace resolves IDs into the original episode and graph
artifacts before sending evidence to the verifier. Keep the original
comparison record's JSON numeric tokens when assembling the request.
Projected judge case
IDs and the original graph artifact fingerprints participate in the
calibration overlap check.
[Trajectory judgments](gym-episodes.md#require-a-trajectory-judgment-for-each-pair)

For a version 4 gym comparison, also include the original `calibration`
objects keyed by check ID. The verifier checks that the qualifications
match the approved graph and view, use held-out data and pass before
accepting the gym result.
[Calibrated trajectory judgments](gym-episodes.md#require-held-out-calibration-for-trajectory-judgments)

For a judged `kind: "gym-study"`, pin the study plan and include either
its `judgments` map or its `retained_judgments` array. For an inconclusive
record with an unavailable episode, use `"judgments": null` or
`"retained_judgments": []`. The gate replays the study, uses its comparison
decision and checks its original judgment sources for overlap with the
release calibration cohorts.
[Resume archived judgments](gym-episodes.md#resume-archived-trajectory-judgments)

For a version 4 gym study, retain `calibration` and `binding_witness`
alongside the existing external judgments. Release evidence replays the
study's pre-dispatch admission and the completed comparison.
[Calibrated study admission](gym-episodes.md#qualify-the-judge-before-scheduling-a-study)

```sh
open-evals engine release-evidence-check completed-evidence.json \
  --gym-registry gym_finite_registry --out evidence-report.json
```

The worker uses its configured `--gym-registry` for the same check.
Replay needs the original environment fixtures. The check works with
missing gym evidence and reports the target as missing. Passing still
requires every comparison and calibration to pass. A gym reward
regression or an inconclusive study blocks the release. Original gym
episode pins also participate in the calibration overlap check.
[Mixed release verification](results/2026/11-24/release-evidence-gym/verification.json)

### Require a system comparison in the same release

In a v2 planning request, use `kind: "system"` for a fingerprint from
`open-evals system release-plan`. Route the change to the graph's
`systemId`. Use `kind: "system-suite"` for a fingerprint from
`open-evals system suite-comparison-plan`, and pin the approved suite
comparison to its own release target.

Under each target in `comparisons`, send `record`, the original `sources`,
`expected_plan_fingerprint`, and `expected_record_fingerprint`. Retain
those fingerprints independently when you approve the plan and archive
the comparison. Include `calibration` when the system comparison itself
used archived qualification evidence. The verifier replays graph
artifacts and Harbor job archives before it uses their decision. Their
source fingerprints participate in the release calibration overlap check.

A v3 system comparison keeps its repeatability records in
`sources.repeatability`. The engine
replays the required studies with the candidate artifacts when checking
release evidence. A committed failure of this requirement routes the
aggregate `repeatability_failed` alert.
[System release plan](system-worker.md#require-candidate-repeatability)

```sh
open-evals engine release-evidence-check completed-evidence.json \
  --system-verifier "$(command -v open-evals)" --out evidence-report.json
```

Pass `--gym-registry` as well if the release requires gym evidence.
Start the authenticated Python worker with the same `--system-verifier`
flag to use `POST /v1/release/evidence/check`. The worker uses the configured
local Open Evals executable for offline replay with its own Python
interpreter. The request supplies records and pins. The executable is
selected at worker startup.
[System replay verification](results/2026/11-24/release-evidence-systems/verification.json)

Use `kind: "harbor"` to require a standalone paired Harbor comparison
in the same gate. The target is the two job plans' shared `suite_id`.
[Harbor release evidence and original archive requirements](harbor-results.md#require-a-harbor-comparison-in-a-release)

Use `kind: "engine-inspect-parity"` to require both the native paired
release check and independent score parity on the exact candidate run.
[Inspect AI release evidence](inspect-ai-parity.md#require-parity-for-a-release)

### Require a paired system study in the same release

Use `kind: "system-study"` in a v2 release evidence plan. Pin the
`studyFingerprint` from the approved study plan as `plan_fingerprint`
and route the change to that system's `systemId`. Supply the
`system study-release` report, the original archive under
`sources.study`, and the independently retained
`expected_plan_fingerprint` and `expected_record_fingerprint`
of the study plan and release report, respectively.

For a study with a judge calibration gate, include its original qualification map at
`comparisons[systemId].calibration`. The checker passes that map to
the study verifier and binds the decision to the original judge policy.

The checker replays the study with the configured `--system-verifier`
and carries its case and archive pins into the release calibration
overlap check. A committed failure with unavailable evidence routes
`runtime_unavailable`. A completed scored regression routes
`comparison_failed`, including a v2 study that fails a sealed resource
limit. If the worker stops before producing a terminal
study archive, the release still shows that required evidence as missing.
A scored v4 study with failed required repeatability routes
`repeatability_failed`. Its measurement fingerprints also enter the
release's calibration overlap checks.
[Paired study release](system-worker.md#record-the-release-verdict-of-a-paired-study)

### Require a scenario campaign in the same release

Use `kind: "scenario-campaign"` in a v2 planning request and pin the
fingerprint from `open-evals system campaign-comparison-plan`. The change
route must match the comparison plan's `target`. Under that target in
`comparisons`, send the saved comparison `record`, the original
`sources`, and the independently retained
`expected_plan_fingerprint` and `expected_record_fingerprint`. Use
`--system-verifier` for the CLI or engine worker as above.

The checker replays both campaigns and carries the archive fingerprints
and projected judge evidence fingerprints into the release calibration
overlap check.
[Scenario comparison workflow](scenario-campaigns.md#compare-paired-campaigns-for-release) ·
[Verification evidence](results/2026/11-24/release-evidence-scenarios/verification.json)

To enforce required tool behavior in specific turns, bind a
[version 2 trajectory-gated comparison](scenario-campaigns.md#require-tool-trajectory-evidence-for-a-comparison).
A failed or unavailable required trajectory check can block release
even when the candidate meets all response-score thresholds.

### Require an approved scenario study in the same release

Use `kind: "scenario-study"` in a v2 release evidence plan. Route the
change to the registered campaign ID and pin the `planFingerprint` from
`open-evals system campaign-study-plan`. You can seal the release
evidence plan before either arm runs. The gate reports the study as
missing until its completed record is supplied.
[Plan a paired campaign study](scenario-campaigns.md#approve-and-run-a-paired-campaign-study)

Under the campaign ID in `comparisons`, provide the entire study
`record`, its `expected_plan_fingerprint` and the independently saved
`expected_record_fingerprint`. The record contains both source
archives. Include the original `calibration` map alongside the record
when the study plan pins calibration. For embedding gates in a v4 or v5 study,
include the original `metricEvidence` map under the release field
`metric_evidence`. Use the configured
`--system-verifier` for CLI or authenticated worker replay.

Replay enforces the approved revision and execution for each arm, any
scenario slice gates, the required trajectory and text metric checks,
and the study's held-out qualification when present. The release report pins the
study record and uses its decision. The case IDs and source
fingerprints derived from the judge and council receipts participate
in the release calibration overlap check.
[Scenario study release replay](results/2026/11-26/scenario-study-release/README.md)

### Require a prompt experiment in the same release

Use `kind: "prompt-experiment"` in a v2 release evidence plan. Route the
change to the exact prompt `definitionId` and use the approved experiment
plan fingerprint as `plan_fingerprint`. Under that target in `comparisons`,
send the archived A/B `record`, the approved `expected_plan_fingerprint`,
and the independently retained `expected_record_fingerprint` of the report.
Use the configured `--system-verifier` in the CLI or engine worker.

For a graph-bound v3 experiment, send `sources` with one original
`{artifact, artifactFingerprint}` entry per recorded outcome. When the
report has zero outcomes, send an empty array. The verifier uses the prompt
node and critical check IDs pinned in the approved plan to replay the
outcomes and checks their evidence for overlap with release calibration.
Preserve the original field order within the graph inputs and outputs.
Earlier reports use `system experiment-verify` to replay the archived receipts.

Only `candidate_eligible` passes the release check. A committed failure that
breaches a configured cost or latency limit routes
`experiment_budget_exceeded`. The alert carries the report reference and
trigger. Cost and latency are the values reported in the experiment receipts.
Prompt promotion follows its separate approval.
[Prompt A/B analysis](prompt-ab-experiments.md#seal-and-analyze) ·
[Verification evidence](results/2026/11-25/prompt-experiment-release-gate/verification.json)

### Require A/B from a qualified graph

Use `kind: "qualified-prompt-experiment"` in the version 2 release evidence
plan for an [optimizer-backed graph qualification](prompt-ab-experiments.md#start-ab-from-a-qualified-graph),
a [qualified whole-graph campaign](prompt-ab-experiments.md#start-whole-graph-ab-from-a-qualified-campaign),
or a [qualified structural work order](prompt-ab-experiments.md#start-ab-from-a-qualified-structural-repair).
Use the experiment's `definitionId` as the target. Set `plan_fingerprint`
to the retained **qualified launch** fingerprint.

Under the target in `comparisons`, send the A/B report as `record`, its
independently retained `expected_record_fingerprint`, the qualified launch
fingerprint as `expected_plan_fingerprint`, the original launch
`preparation` request, and `sources` with one original graph artifact and
fingerprint per recorded outcome. Preserve the original field order in the
graph inputs and outputs.

For a completed workspace experiment, [export the saved comparison](prompt-ab-experiments.md#export-qualified-workspace-evidence-for-a-release)
and use it as the comparison value for that target.

With `--system-verifier`, the release checker uses
`system experiment-qualified-verify` for version 3,
`system experiment-campaign-verify` for version 4, and
`system experiment-structural-verify` for version 5. These commands replay
the passing qualification and check the outcome against the exact assigned
binding. Versions 4 and 5 require the qualified comparison kind and bind
the complete campaign or work order evidence. Release calibration excludes
the diagnostic, intermediate study, qualification and A/B evidence.
For a whole-graph experiment, send the archived preparation and sources
directly in the comparison value.
Keep the combined release evidence request within the existing 32 MiB limit.

When the approved launch pins
[archived resource accounting](prompt-ab-experiments.md#derive-ab-cost-and-latency-from-graph-archives),
the verifier derives estimated cost and latency again from the original
graph outcomes. Changes to the rate table or outcome measurements reject
the evidence. Exact resource increases can block release even when rounded
display values agree.

The comparison passes on `candidate_eligible`. A committed cost or latency failure routes
`experiment_budget_exceeded`. A replayed report with zero outcomes
blocks release and carries zero verified graph outcomes.
[Local replay and packaging evidence](results/2026/11-25/qualified-prompt-release/verification.json)

[Whole-graph campaign release verification](results/2026/11-25/qualified-campaign-graph-release/README.md)

### Check a scheduled suite window

The scheduler owns recurrence, execution timestamps, and the complete
checkpoint for each closed window. Use `open-evals engine suite-window-plan`
or `POST /v1/suites/windows/plan` to pin one occurrence. Supply
`schema: "open-evals-scheduled-suite-window-v1"`, the `suite_id`, the approved
`suite_plan_fingerprint`, and integer `opens_at_ms` and `due_at_ms` in UTC
epoch milliseconds. Retain the returned plan fingerprint and release ID.

#### Run and close an occurrence with the Open Evals journal

Give the scheduler and engine worker access to the same local journal
directory under the engine's service account. Create it with mode `0700`,
keep it across restarts, and retain the occurrence files through the release
review. The worker requires its own account to own the directory.

Use the same `{plan, expected_plan_fingerprint}` request for registration and
closure. For execution, add `suite: {plan}` with the approved native suite
plan, or `suite: {plan, sources}` with the approved imported suite's plan
and its archived sources.

```sh
open-evals engine suite-window-register occurrence.json --suite-window-journal "$JOURNAL"
open-evals engine suite-window-run run.json --suite-window-journal "$JOURNAL"
open-evals engine suite-window-close occurrence.json --suite-window-journal "$JOURNAL"
```

Register at or before `opens_at_ms`, run during `[opens_at_ms, due_at_ms)`,
and close at or after `due_at_ms`. Use the engine host's synchronized clock.
Each occurrence has a lock and immutable entries for registration, the
execution claim, its completed result, and the checkpoint fingerprint. A
completed run and a closed checkpoint keep their original receipts across
retries. The scheduler may retry the identical claimed request while the
window is open. If the deadline passes with a claim and no recorded result,
closure returns `scheduled_suite_execution_unconfirmed` on the CLI so
the operator can investigate. The worker returns 422 for the rejected
closure. A registered occurrence with no claim can close as missed. A suite
that finishes at or after the deadline keeps its completion evidence and
also closes as missed.

Configure `open-evals engine serve --suite-window-journal "$JOURNAL"` to
enable the authenticated `POST /v1/suites/windows/register`, `/run`, and
`/close` routes under that prefix. The close response includes `snapshot`,
`snapshot_fingerprint`, and `record` for the release comparison envelope.
These commands return successfully when they persist or replay a valid
receipt, including a receipt with a failing verdict. Configure recurrence
in the scheduler and submit the returned evidence through terminal release
commit to enqueue an alert.
[Journal verification](results/2026/11-25/scheduled-suite-journal/verification.json)

#### Import a closed checkpoint from another scheduler

After the deadline, the scheduler exports
`schema: "open-evals-scheduled-suite-snapshot-v1"` with the approved
`window_fingerprint`, `closed_at_ms`, and `completion`. Use
`completion: null` to attest that the closed checkpoint contains no
terminal run. For a recorded completion, set `completion` to
`{completed_at_ms, suite}`. The `suite` object carries the original native
or imported suite `record`, its plan and record fingerprints as
`expected_plan_fingerprint` and `expected_record_fingerprint`, and the
original `sources` for an imported suite.

The scheduler can seal that checkpoint using
`open-evals engine suite-window-snapshot-pin` or
`POST /v1/suites/windows/snapshot-pin`. Keep this source fingerprint in
the scheduler's durable state. The checker consumes the original
`snapshot`, its independently retained `expected_snapshot_fingerprint`,
the approved `plan` and `expected_plan_fingerprint` at
`open-evals engine suite-window-observe` or
`POST /v1/suites/windows/observe`. An absent or deadline-late completion
produces `status: "missed"` and `decision: "fail"`. A completion inside
the half-open window `[opens_at_ms, due_at_ms)` uses the replayed suite
verdict. An observation with a failing verdict returns CLI status 3 and
keeps the record. The authenticated HTTP route returns 200 for a valid
observation and 422 for invalid evidence.

Use `kind: "scheduled-suite"` in a v2 release evidence plan. Route to the
exact suite ID and pin the approved window at `plan_fingerprint`. Supply
the observation `record`, both expected fingerprints, and the original
`snapshot` in the comparison envelope. Each release plan can include one
scheduled occurrence alongside other evidence. Use the window's
`release_id` and the snapshot's exact `closed_at_ms` as `observed_at_ms`
when sealing and committing. This anchors retries to the same occurrence.

A committed missed window routes `scheduled_suite_missed` with aggregate
evidence. A timely failed suite routes `comparison_failed`. A missing
checkpoint leaves the required comparison missing. For a Clous notification
without a candidate execution, the approved release-wide report binding
can supply the scoped report link.
[Historical alert requirement](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891) ·
[Verification receipt](results/2026/11-25/scheduled-suite-window/verification.json)

### Plan operator alerts from terminal release evidence

Use `open-evals engine release-alerts-plan alerts.json` or the authenticated
`POST /v1/release/alerts/plan` route. The request carries the original
`release-evidence-check` input under `evidence` and the independently
retained `expected_report_fingerprint`. Gym and system sources use the
same trusted registry and verifier settings as the release check.

Set an opaque `release_id` for the terminal run and its saved
`observed_at_ms` in UTC epoch milliseconds. The `policy` has `scope`,
`revision`, `cooldown_seconds`, `escalate_after`, and `routes` with
opaque `high` and `critical` route IDs. Choose a separate scope per
workspace and monitored release stream. An engine comparison with a
critical regression routes as critical on its first occurrence. Blocked
change routing, other failed comparisons, failed calibration, and
missing comparisons or calibration route as high. The escalation
threshold counts consecutive observations of the same trigger and target.
A passing observation clears a streak, and a new escalation can route during
the cooldown.

Send `history` as a contiguous suffix of up to 32 prior observations,
oldest first, including passes. Each entry contains `record` and its
independently retained `expected_fingerprint`. A retry of the same release
ID, timestamp, and evidence returns its archived plan. A fresh plan includes
stable idempotency keys and references to the verified report. It uses hashed
target references and aggregate metrics. The authorized publishing service
claims each routed key atomically and resolves the report reference to an
authenticated link.

[Evals v4 alert requirements](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891) ·
[CLI and worker verification](results/2026/11-25/release-alerts/verification.json)

### Seal and commit a terminal release from the CLI

For an operator-managed release, build the exact
`release-evidence-check` request from the approved change route,
comparison plans and calibration plans. Use the private projected
comparison artifact from Clous when it owns the executions. The same
workflow accepts native, system and gym evidence. Keep the source files
within the workspace's data boundary.

Write a request with `release_id`, `observed_at_ms`, the configured
`policy_fingerprint`, and the original check request under `evidence`.
Use the release coordinator's stable identity and observation time.

```sh
open-evals engine release-terminal-seal release-request.json \
  --out "$private_dir/terminal-release.json"
```

The command replays the release gate and creates a private archive
containing the evidence and verdict. Status 0 means pass and status 3
means a verified failure. Both produce an archive. Retain the exact
archive fingerprint separately when the coordinator accepts the
terminal observation. Route missing evidence as terminal only once the
coordinator has closed the observation.

```sh
open-evals engine release-terminal-commit "$private_dir/terminal-release.json" \
  --execute --expected-fingerprint "$accepted_terminal_fingerprint" \
  --alert-outbox release-alert-outbox --alert-policy alert-policy.json
```

Commit verifies the approved archive and policy, replays the verdict
and returns the committed entry. Retry with the same archive and pin
after a lost response. A committed failure still returns status 0
because the observation was recorded. Use the matching `--gym-registry`
and `--system-verifier` on both commands when the evidence needs them.
The archive includes private comparison evidence. For projected
comparisons, commit also retains a private lookup for the candidate run
ID and result checksum before exposing the alert observation. Retrying
a previously approved commit retains the lookup for that observation.
The alert queue API returns aggregate references and signals. Release
promotion remains under its existing approval.
[Clous projected-artifact verification](results/2026/11-25/terminal-release-intake/verification.json)

### Seal and commit from a remote coordinator

Use the engine worker's bearer token to post the seal request to
`/v1/release/terminal/seal`. HTTP 200 returns the private terminal archive
for either decision. The coordinator keeps the accepted archive
fingerprint separately. Seal requests leave the alert queue untouched.

Start the worker with `--alert-outbox` and `--alert-policy` to enable
`POST /v1/release/terminal/commit`. Send exactly `archive` and
`expected_fingerprint` in the request body. The worker checks its
startup policy pin, replays the archived evidence and commits the
observation. An identical retry returns the same entry after restart.
The response includes the observation and archive fingerprint.
Candidate run references stay in the worker's private outbox.

Use the configured `--gym-registry` and `--system-verifier` for a mixed
release. Both endpoints advertise their request limits in
`GET /v1/capabilities`.
[Authenticated worker verification](results/2026/11-25/terminal-release-api/verification.json)

### Queue alerts for committed terminal releases

Configure the engine with a private, operator-owned directory on a local
filesystem and a policy JSON file containing one release stream's routing
policy. The alerts journal uses POSIX advisory locks, atomic file creation
and filesystem synchronization. Use the same outbox directory and policy
for workers serving that stream.

```sh
mkdir -m 700 release-alert-outbox
open-evals engine serve --alert-outbox release-alert-outbox --alert-policy alert-policy.json
```

On terminal release acceptance, submit `release_id`, `observed_at_ms`,
`expected_report_fingerprint` and the original release check input under
`evidence` to `POST /v1/release/alerts/commit`. The worker replays the
evidence, loads its own policy and derives cooldown and escalation from
the committed history. It records the observation and all its intents in
one entry. An identical retry returns that entry and its sequence.
Use registered `--gym-registry` or `--system-verifier` flags on the host
when the release uses those evidence types.

```sh
open-evals engine release-alerts-commit terminal.json \
  --alert-outbox release-alert-outbox --alert-policy alert-policy.json
printf '{"after_sequence":0,"limit":32}' | open-evals engine release-alerts-read - \
  --alert-outbox release-alert-outbox --alert-policy alert-policy.json
```

The equivalent read route is `POST /v1/release/alerts/read`. Begin at
sequence zero. Retain the returned `policy_fingerprint` alongside
`next_sequence` and supply it as `expected_policy_fingerprint` when
reading the next page. Each observation carries its original disposition,
including passes and suppressed signals. The authorized delivery consumer
claims intents with `disposition: "route"` by their idempotency keys before
advancing its own cursor. A new policy revision starts a separate journal.
[Concurrent commit and restart verification](results/2026/11-25/release-alert-outbox/verification.json)

### Hand queued alerts to a notification service

Run the local consumer after the release coordinator commits observations.
Use one shared delivery state directory for processes serving the same
policy. Keep it on the same type of local POSIX filesystem as the outbox,
in a separate private directory.

```sh
mkdir -m 700 release-alert-delivery
open-evals engine release-alerts-deliver --execute \
  --alert-outbox release-alert-outbox --alert-policy alert-policy.json \
  --alert-policy-fingerprint "$policy_fingerprint" \
  --state release-alert-delivery --receiver-module my_notification_receiver \
  --limit 8
```

The trusted Python module exposes a `RECEIVER_ID` string that identifies
its durable idempotency namespace. Its `ROUTES` dictionary maps each
policy alias to a synchronous receiver function. Use the same namespace
for all retries and resolve aliases to authorized recipients in the
receiver. The scope and the two fingerprints in `report_ref` let the
receiver resolve the report through its authenticated service.

The receiver gets an aggregate intent with the route, severity, trigger,
opaque target reference, observation time, metrics and idempotency key.
After durably accepting the intent, the receiver returns exactly
`idempotency_key` and `payload_fingerprint`. Compute the latter as the
SHA-256 of `open_evals_engine.artifacts.encode_artifact(intent)`. For
the same key and payload, the receiver returns the existing receipt
without issuing another notification. A conflicting payload for a key
must fail. Give receiver calls a bounded timeout.

The consumer saves the observation before its first receiver call and
checkpoints every confirmed acceptance. After an interruption it retries
with the same key and payload. Passes and cooldown-suppressed intents
advance the sequence without a receiver call. Run another page when
`has_more` is true. A successful handoff confirms acceptance by the
notification service. That service tracks delivery to its channels.
Python hosts can call `deliver_release_alerts` from
`open_evals_engine.comparison.release_alert_delivery`.
[Receiver restart and retry verification](results/2026/11-25/release-alert-delivery/verification.json)

Clous consumes one page from its private outbox with the Django command
`deliver_ai_eval_release_alerts`. It verifies its approved configuration
and engine source lock, then uses `read_projected_release_report` to resolve
the candidate. Release-wide alerts and targets without a projected report
require a report binding approved by the coordinator. The Clous receiver
checks current recipient access and hands the aggregate report link to
its notification service.
[Clous receiver verification](results/2026/11-25/clous-release-alert-receiver/verification.json) ·
[Automatic report lookup verification](results/2026/11-25/release-report-bindings/verification.json)

### Review and acknowledge routed alerts

Read the aggregate review queue with the same sequence cursor and
policy fingerprint as the outbox.

```sh
open-evals engine release-alerts-review page.json \
  --alert-outbox release-alert-outbox --alert-policy alert-policy.json
```

Each result includes a routed signal, its report reference, and
`acknowledgment`, which starts as `null`. Advance with `next_sequence`
while `has_more` is true, including pages that contain zero routed
signals. Copy the item's `sequence` and signal's `idempotency_key` to
`acknowledge.json`. Use the item's `entry_fingerprint` as
`expected_entry_fingerprint` and the page's `policy_fingerprint` as
`expected_policy_fingerprint`.

```sh
open-evals engine release-alerts-acknowledge acknowledge.json --execute \
  --operator-id release-operator \
  --alert-outbox release-alert-outbox --alert-policy alert-policy.json
```

Workers with an outbox expose `POST /v1/release/alerts/review`.
Configure `--alert-operator-id` at startup to enable
`POST /v1/release/alerts/acknowledge` for the worker's bearer
credential. The worker assigns the operator ID and timestamp. The
first acknowledgment is retained across retries and restarts.
Clients can include `expected_operator_id` to require the worker's
configured operator identity before any write. A retry can return an
earlier receipt attributed to its original operator.
Acknowledgments record operator review of the routed signal.
Channel delivery receipts represent acceptance by a notification
service.
[Operator review verification](results/2026/11-25/release-alert-review/verification.json)

### Review release alerts in Evals

Open **Evals → Release alerts** with the bound workspace administrator
session. The queue shows routed alerts, their evidence fingerprints, and
the original operator and timestamp after acknowledgment. Continue to
**Next page** when an observation page has no routed alerts.

Enable the console with the web server's `OPEN_EVALS_RELEASE_ALERT_BINDING`
and the existing private worker connection
(`OPEN_EVALS_ENGINE_ORIGIN`, `OPEN_EVALS_ENGINE_TOKEN`). The binding contains
exactly `workspaceId`, `operatorId`, `scope`, and `policyFingerprint`.
Use the authenticated user's ID as `operatorId` and the same value for
the worker's `--alert-operator-id`. Use the configured outbox policy's scope
and fingerprint. The page and its server action both verify the admin
session and its binding. The browser receives the aggregate queue and
acknowledgment receipts.
[Workspace console verification](results/2026/11-25/workspace-release-alert-console/verification.json)

### Check release evidence from a workspace session

With the initiating actor's workspace session and `evals:read`, send
the v2 planning request to `POST /api/v1/release-evidence/plan`. Retain the
returned plan fingerprint separately. Use that plan and fingerprint at
`POST /api/v1/release-evidence/check`.

The CLI uses the same workspace endpoints. Set `OPEN_EVALS_URL` and
`OPEN_EVALS_SESSION_FILE`, or pass `--endpoint` and `--session-file`.

```sh
open-evals release evidence-plan --file routing-input.json --out evidence-plan.json
open-evals release evidence-check --file completed-evidence.json \
  --plan-fingerprint "$approved_plan_fingerprint" --out evidence-report.json
```

The plan command prints `planFingerprint`. Retain it independently of
the check request. Build `completed-evidence.json` with the sealed plan,
its fingerprint, the original impact evidence, and the comparison and
calibration selections. The CLI writes the report to a private file.
Exit 0 means the gate passed, 3 means it returned a blocked report, and
1 means the command could not produce an accepted report.
[Portable CLI verification](results/2026/11-27/workspace-release-evidence-cli/README.md)

For each supplied `scenario-campaign` comparison, provide the saved
comparison `record`, `expected_plan_fingerprint`,
`expected_record_fingerprint`, `baselineExecutionId`, and
`candidateExecutionId`. Use the execution IDs from the workspace
comparison. The workspace resolves both original archives for the same
actor and checks their fingerprints before sending them to its
configured engine worker.

For `kind: "scenario-study"`, send the completed study `record` with
its `sources` field removed. Keep the original fingerprint in the
record and provide the independently retained `expected_plan_fingerprint`
and `expected_record_fingerprint`. Include the original `calibration`
map when the study plan pins calibration. Supply the original embedding
receipts under `metric_evidence` when the study uses embedding gates.
[Collect the workspace record](workspace-scenario-campaigns.md#verify-a-paired-study-from-saved-executions)

The workspace reads both execution IDs from the study plan. It loads
the actor's completed archives and checks each campaign request and
archive fingerprint before restoring `record.sources` for worker
replay. An archive supplied in the request is rejected. The response
contains the verified release decision and study fingerprint.
[Saved study verification](results/2026/11-26/workspace-scenario-study-release/README.md)

An `engine` comparison can use two saved runs. Supply the saved source
comparison `record`, `expected_plan_fingerprint`,
`expected_record_fingerprint`, and `workspaceRuns: true`. The run IDs
and result fingerprints come from the comparison plan. When the source
plan requires calibration, include its `calibration` submission.
Both stored runs must identify the same dataset snapshot.

A `gym` comparison can use saved episodes. Supply the saved `record`
and both expected fingerprints, plus the `runs` selection from the
[workspace gym comparison](gym-episodes.md#compare-saved-workspace-episodes).
Each entry identifies the case and its baseline and candidate run IDs.
The workspace checks the approved episode fingerprints and forwards the
original JSON, which preserves numeric tokens such as `1.0`.

A `gym-study` comparison can use a [study imported into the workspace](gym-episodes.md#import-a-completed-study-into-a-workspace).
Under the approved target in `comparisons`, send an object with three
fields. Use `studyId` from the import, `expected_plan_fingerprint` from
the release plan, and the independently retained
`expected_record_fingerprint` from the study. The workspace checks both
fingerprints and supplies the original study packet, including any
judgments and calibration evidence, to the engine worker for replay.
An unknown study in the current workspace returns 404. A saved study
with different fingerprints returns 409.
[Saved gym study verification](results/2026/11-27/workspace-gym-study-release/README.md)

A `system-study` comparison can use a paired study finalized in the workspace
or imported from a portable packet. [Finalize a saved study](workspace-system-runs.md#finalize-a-saved-study-for-release) ·
[Import a portable study](workspace-system-runs.md#import-a-completed-paired-graph-study)
Under the approved system ID in `comparisons`, send `{studyId,
expected_plan_fingerprint, expected_record_fingerprint}`. Use the approved
study plan pin and the release report pin. The workspace checks the system
ID and both fingerprints before supplying the original packet to the engine
worker. An unknown study in the current workspace returns 404. A pin or
system ID mismatch returns 409.
[Saved system study verification](results/2026/11-28/workspace-system-study-release/README.md)

A `harbor` comparison can use a [comparison imported into the workspace](harbor-results.md#save-a-comparison-in-a-workspace).
Under its suite ID in `comparisons`, supply `comparisonId`,
`expected_plan_fingerprint`, and `expected_record_fingerprint`. The workspace
checks the suite and pins and forwards the original evidence for replay.
An absent comparison returns 404. A suite or fingerprint mismatch returns 409.

A `system` comparison can use saved graph runs. Use the graph's system
ID as the release target. Send the saved `record` and both expected
fingerprints with the `runs` selection from the
[workspace system comparison](workspace-system-runs.md). Include its
`calibration` submission when the saved comparison used one.
For a v3 comparison, include the original `repeatabilityRuns` selection
so the workspace can load the actor's saved studies for replay.

A `system-suite` comparison can use two saved checkpoints. Send the
saved `record` and both expected fingerprints, the original suite
`selection`, and `harborSources: { baseline, candidate }`. Use the
original suite compare request's `sources` maps for `harborSources`.
Use empty maps for arms without Harbor. Include the original
`calibration` submissions when present. The workspace recomputes the
comparison plan from the actor's pinned approvals, checkpoints, and
stored graph cases before asking the engine worker to replay it.
[Compare saved checkpoints](workspace-system-runs.md#compare-two-completed-workspace-suites) ·
[Saved system verification](results/2026/11-24/workspace-release-evidence-systems/verification.json)

The check also accepts portable engine, gym, system, prompt experiment and
calibration evidence in their existing wire formats. For a prompt
experiment, submit the archived report and original graph sources as
described in [Require a prompt experiment](#require-a-prompt-experiment-in-the-same-release).
For a whole-graph experiment, include its qualified launch preparation as
described in [Require A/B from a qualified graph](#require-ab-from-a-qualified-graph).

Configure `OPEN_EVALS_ENGINE_ORIGIN` and `OPEN_EVALS_ENGINE_TOKEN` in the
workspace. Start the engine worker with `--system-verifier` for scenario,
system, prompt experiment or judged gym replay, and with
`--gym-registry` when gym evidence is required.
The response contains the sealed decision and source fingerprints.
A valid blocked release returns HTTP 200 with `decision: "fail"`.
Out-of-scope executions return 404. Unfinished or conflicting stored
executions return 409. The check applies no release action.
[Compare saved campaigns](workspace-scenario-campaigns.md#compare-two-saved-campaigns) ·
[Verification](results/2026/11-24/workspace-release-evidence-saved-runs/verification.json)

For two saved native runs, submit the plan by run ID to the
[workspace comparison endpoint](workspace-engine-runs.md#compare-two-saved-runs-for-release).

The [Clous shadow check](../python/open_evals_engine/tests/check_clous_release_parity.py)
compares both implementations against synthetic inputs using the Clous
source checkout and fixture. Clous operators can use
`compare_ai_eval_runs --open-evals-plan-out <new-private-file>` to feed the
same plan format from the existing workspace-scoped result loader.
