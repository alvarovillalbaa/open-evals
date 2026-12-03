# Workspace prompt improvement runs

## Bind a campaign to saved workspace fixtures

Start with the [workspace cohort export](datasets-and-benchmarks.md#build-an-optimizer-plan-from-saved-fixtures)
and its independently retained fingerprint. To bind a campaign, use a
version 6–15 optimizer template with its prompts, search policy and
limits. The bind operation fills in `datasets`, `dataClassification`
and `workspaceFixtureFingerprint` from the export.

```sh
jq -n --slurpfile plan optimizer-template.json --slurpfile source workspace-cohorts.json \
  --arg campaign "$campaign_id" --arg driver "$driver_sha256" --arg pin "$workspace_pin" '{
    campaignId: $campaign, driverSha256: $driver, plan: $plan[0],
    workspaceCohorts: $source[0], expectedWorkspaceFixtureFingerprint: $pin
  }' > fixture-binding-input.json
open-evals system improvement-fixture-bind fixture-binding-input.json --out binding.json
```

Keep these files private. Use `binding.plan` in the optimizer registry
entry with its normal `campaignId` and `driver`. Add
`"workspaceFixtures": {"file": "workspace-cohorts.json"}` relative to
the registry. The runner checks the retained export against the plan
before loading the campaign driver. Use the campaign ID and
`bindingFingerprint` from `binding.reference` to run it.

Every arm of a search-policy study must use the same export. A
continuation of a workspace-sourced campaign must bind another verified
workspace export and satisfy the existing holdout disjointness checks.
Bind the next template before preparing the continuation, then register
the resulting plan with both evidence files.

To replay against the source, supply `artifact`,
`expectedArtifactFingerprint`, `workspaceCohorts` and
`expectedWorkspaceFixtureFingerprint` to
`open-evals system improvement-fixture-verify proof.json`. The verifier
checks the cohort and archive pins and replays the recorded optimizer
calls offline. The bearer-authenticated worker with an improvement
registry accepts the same bind and verify inputs at
`POST /v1/prompt-improvement/workspace-fixtures/{bind,verify}`.
[PostgreSQL and worker verification](results/2026/11-27/workspace-cohort-campaign-binding/README.md)

## Prepare evidence from a completed evaluation

Run `open-evals engine improvement-evidence <run.json>` or POST the same
native engine run to `/v1/improvement/evidence` on the bearer-authenticated
Python worker. The engine replays the run and returns a fingerprinted
summary with the source run fingerprint, average score, row counts,
evaluator gate decisions and up to ten lowest-scoring failing rows. It
rejects edited runs, incomplete batches and incomplete metric evidence.

For a Promptfoo run, send the same `report`, `export` and independently
retained `expected_plan_fingerprint` that [`promptfoo-verify`](promptfoo-import.md#import-and-replay-a-recorded-run)
accepts. A scored rubric failure can inform a proposal. An unavailable grader
or a failed target prevents the projection. The worker accepts up to 8 MiB
for a Promptfoo replay request.

The output includes row IDs and evaluator names. Use identifiers suitable
for the intended audience. The projection omits case inputs, outputs,
expected answers and traces. Python consumers can call
`render_improvement_prompt(result["evidence"])` to prepare a review request
from the summary using their own proposal provider and instructions.
[Native run verification](results/2026/11-21/improvement-evidence/verification.json) ·
[Promptfoo replay verification](results/2026/11-21/improvement-evidence/promptfoo-replay.json)

## Materialize a reviewed repository edit

Python hosts can use `open_evals_engine.candidate_materialization` to
prepare the exact incumbent and candidate content for a paired evaluation.
The host supplies the target identity, repository content and source
fingerprint from its registry. For a system prompt, supply a component
resolver and, when needed, a callback that composes the current runtime
prompt before the edit. The component must occur exactly once.

Handoff and agent-tool descriptions require an explicit XML validator
and a list of editable fields. The materializer escapes replacements
and keeps protected fields in the original content. A plugin skill
accepts a changed Markdown body. Both incumbent and candidate include the
full rendered text, its SHA-256, and the base pins. Use
`to_candidate_override()` for the serialized evaluation input.
[Clous materialization rehearsal](results/2026/11-25/clous-candidate-materialization/README.md)

Use `candidate_binding.read_pinned_candidate_override` with the
configuration checksum held by the evaluation reservation. After validation,
`bind_candidate_overrides` copies the pins onto the selected rows without
changing their inputs or identities. Before using the content, pass the
override to `verify_candidate_materialization` with the current registry's
materializer. A recomputed checksum alone cannot prove that the reviewed
edit produced the stored text. The host resolves the target, verifies the
base fingerprint, and authorizes evaluation or serving.
[Clous binding rehearsal](results/2026/11-25/clous-candidate-binding/README.md)

## Use an archived system run or scenario campaign

Use the fingerprint retained when the archive was sealed. For a system run,
send `{ "artifact": ..., "fingerprint": ... }`. For a scenario campaign,
also send `model` with the exact target identity to select one cohort.

```sh
jq -n --slurpfile artifact archived-run.json --arg pin "$retained_fingerprint" \
  '{artifact:$artifact[0],fingerprint:$pin}' |
  open-evals system improvement-evidence - --out improvement-evidence.json
```

Send the same JSON to `POST /v1/prompt-improvement/evidence` on the
bearer-authenticated Node worker. The worker checks that the corresponding
system or scenario registry is enabled and that worker-produced archives
match their registered binding. Imported scenario archives can use their
retained source pin. The command and route replay evidence offline.

For a graph the summary preserves the case verdict, each check's status and
any recorded semantic score. For a campaign it keeps the selected model's
average, passing count and up to ten failing cases, with any failed required
graph checks for those cases. A required check without a result, or an
unscored case in the selected model, blocks the summary. The projection
omits transcripts, rationales, citations and target inputs and outputs.
[Archived runtime verification](results/2026/11-21/improvement-evidence/runtime-archives.json)

## Diagnose failures before proposing prompt edits

Use the original graph's saved system artifacts to group required check
failures by check and outcome. For each group, the report identifies the
checked nodes, the upstream nodes those checks depend on through declared
reads, and the affected cases and event indices. These are places to
investigate. Measure the effect of changing any one component in a paired
study.
[FAPO's prompt-first optimization loop](https://arxiv.org/html/2606.19605v2)

Seal a plan with schema `open-evals-prompt-diagnostic-plan-v1`. Use the
`systemId`, `baselineBindingFingerprint`, `diagnosticCases`,
`protectedHoldout` and `reviewChecks` described below. Also supply
`mutableComponents`, with up to 32 `{nodeId,componentId,start,end}` entries.
Use an empty array when prompt edits are outside the diagnostic scope.
Component IDs are unique and ranges within a node are disjoint. The offsets
refer to UTF-16 code units in that node's exact baseline prompt.

```sh
open-evals system improvement-attribution-diagnostic-plan diagnosis-plan.json --registry registry.json --out diagnostic-pin.json
open-evals system improvement-attribution-diagnose archived-baselines.json --out diagnosis.json
open-evals system improvement-attribution-diagnostic-verify diagnostic-proof.json
open-evals system improvement-attribution-diagnostic-candidates proposals.json --out candidates.json
```

For `archived-baselines.json`, supply `plan`, `expectedPlanFingerprint`
and `sources` in diagnostic manifest order. Each source contains the
original system `artifact` and its independently retained
`expectedArtifactFingerprint`. Add `report` and its
`expectedReportFingerprint` to form `diagnostic-proof.json`.

The report uses IDs, artifact fingerprints and event references. Required
checks that cannot be scored and failed node invocations yield `incomplete`.
An explicit review disposition, a failed parallelism check or a failure
observed only in case input yields `review_required` when evidence is
complete. Both decisions block proposal preparation. A result without a
failed check linked to an editable component is `no_prompt_opportunity`.
The CLI exits 3 for any diagnosis other than `ready_for_proposals`.

For `proposals.json`, use `diagnostic` with the verification input above,
`proposals` with one to four `{id,componentId,replacement}` entries,
`minimumRepairedCases` and the shared `maximumInvocations`. Each proposal
replaces a single declared span, and can touch a component only when it
appears on a failing check's evidence path. Candidate preparation retains the
original graph, evaluator and adapter file pins. It returns the candidate
bindings, `executionPlan` and `executionPlanFingerprint` for a
[paired diagnostic run](#execute-all-diagnostic-interventions-from-one-plan).
Review and register the returned candidate plans with the same driver and
judge assets before executing. Keep the candidates file private when it
contains diagnostic inputs or prompt text.

With a graph registry, the bearer-authenticated worker exposes these commands
at `POST /v1/prompt-improvement/attribution/{diagnostic-plan,diagnose,diagnostic-verify,diagnostic-candidates}`.
Preparation and replay use the supplied archives and require zero model calls.
[Synthetic diagnosis and paired execution](results/2026/11-25/prompt-diagnostic-candidates/README.md)

### Generate and review variants with registered models

Use two separate graph bindings for the proposer and reviewer. Each binding
contains one LLM node with `receiveInput: true`, an object output and the node
as the only graph output. Set role instructions and provider adapters in the
registry. The worker makes a new call for review and rejects reuse of the
proposer's provider response ID within that provider.

Send `{plan,diagnostic}`, with `diagnostic` set to the verified diagnosis
input above. The plan uses schema `open-evals-prompt-proposal-plan-v1` and
contains these fields.

| Field | Meaning |
| --- | --- |
| `diagnosticFingerprint` | Independently retained diagnosis report fingerprint. |
| `generator`, `reviewer` | Distinct registered `{systemId,bindingFingerprint}` bindings. |
| `maximumProposals` | Up to four proposed edits, each targeting a different component. |
| `minimumRepairedCases` | Required number of repaired cases in the later paired comparison. |
| `maximumInvocations` | Shared target and judge ceiling for that comparison, sufficient for every permitted proposal. Generation and review use at most two additional dispatches. |
| `parallelStudies` | Optional ceiling of two to four independent paired studies at once, up to `maximumProposals`. Only candidates accepted by the reviewer are measured. |

```sh
open-evals system improvement-attribution-proposal-plan draft.json --registry registry.json --out pin.json
open-evals system improvement-attribution-proposal-run approved.json --registry registry.json --out review.json
open-evals system improvement-attribution-proposal-verify replay.json
```

`approved.json` adds `expectedPlanFingerprint` from planning to the draft.
The proposer receives the editable component spans and failure summaries
with counts and node IDs. Configure it to return only
`{proposals:[{id,componentId,replacement}]}`. An empty array records
`no_proposals`. Open Evals validates the edits before calling the reviewer.

The reviewer receives the exact replacements, original component spans,
failure summaries and candidate binding fingerprints. Configure it to check
whether each change addresses the observed failures and preserves existing
instructions in the component. It must return
`{verdicts:[{id,bindingFingerprint,decision,reason}]}` with one verdict per
candidate. Use `accept` with `acceptable` or `reject` with
`unsupported_change`, `instruction_conflict` or `insufficient_evidence`.
Both calls receive only projected diagnostic context. Raw cases, graph
outputs, uneditable prompt text and protected holdout data stay outside the
requests. The worker discards malformed response bodies before recording
the failed graph invocation.

`ready_for_execution` returns `accepted` with the approved bindings and a
paired study plan for those bindings. Review and register these plans with
the original target driver and judge assets, then run the paired comparison.
An unavailable or invalid role response, an empty proposal set, or a set
with every proposal rejected returns an archive with `accepted: null` and
CLI exit code 3. Replay accepts `record`, `diagnostic`,
`expectedPlanFingerprint` and `expectedRecordFingerprint`. It rebuilds
the reviewer input, validates the original verdicts and recomputes the
approved bindings and study plan.

The self-hosted worker exposes these operations at
`POST /v1/prompt-improvement/attribution/{proposal-plan,proposal-run,proposal-verify}`.
`proposal-run` uses the worker concurrency and timeout settings.
[Verified proposal, review and paired study](results/2026/11-25/prompt-proposal-review/README.md)

### Run a full round against a verified diagnosis

Use a draft with `diagnostic` and
`plan: {schema:"open-evals-prompt-optimization-round-plan-v1",proposal}`,
where `proposal` is the proposal plan above. Retain the round's own
`planFingerprint` and use it as `expectedPlanFingerprint` alongside
the normalized `plan` and original `diagnostic`.

```sh
open-evals system improvement-attribution-round-plan draft.json --registry registry.json --out pin.json
open-evals system improvement-attribution-round-run approved.json --registry registry.json --out round.json
open-evals system improvement-attribution-round-verify replay.json
```

The round runs proposal generation, independent review and paired measurement
under the worker's existing concurrency and timeout limits. Each approved
variant inherits the baseline's target and judge drivers and file pins. The
worker binds approved variants only for that measurement request and uses
the shared registry as read-only input. It returns `review`, `execution`,
the combined `invocationLimit`
and the selected binding when the study reaches `route_ready`. When review
produces no approved variants, it retains the review decision and skips
measurement.

To save the review before starting the target calls, run `proposal-run`
using the `proposalPlanFingerprint` from `round-plan`. Then use
`round-measure` with the same approved round input plus `review` and its
independently retained `expectedReviewFingerprint`. Measurement replays
the saved review and needs only the original target binding in the active
registry. It makes no new proposer or reviewer calls.

```sh
open-evals system improvement-attribution-round-measure staged.json --registry registry.json --out round.json
```

To replay either form, send `record`, the original `diagnostic`,
`expectedPlanFingerprint` and the independently retained
`expectedRecordFingerprint`. Replay verifies the exact reviewed candidates,
the paired study plan and the selected binding. The bearer-authenticated
worker exposes
`POST /v1/prompt-improvement/attribution/{round-plan,round-run,round-measure,round-verify}`.
[Verified optimization round](results/2026/11-25/prompt-optimization-round/README.md)

### Chain reviewed rounds in one optimization campaign

Send `{plan,diagnostic}` to planning. Use
`open-evals-prompt-optimization-campaign-plan-v1` for the plan schema and
include the first `round` plan described above, `maximumRounds` from 1 to
8, and a campaign-wide integer `maximumInvocations` of up to
`514 × maximumRounds`. The campaign ceiling
must cover the first round's configured measurement ceiling and two model
calls for generation and review. Each subsequent round reserves two calls
for those roles and fits its proposed variants inside the remaining budget.

```sh
open-evals system improvement-attribution-campaign-plan draft.json --registry registry.json --out pin.json
open-evals system improvement-attribution-campaign-run approved.json --registry registry.json --out campaign.json
open-evals system improvement-attribution-campaign-verify replay.json
```

Send the normalized `plan`, original verified `diagnostic`, and retained
`expectedPlanFingerprint` to start. After a successful comparison, the
campaign uses the selected variant as its working baseline. The measured
candidate artifacts supply the next diagnosis. The campaign shifts editable
offsets to match changes in prompt length and uses the same diagnostic
cohort, protected holdout pins, and target and judge assets throughout.

`converged` means that all required checks passed on the diagnostic cases.
Version 1 stops when review or measurement cannot produce a unique selection,
scope runs out, a bound is reached or a previous binding recurs.
If the remeasured baseline's required outcomes differ from its pinned
diagnostic evidence, the campaign records `baseline_drift` and retains the
previous working baseline. A diagnostic selection remains subject to
protected holdout qualification and promotion review.

For longer campaigns, use `campaign-step` to execute and save one round at
a time. Its `ready` result includes `nextRoundPlanFingerprint`. Resume
either `campaign-step` or `campaign-run` with the original start input plus
`resume: {record,expectedRecordFingerprint}` using the previous saved
record and its independently retained pin. The worker replays completed
rounds before making new calls. Resuming a terminal record returns the
saved result.

```sh
open-evals system improvement-attribution-campaign-step approved.json --registry registry.json --out checkpoint.json
open-evals system improvement-attribution-campaign-step resumed.json --registry registry.json --out next.json
```

For offline verification, send `record`, `diagnostic`,
`expectedPlanFingerprint` and `expectedRecordFingerprint`. Replay
reconstructs the full sequence of variants, diagnoses and budget decisions.
The CLI returns 0 for `ready`, `converged`, `budget_exhausted` and
`round_limit_reached`, and 3 for a campaign stopped by its evidence. The
bearer-authenticated worker exposes
`POST /v1/prompt-improvement/attribution/{campaign-plan,campaign-run,campaign-step,campaign-verify}`.
[Verified two-round campaign](results/2026/11-25/prompt-optimization-campaign/README.md)

### Try other components after an unsuccessful comparison

Set the campaign plan schema to
`open-evals-prompt-optimization-campaign-plan-v2` and use the same round
template and campaign commands. Preparation ranks implicated components by
distinct failing cases, then by failing case and check observations, then by
component ID. The sealed proposal plan names the selected batch in
`componentIds`. `maximumProposals` caps its size. The proposer sees the
selected spans and their failure summaries. Its output can edit only those
spans.

When a batch yields no proposal, review rejects every candidate, or its
measurements show insufficient improvement, the campaign tries the next
untried batch on the same baseline. A selected improvement replaces that
baseline and starts a new ranking from its measured diagnostic results.
There is at most one attempt per component per baseline. Each measurement
includes the pinned diagnostic cases for both arms. Complete a separate
qualification to measure the protected holdout.

The campaign retains each attempted batch and its evidence. It stops on
ambiguous or unavailable evidence, baseline drift, reused provider receipts,
or a regression on a check that requires structural, safety, or evaluator
review. `frontier_exhausted` means that every implicated component has been
attempted for that baseline. The existing round and invocation limits still
bound the search. Checkpoints replay the ranking before dispatching the next
batch. [Verified campaign and holdout](results/2026/11-25/prompt-component-search/README.md)

### Qualify the final campaign variant on the protected holdout

Use a terminal campaign with a selected variant and supply its verified
campaign evidence as `campaign`. The remaining fields are a `study` with
the original graph as baseline, the campaign's final `incumbent` as
candidate, and the exact reserved case IDs and inputs in manifest order,
plus `minimumHoldoutRepairs`. The minimum counts distinct holdout cases
where a required check repaired during the campaign also changes from fail
to pass. A campaign stopped for baseline drift, a repeated binding or
required review keeps the holdout closed.

```sh
open-evals system improvement-attribution-campaign-qualify-plan draft.json --out pin.json
open-evals system improvement-attribution-campaign-qualify-run approved.json --registry registry.json --out qualification.json
open-evals system improvement-attribution-campaign-qualify-verify replay.json
```

Keep the separate qualification `planFingerprint`. Add it as
`expectedPlanFingerprint` to the draft and use the normalized `study`
returned by planning. The worker reconstructs the final binding from the
campaign history and uses the original target and judge assets. The
original binding is the only registration needed. The worker uses the
paired study runner and evaluates the holdout solely in the original and
final graph bindings. Study versions and policies follow the
[system study contract](system-worker.md#execute-two-bindings-on-the-same-cases).
For a study with judge calibration requirements, include the existing
`calibration` evidence map in the run and replay requests.

The result includes the exact paired archive, the standard system study
release result, and the campaign qualification decision. A pass requires a
passing release comparison, enough repaired cases, passing review-only
checks on both arms and fresh provider receipts. Receipts are checked
against the original diagnostic runs, campaign roles and all campaign
measurements. Recorded repeatability trials also count as holdout calls.
The CLI returns 3 for failed qualification and writes the evidence.

Replay takes `campaign`, the qualification `record`, and independently
retained `expectedPlanFingerprint` and `expectedRecordFingerprint`.
Verification makes no model calls. The authenticated worker exposes
`POST /v1/prompt-improvement/attribution/{campaign-qualify-plan,campaign-qualify-run,campaign-qualify-verify}`.
[Verified cumulative campaign qualification](results/2026/11-25/prompt-campaign-qualification/README.md)

A passing result can seed the
[whole-graph A/B workflow](prompt-ab-experiments.md#start-whole-graph-ab-from-a-qualified-campaign).

### Measure an approved structural work order

A verified diagnosis with `structural_review` findings can seed a structural
comparison. The diagnosis must contain complete required-check evidence.
A pending safety or evaluator review blocks preparation. The work order
uses the pinned diagnostic cases and keeps the protected holdout for a
later qualification.

Send the diagnosis verification input as `diagnostic`, the failing
`structuralCheckIds`, a `minimumRepairedCases` across those checks, an
explicit `maximumInvocations`, and one to eight `edits`. Supported edits
change worker concurrency or the edges between existing graph nodes.

| Edit | Effect |
| --- | --- |
| `{kind:"set_concurrency",value}` | Set a new limit from 1 to 8 for an observed scheduling failure. |
| `{kind:"set_link",from,to,mode:"absent"}` | Remove the edge into a node implicated by the diagnosis. |
| `{kind:"set_link",from,to,mode:"order"}` | Require the upstream node to finish before the destination starts. |
| `{kind:"set_link",from,to,mode:"read"}` | Schedule after the upstream node and pass its output to the destination. |

Preparation validates the resulting dependency graph and checks the
paired invocation budget. Each edit inherits the original prompt text,
node and check definitions and driver and judge pins.

```sh
open-evals system improvement-attribution-structural-plan draft.json --out work-order.json
open-evals system improvement-attribution-structural-run approved.json --registry registry.json --out result.json
open-evals system improvement-attribution-structural-verify replay.json
```

An operator registers the returned `candidate.plan` with the original
driver and judge files and adds the exact approved `planFingerprint` to
`structuralWorkOrderFingerprints` in the system registry. Load that
registry for execution. `approved.json` contains `draft` and the retained
`expectedPlanFingerprint`. The worker checks both registered bindings and
the registry approval before dispatching a case.

A pass requires the declared number of repaired cases, a passing paired
release check, stable baseline outcomes and fresh provider receipts.
Replay accepts the approved input along with the resulting `record` and
its independently retained `expectedRecordFingerprint`. The CLI writes
the result and exits 3 for a failed comparison. The authenticated worker
offers the same operations under
`/v1/prompt-improvement/attribution/{structural-plan,structural-run,structural-verify}`.
[Verified scheduling repair and drift decision](results/2026/11-25/structural-work-order/README.md)

### Qualify a structural repair on the protected holdout

Prepare a qualification draft with the passing work order's complete
`structural-verify` input as `workOrder`, a paired system study plan as `study`,
and `minimumHoldoutRepairs`. The study must compare the original binding to
the exact repaired binding and use the original protected case IDs and
input hashes in order. The study plan seals any repeatability, calibration,
and resource requirements and their invocation budget.

```sh
open-evals system improvement-attribution-structural-qualify-plan qualification-draft.json --out qualification-plan.json
open-evals system improvement-attribution-structural-qualify-run qualification-approved.json --registry registry.json --out qualification.json
open-evals system improvement-attribution-structural-qualify-verify qualification-replay.json
```

Add the returned qualification `planFingerprint` as
`expectedPlanFingerprint` to the draft for execution. If the study pins
calibration, include the required `calibration` evidence. The execution
registry must retain both exact graph bindings and both approvals in
`structuralWorkOrderFingerprints`. The original approval covers the
diagnostic comparison. The new approval covers the holdout comparison.

Qualification requires a passing paired release check and the declared
number of distinct cases repaired on the selected checks. Any unresolved
structural, safety, or evaluator review blocks qualification. A selected
structural failure on the original arm is expected when the candidate
passes that check. Provider receipts used during diagnosis or measurement,
or repeated within the holdout, also block qualification. Repeatability
calls count toward the same budget and receipt checks.

For offline replay, supply `workOrder`, `record`, the independently retained
`expectedPlanFingerprint` and `expectedRecordFingerprint`, and any
`calibration` evidence used for execution. The CLI writes the evidence and
exits 3 when the comparison runs and qualification fails. A passing result
can seed a [whole-graph A/B experiment](prompt-ab-experiments.md#start-ab-from-a-qualified-structural-repair).
[Verified reserved-case qualification](results/2026/11-25/structural-qualification/README.md)

A completed graph experiment can
[seed the next diagnosis](prompt-ab-experiments.md#continue-a-whole-graph-experiment).

## Attribute failures before choosing a component

Compare paired graph studies to determine whether a change inside a single
prompt component repairs observed failures. Freeze the diagnostic cases,
reserved holdout and intervention scopes before running the studies.
[Historical optimization requirements in Notion](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891)

An attribution plan has schema `open-evals-prompt-attribution-plan-v1` and the
following fields.

| Field | Meaning |
| --- | --- |
| `systemId`, `baselineBindingFingerprint` | The registered graph and its original binding. |
| `diagnosticCases`, `protectedHoldout` | Separate lists of 1–32 `{caseId,inputFingerprint}` entries. Use `stableHash(input, 64)` from `@open-evals/core` for the exact canonical JSON input value. |
| `minimumRepairedCases` | The minimum number of distinct diagnostic cases with a repaired required check. |
| `interventions` | One to four entries with `id`, `nodeId`, `componentId`, `start`, `end` and `candidateBindingFingerprint`. Offsets are UTF-16 code units in the baseline node's exact instructions. Ranges within one node must be disjoint. |
| `reviewChecks` | Entries with a required `checkId` and a `disposition` of `safety_review`, `eval_review` or `structural_review`. Use an empty array when the instrument has no review-only checks. |

```sh
open-evals system improvement-attribution-plan attribution-plan.json --out pin.json
open-evals system improvement-attribution-analyze attribution-input.json --out report.json
open-evals system improvement-attribution-verify verification-input.json
```

Run one ordinary [system study](system-worker.md#execute-two-bindings-on-the-same-cases)
per intervention, using the same diagnostic cases. Retain each study plan
fingerprint and its completed record fingerprint independently. For
`attribution-input.json` send `plan`, `expectedPlanFingerprint` from the saved
pin, and `studies` keyed by intervention ID. Each value contains `record`,
`expectedStudyFingerprint` and `expectedRecordFingerprint`. For verification,
add `report` and its independently retained `expectedReportFingerprint`.

The bearer-authenticated worker exposes the same operations at
`POST /v1/prompt-improvement/attribution/{plan,analyze,verify}` when its graph
registry is enabled. It checks every binding against that registry. Plan
requests accept up to 64 KiB and replay requests accept up to 24 MiB.
Attribution itself uses saved evidence and makes zero model calls.

The analysis replays every study and requires the same graph, target driver,
judge and evaluator, with the prompt edit confined to the declared component.
Missing required evidence or conflicting baseline outcomes blocks attribution.
Any passing required check that becomes a failure disqualifies the intervention.
If a declared review-only baseline check fails, the report names the cases and
requests human review. Otherwise, eligible interventions rank by cases that
become fully passing, then distinct cases with a repair, then repaired check
count. Tied and insufficient evidence produce an explicit result without a
route. The CLI exits 3 for an analysis without a route.

A route recommends hill climbing for one repaired check and Pareto reflection
for complementary failures across several checks. Use it to prepare a new
component campaign for review. The report carries case and check IDs and
source fingerprints. Inputs, outputs and prompt text stay in the original
archives. These comparisons describe the pinned diagnostic cases. Use an
independent holdout for optimizer qualification.
[Attribution verification](results/2026/11-24/prompt-attribution/verification.json)

### Execute all diagnostic interventions from one plan

Use `open-evals-prompt-attribution-execution-plan-v1` with these fields in
addition to `schema`.

| Field | Meaning |
| --- | --- |
| `attribution` | The attribution plan above, including the registered interventions and the protected holdout pins. |
| `cases` | Diagnostic `{caseId,input}` entries in manifest order. Every ID and input hash must match the attribution plan. |
| `maximumInvocations` | Shared ceiling of 2–512 target and judge invocations across all study arms, including council and fallback calls. |

```sh
open-evals system improvement-attribution-execution-plan draft.json --registry registry.json --out pin.json
open-evals system improvement-attribution-execution-run request.json --registry registry.json --out archive.json
open-evals system improvement-attribution-execution-verify verification.json
```

Keep the returned `planFingerprint` independently and send it as
`expectedPlanFingerprint` alongside `plan` in the run request. Planning
without a registry checks the diagnostic manifest and computes the plan pins.
With a registry, planning also checks the intervention scopes and total
invocation ceiling. Execution repeats those checks and validates all binding
files before calling an adapter. It runs pairs in intervention order and
alternates the arm order by diagnostic case. Protected holdout inputs are
absent from every pair.

To measure several variants at once, set `schema` to
`open-evals-prompt-attribution-execution-plan-v2` and add `parallelStudies`
from two to four, up to the number of interventions. The fingerprint
binds that limit. The worker starts groups in intervention order and
waits for each group to finish before starting the next. Each study
keeps its own baseline measurements and alternates the arm order in
the same way. The request holds one worker run slot and uses the same
shared invocation ceiling.

For authored diagnostics, pass `parallelStudies` to
`diagnostic-candidates` to prepare this execution plan. For model
proposals, add it to the proposal or campaign round template. The
effective limit shrinks to the approved candidate count and remaining
round capacity. A single approved edit uses the sequential plan.

The archive contains the paired studies, the aggregate invocation ceiling and
the attribution report. If any required evidence is unavailable or repeated
baseline outcomes disagree, the archive retains the paired evidence, names the
affected interventions or cases and returns `incomplete` with an empty report.
The CLI writes the archive and exits 3 whenever the result lacks a route. Treat
the archive as evaluation data because it includes diagnostic inputs, prompts
and adapter outputs.

For offline verification, send `record` with the archive,
`expectedPlanFingerprint` with the saved plan pin and
`expectedRecordFingerprint` with the independently retained archive fingerprint.
Replay checks all pairs and recomputes the decision and report. To pass a
completed report into qualification, build the attribution verification input
using `record.plan.attribution`, the `attributionFingerprint` from planning,
`record.studies`, `record.report` and its retained fingerprint.

The bearer-authenticated worker offers
`POST /v1/prompt-improvement/attribution/{execution-plan,execution-run,execution-verify}`
with a graph registry. Execution uses the worker's run concurrency and timeout
limits. Archives are capped at 12 MiB.
[Portable verification with a synthetic archive](results/2026/11-25/automatic-prompt-attribution/README.md)
· [Parallel comparisons and replay](results/2026/11-25/parallel-prompt-attribution/README.md)

### Qualify the optimized graph on the protected holdout

For a [completed optimizer study](#compare-optimizer-policies-in-a-workspace-study),
prepare the graph candidate from the unique verified winner. Supply
`attribution` with the original attribution verification input and
`optimizerStudy: {record, expectedStudyFingerprint, expectedRecordFingerprint}`
with both independently retained study pins.

```sh
open-evals system improvement-attribution-candidate candidate-input.json \
  --registry systems.json --out candidate.json
```

The command replays attribution and the optimizer study. It binds the
winner's exact prompt to the selected node in the original graph, checks
its component offsets and rejects optimizer rows that match a protected
case ID or input. Register the returned `candidate.plan` with the same
runtime and judge files as the baseline. Check the resulting reference
against `candidate.reference`. The candidate file contains prompt text
and belongs in the source workspace's data boundary.

Build a qualification draft with these fields.

| Field | Value |
| --- | --- |
| `attribution` | The original verification input containing the attribution plan, studies, report and independently retained pins. |
| `study` | A system study plan over the exact `protectedHoldout` case IDs and inputs in their original order. Keep the original baseline binding and use the optimized binding as candidate. |
| `minimumHoldoutRepairs` | The required number of distinct holdout cases with at least one repaired check named by the attribution route. |
| `optimizerStudy` | The same study proof used to derive the candidate. Omit for a manually authored variant confined to the selected range. |

```sh
open-evals system improvement-attribution-qualify-plan qualification-draft.json \
  --registry systems.json --out qualified-plan.json
```

The plan command replays attribution, checks the registered scope and
invocation budget, and returns `plan`, `planFingerprint` and `study`.
When given an optimizer study, it seals a version 2 plan that binds the
winner, source study, winning artifact and prompt digest.
Registry validation reads driver hashes without importing the runtime.
Without a registry the plan command checks the attribution and holdout pins.
Retain the plan fingerprint independently. Run the returned study through
the ordinary [approved system-study workflow](system-worker.md#execute-two-bindings-on-the-same-cases)
using `plan.studyFingerprint` as its expected study pin. Plan preparation
itself makes no model calls.

For `qualification-input.json`, send the same `attribution` and
`minimumHoldoutRepairs`, the retained `expectedPlanFingerprint`, and
`study: {record, expectedRecordFingerprint}` with the new study archive
and its retained pin. For a version 2 qualification include the same
`optimizerStudy`.

```sh
open-evals system improvement-attribution-qualify qualification-input.json --out qualification.json
open-evals system improvement-attribution-qualify-verify qualification-replay.json
```

For replay, use `{input, report, expectedReportFingerprint}` with the
original qualification input, result, and separately retained report
fingerprint. The qualifier checks the exact source studies and optimized
scope. It rejects reusing a provider response from diagnosis, the
optimizer study or another holdout invocation. A passing result requires
a passing system release comparison, enough measured repairs, and no failed review-only checks
on either arm. A blocked qualification writes its evidence and exits 3.
Verification reproduces either decision and exits 0.

The authenticated system worker provides these operations under
`POST /v1/prompt-improvement/attribution/{candidate,qualify-plan,qualify,qualify-verify}`
with its graph registry. Each operation reads saved evidence. The study
execution and any later promotion retain their own approval boundaries.
[Optimizer handoff verification](results/2026/11-25/attributed-optimizer-handoff/verification.json)

## Run a registered campaign

The workspace API starts a single approved offline campaign on the
[self-hosted worker](system-worker.md#serve-prompt-improvement-campaigns).
The operator reviews the complete registered campaign before approving an
execution. Its binding fingerprint identifies the baseline prompt, rule edits,
reflection policy, three dataset splits, model, budget and runtime pin.

## Approve one execution

Set `OPEN_EVALS_SYSTEM_ORIGIN` to the worker’s HTTPS origin or a loopback
HTTP origin. Set `OPEN_EVALS_SYSTEM_TOKEN` on both services. Keep the worker
token within the operator boundary. It grants direct access to the registered
campaigns.

In the application’s `OPEN_EVALS_IMPROVEMENT_GRANTS` configuration, add one
entry for the workspace administrator who will start the campaign. Generate
a new UUID for each approval and preserve that UUID across retries. An ID may
appear only once in the approval configuration.

```json
[
  {
    "workspaceId": "workspace-example",
    "actorId": "workspace-admin-id",
    "executionId": "00000000-0000-4000-8000-000000000001",
    "campaignId": "support-prompt",
    "bindingFingerprint": "<binding fingerprint from the worker>"
  }
]
```

The execution grant applies to whole-prompt and component campaigns. The run
records benchmark evidence for subsequent candidate review and release
decisions. Use a qualified artifact and the exact compiled prompt versions
to [prepare an A/B comparison](prompt-ab-experiments.md).
To run another campaign after a complete A/B report, register the
[verified continuation](prompt-ab-experiments.md#start-the-next-campaign-from-ab-evidence)
and grant an execution ID for its new binding.

## Prepare a component execution plan

Use an authenticated administrator session with `prompts:write`. Send
`POST /api/v1/instructions/<definitionId>/campaign-requests/<requestId>/execution-plan`
with these fields.

| Field | Meaning |
| --- | --- |
| `baselineVersionId` | The saved version named in the request. |
| `campaignId` | The ID to register on the worker. |
| `driverSha256` | The SHA-256 of the runtime module selected by the operator. |
| `settings` | Model, budget, rounds, minimum rounds, reflection, selection, token caps, rule edits and the three dataset splits. |
| `attributionScope` | Optional `{componentId,start,end,baselinePromptSha256}` from a verified attribution route. |

Send `settings` using the same field names as an
[improvement plan](scenario-campaigns.md#optimize-from-your-own-evaluation-rows),
with `ruleEdits` directly in `settings`. The endpoint loads the saved
request and the canonical prompt version from the current workspace,
verifies their hashes and derives the editable range from the compiled
component order. For a composed version it uses the materialized text for
that saved binding context. The response returns the plan and its exact
binding reference for operator review.

With `attributionScope`, the saved component, compiled prompt SHA-256 and
exact range must match the review. Set `settings.search` to a supported beam,
genetic or Pareto reflection policy for plans 9, 10 or 11. Omit `search` to
use the standard component plan and its existing hill-climb behavior.
Supply a [fixed component search result](prompt-ab-experiments.md#qualify-the-selected-component)
as `settings.search` to prepare version 12.
Supply a [registered GEPA policy](prompt-ab-experiments.md#run-gepa-inside-a-registered-campaign)
as `settings.search` to prepare version 13.
Supply an [Optuna TPE policy](prompt-ab-experiments.md#search-approved-edit-combinations-with-optuna-tpe)
as `settings.search` to prepare version 14 with authored rule edits.
Use `{"algorithm":"smac","engineVersion":"2.4.1","seed":7}` with the same
fields to prepare version 15 for SMAC. The returned call ceiling reflects
the number of distinct configurations when the space is smaller than the
trial limit.

Register the returned plan with the chosen runtime module and grant the
resulting binding an execution ID. Preparing a plan can use a pending
request. The explicit execution grant authorizes provider calls.

## Start and recover

Use an authenticated administrator session with `prompts:write`. Send only
the three execution fields to `POST /api/v1/prompt-improvement/runs`.

```json
{
  "executionId": "00000000-0000-4000-8000-000000000001",
  "campaignId": "support-prompt",
  "bindingFingerprint": "<binding fingerprint from the worker>"
}
```

The service commits the claim before opening the worker connection. A completed
call returns HTTP 201 and the worker’s original artifact bytes, including a
version 2 receipt that identifies the execution. A retry while running returns
202. An identical retry after completion returns 200 and
`X-Open-Evals-Replayed: true`.

Use `GET /api/v1/prompt-improvement/runs/<executionId>` to retrieve the result
under the same workspace and user identity with `prompts:read`. This works
after the operator removes the grant. A failed transport or a claim without a
verified response after 150 seconds is shown as `outcome_unknown`. Retrying an
unknown outcome returns 409, preserving the original claim. The operator must
approve a separate execution to run the campaign again.

The response contains the prompts, evaluation rows and model outputs. Store
it within the workspace data boundary. Verify a saved copy with
`open-evals system verify <artifact.json>`. [Source integration check](../tests/integration/workspace-improvement-runs.node.mjs)

## Compare optimizer policies in a workspace study

Register the optimizer bindings on the same worker. The study pins each
binding and a combined invocation and cost ceiling. The arms share their
runtime, baseline prompt and data splits. Each arm changes its search
policy. The worker finishes candidate selection in every arm before any
arm evaluates the holdout.

Use `open-evals system improvement-study-plan study-plan.json` to obtain
the study fingerprint. The supported plan shapes are paired
`open-evals-improvement-study-plan-v1` and multi-arm
`open-evals-improvement-study-plan-v2`. A multi-arm plan includes
`arms`, `maximumInvocations` and `maximumBudgetMicrousd`. Each named arm
specifies `campaignId` and `bindingFingerprint`. Include a `control`
arm and one to five alternatives.

Authorize an exact execution through `OPEN_EVALS_IMPROVEMENT_STUDY_GRANTS`.
Each array entry contains `workspaceId`, `actorId`, `executionId` and
`studyFingerprint`. From the approved administrator session, send
`{ executionId, studyFingerprint, plan }` to
`POST /api/v1/prompt-improvement/studies`.

The application claims the execution before dispatching the worker. The
worker binds each arm to the approved execution, and the application
replays the resulting study before saving its original bytes. A running
retry returns 202 and a completed retry returns the archived receipt.
The archive retains ties, inconclusive comparisons and failures to qualify
alongside winning results. A lost or unverifiable response is
`outcome_unknown`. An unknown execution requires a new approval to run again.

Use `GET /api/v1/prompt-improvement/studies/<executionId>` with
`prompts:read` and the original workspace and actor. Readback works
after the execution grant is removed. Keep the study archive private.
A uniquely qualified winner can seed a separate
[workspace A/B experiment](prompt-ab-experiments.md#prepare-ab-from-a-saved-workspace-study).
[Workspace study verification](results/2026/11-24/workspace-optimizer-study/verification.json)

### Save selection before evaluating the holdout

For a staged study, add `"mode": "staged"` to its execution grant.
Send `{ executionId, studyFingerprint, plan }` to
`POST /api/v1/prompt-improvement/studies/select`. The worker finishes
search and validation for every arm and saves a checkpoint under that
execution ID. The checkpoint pins each arm's selected candidate and
execution receipts. A retry returns the same saved checkpoint.

`GET /api/v1/prompt-improvement/studies/<executionId>` reports
`state: "selected"` and `checkpointFingerprint` while qualification is
pending. The authorized owner can download the checkpoint from
`GET /api/v1/prompt-improvement/studies/<executionId>/selection`.

Send only `{ checkpointFingerprint }` to
`POST /api/v1/prompt-improvement/studies/<executionId>/qualify`.
The application loads the retained checkpoint and reserves a single
qualification. The worker replays selection from the stored calls and
evaluates the holdout. An authorized replacement worker can qualify the
same checkpoint with the pinned registry. A concurrent qualification
returns 202. A mismatched checkpoint returns 409 before dispatch.

After qualification, the usual GET route returns the final study record.
The checkpoint remains available at the selection route. A transport
failure during qualification records an unknown outcome. Readback
remains available, and the original execution keeps its reservation.
To replay the final record offline with its selection, supply
`record`, `expectedStudyFingerprint`, `checkpoint` and
`expectedCheckpointFingerprint` to
`open-evals system improvement-study-verify proof.json`.
[Staged study verification](results/2026/11-24/workspace-staged-optimizer-study/verification.json)

### Advance the holdout one call at a time

Set `"mode": "stepped"` in the execution grant and in the
`POST /api/v1/prompt-improvement/studies/select` body. Save the returned
checkpoint fingerprint. For each arm, send
`{ checkpointFingerprint, arm, index, progressFingerprint }` to
`POST /api/v1/prompt-improvement/studies/<executionId>/step`. Start at
`index: 0` with `progressFingerprint: null`. A `pending` result supplies
`progress.fingerprint` for the next index. A `complete` result supplies
the terminal `artifact.fingerprint`.

Each position reserves one call and verifies its evidence against the
previous result. An identical concurrent request returns 202 and a
completed retry returns the saved bytes. Use
`GET /api/v1/prompt-improvement/studies/<executionId>/step?arm=<arm>&index=<index>`
to recover the result with the original workspace and actor after a worker
restart or grant removal. A missing or mismatched predecessor returns 409.
A lost receipt leaves that position in `outcome_unknown` and prevents
further calls for that arm under the same execution.

Once every arm is complete, send `{ checkpointFingerprint, arms }` to
`POST /api/v1/prompt-improvement/studies/<executionId>/collect`. In `arms`,
map every arm name to `{ index, artifactFingerprint }` from its terminal
step. The application verifies the finished arms offline, saves the
comparison and exposes it at the existing study GET route. A qualified
winner can seed a workspace A/B experiment from that execution ID.
[Stepped study verification](results/2026/11-24/workspace-stepped-holdout/verification.json)

### Start and resume from the CLI

Save the approved selection request as `approved-study.json`. It contains
`executionId`, `studyFingerprint`, `plan` and `"mode": "stepped"`.
Set `OPEN_EVALS_URL` to the issuing application. Remote endpoints require
HTTPS. Local development can use a loopback HTTP endpoint. Put the
authorized `Cookie` header value on one line in a private file and set
`OPEN_EVALS_SESSION_FILE` or pass `--session-file`. The API checks the
existing workspace grant before it dispatches each call.

```sh
open-evals optimize start --file approved-study.json --out study.json
open-evals optimize status --run-id "$execution_id"
```

`optimize start` reads the saved checkpoint and step receipts before
advancing. If the connection drops, rerun the same command with the same
approved file. When another request is still running, the command prints
`running` and the phase. If a step has an unknown outcome, it prints
`outcome_unknown` with the affected arm and index and stops. Check `state`
before using the output in a script.

When the study completes, the CLI verifies the result against the saved
selection and writes the exact archive bytes to a private file. A retry can
recover that file after the grant is removed. An existing destination with
different contents is preserved. `optimize status` reads the study and
prints its state or verified result summary without advancing the holdout.
[CLI recovery verification](results/2026/11-24/workspace-optimizer-cli/verification.json)
