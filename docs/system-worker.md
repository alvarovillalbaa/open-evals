# System runs from CLI and HTTP

Last updated 2026-12-02

Open Evals runs a registered graph of LLM calls and agents, evaluates its
technical checks, and returns a portable artifact. A graph can have one
node, a sequence, parallel branches or a combination. This entry point
accepts a case input directly. For simulated user conversations and transcript
judging, use [registered scenario campaigns](scenario-campaigns.md#serve-a-registered-scenario-campaign).
Their saved graph traces support [tool checks across turns](scenario-campaigns.md#check-tool-activity-across-recorded-turns).

## Register a plan and driver

Create a local JSON registry with schema `open-evals-system-registry-v1`.
Each entry in `systems` has a `plan` and a `driver` with fields `module`
and `sha256`. Use a [system plan](scenario-campaigns.md#llm-and-agent-system-targets)
and set `module` to the local module path relative to the registry file.
Compute its SHA-256 with `shasum -a 256 <driver.mjs>`.

The module exports `runSystemNode({ node, evidence, signal })`. It invokes
the declared LLM or agent and returns its receipt. Pass the signal through to
provider calls. Return only data intended for the evaluation artifact. Deploy
the module and its dependencies from a pinned release. The registry checks
the entry module's bytes and the plan fingerprint. One system ID can have
several entries when their pins differ.
Version 3 plans can also grade [node tool activity](scenario-campaigns.md#check-node-tool-activity).
Version 4 plans add [semantic checks](scenario-campaigns.md#judge-selected-graph-evidence)
and require `judgeSystemEvidence` in the driver or a separate judge module.
Version 5 adds [council checks](scenario-campaigns.md#judge-graph-evidence-with-a-council)
through the same export. Version 6 supports
[OpenAI Decisions](scenario-campaigns.md#use-openai-decisions-on-graph-evidence)
as a judge, council member or adjudicator.
Version 7 supports an [explicit council quorum](scenario-campaigns.md#adjudicate-after-a-valid-council-abstention)
for adjudication after valid abstentions.
Version 8 supports a [fallback after Decisions abstains](scenario-campaigns.md#escalate-a-graph-judges-decisions-abstention).
Version 9 can [judge a captured answer](#judge-a-captured-answer) using
named paths in the case evidence.
Version 11 adds [ordered Decisions rubrics](#grade-graph-evidence-with-an-ordered-decisions-rubric)
to the timed graph format.

```sh
node apps/cli/bin/open-evals.mjs system list --registry registry.json
```

The list reports each `systemId`, `planSha256`, `driverSha256`, and
`bindingFingerprint`, plus `judgeSha256` for a separate judge. It reads the
registry and pinned file bytes without
importing modules or calling providers. Make a request using the system ID
and binding fingerprint from the list.

```json
{
  "systemId": "support-system",
  "bindingFingerprint": "<64-character binding fingerprint>",
  "caseId": "support-golden-01",
  "input": { "transcript": [{ "role": "user", "content": "When do you open?" }] }
}
```

```sh
node apps/cli/bin/open-evals.mjs system run request.json \
  --registry registry.json --out system-artifact.json
node apps/cli/bin/open-evals.mjs system verify system-artifact.json
```

The record contains the request, normalized plan, binding, node events,
selected outputs, check results and decision. CLI exit status 3 records a
failed gate or a graph execution failure. The offline verifier reconstructs
the decision without the registry or driver. Keep the original fingerprint
when the artifact must be tied to a particular case.

### Bind the artifact to the worker source

Run from an extracted, reviewed worker archive. Pass the approved manifest
digest to `system serve` or the local `system run`, `system study-run` or
`system suite-execution-run` command. Open Evals verifies the files and
records the manifest SHA-256, file count and Node version in each graph
artifact. The artifact fingerprint covers the `runtime` field in
`open-evals-system-artifact-v3`, along with the existing plan, driver and
judge pins. Batch and suite replay retain the runtime for each case,
including cases collected before a resume.
[Verify the portable worker package](self-hosted-workers.md#verify-the-portable-system-worker-source)

```sh
./open-evals system run request.json --registry registry.json \
  --worker-source-sha256 "$approved_worker_source_sha256" --out system-artifact.json

./open-evals system verify system-artifact.json \
  --fingerprint "$retained_artifact_fingerprint" \
  --worker-source-sha256 "$approved_worker_source_sha256"
```

Retain the artifact fingerprint when collecting the result from the
authenticated worker. Offline verification recomputes the fingerprint,
reconstructs the decision and checks the retained pins. The manifest digest
identifies the archive's source files. The separately retained artifact
fingerprint detects a later rewrite of the record. Version 1 and 2
artifacts remain replayable with their original fingerprints. A verification
that requires a worker manifest rejects an artifact without one.
The HTTP verification response includes the recorded runtime when present.
[Packaged replay verification](results/2026/11-27/system-artifact-runtime-provenance/README.md)

To require a specific worker on the HTTP request itself, wrap the usual
body for `POST /v1/system-runs` or `POST /v1/system-runs/batch` in
`open-evals-system-pinned-request-v1`. Set `expectedSourceManifestSha256`
to the approved digest and `payload` to the usual single case or
`{ "cases": [...] }` body. A mismatch or unavailable identity returns
HTTP 409 before any graph dispatch. Archived artifacts keep the original
case request and record the verified identity separately in `runtime`.
[Workspace request configuration](workspace-system-runs.md#pin-the-worker-package-for-workspace-runs)

### Judge a captured answer

Use `open-evals-system-plan-v9` with empty `nodes` and `outputs` to
grade an already captured result. Register the module under `driver` with
its SHA-256. With no target nodes, the module needs only
`judgeSystemEvidence`. Execute and verify through the existing
`system run` and `system verify` commands or the authenticated
`POST /v1/system-runs` and `POST /v1/system-runs/verify` endpoints.
The suite runner counts judge invocations in its normal case budget.
The same projections are available for calibration and repeatability from
the saved artifact.

Each check can select a part of the case with
`{"kind":"case_input","path":["documents"]}`. A path is a nonempty
array of own object keys and numeric array indices. The check sees only
its selected values. A missing path leaves that check unavailable without
calling its judge. A required unavailable check fails the gate. Replay binds
the full case and reconstructs the selected evidence from it.

The retrieval-augmented generation example includes a captured question,
answer, retrieved passages, and claim-to-document citations. It also
includes independently reviewed facts for the two reference-based checks.
Replace the example judge identity with an approved scoring adapter and
model, and set thresholds using your own labeled calibration cases.
[Graph plan](../apps/cli/examples/retrieval-generation/plan.json) ·
[Captured example](../apps/cli/examples/retrieval-generation/case.json) ·
[Scoring judge adapter](#grade-graph-evidence-with-the-openai-agents-sdk) ·
[Evals v4 retrieval requirements](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891)

| Check | Evidence disclosed |
| --- | --- |
| Context faithfulness | Answer and retrieved passages |
| Context relevance | Question and retrieved passages |
| Context recall | Reviewed reference facts and retrieved passages |
| Answer relevance | Question and answer |
| Citation correctness | Answer, claim-to-document citations and retrieved passages |
| Answer completeness | Answer and reviewed reference facts |

With the example rubric and at least one material claim, the
unsupported-claim percentage is 100 minus the faithfulness score.
These are judge scores. The engine's deterministic metrics calculate
retrieval quality from captured document IDs and reviewed dates.
[Engine retrieval metrics](../python/open_evals_engine/README.md#retrieval-quality)

Use the usual system request envelope with the example case object as
`input`. Only approved content belongs in that object. The run
artifact retains the full submitted case even if individual judges
see just a projection. If a version 9 plan also declares target nodes,
each node with `receiveInput: true` still receives the full case.

### Pin the driver's runtime files

For a multi-file driver, list its imported files and runtime configuration
in `driver.dependencies`. Both the entry and dependency paths are relative
to the registry. Hash each file with `shasum -a 256`.

```json
{
  "module": "driver.mjs",
  "sha256": "<entry file SHA-256>",
  "dependencies": [
    { "path": "runtime/adapter.mjs", "sha256": "<adapter file SHA-256>" },
    { "path": "runtime/config.json", "sha256": "<configuration SHA-256>" }
  ]
}
```

The list accepts up to 256 dependencies and 32 MiB of combined file bytes.
For these drivers, `driverSha256` covers the entry and the path-sorted
dependency pins. For an entry-only driver, it is the entry file's SHA-256.
`system list` verifies those bytes before returning the binding. The worker
checks the declared files at startup and before dispatch for multi-file
drivers. Drift at dispatch returns HTTP 409 with
`system_driver_files_changed`. Retain the original manifest beside the
run artifacts.

List all files that can affect the driver, including dependencies of its
imports, or use release outputs that bundle those dependencies. Keep the
release directory stable while its worker runs. Start a fresh worker when
updating files at existing paths, then use the new binding from `system list`.
Offline replay accepts the retained artifact and reconstructs its decision
from the saved receipts.
[Local verification](results/2026/11-21/system-driver-file-pins/verification.json)

### Register a judge separately

For a semantic plan, add a `judge` object alongside the registry entry's
`plan` and `driver`. It uses the same `module`, `sha256` and optional
`dependencies` fields as the driver. Pin the judge's imports and runtime
configuration there. Export `judgeSystemEvidence` from that module and
`runSystemNode` from the driver. The worker verifies both sets of files
before dispatch.

A separate judge produces an `open-evals-system-artifact-v2` record.
Its binding includes both `driverSha256` and `judgeSha256`. Use this
registration when comparing different target implementations with one
semantic judge. A combined module exports both functions and produces
the original `open-evals-system-artifact-v1` record.
[Local verification](results/2026/11-21/independent-system-judge/verification.json)

### Route a mixed council or fallback

Use `routeSystemJudges` when a registered judge module serves multiple
judge identities. Supply one route per exact adapter, provider and model
combination in the graph. Each invocation receives only the evidence,
rubric and council context selected by the graph.

```js
import { routeSystemJudges } from '@open-evals/adapters/system-judge-router';
import { decisionsJudge, scoringJudge } from './judge-bindings.mjs';

export const judgeSystemEvidence = routeSystemJudges([
  { adapter: 'decisions', provider: 'openai-decisions', model: 'approved-decisions-model',
    invoke: decisionsJudge, limits: { maxRequestBytes: 16000, maxInputTokens: 8192, maxOutputTokens: 128 } },
  { adapter: 'scoring', provider: 'openai', model: 'approved-scoring-model',
    invoke: scoringJudge, limits: { maxRequestBytes: 16000, maxInputTokens: 16384, maxOutputTokens: 4096 } },
]);
```

Pin the router source, binding module and configured limits through
the judge module and its declared dependencies. In an extracted worker
archive, import the router from `packages/adapters/src/system-judge-router.ts`.
Use the existing `system run` and authenticated `/v1/system-runs` entry
points for councils, adjudicators and abstention fallbacks.

`maxRequestBytes` checks UTF-8 size before dispatch. The token limits
check the returned receipt, including aggregate usage from multi-turn
judges. Missing or excessive usage makes the check unavailable. A token
limit failure is a judge error. A Decisions fallback requires a valid
abstention receipt. Configure provider-side budgets in the registered
invokers to control actual request spend.
[CLI, worker and source archive verification](results/2026/11-25/system-judge-router/README.md)

## Compare archived system bindings

Compare two registered versions of the same system by running both against
the same cases and retaining their original artifacts. The release plan pins
the two bindings, every case's input hash, and both original fingerprints.
Use `run.inputHash` and the top-level `fingerprint` from each artifact.

```json
{
  "schema": "open-evals-system-release-plan-v1",
  "systemId": "support-system",
  "baselineBindingFingerprint": "<sha256>",
  "candidateBindingFingerprint": "<sha256>",
  "absoluteThreshold": 95,
  "maximumRegression": 2,
  "cases": [
    {
      "caseId": "support-golden-01",
      "inputHash": "<sha256>",
      "baselineFingerprint": "<sha256>",
      "candidateFingerprint": "<sha256>"
    }
  ]
}
```

Retain the result of `release-plan` in a trusted record before comparing.
Submit a JSON object with `plan` and `sources`. The latter contains the
`baseline` and `candidate` arrays of original artifacts. Each arm must cover
the 1–32 cases once, paired by case ID and input hash. Both bindings use the
same checks and evidence contracts for the nodes being graded. For semantic
comparisons with separate judges, both arms must use the same judge hash.
For combined modules, both arms must use the same driver hash.

```sh
node apps/cli/bin/open-evals.mjs system release-plan plan.json
node apps/cli/bin/open-evals.mjs system release-compare pair.json --out comparison.json
node apps/cli/bin/open-evals.mjs system release-verify verification.json
```

For verification, supply `record` from the comparison, the same `sources`,
and the independently retained `expectedPlanFingerprint`. Replay reconstructs
the graph checks from saved node and judge receipts. The report contains
the declared pins, per-case check statuses, pass rates and regressions.

The candidate must reach `absoluteThreshold` percent and may lose at most
`maximumRegression` percentage points. Any required check that moves from
passed to failed still blocks release, even when another case improves.
Diagnostic checks appear in the report. A missing required result or a failed
graph execution makes the pair ineligible for comparison. The CLI writes a
report and exits with status 3 for a failed release decision.

[Local integration evidence](results/2026/11-21/system-release-comparison/verification.json)

### Apply resource limits to a system release

Set the plan schema to `open-evals-system-release-plan-v4` and include
at least one of `tokenLimits`, `costPolicy`, and `latencyLimits`. Every
limit must use the plan's `systemId`. These fields use the same formats
and scopes as paired suites. Define rates in the plan to make estimated
cost replayable. Latency uses the original elapsed times recorded by
version 10 runs. A missing receipt, rate, or timing needed for a
declared limit blocks the release.

Quality, calibration, repeatability, and all requested resource checks
must pass. The comparison adds the relevant `tokenUsage`,
`estimatedCost`, and `latency` fields. Verification recalculates them
from the approved case artifacts and the sealed plan. Preserve the
original field order inside archived graph inputs and outputs.

[Token limits](#limit-token-regressions-in-paired-suites) ·
[Cost policies](#limit-estimated-cost-regressions-in-paired-suites) ·
[Latency limits](#gate-paired-suites-on-measured-latency) ·
[Example and verification](results/2026/11-25/system-release-resources/README.md)

## Apply suite gates to archived system cases

Use one system suite to group archived single-agent and graph runs by
dataset and apply the shared agent, criticality and CI thresholds. Each
agent entry binds one registered version of the system. Use the case ID,
`run.inputHash` and top-level `fingerprint` from each system artifact.

```json
{
  "schema": "open-evals-system-suite-plan-v1",
  "suite_id": "support-readiness",
  "agents": [{
    "id": "support-system",
    "binding_fingerprint": "<sha256>",
    "risk_profile": "critical_risk",
    "eval_set_threshold": 90,
    "dataset_pass_rate_threshold": 100,
    "datasets": [{
      "id": "account-recovery",
      "threshold": 95,
      "cases": [{
        "case_id": "recovery-01",
        "input_hash": "<sha256>",
        "artifact_fingerprint": "<sha256>"
      }]
    }]
  }],
  "policy": {
    "overall_threshold": 100,
    "ci_threshold": 90,
    "criticality_thresholds": {"critical": 100}
  }
}
```

Run `open-evals system suite-plan plan.json` and retain its
`planFingerprint` separately. For `open-evals system suite-run request.json`,
send `{plan, expectedPlanFingerprint, sources}`. Each entry in `sources` uses
an approved artifact fingerprint as its key and contains that original
system artifact. Supply every planned case exactly once.

The system runner verifies the archived graph and judge receipts before
grading. It requires a completed execution with at least one required
check and a verdict for every required check. It sends only case IDs and
Boolean graph outcomes to the Python engine for aggregation. The suite
report includes per-case check statuses, dataset gates and the final run
and CI decisions.

To reproduce the report, run `open-evals system suite-verify verify.json`
with `{record, expectedPlanFingerprint, sources}`. The CLI uses
`OPEN_EVALS_PYTHON` for the interpreter that runs the engine.
`suite-run` exits 3 when a gate blocks the suite. A completed API run
returns HTTP 200 with the verdict in its body.

With a system registry configured, the worker exposes these operations at
`POST /v1/system-suites/plan`, `/run` and `/verify`. Execution and replay
check that each binding is in the registry. A plan supports up to 16
datasets and 128 total cases. The request limits are 512 KiB for planning
and 24 MiB for run and verification envelopes.
[Local suite verification](results/2026/11-21/system-graph-suites/verification.json)

### Apply a declared aggregation policy

Use `open-evals-system-suite-plan-v3` and add the `aggregation` object
from the [engine suite policy](multi-dataset-suites.md#choose-how-the-suite-aggregates-its-measurements).
Use explicit `kind: "graph"` or `kind: "harbor"` for each dataset.
For Harbor, add the sorted `task_ids` from the approved task manifest
alongside `task_count` and the existing source pins.

The graph metric is named `system-case` and scores the graph's verified
case verdict. The Harbor metric is `harbor-task` and scores the verified
task verdict. Both projections use dataset kind `benchmark`.
Use the original case IDs and Harbor task IDs when declaring task groups.
The worker validates the policy against these manifests using the
Python engine. It returns `aggregationFingerprint` with the usual plan
fingerprint. The replay checks the original case and task evidence and
writes the compiled policy fingerprint in `engine_suite`.

Use the existing `system suite-plan`, `system suite-run` and
`system suite-verify` commands or corresponding authenticated endpoints.
The suite comparison uses the same policy, case inputs and Harbor task IDs
on both arms. The comparison retains the compiled fingerprint with both
decisions and continues to check required graph regressions independently.

The workspace uses authenticated `POST /v1/system-suites/aggregation/plan`
to compile `{aggregation, matrices}` before saving a suite approval.
The route returns `{aggregationFingerprint}` using the worker's configured
engine. Enable Harbor on the worker to include a `harbor-task` manifest.
[Workspace suite approval](workspace-system-runs.md#set-the-aggregation-policy-for-a-workspace-suite)
[System policy verification](results/2026/11-25/system-suite-aggregation/verification.json)

### Include approved Harbor archives in the same suite

Set the archived suite schema to `open-evals-system-suite-plan-v2`. Add
`"kind": "graph"` to each graph dataset and keep its case pins. Add one
entry per Harbor job you want the same policy to evaluate.

```json
{
  "kind": "harbor",
  "id": "tool-benchmark",
  "threshold": 95,
  "task_count": 20,
  "plan_fingerprint": "<Harbor planFingerprint>",
  "source_fingerprint": "<Harbor sourceFingerprint>"
}
```

Use `system harbor-lock-plan` to approve a grading plan from the native
Harbor job lock and `system harbor-source-pin` to pin the original archive.
Previously approved Harbor grading plans can also be used. The suite
dataset ID, threshold and task count must match the approved Harbor
plan. Put `{plan, sources}` under the Harbor source fingerprint in the
suite request's `sources` map. Use the Harbor grading plan and archive
there. Graph source entries continue to hold the original graph artifact.
An agent entry with Harbor datasets only sets `binding_fingerprint` to
`null`. An entry that includes graphs uses its registered graph binding.
The approved outer plan assigns each Harbor job to a suite agent. The
inner Harbor plan pins the observed runner identity and grading rule.

Each Harbor task contributes one matrix row. Every planned trial for the
task must meet its verifier reward minimum for the row to pass. Missing
rewards and trial exceptions leave the row uncovered and cause a hard
failure even when thresholds are zero. A measured reward below the
minimum follows the configured dataset and suite policy. Use each
archived job once per suite and each row ID once per agent.

Use the same `suite-plan`, `suite-run` and `suite-verify` commands with
the v2 schema. Run the HTTP worker with a registry and `--harbor` to
enable Harbor sources on these routes. The 128-row limit counts each
graph case and Harbor task. The v2 report keeps graph check statuses,
Harbor trial outcomes and the combined engine decision. Archive bytes,
paths and runner configuration stay with the sources.

[Mixed suite verification](results/2026/11-22/harbor-system-suites/verification.json)

### Compare two archived suites before release

Use `open-evals-system-suite-comparison-plan-v1` to compare two approved
archived suite plans. The two plans can come from workspace reports.
Use the report's `plan` and `plan_fingerprint` for each arm.

```json
{
  "schema": "open-evals-system-suite-comparison-plan-v1",
  "baseline": {"plan": {}, "expectedPlanFingerprint": "<baseline planFingerprint>"},
  "candidate": {"plan": {}, "expectedPlanFingerprint": "<candidate planFingerprint>"},
  "maximumHarborRegressionRate": 0
}
```

Run `system suite-comparison-plan` and retain the returned
`comparisonFingerprint`. Submit `{plan, expectedComparisonFingerprint,
sources: {baseline, candidate}}` to `system suite-comparison-compare`.
Each source map has the same structure as a suite run. Supply the original
graph artifacts and Harbor job archives for its arm.

Pair datasets by agent and dataset ID, graph cases by case ID and input
hash, and Harbor tasks by their approved task identity. Suite IDs may
differ. Both arms use the same thresholds, risk policy, graph checks and
judge instrument. Harbor comparisons require locks and keep the workload
and verifier fixed, including the scheduler settings of older archives.
Each Harbor job and trial belongs to one arm and
dataset. Unchanged graph controls can use the same artifact in both arms.

A release passes when the candidate suite passes, every required graph
check that passed in the baseline still passes, and every Harbor dataset
stays within the allowed percentage of baseline-passing tasks that regressed.
Unscored Harbor tasks in either arm block release. A measured improvement
elsewhere cannot offset a required graph regression or a Harbor dataset that
exceeds its cap. A failed comparison produces a report and exits with
status 3.

Use `system suite-comparison-verify` with
`{record, expectedComparisonFingerprint, sources}` to reproduce the
comparison. The authenticated worker exposes the same operations at
`POST /v1/system-suite-comparisons/plan`, `/compare` and `/verify`.
Planning allows 512 KiB. Comparison and replay allow 24 MiB total for
both arms. The worker requires a registry and `--harbor` when any arm
includes a Harbor dataset.

[Paired suite verification](results/2026/11-22/paired-system-suites/verification.json)

#### Record a review of a suite comparison

Use the existing comparison verification request as `comparison`.
Pass its independently retained result fingerprint as
`expectedComparisonRecordFingerprint`. Include `review` with
`reviewerId`, `disposition` and `rationale`. Choose `accept`, `reject`
or `investigate` and give a nonempty rationale of up to 4,096 UTF-8 bytes.

```sh
open-evals system suite-comparison-review request.json --out review.json
open-evals system suite-comparison-review-verify replay.json
```

The review operation replays both original arms before producing the
`open-evals-system-suite-review-v1` record. The record carries the
comparison plan and result fingerprints, the original `machineDecision`
and the reviewer's disposition and rationale. The caller supplies
`reviewerId` for attribution. A release approval remains a separate
operation.

Retain the review fingerprint independently. To reopen the record, pass
`{comparison, record, expectedReviewFingerprint}`. Replay checks the
comparison, the review fields and the retained fingerprint. The worker serves
both operations at `POST /v1/system-suite-comparisons/review` and
`/v1/system-suite-comparisons/review-verify`. Both accept up to 24 MiB.
[Historical reviewer workflow](https://app.notion.com/p/219a1ee8bd06805f972fdca8479e3abb)

#### Open the evidence for one paired case

Use the original verification request as `comparison` and supply the
retained `expectedComparisonRecordFingerprint` from the saved report.
Choose a case by its kind, system, dataset and case ID.

```json
{
  "case": {
    "kind": "graph",
    "systemId": "support-system",
    "datasetId": "golden-support",
    "caseId": "escalation-01"
  }
}
```

```sh
open-evals system suite-comparison-case case-request.json --out paired-case.json
```

The authenticated worker serves the same operation at
`POST /v1/system-suite-comparisons/case`. It verifies the original
comparison and both sources before exporting the selected pair. The
graph export carries the original input, declared graph outputs, check
definitions and outcomes, and the final judge's score, rationale and
citations when scored. Treat this export as evaluation data.

Use `kind: "harbor"` and the Harbor task ID for a benchmark case. The
export contains the pinned task definition, reward rule, normalized
trial verdicts and the trial result and lock hashes. A task with an
unavailable reward carries `passed: null`. Use the hashes
to locate trial files in the original Harbor archive. The operation has
the same 24 MiB request limit as comparison verification and returns a
case fingerprint bound to the original comparison record.

#### Require calibrated graph judges

Set the comparison plan schema to
`open-evals-system-suite-comparison-plan-v2` and add one entry in
`calibration` for every required judge policy the release must qualify.

```json
{
  "calibration": [{
    "systemId": "support-system",
    "checkId": "quality",
    "qualificationFingerprint": "<sha256>"
  }]
}
```

Use a held-out qualification for the same required semantic check and
judge instrument in both arms. The qualification uses the fixed policy
threshold of 0.5. Each fit and holdout row carries its source artifact
hash. Those row IDs and source hashes must be disjoint from the release
cohort, including Harbor task IDs.
[Prepare a held-out qualification](heldout-calibration.md#use-a-saved-semantic-graph-judgment)

In the compare and verify requests, add a top-level `calibration` map
from each approved qualification fingerprint to the original JSON
record as a string. The worker replays the record in the Python engine.
The comparison reports the qualification decision for each check. A
missing, failing or inconclusive qualification blocks release. A
misbound, modified or overlapping qualification rejects the request.
[Calibration gate verification](results/2026/11-22/calibrated-system-suite-comparison/verification.json)

#### Limit token regressions in paired suites

Set the comparison plan schema to
`open-evals-system-suite-comparison-plan-v3` and add `tokenLimits`.
A plan can retain the `calibration` rules as well.

```json
{
  "tokenLimits": [{
    "systemId": "support-system",
    "scope": "targets",
    "maximumIncreaseTokens": 200,
    "maximumCaseIncreaseTokens": 50
  }]
}
```

Use one limit per graph system and scope. The scopes are `targets`,
`judges` and `combined`. Judge usage includes council votes,
adjudication and fallback calls. A limit applies to all paired graph
cases of that system. The required `maximumIncreaseTokens` caps the
candidate total minus the baseline total. The optional
`maximumCaseIncreaseTokens` also caps the difference in each paired
case, so savings on other cases cannot offset that increase. Limits
are nonnegative safe integers.

The report shows the known tokens and missing receipt counts in both
arms. The difference is a signed decimal string, or `null` if a
receipt in the selected scope is missing. Incomplete usage and exceeded
limits both block release even when the candidate passes its quality
checks. Compare and verify use the original graph artifacts over the
same CLI and worker routes.
[Paired token gate verification](results/2026/11-22/system-suite-token-comparison/verification.json)

### Limit estimated cost regressions in paired suites

Use `open-evals-system-suite-comparison-plan-v4` with a required
`costPolicy`. The plan can also keep its calibration and token gates.
`rates` pins input and output prices in integer microdollars per
million tokens for each exact provider and model pair. Both arms use
the same rate table. The following rates are examples.

```json
{
  "rates": [
    {
      "provider": "example-provider",
      "model": "support-model",
      "inputMicrousdPerMillion": 250001,
      "outputMicrousdPerMillion": 500000
    }
  ],
  "limits": [
    {
      "systemId": "support-system",
      "scope": "targets",
      "maximumIncreaseMicrousd": 200,
      "maximumCaseIncreaseMicrousd": 50
    }
  ]
}
```

Set `scope` to `targets`, `judges` or `combined`. Judge costs include
council members, adjudicators and fallback calls. The optional case
limit prevents savings on other cases from masking a regression.
The report uses exact decimal microdollar strings. Missing usage or
rates in the selected scope leave the difference null and block
release. Supply explicit zero rates for models you intend to price
at zero. The estimate covers reported input and output tokens at
the pinned rates. Billing discounts, fees and other line items are
outside this estimate.

Plan, compare and verify it through the existing
`open-evals system suite-comparison-*` commands or authenticated
`/v1/system-suite-comparisons/{plan,compare,verify}` routes. Verification
recalculates the estimates from the retained graph artifacts without
invoking models or looking up current prices.
[Portable example and verification](results/2026/11-25/system-suite-cost-comparison/README.md)

### Gate paired suites on measured latency

Register the graph with `open-evals-system-plan-v10` to measure its
elapsed time on the executing worker. It accepts the case evidence,
model judges and councils available in version 9, and also supports
graphs with only deterministic checks. Runs retain the monotonic
measurements as `run.timing.targetMicros` and `run.timing.totalMicros`.
The first spans all scheduled target nodes, including parallel branches
and their downstream work. The second extends that interval through
the judge calls. Preparation, queue time and result serialization are
outside the interval. A captured-answer graph with no live targets
records `null` for the target duration.

Use `open-evals-system-suite-comparison-plan-v5` to require latency
evidence. The plan can also carry calibration, token and cost gates.

```json
{
  "latencyLimits": [{
    "systemId": "support-system",
    "scope": "targets",
    "maximumP95IncreaseMicros": 30000,
    "maximumCaseIncreaseMicros": 60000
  }]
}
```

The limits are nonnegative integers in microseconds. `targets` uses
the recorded target interval. `full_case` uses the total for a scored
case. Each system and scope can have one rule. The worker computes
nearest-rank p95 for both arms over all paired cases and checks the
optional per-case increase independently. A missing duration blocks
the comparison and nulls the p95 values. Older graphs retain their
original replay behavior.

Plan, compare and verify with `open-evals system suite-comparison-*`
or the authenticated `/v1/system-suite-comparisons/{plan,compare,verify}`
routes. The approved suite pins the original artifact fingerprints.
Replay validates the archived timing bounds and recomputes the
percentiles from the pinned measurements. The elapsed measurements
come from the original worker.
[Portable example and verification](results/2026/11-25/system-suite-latency/README.md)

### Compare multiple configurations across quality, cost, and latency

Run each registered configuration against the same graph cases and
retain the original artifacts. Use a distinct binding for each arm,
including driver configuration pins for changes such as temperature.
Use the same checks, judge instrument, thresholds and exact case input
hashes for every arm. Use timed v10 graph plans and capture usage for
each target and judge call.

Create an `open-evals-system-suite-frontier-plan-v1` with:

- `baseline` containing the baseline suite's `plan` and
  `expectedPlanFingerprint`.
- `candidates` mapping one to five arm IDs to the same pair of fields
  for each candidate suite.
- `costPolicy` with the shared rate table and one `combined` limit
  per graph system.
- `latencyLimits` with one `full_case` limit per graph system. The
  plan can also include the existing `tokenLimits` and `calibration`
  rules for paired suites.

```sh
open-evals system suite-frontier-plan draft.json --out approved.json
open-evals system suite-frontier-compare comparison.json --out frontier.json
open-evals system suite-frontier-verify verification.json
```

For comparison send `{plan, expectedPlanFingerprint, sources}`.
`sources.baseline` is the original suite source map.
`sources.candidates` maps each approved ID to its source map. Include
`calibration` when the plan requires it. To verify, substitute
`record` for `plan` and add the retained `expectedRecordFingerprint`.
The bearer-authenticated worker uses the same inputs at
`POST /v1/system-suite-frontiers/{plan,compare,verify}`.

Each candidate must pass the paired release checks against the
baseline. The report includes the reasons for exclusions, including
incomplete usage, prices, or timing. Among qualified arms, higher
case pass count, lower combined estimated cost and lower worst-system
full-case p95 are preferred. An arm is dominated when another arm is
at least as good on all three measures and strictly better on at least
one. The baseline participates when its evidence passes. Exact ties
remain on the frontier. The compare command exits 3 when no candidate
appears there. Replay uses the archived measurements and pinned prices.
[Historical configuration-search requirement](https://app.notion.com/p/35da1ee8bd0680509614ef206de2ff69) ·
[Worker verification](results/2026/11-27/system-suite-configuration-frontier/README.md)

### Execute and resume a registered suite

For a registered graph suite with a declared aggregation policy, use
`open-evals-system-suite-execution-draft-v4`. Supply `aggregation` and
`stop_policy` alongside the existing invocation limit. Repeatability
requirements remain available. Set `stop_on_unreachable_dataset` to
`true` to stop before dispatching another batch when the current graph
dataset cannot pass. The engine gives every unobserved row a passing
result for the calculation and applies the approved task groups,
reducers, thresholds, and score floor. The stop record reports
`dataset_aggregation_impossible`, the best possible dataset score,
the effective threshold, and the gate's reasons. The archived cases
contain the observations that actually ran. The suite report is empty
when execution stops early.

The worker compiles the policy before returning the approval and before
dispatching cases under that approval. Checkpoints retain the exact plan.
The terminal report carries the v3 archive suite and can be reverified
from the original checkpoint sources without loading drivers. Batch
and token limits still apply.
[Installed worker verification](results/2026/11-27/suite-aggregation-stop/README.md)

Start from the suite plan shape above. Set `schema` to
`open-evals-system-suite-execution-draft-v1`, add a root
`maximum_invocations` integer, and use `{case_id, input}` for each case.
The planner reads the registry metadata, hashes each input and reserves
the maximum driver and judge invocations for every case, including
council members, adjudicators and fallbacks.

```sh
open-evals system suite-execution-plan draft.json --registry registry.json --out approved.json
jq '.maxCases = 1' approved.json |
  open-evals system suite-execution-run - --registry registry.json --out checkpoint.json
jq --slurpfile prior checkpoint.json \
  '.resume = {record: $prior[0], expectedFingerprint: $prior[0].fingerprint}' approved.json |
  open-evals system suite-execution-run - --registry registry.json --out execution.json
```

Apply your approval to the generated plan fingerprint before dispatch.
The runner checks every input pin and all registered binding reservations
before the first invocation. It executes cases in plan order. A graph retains
its internal concurrency. `maxCases` limits new cases in one call and
defaults to all remaining cases.

`pending` means the checkpoint contains a verified prefix. `stopped`
ends dispatch and retains the settled case artifacts.
`ready` retains all original results while the aggregation engine is
unavailable. Resume a `ready` checkpoint to retry aggregation. `completed`
contains the final suite report. The CLI exits 3 for a stop, unavailable
aggregation, or a completed failing suite.

Use `suite-execution-verify` with `{record, expectedPlanFingerprint}` to
reproduce the saved state from the original artifacts. Keep checkpoint
files inside the evidence access boundary. Retain the latest checkpoint
before dispatching the next slice. Repeating a run from an earlier
checkpoint can repeat work after that checkpoint.

The worker exposes the same operations at
`POST /v1/system-suites/execution/plan`, `/run`, `/cancel` and `/verify`.
[Local execution verification](results/2026/11-22/system-suite-execution/verification.json)

#### Cancel a retained suite checkpoint

Send the approved `{plan, expectedPlanFingerprint}` to
`suite-execution-cancel` or `POST /v1/system-suites/execution/cancel`.
Include `resume: {record, expectedFingerprint}` for a suite with a
`pending` checkpoint. Omit `resume` to cancel before the first case.

```sh
jq --slurpfile prior checkpoint.json \
  '{plan, expectedPlanFingerprint, resume: {record: $prior[0], expectedFingerprint: $prior[0].fingerprint}}' approved.json |
  open-evals system suite-execution-cancel - --out cancelled.json
```

The cancellation record retains the verified case artifacts and the
fingerprint of the pending prefix it closed. The CLI can create and
verify the record offline. Passing it to `suite-execution-run` as the
latest checkpoint returns the same record without invoking a driver.
The `cancel` and `verify` commands exit 0 on success. The run command
exits 3 when it receives a cancelled checkpoint. A stopped or fully
executed suite is ineligible for cancellation.

Keep the cancelled checkpoint as the latest record. The standalone
worker relies on the checkpoint supplied by its caller. Use workspace
cancellation to enforce the stop across clients sharing a suite.
[Workspace cancellation](workspace-system-runs.md#cancel-a-workspace-suite) ·
[Cancellation verification](results/2026/11-22/system-suite-checkpoint-cancellation/verification.json)

#### Run fixed case batches and stop early

Set the draft schema to `open-evals-system-suite-execution-draft-v2`
and add a stop policy at the root.

```json
{
  "stop_policy": {
    "batch_size": 4,
    "stop_on_unreachable_dataset": true
  }
}
```

The plan fingerprint covers the policy. Each dataset is split into ordered
batches of up to 1–8 cases. The worker runs each batch concurrently and
retains all its artifacts in plan order. A batch never crosses a dataset
boundary. Set `maxCases` high enough to fit the next complete batch. If
the request can fit some batches, it yields before the first one that
would exceed the cap. A request that cannot fit the next batch returns 422
before dispatch. A version 1 plan continues to run one case at a time.

After a completed batch, an unavailable required result stops dispatch.
With `stop_on_unreachable_dataset`, the runner also stops if the current
dataset cannot meet its threshold even if every remaining case passes.
It rounds the upper bound up to three decimal places to respect the
aggregation engine's rounding. This policy makes the dataset threshold a
stop condition even when the aggregate suite tolerates some failed
datasets. The stopping record shows the dataset, counts and upper bound.
It retains the batch's real artifacts and leaves the aggregate report
empty. The runner produces the full report after all planned cases have
scored results and the stop policy permits completion.

Verification reconstructs batch boundaries and the stop decision from the
archived cases. A terminal retry returns the same record. Set the batch
size with the graph's internal concurrency in mind. A batch can run up
to `batch_size × graph concurrency` invocations at once per request.
[Historical batching requirement](https://app.notion.com/p/369a1ee8bd0680b98bfbc02342805c5a) ·
[Batched suite verification](results/2026/11-22/system-suite-batching/verification.json)

#### Cap the tokens reported by a graph suite

Add `max_tokens` to the sealed `stop_policy` as a nonnegative safe
integer. It covers tokens reported by graph nodes and their semantic
judges, including council votes, adjudication and fallback calls. For a
local adapter with no model use, report zero input and output tokens.

Zero stops before dispatch. After each settled batch, the runner stops
on missing usage, an exceeded cap, or an exact cap with cases remaining.
The last planned batch can complete at the exact cap.
The check runs at batch boundaries, so an already dispatched batch can
exceed the cap. Keep any per-request provider limits in the adapter.

The capped checkpoint includes `usage.maximumTokens` and
`usage.reportedTokens`. The total and the input and output counters
under `targets` and `judges` are decimal strings. Each role includes
`missingReceipts`. Replay recomputes the known usage and stop decision
from the original case artifacts. A stopped checkpoint retains the
settled cases and has no aggregate suite.
[Token budget verification](results/2026/11-22/system-suite-token-budget/verification.json)

#### Require repeatability before running a suite

Complete a [repeatability study](#measure-repeatability-on-frozen-graph-evidence)
on a reference case for the same registered binding. Retain the approved
study plan and the completed report fingerprints. Use a version 3 suite
draft with the same `stop_policy` as version 2 and add one requirement for
each study the suite must pass.

```json
{
  "schema": "open-evals-system-suite-execution-draft-v3",
  "repeatability": [{
    "system_id": "support-system",
    "plan_fingerprint": "<repeatability plan fingerprint>",
    "record_fingerprint": "<completed repeatability report fingerprint>"
  }]
}
```

Use a reference case whose ID and exact input hash differ from every suite
case for that system. The suite plan pins each requirement. When running,
resuming, cancelling or verifying, provide a top-level `repeatability` object keyed by
the repeatability plan fingerprint. Each value contains the original system
artifact as `source` and the completed repeatability report as `record`.

The CLI and worker replay each required study and verify its binding,
plan, report and source. A missing study, an unfinished study, or a
result other than `stable` blocks suite dispatch. An altered or mismatched
artifact is rejected. Suite execution records carry the pins and the
suite's own results. Keep the study artifacts alongside the saved suite
record for later verification.
[Repeatability gate verification](results/2026/11-22/system-suite-repeatability-gate/verification.json)

### Require held-out calibration

Register the judge separately and use the same judge binding in both arms.
Project each required semantic check you want to qualify with
`system calibration-case --policy`. Use `"thresholds": [0.5]` in the
source-bound calibration plan to evaluate the graph's recorded verdict.
Keep the calibration and holdout cohorts separate from the release cases.
Retain each reviewed qualification fingerprint.
[Produce a held-out qualification](heldout-calibration.md#use-a-saved-semantic-graph-judgment)

Set the release plan schema to `open-evals-system-release-plan-v2` and add
`"calibration": [{"checkId": "quality", "qualificationFingerprint": "<sha256>"}]`.
Seal this plan with `release-plan`. In the comparison request add a
top-level `calibration` object whose keys are those check IDs and whose
values are the original qualification files as JSON strings. For example,
`jq --rawfile q quality-qualification.json '.calibration = {quality: $q}' pair.json`
prepares the request from a pair with the v2 plan.

The CLI and system worker replay each qualification with the Python engine
in `OPEN_EVALS_PYTHON` (default `python3`). The report pins each result
and records its decision. Every listed check must have a passing
qualification for the release comparison to pass. Missing, failing and
inconclusive qualifications produce a failing report. Wrong fingerprints,
wrong instruments, shared case IDs or source fingerprints, and modified
qualifications reject the comparison. Submit the same top-level
`calibration` object when replaying a v2 report with `release-verify`.
Keep qualification files with the original review evidence.

Graph comparisons, study releases and paired suites also compare the fit
and holdout digests with the original views projected from the release
archives. A new case ID or artifact fingerprint cannot make the same
scoped evidence and rubric independent. The worker uses its Python engine
to hash observed views with the same canonical JSON encoding as blind
review. Install a worker and engine that both support this check.

### Require qualification of individual judge stages

A calibration pin can identify one stage of a required semantic check.
For example, this pin qualifies the Decisions member of a council.

```json
{
  "checkId": "quality",
  "stage": { "kind": "member", "memberId": "decisions-voter" },
  "qualificationFingerprint": "<sha256>"
}
```

Use `member` for a named council voter, `adjudicator` for the council
chair, `primary` for a check without a council, and `fallback` for its
configured backup judge. A plan can require several stages and the entire
policy on the same check. Use the [stage projection](heldout-calibration.md#use-a-saved-semantic-graph-judgment)
and the fixed calibration threshold of 0.5. The qualification pins the
declared stage and the original instrument, including the council,
thresholds and evidence contract. Abstentions count toward coverage.

In direct releases and paired studies, key the original qualification
JSON strings by `qualificationFingerprint` for stage pins and by
`checkId` for whole-policy pins. In paired suites and workspace suite
comparisons, all proofs use their qualification fingerprint. Every
listed stage must qualify. Paired studies verify these proofs before
dispatching targets. Stage evidence remains necessary for offline release
and suite replay. Existing pins without `stage` keep their policy behavior.
[Local verification](results/2026/11-25/system-stage-calibration.md)

### Require candidate repeatability

Use `open-evals-system-release-plan-v3` when a release requires a stable
repeatability study. For each required study, add an entry to
`plan.repeatability` with `caseId`, `planFingerprint`, and
`recordFingerprint`. The case must already appear in `plan.cases`.
Retain the repeatability plan and record fingerprints before sealing the
release plan with `system release-plan`. The v3 and v4 plans can carry
the calibration checks described above. Use v4 to combine
repeatability with resource limits.

Put the archived repeatability records in `sources.repeatability`, keyed
by their repeatability plan fingerprint. The verifier uses the original
candidate artifact of each selected case as the study's source.

`system release-compare` and `POST /v1/system-runs/release/compare`
produce an aggregate report with a decision for each required study.
Missing, incomplete, inconclusive, and unstable studies block the release
with `required_repeatability_not_passed`. A mismatched pin or edited
record rejects the evidence. Pass the same original `sources` to
`system release-verify` or `POST /v1/system-runs/release/verify`.
[Verification](results/2026/11-25/release-repeatability-gate/verification.json)

### Execute two bindings on the same cases

Create a study before collecting any results. It pins the binding of each
arm, the ordered cases and their inputs, and the release thresholds.

```json
{
  "schema": "open-evals-system-study-plan-v1",
  "systemId": "support-system",
  "baselineBindingFingerprint": "<sha256>",
  "candidateBindingFingerprint": "<sha256>",
  "absoluteThreshold": 95,
  "maximumRegression": 2,
  "maximumInvocations": 16,
  "cases": [
    { "caseId": "support-golden-01", "input": { "question": "When do you open?" } },
    { "caseId": "support-golden-02", "input": { "question": "Where do I send a return?" } }
  ]
}
```

For a resource-aware study, use `open-evals-system-study-plan-v2`
and include at least one of `tokenLimits`, `costPolicy`, and
`latencyLimits`. The study fingerprint binds the same resource rules
used by [system release plans](#apply-resource-limits-to-a-system-release).
Before dispatch the worker checks that both bindings can record the
requested latency. Both need timed version 10 graph plans. The
`targets` scope also requires live target nodes in both bindings.

Use `open-evals-system-study-plan-v3` to require held-out judge
qualification before executing the arms. Add `calibration` pins with
`checkId` and `qualificationFingerprint` for the required semantic
checks. A v3 plan can also include resource limits. Pass `calibration`
alongside `plan` and `expectedStudyFingerprint` in the run request.
Key the map by check ID and supply the original serialized qualification
as each value. The worker replays each qualification against the exact
judge instrument and rejects overlapping case IDs. Missing, failed,
or inconclusive qualifications stop the run before target dispatch.

Use `open-evals-system-study-plan-v4` to require candidate repeatability.
Each `repeatability` entry names a requirement, one study case, and a
[repeatability policy](#measure-repeatability-on-frozen-graph-evidence).
The worker binds the policy to the original candidate artifact after
running the pair. For example, a categorical node check can require all
five trials to match the original output.

```json
{
  "repeatability": [{
    "id": "approval-agreement",
    "caseId": "support-golden-01",
    "policy": {
      "schema": "open-evals-system-repeatability-plan-v2",
      "selection": { "kind": "node_output", "nodeId": "decision", "path": [] },
      "trials": 5,
      "labels": ["approve", "reject"],
      "minimumAgreementPercent": 100
    }
  }]
}
```

A v4 study can also carry judge calibration and resource limits.
The preflight counts all declared trials in `maximumInvocations`.
Resource limits measure the original paired runs. The collected study
keeps trial receipts, including invocation and receipt failures. An
unavailable selected outcome is retained as `null` for that requirement.

Seal the study and retain its `studyFingerprint` independently. Submit
the original plan and that pin as `plan` and `expectedStudyFingerprint`.
Include the same calibration evidence you intend to use for execution.

```sh
open-evals system study-plan study.json --out study-pin.json
study_pin=$(jq -er '.studyFingerprint' study-pin.json)
jq --arg pin "$study_pin" '{plan: ., expectedStudyFingerprint: $pin}' study.json > approved.json
open-evals system study-preflight approved.json --registry registry.json --out preflight.json
open-evals system study-run approved.json --registry registry.json --out collected.json
```

Use `study-preflight` or authenticated `POST /v1/system-runs/study/preflight`
to check the sealed request on the destination before dispatching. Both use
the same admission checks as `study-run`. They verify the binding pins, the
shared judging instrument, the requested capabilities, the invocation budget
including repeated judgments, and any required held-out qualification. The
CLI reads the pinned driver files without importing their modules. The worker
also checks on-disk file pins for bundled drivers and separate judges.

The receipt records the study and binding fingerprints, case count, computed
`invocationLimit`, approved `maximumInvocations`, and calibration decisions
without including the case inputs. An attested worker includes its runtime
identity. A pin, instrument, or budget mismatch returns HTTP 422. An absent
binding, changed files, or a required qualification that has not passed
returns HTTP 409. CLI validation failures exit 2 before writing a receipt.
Execution rechecks admission. Provider availability and behavior are measured
during execution.

To require the same attested worker for preflight and execution, wrap either
HTTP request in `open-evals-system-pinned-request-v1`. Set
`expectedSourceManifestSha256` to the approved worker source manifest digest
and `payload` to the original study request. A worker with a different or
unavailable runtime identity returns HTTP 409. For local commands, pass
`--worker-source-sha256` with that digest to both `study-preflight` and
`study-run`.

The worker checks both bindings before making calls. The 1–32 cases run
in pairs, alternating which arm goes first. `maximumInvocations` allows
2–512 calls across both arms and covers graph nodes, individual judges,
council members and adjudicators. It counts Open Evals adapter invocations.
Configure provider and agent budgets inside each adapter. The request uses
one worker slot and one deadline. The returned archive is limited to 12 MiB.
HTTP 504 indicates that the deadline expired before the full archive was ready.

The result retains both original artifacts per case and a release `plan`
that pins those artifacts. A v2 study carries its approved resource
limits into the generated v4 release plan. `readyForComparison` indicates
that every case has complete required-check evidence. A failed check remains eligible for
comparison. If a graph or required judgment was unavailable, the archive
preserves the receipts, the flag is false and `study-run` exits 3. Keep a
study run's archive in the same private boundary as its input data. The
synchronous run is caller-retained. A submission without a checkpoint
starts a new study.

```sh
jq --arg pin "$study_pin" '{record: ., expectedStudyFingerprint: $pin}' collected.json \
  | open-evals system study-verify -
jq '{plan, sources}' collected.json \
  | open-evals system release-compare - --out comparison.json
```

Verification replays every artifact without importing drivers. Retain the
issued comparison plan fingerprint separately when approving the evidence
for release. [Local verification](results/2026/11-21/paired-system-study/verification.json)

### Resume a paired study from a checkpoint

Add `maxSteps` to the approved study request to bound new work in one call.
One step runs both bindings on one case. After all cases settle, one step
handles one declared repeatability requirement. The runner keeps the original
case order, the alternating arm order, and the study-wide invocation budget.
The CLI exits 0 for an unfinished checkpoint. The last slice returns the
ordinary study archive for `study-verify` and `study-release`.

```sh
jq '.maxSteps = 1' approved.json |
  open-evals system study-run - --registry registry.json --out checkpoint.json
checkpoint_pin=$(jq -er '.fingerprint' checkpoint.json)
```

Retain both the original study pin and the returned checkpoint fingerprint.
Verify a stored checkpoint with `{plan, expectedStudyFingerprint, record,
expectedFingerprint}` using `study-checkpoint-verify` or authenticated
`POST /v1/system-runs/study/checkpoint/verify`. Replay checks the exact case
prefix, both arm receipts, and any completed repeatability requirements.

```sh
jq --arg pin "$checkpoint_pin" --slurpfile checkpoint checkpoint.json \
  '.resume = {record: $checkpoint[0], expectedFingerprint: $pin}' approved.json |
  open-evals system study-run - --registry registry.json --out collected.json
```

Use the same request with `POST /v1/system-runs/study/run`. Preflight accepts
the resume request and reports completed and planned steps for the slice.
Calibration evidence is checked again on resume. A checkpoint from an attested
worker requires the same source manifest and Node version to continue. Use
`--worker-source-sha256` for both CLI slices or pin the source in both HTTP
requests. When running without attestation, the receipts still bind both graph
versions. A checkpoint can contain case inputs and outputs, so keep it within
the study's evidence access boundary.

Keep the latest checkpoint before requesting another slice and serialize
resumes for one study. Enable the study journal to recover an HTTP result
when the caller disconnects.

### Recover a paired study after a lost HTTP response

Start `system serve` with `--study-journal` and an existing worker-owned
directory with mode 0700 on persistent local storage. The worker verifies it
can publish a private file and sync the directory before listening. Direct
HTTP clients can send a unique 64-character lowercase hex `Idempotency-Key` on
`POST /v1/system-runs/study/run`. Use a different key for each slice and retain
the exact request bytes, including the worker source pin when applicable.

```sh
mkdir -m 0700 "$study_journal"
open-evals system serve --registry registry.json --study-journal "$study_journal"
```

```sh
curl --fail-with-body --header "Authorization: Bearer $OPEN_EVALS_SYSTEM_TOKEN" \
  --header "Idempotency-Key: $step_key" --header 'Content-Type: application/json' \
  --data-binary @step.json "$worker/v1/system-runs/study/run"

curl --fail-with-body --header "Authorization: Bearer $OPEN_EVALS_SYSTEM_TOKEN" \
  --header "Idempotency-Key: $step_key" --header 'Content-Type: application/json' \
  --data-binary @step.json "$worker/v1/system-runs/study/recover"
```

The worker persists the claim before calling adapters. The accepted run keeps
its configured deadline if the caller disconnects. When the run finishes, the
worker persists the response and its checksum before sending it. Recovery and
an exact retry return the original bytes, including after a worker restart
using the same directory. Replay the returned checkpoint before resuming.

| Result | Meaning |
| --- | --- |
| `200` | The original checkpoint or terminal archive was recovered. |
| `404 system_study_reservation_not_found` | The journal has no reservation for that key. Recovery makes no adapter calls. |
| `409 system_study_outcome_unavailable` | A reservation exists and has no completed result. The run can still be active, or the worker may have stopped before saving the outcome. The key stays reserved. |
| `409 system_study_idempotency_conflict` | The key is already bound to different request bytes. |

The journal contains original case evidence. Give each deployment its own
private directory and retain claims for as long as clients may retry their
keys. Requests without a key use the synchronous caller-retained flow.
For workspace use, [enable journaled study steps](workspace-system-runs.md#run-a-paired-study-with-workspace-checkpoints).

### Record the release verdict of a paired study

Use `system study-release` for a terminal study archive. Submit `record`,
the independently retained `expectedStudyFingerprint`, and
`expectedRecordFingerprint` from the collected archive. The command
replays both arms. With complete required-check evidence, it applies the
study's sealed release thresholds and includes the comparison fingerprint.
If required evidence is unavailable, the report records counts for each
arm and sets `comparisonFingerprint` to `null`. The CLI writes a failing
report before returning status 3.

A v2 study emits `open-evals-system-study-release-v2` with the release
decision's `reasons`. An unscorable study reports
`required_check_evidence_unavailable`. Use the collected archive with
`release-compare` to inspect the observed resource measurements.
[Resource study example](results/2026/11-25/system-study-resources/README.md)

A v3 study emits `open-evals-system-study-release-v3` with both the
decision reasons and per-check calibration decisions. Keep the original
qualification map and submit it as top-level `calibration` with
`study-release` and `study-release-verify`. Closing the release also
checks both arms' original artifact fingerprints for overlap with the
fit and holdout rows. Missing calibration blocks the
release, and edited or unrelated evidence is rejected.
[Calibrated study example](results/2026/11-25/calibrated-system-study/README.md)

A v4 study emits `open-evals-system-study-release-v4`. The release
requires stable, replayable measurements for every repeatability
requirement. The report adds `required_repeatability_not_passed`
for unstable, inconclusive, or unavailable results. Use
`study-release` for the complete verdict and `release-compare` to
inspect the underlying quality, calibration, and resource comparison.
[Candidate repeatability example](results/2026/11-25/system-study-repeatability/README.md)

```sh
open-evals system study-release study-release-request.json --out study-release.json
open-evals system study-release-verify study-release-verification.json
```

For verification, send the summary under `record`, the original archive
under `sources.study` and the approved study fingerprint as
`expectedPlanFingerprint`. The worker exposes the same operations at
`POST /v1/system-runs/study/release` and
`POST /v1/system-runs/study/release/verify`. The verification receipt
carries the replayed decision for both pass and fail.
[Release evidence workflow](release-comparison.md#require-a-paired-system-study-in-the-same-release) ·
[Local verification](results/2026/11-25/paired-system-study-release/verification.json)

## Apply a new judge policy to a saved graph

Retain the original system artifact and its fingerprint. Register a judge-only
graph with no nodes or outputs. Give it one required semantic check with the
original check ID, rubric, threshold, and ordered evidence IDs. For each
evidence ID, use a `case_input` source with `path: ["evidence", "<id>"]`.
The judge-only graph can use a different model, council, quorum or fallback.
Use the existing system registry to pin both bindings.

Create `draft.json` with `source` set to the original artifact and `plan`
using schema `open-evals-system-rejudge-plan-v1`. Supply the retained
`sourceFingerprint`, the original `checkId`, and a `candidate` containing
`systemId` and `bindingFingerprint` for the new judge-only graph.

```sh
open-evals system rejudge-plan draft.json --registry registry.json --out approval.json
open-evals system rejudge-run approved-request.json --registry registry.json --out rejudged.json
open-evals system rejudge-verify replay-request.json
```

Add the returned `planFingerprint` to the draft as
`expectedPlanFingerprint` to create `approved-request.json`. The plan also
returns the scoped evidence fingerprint and maximum number of judge calls.
The run reconstructs the scoped evidence from the original artifact and
passes only those values into the judge-only graph. Each run request
collects a fresh judgment. Keep the record on exit status 3, which indicates
the new check failed or was unavailable.

The result contains the original and new check verdicts and scores, plus
the full judge-only artifact in `candidate`. It rejects repeated provider
receipt IDs across the original and new artifacts. Keep the result inside
the evidence's data boundary. For replay, submit `{source, record,
expectedPlanFingerprint, expectedFingerprint}`. The verifier rebuilds the
evidence and the comparison using the retained pins. The CLI verifier needs
only the archived evidence. The authenticated worker accepts the same inputs
at `POST /v1/system-runs/rejudge/plan`, `/run`, and `/verify` under that prefix.
Its registry must still contain both pinned bindings.
[Controlled CLI and worker rehearsal](results/2026/12-02/system-rejudge-archives/README.md)

### Compare judge policies across saved cases

Seal a cohort before collecting the new grades. Supply `{plan, sources}`,
where `sources` contains 2–32 original system artifacts from one registered
binding. Every case needs a distinct ID and distinct evidence for the
selected check. The total request limit is 24 MiB.

Use schema `open-evals-system-rejudge-cohort-plan-v2` for new plans. Provide
the original `checkId`, the judge-only `candidate` binding
(`{systemId, bindingFingerprint}`), and the independently retained
`sourceFingerprints` in the same order as `sources`. Set `check` to
`labels` for minimum pass/fail agreement or `stability` for maximum
relative shift in mean score. Supply the corresponding percentage in
`threshold`. Version 2 compares measurements to the threshold before
rounding. The worker and CLI still replay archived v1 plans and reports
with their original threshold calculation.
[Paired calibration checks](paired-calibration.md)

```sh
open-evals system rejudge-cohort-plan draft.json --registry registry.json --out approval.json
open-evals system rejudge-cohort-collect collection.json --out comparison.json
open-evals system rejudge-cohort-verify verification.json
```

Keep the cohort `planFingerprint` and the plan for each entry in `slots`.
Between planning and collection, submit each slot to `rejudge-run` with
its original `source`, slot `plan`, and slot `planFingerprint` as
`expectedPlanFingerprint`. Retain each returned record and its fingerprint,
including records returned with exit status 3.

For collection, add the cohort `expectedPlanFingerprint` and ordered
`results` to the draft. Every result is `{record, expectedFingerprint}`
from one slot. Collection replays both sides, rejects provider receipts
shared across cases, and returns `inconclusive` if any grade is missing.
Keep the comparison on exit status 3, which covers both `fail` and
`inconclusive`. For verification, submit `{record, sources, results,
expectedPlanFingerprint, expectedFingerprint}` with the cohort report
and its retained fingerprint. Verification exits 0 when the replay matches.

The CLI and worker use the Python engine for paired calibration. CLI
collection and verification use the saved artifacts and require no registry.
The authenticated worker requires the original and candidate bindings and
accepts the same bodies under `POST /v1/system-runs/rejudge/cohort/plan`,
`/collect`, and `/verify` under that prefix. Planning, collection, and
verification make zero target or judge calls.
[Controlled cohort rehearsal](results/2026/12-02/system-rejudge-cohort/README.md)

## Measure repeatability on frozen graph evidence

Start from a verified [system artifact](#register-a-plan-and-driver) and its
independently retained fingerprint. The repeatability study executes one
registered node or judge 5–20 times with its original scoped input. For
a node, use the path to the numeric output. For a judge, the worker
reconstructs the original rubric and evidence. It keeps the original votes
for a council adjudicator. To select a council member, include its
`memberId`. To repeat a fallback, specify `"fallback": true` using an
artifact that records that invocation.

Example plan for a node that emits a numeric score.

```json
{
  "schema": "open-evals-system-repeatability-plan-v1",
  "sourceFingerprint": "<retained system artifact fingerprint>",
  "selection": { "kind": "node_output", "nodeId": "score", "path": ["score"] },
  "trials": 5,
  "valueRange": { "minimum": 0, "maximum": 100 },
  "maximumDeviationPercent": 5
}
```

Use `{"kind":"judge_score","checkId":"quality"}` for a semantic judge.
Judge measurements use 0–100. A Decisions judgment contributes its
pass probability multiplied by 100 when its verdict and evidence meet the
registered confidence requirements. An abstention contributes an
unmeasured trial. Use an empty `path` for a numeric node output at the root.

Send `plan` and the original `source` to `repeatability-plan`. Keep the
returned `planFingerprint`, which also pins the reconstructed request.
Add it to the same input as `expectedPlanFingerprint` before running.

```sh
open-evals system repeatability-plan input.json --out repeatability-pin.json
open-evals system repeatability-run approved.json --registry registry.json --out repeatability.json
open-evals system repeatability-verify verification.json
```

Set `maxTrials` to save a partial record when calls need several requests.
Resume with `resume: {record, expectedFingerprint}` using the latest
checkpoint and its retained fingerprint. Verification takes
`{record, source, expectedPlanFingerprint}` and needs no registry.
The worker serves the same operations at
`POST /v1/system-runs/repeatability/plan`, `/run`, and `/verify`.

The report maps the declared range to 0–100 and measures the greatest
absolute deviation from the mean on that scale. It also reports population
variance in squared percentage points. A study is `stable` when every
trial produced a valid measurement and the maximum deviation is within
the prescribed tolerance. Missing values, out-of-range values, invalid
or reused receipts and abstentions make the study `inconclusive`. The
run command writes the record and exits 3 for `unstable` or
`inconclusive`. Repeatability measures variation under the frozen input.
Use [held-out calibration](heldout-calibration.md) to measure agreement
with reviewed labels.
[Historical calibration requirement](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891) ·
[Repeatability verification](results/2026/11-22/system-repeatability/verification.json)

### Measure scores near a decision threshold

Use a version 4 numeric plan to gate median deviation, P95–P05 spread and
changes in the pass/fail decision. A judge study uses the selected
check's sealed score threshold. The `memberId` and `fallback` selectors
also apply.

```json
{
  "schema": "open-evals-system-repeatability-plan-v4",
  "sourceFingerprint": "<retained system artifact fingerprint>",
  "selection": { "kind": "judge_score", "checkId": "quality" },
  "trials": 10,
  "valueRange": { "minimum": 0, "maximum": 100 },
  "limits": {
    "maximumMedianDeviationPercent": 5,
    "maximumCentralSpreadPercent": 10,
    "maximumCrossingRate": 0.1,
    "maximumSourceDeviationPercent": 5
  }
}
```

For a `node_output` selection, add a native-unit `threshold` such as
`{"value":0.3,"direction":"at_most"}`. Use `at_least` for a minimum score.
Equality passes in both directions. The original selected score must be
measurable. Decisions contributes the graph's scored verdict value, which is
0 or 100. An abstention remains unmeasured.

The report computes percentile and median deviations in percentage points
of the declared range. It uses linear interpolation at zero-based rank
`(n - 1) × p` for each percentile. The crossing rate is the fraction of
repetitions whose pass/fail outcome differs from the frozen original.
The optional `maximumSourceDeviationPercent` limits the greatest distance
from the frozen score in percentage points of the declared range. The
report adds `sourcePercent` and `maximumSourceDeviationPercent` when this
limit is supplied. For example, five scores of 83 stay above an 80-point
threshold but fail a 5-point deviation limit when the frozen score is 95.
A study passes when every trial is measured and all declared limits are
met. Inconclusive studies retain their trials and measured count.
Use the same CLI and worker plan, run, resume and verify operations.
[Sample quantile definition](https://stat.ethz.ch/R-manual/R-patched/RHOME/library/stats/html/quantile.html)

A score can vary by fractions of a point and still change the decision.
The synthetic study recorded a 0.36-point spread and one crossing in five
trials, which exceeded its threshold of 0.1.
[Evals v4.0 calibration requirement](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891) ·
[Replayable example](results/2026/11-25/threshold-repeatability/threshold-verification.json) ·
[Verification](results/2026/11-25/threshold-repeatability/verification.json)

### Measure structured numeric outputs

Use a version 3 plan to repeat a single node and measure a vector of 2–16
numeric fields on its frozen input. Select the object with
`selection.path` and specify each field path relative to that object.
Each field has its own range and maximum absolute deviation in native
units. Paths and field IDs must be distinct.

```json
{
  "schema": "open-evals-system-repeatability-plan-v3",
  "sourceFingerprint": "<retained system artifact fingerprint>",
  "selection": { "kind": "node_output", "nodeId": "score", "path": [] },
  "trials": 10,
  "fields": [
    { "id": "quality", "path": ["quality"], "valueRange": { "minimum": 0, "maximum": 100 }, "maximumAbsoluteDeviation": 5 },
    { "id": "risk", "path": ["risk", "probability"], "valueRange": { "minimum": 0, "maximum": 1 }, "maximumAbsoluteDeviation": 0.05 }
  ],
  "maximumVectorDistancePercent": 4
}
```

The plan requires a complete, in-range reference vector in the original
artifact. Each repeated output must stay within every field's tolerance
around that reference. For the joint distance, divide each field's
displacement by its range width, take the root mean square and express
the result as a percentage. The joint gate uses the largest distance,
rounded to nine decimal places. Squaring each displacement preserves
the impact of changes in opposite directions.

The report includes each reference value, maximum field deviation,
field tolerance result and the distance for each measured vector. A
missing, nonnumeric or out-of-range field makes that trial unmeasured
and the completed study inconclusive. Use the same plan, run, resume
and verify commands as for individual scores.
[Evals v4.0 structured numeric calibration](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891) ·
[Replayable example](results/2026/11-25/vector-repeatability/vector-verification.json) ·
[Verification](results/2026/11-25/vector-repeatability/verification.json)

### Measure categorical agreement

Use the same plan, run, resume and verify commands with a version 2 plan for
a classifier or other categorical output on frozen input.

```json
{
  "schema": "open-evals-system-repeatability-plan-v2",
  "sourceFingerprint": "<retained system artifact fingerprint>",
  "selection": { "kind": "node_output", "nodeId": "route", "path": ["category"] },
  "trials": 10,
  "labels": ["accept", "review", "reject"],
  "minimumAgreementPercent": 90
}
```

Declare 2–32 distinct nonempty string or boolean labels. The label in the
original artifact must be present in that set. Use an empty path for a root
label. A report is stable when every trial yields a declared label and the
percentage of trials that match the original label meets the minimum.
Missing labels, undeclared values and invalid receipts make it inconclusive.

The report also counts each category and measures exact agreement across
all pairs of trials. For example, ten repeats that all switch from
`accept` to `review` have 100% pairwise agreement, 0% agreement with
the original, and an unstable decision.

Use `{"kind":"judge_verdict","checkId":"quality"}` with
`"labels":[false,true]` for a semantic judge. The sealed graph's score
threshold determines the verdict. Council members and fallback stages use the
same selectors as score repeatability. Decisions abstentions remain
unmeasured. The source must have a scored verdict from the selected stage.
[Categorical verification](results/2026/11-25/categorical-repeatability/verification.json)

### Measure chance-adjusted agreement across cases

Seal the list of 2–32 frozen cases before executing their categorical
repeatability studies. Each case must use the same system binding,
selection, ordered label list and repetition count. Use different case IDs
and inputs. The cohort plan pins each original system artifact and the
corresponding version 2 repeatability plan.

```json
{
  "plan": {
    "schema": "open-evals-system-repeatability-cohort-plan-v1",
    "cases": [
      { "sourceFingerprint": "<first system artifact hash>", "planFingerprint": "<first repeatability plan hash>" },
      { "sourceFingerprint": "<second system artifact hash>", "planFingerprint": "<second repeatability plan hash>" }
    ],
    "minimumAgreementPercent": 90,
    "minimumKappa": 0.8
  }
}
```

Retain the cohort's `planFingerprint` from the planning command. Finish
the individual repeatability studies. Send `plan`, `expectedPlanFingerprint`
and a `sources` array in the sealed order to collect the cohort. Each source
contains the original system artifact as `source`, its completed
repeatability `record` and the independently retained
`expectedRecordFingerprint`. Replay revalidates every case and receipt.
The collector rejects reused provider receipt IDs across cases.

```sh
open-evals system repeatability-cohort-plan draft.json --out cohort-pin.json
open-evals system repeatability-cohort-collect cohort-input.json --out cohort-report.json
open-evals system repeatability-cohort-verify cohort-verification.json
```

For verification, send `record`, `sources`, `expectedPlanFingerprint` and
the retained cohort `expectedRecordFingerprint`. The authenticated worker
exposes the same operations at `POST /v1/system-runs/repeatability/cohort-plan`,
`/cohort-collect` and `/cohort-verify`. Collection and verification only
use supplied evidence.

For each repetition, the report compares its labels across the cohort
against the original labels. Cohen's κ adjusts the observed agreement
using the expected agreement from the two label distributions. The gate
requires both the minimum exact agreement across all planned case and
repetition pairs and the minimum κ across repetitions.
[Cohen's original method](https://journals.sagepub.com/doi/10.1177/001316446002000104)

Abstentions and other unmeasured labels stay in the exact agreement
denominator. Any unmeasured label or a cohort with only one original
category makes the result inconclusive. The collection command saves the
report and exits 3 for an unstable or inconclusive cohort. Use separate
held-out human labels to measure judgment accuracy.
[Historical calibration requirement](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891) ·
[Synthetic cohort and source records](results/2026/11-25/categorical-repeatability-cohort/cohort-verification.json) ·
[Cohort verification](results/2026/11-25/categorical-repeatability-cohort/verification.json)

## Execute graph nodes with the OpenAI Agents SDK

Use the built-in node driver from a linked workspace with
`@open-evals/adapters` and pinned OpenAI SDKs. Include the same dependencies
in the driver's TypeScript build when deploying it separately.

```js
import * as sdk from '@openai/agents';
import OpenAI from 'openai';
import { openAIAgentsSystemNode } from '@open-evals/adapters/openai-system-node';

export const runSystemNode = openAIAgentsSystemNode({
  adapter: 'openai-sdk-target',
  sdk,
  OpenAI,
  apiKey: process.env.OPENAI_API_KEY,
});
```

Declare the same adapter ID, `provider: "openai"`, and the exact model ID
in each node. The driver sends the case input and predecessor outputs
allowed by that node's `receiveInput` and `reads` fields. An `llm` node
uses one model turn. An `agent` node can use up to four turns by default.
Pin a different limit with `maxAgentTurns` when registering the driver.

Use `toolsByNode` to register local agent tools. Its keys are node IDs
and its values are arrays of objects with `name`, `description`,
object JSON Schema `parameters` and `execute(input, { signal })`. Return
JSON data from the handler. When the node has `toolEvidence`, the run
records tool call IDs and projects only the declared argument paths.
Use read-only tools for evaluation fixtures. [Agents SDK function tools](https://openai.github.io/openai-agents-js/guides/tools/#function-tools)

The driver checks model identity, response IDs and usage for every turn.
For non-string outputs it parses JSON and the graph applies the output
contract. The existing CLI and worker can replay the resulting receipts.
[Integration check](../tests/integration/agents-system-node.test.mjs)
· [Local verification](results/2026/11-21/agents-sdk-system-target/verification.json)

## Grade graph evidence with the OpenAI Agents SDK

The Open Evals adapter can grade a semantic check, cast a council vote or
adjudicate the council. Export the following function from a
[registered judge module](#register-a-judge-separately) or from a combined
driver that also exports `runSystemNode`. Pin the judge and its OpenAI
SDK dependencies together in the deployed release.

The example places the driver at the root of a source checkout.

```js
import * as sdk from '@openai/agents';
import OpenAI from 'openai';
import { openAIAgentsSystemJudge } from './packages/adapters/src/openai-agents.ts';

export const judgeSystemEvidence = openAIAgentsSystemJudge({
  adapter: 'agents-sdk', sdk, OpenAI, apiKey: process.env.OPENAI_API_KEY,
});
```

Set `adapter` to `agents-sdk` and `provider` to `openai` in the plan's judge
or council member. Set `model` to the exact model ID you intend to verify
against the Responses API receipt.
Use the declared adapter when routing several judge transports in one driver.

The agent reads the selected evidence through one `read_evidence` tool call.
Adjudicators also get the council votes. The required output has a numeric
score, a short rationale and exact citations. Open Evals checks the citations
against the original evidence and verifies the result on replay. Each judge
invocation allows two model turns with at most 2,048 output tokens per turn.
SDK tracing is disabled and Responses requests set `store: false`. The run
record retains the final provider response ID and total usage across both
turns. [OpenAI Agents SDK guide](https://openai.github.io/openai-agents-js/guides/agents/)

Use the saved result to [calibrate a judge against human reviews](heldout-calibration.md#use-a-saved-semantic-graph-judgment).

The [integration check](../tests/integration/agents-system-judge.test.mjs)
uses the actual SDK with synthetic Responses API replies. Set
`OPEN_EVALS_TEST_SDK_ROOT` to a project that already has the pinned SDKs and
run `node --test tests/integration/agents-system-judge.test.mjs`.

## Grade graph evidence with an ordered Decisions rubric

Use `open-evals-system-plan-v11` or `open-evals-system-plan-v12`. On a Decisions `judge` or `council`
member, set `decisionRubric` to two through ten ordered levels with
unique labels, consecutive `value` indices starting at zero, and strictly
increasing `score` anchors on the 0–100 scale.

```json
{
  "adapter": "decisions-rubric",
  "provider": "openai-decisions",
  "model": "gpt-6-luna",
  "minimumConfidence": 0.9,
  "decisionRubric": [
    { "label": "No authority check", "value": 0, "score": 0 },
    { "label": "Partial authority check", "value": 1, "score": 60 },
    { "label": "Complete authority check", "value": 2, "score": 100 }
  ]
}
```

Register `openAIDecisionsSystemJudge` for the declared adapter. It asks
for a rubric score and a supporting evidence item in one request. The
archived score is the anchor for the most probable level. Its probability,
the rubric answer confidence and the supporting evidence confidence must all
meet `minimumConfidence`. The provider's mean level index and distribution
remain in `receipt.decision.rubric` for offline replay. The check compares
the anchor to `minimumScore`.
[Decisions score API](https://developers.openai.com/api/docs/guides/decisions#score-against-a-rubric)

Low support or a valid refusal remains an abstention with its receipt.
Existing quorum and fallback rules apply. Omit `decisionRubric` to use
predicate judging in the same graph. For a held-out score calibration,
the projection divides an accepted anchor by 100. A judge-stage
qualification uses the check's binary verdict. Score repeatability uses
the original 0–100 anchors.
[Registry rehearsal](results/2026/12-02/system-decisions-rubric/README.md)

### Record Decisions predicate refusals

Use `open-evals-system-plan-v12` for a predicate judge whose upstream
provider may refuse the pass predicate or the supporting-evidence question.
The run keeps the request ID, token usage and the names of the refused
questions under `receipt.decision.refusedQuestions`. It adds no score
for that judgment. A configured fallback can grade the same scoped
evidence. A council with an explicit quorum can proceed once enough
other judges have scored. Calibration redacts the provider request ID
and records the refusal as an unscored observation.

The adapter checks every returned answer. A valid refusal paired with a
malformed answer remains a failed invocation. Timed runs and ordinal
rubrics carry forward from v11 in v12. Earlier plan versions retain their
predicate reply behavior and remain replayable.
[Decisions API response contract](https://developers.openai.com/api/reference/resources/decisions/methods/create)

## Serve a registry

Set `OPEN_EVALS_SYSTEM_TOKEN` to an operator-managed bearer token of at
least 32 printable ASCII characters without spaces. The server defaults to
loopback on port 3218. Deploy behind a TLS ingress when serving over a
network.

```sh
node apps/cli/bin/open-evals.mjs system serve --registry registry.json
```

Pass `--distribution-pin engine-pin.json` to verify the Python engine
used for suite aggregation and judge calibration at startup.
[Verify both worker installations](self-hosted-workers.md#verify-the-engine-wheel-at-startup) ·
[Set the startup attestation deadline](self-hosted-workers.md#set-the-startup-attestation-deadline)

| Route | Purpose |
| --- | --- |
| `GET /v1/capabilities` | List enabled routes and body limits. [Worker checks](self-hosted-workers.md) |
| `GET /v1/system-plans` | List the registered plan and driver pins. |
| `POST /v1/system-runs` | Execute the supplied case against the pinned registry entry and return its artifact. |
| `POST /v1/system-runs/verify` | Reconstruct the submitted artifact and check that its binding is still registered. |
| `POST /v1/system-runs/calibration-case` | Replay a registered graph artifact and [prepare a private calibration case for a semantic check](heldout-calibration.md#use-a-saved-semantic-graph-judgment). |
| `POST /v1/system-runs/study/plan` | Seal the cases, bindings and call budget before execution. |
| `POST /v1/system-runs/study/preflight` | Check the pinned study on this worker without dispatching its targets or judges. |
| `POST /v1/system-runs/study/run` | Execute the study with its retained pin and return the paired artifacts. |
| `POST /v1/system-runs/study/verify` | Replay a collected study with its original plan fingerprint. |
| `POST /v1/system-runs/study/checkpoint/verify` | Verify a pinned unfinished study without dispatching either arm. |
| `POST /v1/prompt-improvement/attribution/{execution-plan,execution-run,execution-verify}` | Seal, execute and replay [paired prompt interventions with one invocation budget](workspace-improvement-runs.md#execute-all-diagnostic-interventions-from-one-plan). |
| `POST /v1/prompt-improvement/attribution/{diagnostic-plan,diagnose,diagnostic-verify,diagnostic-candidates}` | Group required check failures and [prepare scoped prompt variants](workspace-improvement-runs.md#diagnose-failures-before-proposing-prompt-edits). |
| `POST /v1/prompt-improvement/attribution/{proposal-plan,proposal-run,proposal-verify}` | [Generate scoped variants and review them independently](workspace-improvement-runs.md#generate-and-review-variants-with-registered-models). |
| `POST /v1/prompt-improvement/attribution/{round-plan,round-run,round-measure,round-verify}` | [Run and replay a complete prompt optimization round](workspace-improvement-runs.md#run-a-full-round-against-a-verified-diagnosis). |
| `POST /v1/prompt-improvement/attribution/{campaign-plan,campaign-run,campaign-step,campaign-verify}` | [Chain reviewed rounds and resume from saved evidence](workspace-improvement-runs.md#chain-reviewed-rounds-in-one-optimization-campaign). |
| `POST /v1/prompt-improvement/attribution/{campaign-qualify-plan,campaign-qualify-run,campaign-qualify-verify}` | [Qualify the final campaign graph against the original on the protected holdout](workspace-improvement-runs.md#qualify-the-final-campaign-variant-on-the-protected-holdout). |
| `POST /v1/prompt-improvement/attribution/{structural-plan,structural-run,structural-verify}` | [Measure an operator-approved graph edit](workspace-improvement-runs.md#measure-an-approved-structural-work-order). |
| `POST /v1/prompt-improvement/attribution/{structural-qualify-plan,structural-qualify-run,structural-qualify-verify}` | [Qualify the approved structural repair against the original graph on the protected holdout](workspace-improvement-runs.md#qualify-a-structural-repair-on-the-protected-holdout). |
| `POST /v1/system-runs/release/compare` | Compare the original archived cases for two registered bindings. |
| `POST /v1/system-runs/release/verify` | Replay the comparison from those artifacts and the retained plan fingerprint. |

Send POST bodies as `application/json` with a Content-Length. `POST /v1/system-runs`
starts a new synchronous run. The caller retains
the artifact and controls retries. Keep the artifact in the input's data
boundary. The token grants access to the worker's registered plans, so
deploy separate registries and tokens for independent access boundaries.

The worker returns 200 for completed evidence, including a failed check or
a graph with failed nodes. A mismatched binding returns 409, invalid
evidence returns 422, and a request beyond the execution limit returns 503.
Use `--max-runs` to set the concurrent run limit and `--timeout-ms` to set
the run deadline, up to 120 seconds. `open-evals workers check system`
allows 125 seconds for POST probes and five seconds for inventory GETs.
Workspace suite reports, paired comparisons, case inspection and review
verification use that same 125-second web-to-worker deadline. It covers
the worker's maximum run time and five seconds of HTTP transport.
A worker run timeout returns 504. Suite aggregation follows the worker's
run deadline and has a 120-second subprocess cap. Pending driver calls retain the
run's slot until they settle. The graph plan sets the maximum concurrent
node calls or council votes within each run.

The comparison and comparison verification routes use the CLI input
formats and accept up to 24 MiB per request.

[CLI and loopback verification](../tests/integration/system-worker.test.mjs)

For dataset-authorized execution and persisted results, use
[workspace system runs](workspace-system-runs.md).

## Serve prompt improvement campaigns

Create a separate registry with schema `open-evals-improvement-registry-v1`
and a `campaigns` array. Each entry contains a `campaignId`, a complete
[version 6–15 improvement plan](scenario-campaigns.md#optimize-from-your-own-evaluation-rows)
under `plan`, and a `driver` with a local `module` path and its `sha256`.
For a [version 8–14 continuation](prompt-ab-experiments.md#start-the-next-campaign-from-ab-evidence),
also include the retained `continuation` file and hash.
The module uses the same `openaiRuntime({ model, budgetMicrousd, append })`
contract as `scenario improve`. Its `call` method receives the candidate or
optimizer role, instructions, input, output token cap and abort signal.
The adapter records a budget reservation before provider dispatch and usage
with the final response ID. The registry accepts plans up to 512 KiB and
256 logical calls per run. Use a pinned release for the module and its
dependencies. The built-in OpenAI adapter provides this contract through
`openAIAgentsImprovementModule`.
[Configure the Agents SDK runtime](scenario-campaigns.md#configure-the-agents-sdk-runtime-for-prompt-improvement)

Versions 13 and 14 use engines installed on the worker host. Both retain
the same runtime and budget receipts as other policies.
[GEPA](prompt-ab-experiments.md#run-gepa-inside-a-registered-campaign) ·
[Optuna TPE](prompt-ab-experiments.md#search-approved-edit-combinations-with-optuna-tpe)

```sh
node apps/cli/bin/open-evals.mjs system serve --improvement-registry improvement-registry.json
```

Run the same registered request from the local CLI using
`open-evals system improve request.json --improvement-registry improvement-registry.json --out artifact.json`.
The command saves the artifact and returns status 3 when the candidate fails
to improve on the reserved rows.

Pass both registry flags to serve graph runs and prompt improvement from one
worker. Both use the same bearer token, execution timeout and concurrency
limit.

| Route | Purpose |
| --- | --- |
| `GET /v1/prompt-improvement/plans` | List campaign IDs and binding fingerprints, including the pinned plan and driver hashes, the model, budget and maximum logical calls. |
| `POST /v1/prompt-improvement/runs` | Run a registered campaign to completion and return its evidence artifact. |
| `POST /v1/prompt-improvement/runs/verify` | Replay the submitted evidence and confirm that its campaign binding is registered. |

With a system or scenario registry enabled, the worker also exposes
`POST /v1/prompt-improvement/evidence` for
[offline proposal evidence](workspace-improvement-runs.md#use-an-archived-system-run-or-scenario-campaign).

Send a run request containing only the returned `campaignId` and
`bindingFingerprint`. The pinned plan fixes the splits, candidate rules,
reflection setting, selection policy and token caps. Rule edits and the
optional reflective proposal compete on validation. Reflection receives
training diagnostics. Version 7 also fixes the editable component and the
bytes surrounding it. Version 9 can keep a frontier of authored edits
using [beam search](scenario-campaigns.md#explore-combinations-with-beam-search).
An incomplete validation arm aborts before holdout.
A completed run evaluates the baseline and selected prompt on holdout.

Save the response in the same data boundary as the source rows. It includes
the full plan, raw outputs, budget receipts and decisions. The offline command
`open-evals system verify improvement-artifact.json` recomputes the decisions
from that evidence without loading the runtime. Replay checks internal
consistency. Keep the original fingerprint in a trusted record to identify
the specific run you received.

Each accepted POST starts a separate execution within the plan budget. A client
retry can incur another run's cost. Use the CLI's local journal and recovery
for campaigns that need to resume after interruption. The improvement result
is benchmark evidence for a release decision. [Loopback verification](../tests/integration/improvement-worker.test.mjs)

Use [workspace prompt improvement runs](workspace-improvement-runs.md) for
single-use approvals, one dispatch per execution ID and persisted evidence.
The workspace API sends an `executionId` alongside the campaign fields. The
worker includes that request in the version 2 artifact so the workspace
can verify that the response belongs to its claim.

To prepare an A/B plan or replay its results from supplied evidence, enable
`--experiments`. See [prompt A/B experiments](prompt-ab-experiments.md).
Use the [synthetic optimizer probe](self-hosted-workers.md#exercise-a-prompt-optimization-round-on-a-self-hosted-worker)
to exercise the study, A/B analysis and successor on a new worker.

### Compare two optimizer policies on the same cases

Register the two improvement campaigns with the same initial prompt, edit
list, data splits, component or lineage, model, driver, round limits,
token caps, and budget. Use different search policies. For example, compare
strict hill climbing with beam search over the same authored edits.

```json
{
  "schema": "open-evals-improvement-study-plan-v1",
  "control": {"campaignId": "strict-rules", "bindingFingerprint": "<sha256>"},
  "treatment": {"campaignId": "beam-rules", "bindingFingerprint": "<sha256>"},
  "maximumInvocations": 256,
  "maximumBudgetMicrousd": 1000000
}
```

Seal the study and retain its fingerprint. The combined limits must cover
both registered campaigns' maximums. Use `plan` and the retained
`expectedStudyFingerprint` in the execution request.

```sh
open-evals system improvement-study-plan study.json --out study-pin.json
study_pin=$(jq -er '.studyFingerprint' study-pin.json)
jq --arg pin "$study_pin" '{plan: ., expectedStudyFingerprint: $pin}' study.json \
  | open-evals system improvement-study-run - \
      --improvement-registry improvement-registry.json --out study-result.json
jq -n --slurpfile record study-result.json --arg pin "$study_pin" \
  '{record: $record[0], expectedStudyFingerprint: $pin}' \
  | open-evals system improvement-study-verify -
```

The worker checks both bindings before dispatch. Each arm selects its
prompt on validation. Holdout starts after both selections finish. If
either arm fails before selection, the study ends before holdout opens.

Use `POST /v1/prompt-improvement/studies/plan`, `/run` and `/verify`
on the same authenticated worker. The study counts as one worker request
and uses its normal deadline. The archive retains both original runs.
Verification reconstructs the report from the replies and budget evidence
without loading the provider adapter.

The report includes each arm's qualifications, paired pass and fail
outcomes, and recorded costs. If the initial prompt receives different
pass decisions on any holdout row, the comparison is inconclusive. Among
qualified arms it reports the one with more passing rows, or a tie. The
CLI saves ties, inconclusive comparisons, and cases with no qualified arm
before returning status 3. This comparison describes the reserved cohort.
Use the qualified arm's original artifact to prepare a separate
[prompt A/B plan](prompt-ab-experiments.md).

### Compare several optimizer policies

Use the same CLI commands and HTTP routes with a version 2 plan. Give the
control and each alternative a name. Use 2–6 arms in total. Register them
with identical prompts, authored edits, data splits, model, driver,
per-arm budget, round limits and token caps. Each arm must have a distinct
search policy. The worker validates the sum of the registered invocation
ceilings and budgets before starting any arm.

```json
{
  "schema": "open-evals-improvement-study-plan-v2",
  "arms": {
    "control": {"campaignId": "strict-rules", "bindingFingerprint": "<sha256>"},
    "field-guided": {"campaignId": "guided-rules", "bindingFingerprint": "<sha256>"},
    "beam": {"campaignId": "beam-rules", "bindingFingerprint": "<sha256>"}
  },
  "maximumInvocations": 384,
  "maximumBudgetMicrousd": 1500000
}
```

The worker freezes all selections before starting holdout. The report
shows each arm's baseline and candidate verdict for every holdout row,
qualification and recorded cost. It is inconclusive if arms disagree
on the baseline verdict for any row. A unique leader among the qualified
arms yields `report.decision: "winner"` and the arm name in `report.winner`.
Ties retain every leading arm and leave `winner` null. For a unique winner,
use the completed study as the source of the [next prompt A/B plan](prompt-ab-experiments.md#prepare-and-assign).
The CLI returns status 0 for a winner and status 3 for a completed study
without a winner. Both kinds of report can be verified offline.
[Multi-arm study verification](results/2026/11-22/multi-arm-optimizer-study/verification.json)

### Continue from saved selections

Use `select` to run all searches and save their replies, reservations, and
selected prompts before any holdout calls. Retain the checkpoint fingerprint
alongside the study fingerprint. A separate process can then qualify the
frozen selections using the same registered bindings.

```sh
jq --arg pin "$study_pin" '{plan: ., expectedStudyFingerprint: $pin}' study.json \
  | open-evals system improvement-study-select - \
      --improvement-registry improvement-registry.json --out study-checkpoint.json
# Retain this value in the study's execution record.
checkpoint_pin=$(jq -er '.fingerprint' study-checkpoint.json)
jq --arg study "$study_pin" --arg checkpoint "$checkpoint_pin" \
  '{checkpoint: ., expectedStudyFingerprint: $study, expectedCheckpointFingerprint: $checkpoint}' \
  study-checkpoint.json > qualification-request.json
open-evals system improvement-study-qualify qualification-request.json \
  --improvement-registry improvement-registry.json --out study-result.json
jq --slurpfile record study-result.json '. + {record: $record[0]}' qualification-request.json \
  | open-evals system improvement-study-verify -
```

The authenticated API exposes the same steps at
`POST /v1/prompt-improvement/studies/select` and `/qualify`. Qualification
replays every search before dispatch and gives each driver its original
budget minus the liability recorded in the checkpoint. Only the holdout
uses new calls. Passing both artifacts to `verify` also checks that the final
report preserves the frozen prompts, decisions and receipt prefixes.

[Cross-process verification and historical replay](results/2026/11-21/optimizer-study-checkpoint/verification.json)

### Save progress during holdout

Use `improvement-study-step` in place of `improvement-study-qualify` to
run at most one new logical holdout call for one arm. Add `arm`, `progress`
and `expectedProgressFingerprint` to the qualification request. Set both
progress fields to `null` for the first step.

```sh
jq '. + {arm: "control", progress: null, expectedProgressFingerprint: null}' \
  qualification-request.json > control-first-request.json
open-evals system improvement-study-step control-first-request.json \
  --improvement-registry improvement-registry.json --out control-first-step.json
```

A `pending` response carries `progress` with all settled holdout replies
for that arm. Save it and retain its fingerprint separately. Submit both
with the next step. The worker replays the selections and the saved
holdout prefix before making another call. Every new runtime receives
the arm's budget less all previously recorded liability.

A `complete` response carries the final `artifact` for that arm. After
all arms complete, add an `arms` map to the original qualification request.
Use `control` and `treatment` for version 1 or the names from `plan.arms`
for version 2. Give each an `artifact` and its retained `expectedFingerprint`.
Run `improvement-study-collect` with this request to produce the report
offline. The collector checks that every arm starts from its saved selection.

The authenticated API exposes these commands at
`POST /v1/prompt-improvement/studies/step` and `/collect`. Submit one step
at a time per arm, and keep the latest acknowledged progress. If a worker
or client loses the response to an in-flight request, reconcile that
call with the provider before resubmitting. The worker can reuse
acknowledged receipts from any instance with the same registered binding.

[Step-by-step verification](results/2026/11-21/optimizer-study-holdout-steps/verification.json)
