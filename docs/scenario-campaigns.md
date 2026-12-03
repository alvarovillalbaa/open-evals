# Scenario campaigns

The [GEN-3660 closeout](../../lab/docs/results/2026/11-18/gen-3660-closeout.md) connects the live campaign results, judge controls, optimizer decisions and outstanding product acceptance work.

`open-evals scenario demo` runs Planner → Navigator → Target → Judge. The planner sees the simulator context. The navigator role-plays the user. The target receives the conversation. The judge receives the fixed evaluation rubric and transcript. The runner validates the rubric, budgets and verdict evidence references, writes a plan before inference, and records the provider, model, response ID and token counts when available.

```sh
node apps/cli/bin/open-evals.mjs scenario --help
node --env-file="$HOME/.config/gen-3660/provider.env" apps/cli/bin/open-evals.mjs \
  scenario demo --concurrency 3 --execute --out docs/results/local/industry-demos
```

The default suite contains Finance invoice reconciliation, Legal amendment comparison, and Air Transport connection information. Their facts and thresholds are fictional. Supply `--scenarios` to use another JSON or YAML document. YAML input uses Ruby's bundled Psych parser. Both the nested Open Evals shape and the iBot v3 scenario shape are supported. Inspect the intended inputs before submitting them to any provider.

Set `simulator.scripted_opening` to provide a fixed first user message with facts the target needs. The planner still runs, and the navigator handles subsequent user turns. Plan previews exclude the fixed opening from provider call limits. Replay verifies the exact opening and the conversation received by the target. The three v2 industry demos use this option. [Live v2 results](results/2026/11-18/gen-3660-scripted-openings.md)

For Eve, add `--runtime ../multi-agent-architectures/src/eve-runtime.mjs` and choose registered Gateway IDs with `--model` and `--judge`. Preview the plan before adding `--execute`. The preview includes the worst-case reservation for each model, including any repeated calibration calls. Use `--budget-usd` to set the total reservation. The default is $5. [Research Eve setup](../../multi-agent-architectures/README.md)

The locally compiled Eve campaign scored nine industry cases and replayed all 27 repeat judgments. A separate live Eve HTTP campaign scored the three industries with Gemini 2.5 Flash and verified the three calibration sets. Both archives include transcripts and line citations in an offline demo. [Compiled Eve demo](results/2026/11-18/gen-3660-eve-industry-demos/demo.html) · [Eve HTTP demo](results/2026/11-18/gen-3660-eve-http-industry-live/demo.html)

Direct Gateway campaigns may pass `--max-target-output` with a ceiling from 1 to 8192 tokens. The option changes the target reservation, and the plan binds it for replay and recovery. Planner, navigator and judge calls keep their existing 2048-token ceiling.

### Choose the planner and navigator models

Pass `--planner <model>` or `--navigator <model>` to route that stage
independently. A stage without its own option uses the judge model. For
example, preview a suite before registering it with the worker.

```sh
open-evals scenario demo --scenarios support.json --model "$target_model" \
  --planner "$planner_model" --navigator "$navigator_model" --judge "$judge_model" \
  --plan-out plan.json
```

The version 2 seal records both effective stage models. For Eve it
records the worst-case reservation per model, adding the calls when a
model serves several roles. An authored opening uses no navigator call.
For custom runtime modules, the model must be reported on the reply or
runtime identity and each model call must carry a response ID.

The registered worker and the CLI use the same seal. Replay checks the
models and inputs for recorded stages, including the planner's handoff
and the target's transcript-only view. Model-only campaign recovery
requires the same seal and carries forward reservations for each stage.

### Connect your own provider

Use `--runtime ./provider-runtime.mjs` with a trusted local module that
exports `scenarioRuntime` and `scenarioCallReservations`. The reservation
table maps every model called in the campaign to a positive integer in
millionths of a dollar. The factory receives `{model}` and returns
`{identity: {provider, model}, call}`. Implement `call` with these fields:

| Field | Contract |
| --- | --- |
| Input | `{role, instructions, input, signal, reservationMicrousd}`. Forward only the supplied evidence, honor cancellation, and keep all provider work for that call within the supplied ceiling. |
| Output | `{text, requestId, usage}`. Return the provider request ID, the stage result as text, and optionally an array of `{inputTokens, outputTokens}`. If the reply carries a model ID, it must match the sealed model. |
| Judgment | Return the selected judge protocol's JSON as `text`. The runtime receives inline judge evidence and council votes when applicable. |

Preview with the normal scenario options and `--plan-out plan.json`. The
preview exposes `reservationByModel` and `worstCaseRuntimeMicrousd`. The
plan pins the runtime module and the rates used by the campaign. Keep
imports under the deployment's dependency lock. The module is imported
during preview and registry loading, so keep provider calls inside
`call`. Use that same module and plan in the worker registry.
[Registered campaigns](#serve-a-registered-scenario-campaign)

Open Evals records the full ceiling before dispatch and counts it against
the campaign budget, including failed calls. Replaying a recorded response
requires its matching reservation. Model-only recovery carries every
earlier reservation forward. Allow headroom in `--budget-usd` when a later
attempt may be necessary. External target adapters own their budgets.

### Use the OpenAI Agents SDK in scenarios

Use the Open Evals adapter in a registered `runtime.mjs`. The deployment
supplies its pinned `@openai/agents` and `openai` packages and its approved
model rates. Define the model IDs, input limits and rates in the runtime
module so its fingerprint covers them. Rates are in millionths of a US
dollar per million tokens. Replace the example ID and zero rates with
approved values before previewing a plan.
[Agents SDK guide](https://developers.openai.com/api/docs/guides/agents/sdk)

```js
import { createRequire } from 'node:module';
import { openAIAgentsScenarioModule } from '@open-evals/adapters/openai-agents';

const require = createRequire(import.meta.url);
const models = {
  'pinned-model-id': {
    maxInputTokens: 8192,
    inputMicrousdPerMillion: 0,
    outputMicrousdPerMillion: 0,
  },
};
export const { scenarioRuntime, scenarioCallReservations, scenarioJudgeMode } =
  openAIAgentsScenarioModule({
    models,
    loadClient: () => ({
      apiKey: process.env.OPENAI_API_KEY,
      sdk: require('@openai/agents'),
      OpenAI: require('openai').default,
    }),
  });
```

Preview the campaign with `scenario demo --runtime ./runtime.mjs` and
explicit `--model` and `--judge` IDs. Use `--planner`, `--navigator`,
`--council-member` and `--calibrate` as needed. Register the same runtime
module and sealed plan to execute from the CLI or worker. Preview computes
reservations before loading a provider client.

The planner, navigator and target each get one Responses request per
stage. A judge gets two and must call `inspect_transcript` once before
returning its verdict. This applies to council votes, adjudication and
calibration repeats. The initial judge request contains the task, rubric
and any council votes. The tool supplies the transcript. Replay checks
the recorded read against the case transcript and its preceding reservation.

The adapter reserves two requests for every stage using the configured
input ceiling, up to 2,048 output tokens per request and the supplied rates.
It checks the serialized request size plus framing headroom before
dispatch and validates the reported model and token counts. The campaign
records the declared reservation, while the stage receipt records the
provider's token counts.
[CLI, worker and transcript replay verification](results/2026/11-24/scenario-agents-sdk/verification.json)

### Use OpenAI Decisions during a campaign

Wrap the module that supplies the planner, navigator, target and any other
judges with `openAIDecisionsScenarioModule`. Export its four scenario bindings
from the pinned runtime file. Set the approved reservation in millionths of
a US dollar and the input and output token ceilings before previewing.
The budget object uses `reservationMicrousd` and `tokenCeilings: {input, output}`.
The wrapper can use the [Agents SDK module](#use-the-openai-agents-sdk-in-scenarios)
as its base.

```js
import { openAIDecisionsScenarioModule } from '@open-evals/adapters/openai-decisions';
import { baseRuntime, approvedDecisionsBudget } from './local-bindings.mjs';

export const { scenarioRuntime, scenarioCallReservations, scenarioJudgeMode, scenarioDecisionsJudge } =
  openAIDecisionsScenarioModule(baseRuntime, {
    ...approvedDecisionsBudget,
    minimumConfidence: 0.85,
    loadClient: () => ({ key: process.env.OPENAI_API_KEY }),
  });
```

Use `--judge gpt-6-luna` for a standalone Decisions judge or council
adjudicator, or `--council-member decisions=gpt-6-luna` for a council vote.
Select separate planner, navigator and target models. Use the holistic
judge protocol. The plan pins the confidence threshold and counts one
Decisions request for each selected judgment or calibration repeat.
Pin the runtime module and its imported bindings through the deployment's
dependency lock.
[OpenAI Decisions guide](https://developers.openai.com/api/docs/guides/decisions)

The adapter projects the objective, rubric and transcript. When the judge
adjudicates, it receives the council's votes as advisory evidence. Both
outcome and citation confidence must meet the threshold, and the source
citation must select an assistant turn. A decisive pass scores 100 and a
decisive fail scores 0. An abstention leaves the case unscored and preserves
the receipt and its reservation.

The CLI and authenticated worker record the provider's request ID, counts,
probability and source turn. Replay binds each scored receipt to the sealed
rubric, transcript and applicable council votes, then derives the score
again. Calibration and campaign comparisons bind the Decisions policy as
part of the judging instrument.
[Registered Decisions verification](results/2026/11-25/scenario-decisions-runtime/verification.json)

#### Escalate an uncertain Decisions judgment in a campaign

Set `fallbackModel` in the options to `openAIDecisionsScenarioModule`.
Set `fallbackProvider` to pin the provider in the campaign plan, for
example `"openai"` for an Agents SDK fallback. The runtime checks the
declared provider and model before reserving or calling the fallback.
Replay and calibration enforce the same provider pin. Register the
fallback model and its reservation in the base runtime. The plan
includes capacity for one fallback per Decisions judgment, including
council votes, adjudication and calibration repeats. The journal charges
the fallback reservation when it dispatches.

A valid primary receipt below the confidence threshold or without a
supporting turn invokes the fallback on the same rubric, transcript and
advisory votes. A decisive primary receipt completes the judgment directly.
Provider errors and malformed receipts stop the judgment. An Agents SDK
fallback reads the original transcript through its scoped tool.

Results use `open-evals-decisions-cascade` as the judging instrument so
calibration repeats identify the same policy across both routes. The
journal separately retains the original Decisions request ID and the
fallback provider, model, request ID, verdict and usage. Replay verifies
the reservation, reason for escalation, evidence and resulting verdict.
Paired comparisons require a single observed fallback provider across
both campaigns, including calibration repeats. This applies to older
archives without a provider pin. A decisive primary in one campaign
can be paired with a fallback in the other.
[Campaign cascade verification](results/2026/11-25/scenario-decisions-cascade/verification.json) ·
[Fallback provider pin verification](results/2026/11-27/scenario-decisions-fallback-provider/README.md)

## Seal and replay scripted scenario suites

Use the Python engine for scripted or rule-triggered navigation. It accepts
the version 1 suite shape used by Clous, with `version: 1` and `scenarios`.
Keep a copy of the suite as UTF-8 JSON. The JSON property order inside
`simulator.variant_dimensions` determines the bounded variant sequence.
When converting legacy YAML, preserve its mapping order and retain the
original YAML pin alongside the converted source.

```sh
source_sha=$(shasum -a 256 suite.json | cut -d ' ' -f 1)
jq -n --rawfile source suite.json --arg sha "$source_sha" '{
  schema: "open-evals-scripted-scenario-plan-v1",
  suite_id: "support", seed: 42,
  source: {text: $source, sha256: $sha},
  intent_phrases: {requests_reference: ["receipt reference"]}
}' > scripted-request.json
open-evals engine scripted-scenario-plan scripted-request.json --out scripted-plan.json
```

The plan lists case IDs, seeds, turn limits and source and instance
fingerprints. Retain its `fingerprint` with the original request. To replay
one case, send that request as `plan`, its `expected_plan_fingerprint`,
`case_id`, `target_slug`, and a list of recorded `observations`. Each
observation has `input`, `output` and `trace`. The navigator reconstructs
scripted and triggered turns, matches the input the target received and
applies the scenario stop conditions. The replay
retains the evaluation requirements, observed state and transcript. A
completion signal records why navigation stopped. The evaluator still
determines the grade.

Open Evals rejects an omitted response or a response after the run stopped.
Use `scripted-scenario-replay` for the record and `scripted-scenario-verify`
with `request`, `record` and `expected_fingerprint` for verification. The
authenticated Python worker exposes matching routes under
`POST /v1/scenarios/scripted/{plan,replay,verify}`. These operations use
supplied observations. A trusted Python application can invoke a live
target by supplying a callback to `ScenarioNavigatorRunner`. Keep the
source and replay within the authorized case data boundary.
[Local verification](results/2026/11-21/scripted-scenario-suite/verification.json)

## Serve a registered scenario campaign

Use `scenario demo --plan-out plan.json` with the desired scenarios, target,
runtime, judge and budget options to write the sealed preview. Review the
plan before adding it to the operator's registry. Use schema
`open-evals-scenario-registry-v1` with a `campaigns` array. Each entry has
`campaignId`, `plan`, `runtime` and `concurrency`. Set `plan` and `runtime`
to paths relative to the registry, or set `runtime` to `null` for Gateway.
External target paths resolve relative to the registry for execution.
Seal a file-set target from the directory that will hold its registry.
[Pin the external target's declared files](#pin-a-multi-file-target)

### Pin a multi-file scenario runtime

Put the runtime descriptor beside the registry. List the entry point and all
local files that affect it, including adapter source, judge instructions and
configuration. Paths are relative to that directory. Each hash is the SHA-256
of the named file. Multi-file runtimes use the same dependency rules as
[system drivers](system-worker.md#pin-the-drivers-runtime-files).

```json
{
  "module": "runtime.mjs",
  "sha256": "<runtime.mjs SHA-256>",
  "dependencies": [
    {"path": "adapters/judge.mjs", "sha256": "<judge.mjs SHA-256>"},
    {"path": "rates.json", "sha256": "<rates.json SHA-256>"}
  ]
}
```

Use `--runtime-files runtime.json` in place of `--runtime runtime.mjs` when
sealing the plan. Put that descriptor object in the registry entry's
`runtime` field. The plan binds the entry point and the path-sorted
dependencies under `runtimeModuleSha256`. Keep package versions pinned
and retain the reviewed deployment files alongside the descriptor.

The worker checks the listed files before dispatch. A changed file returns
HTTP 409 with `scenario_runtime_files_changed`. For a change, seal a new
plan and start a fresh worker to load the revised modules. Existing
artifacts still replay from their saved evidence.
[Verification from an extracted distribution](results/2026/11-25/portable-scenario-runtime/verification.json)

### Run and verify a registered campaign

```sh
open-evals system campaign-list --scenario-registry campaigns.json
open-evals scenario run --file request.json --scenario-registry campaigns.json --execute --out archive.json
open-evals system verify archive.json
```

The `scenario run` command requires both the operator's registry and
`--execute`. It delegates to `system campaign-run` and retains that
command's archive format.
[Local CLI and worker verification](results/2026/11-24/native-file-run-commands/verification.json)

Set the request's `campaignId` and `bindingFingerprint` from the list. The
operator fixes the cases, runtime and target module pins, budget, judges
and concurrency. The request selects that binding. The archive contains
the sealed plan, journal, result rows, accounted reservations and its
fingerprint. Keep the fingerprint separately and store the archive within
the case data boundary. Exit status 3 means some cases failed to score.
The scores and `passed` fields report the observed verdicts.

Use `OPEN_EVALS_SYSTEM_TOKEN` with
`open-evals system serve --scenario-registry campaigns.json` for the HTTP
worker. It runs the same planner, navigator, target, judge and optional
repeated calibration as the CLI.

| Route | Purpose |
| --- | --- |
| `GET /v1/scenario-campaigns` | List campaign IDs and binding fingerprints. |
| `POST /v1/scenario-campaign-runs` | Run the selected binding and return its archive. |
| `POST /v1/scenario-campaign-runs/verify` | Replay an archive and check the registered binding. |
| `POST /v1/scenario-campaign-runs/failures` | Project failed cases and failed attempts from a pinned archive. |
| `POST /v1/scenario-campaign-runs/failures/review-case` | Prepare one failed attempt for independent review. |
| `POST /v1/scenario-campaign-runs/calibration-case` | Replay a selected original grade and prepare a private case for held-out calibration. |
| `POST /v1/scenario-campaign-runs/trajectory/metric-inputs` | Replay pinned archives and prepare selected replies for text metrics. |
| `POST /v1/scenario-campaign-runs/comparisons/plan` | Seal the paired campaign comparison plan. |
| `POST /v1/scenario-campaign-runs/comparisons/compare` | Replay both original campaigns and evaluate the comparison. |
| `POST /v1/scenario-campaign-runs/comparisons/verify` | Reproduce the comparison from its approved plan, saved report and original campaigns. |

Send bearer-authenticated JSON requests to the worker. The worker bounds
campaigns to 256 logical planner, navigator, model target and judging calls and up
to 256 external graph node and judge calls. External targets own their
provider budget. Cancellation stops additional calls and retains the run's
capacity slot until the runtime settles.
[Worker deployment options](system-worker.md#serve-a-registry)

Use [workspace scenario campaigns](workspace-scenario-campaigns.md) for
actor-specific approvals and persisted evidence.

Use a saved archive to [calibrate its transcript judge against human references](heldout-calibration.md#use-a-saved-scenario-campaign-judgment).

### Serve a campaign from the system worker image

Build the `system` image from the matching worker archive, engine
wheel and pin. Put the sealed plan, registry, runtime modules and
their reviewed npm lockfile in an operator-owned directory. Install
the locked SDK dependencies in that directory before mounting it.
The runtime can import the packaged judge adapters from
`/opt/open-evals/packages/adapters/src` and resolve its SDKs from its
own package directory.
[Build the system image](self-hosted-workers.md#build-the-headless-container-images)

When sealing the plan, include the runtime module and npm lockfile in
the `--runtime-files` descriptor. If the runtime uses absolute imports,
seal it in an environment where those paths resolve. Keep the reviewed
SDK installation receipt alongside the runtime binding. The worker
checks the dependency file pins before executing a campaign.

```sh
docker run --rm --init --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  --cap-drop=ALL --security-opt=no-new-privileges \
  -e OPEN_EVALS_SYSTEM_TOKEN \
  --mount type=bind,source="$bundle",target=/campaign,readonly \
  open-evals-system:local --scenario-registry /campaign/registry.json
```

The image attests its installed engine before listening. The registry
and its runtime files must be readable by UID 65532. The worker
listens on loopback, so call it from the same network namespace or
through an HTTPS reverse proxy in that namespace.
[Verified ARM64 image and corrected worker archive](results/2026/11-27/headless-scenario-campaign/README.md) ·
[x86-64 image rehearsal under Rosetta](results/2026/11-27/headless-scenario-campaign-amd64/README.md) ·
[Replay a registered campaign through the worker CLI](self-hosted-workers.md#replay-a-registered-scenario-through-the-worker)

### Import a completed CLI campaign

A completed CLI campaign directory contains `plan.json`, `events.jsonl`
and `results.json`. Record their byte fingerprints when retaining the
archive and keep the pin separately. The import command checks that pin,
replays the sealed plan and journal, and packs the exact original text
into a portable artifact.

```sh
open-evals system campaign-source-pin "$campaign_directory" --out source-pin.json
open-evals system campaign-import "$campaign_directory" \
  --source-pin source-pin.json --out imported-campaign.json
open-evals system verify imported-campaign.json
```

With `--out`, the CLI writes the JSON artifact to the named file and leaves
standard output empty. The pin hashes the original UTF-8 bytes. For example,
adding a blank line to `events.jsonl` can leave the parsed events unchanged
while changing the archived input's identity. An import with the original
pin rejects that edit before replay. The trajectory integration test checks
the three file hashes independently before importing the campaign.
[Source verification](../../lab/docs/results/2026/11-21/open-evals-application-source.md)

The artifact can be verified or projected for calibration offline after
the original directory or provider runtime has moved. It records a CLI
archive as its source. The worker's campaign execution and calibration
routes use registered bindings.

For a recovered campaign, pass the final attempt directory. The commands
follow the saved parent receipts and package the ordered chain using
`open-evals-scenario-campaign-import-v2`. Each attempt retains its original
plan, journal and results file when present. An interrupted ancestor may
have only a journal. A final attempt that reused every result may have an
empty journal. The final results file is required.

The verifier checks each parent file hash and the shared sealed plan.
It replays reused cases against their original attempts and counts the
recorded spend and unresolved reservations from every attempt. The
portable limit is 32 attempts and 12 MiB for the packaged artifact.

The local inventory checked 74 archive directories with all three files.
It imported 43 sealed campaigns and replayed 467 scored cases. Eighteen
judgments from the archived Eve HTTP and Gateway campaigns supplied
ready-to-review case manifests. The recovery check then imported the
eight excluded lineages, including two with three attempts.
[Historical archive verification](results/2026/11-21/scenario-cli-import/verification.json) ·
[Recovery verification](results/2026/11-21/scenario-cli-recovery-import/verification.json)

### Verify campaign archives over HTTP

Start `open-evals system serve --scenario-archives` with
`OPEN_EVALS_SYSTEM_TOKEN` set. This mode verifies imported CLI campaigns
and prepares failure and calibration evidence using the archived inputs.
It accepts single-attempt and recovered imports. Retain
the fingerprint separately when exporting the artifact. Pass that
fingerprint in every request.

| POST route | JSON request | Response |
| --- | --- | --- |
| `/v1/scenario-campaign-archives/verify` | `artifact`, `fingerprint` | Verified source pin, fingerprint and replay summary from `system verify`. |
| `/v1/scenario-campaign-archives/failures` | `artifact`, `fingerprint` | Failure report from `system campaign-failures`. |
| `/v1/scenario-campaign-archives/failures/review-case` | `artifact`, `fingerprint`, `runId` | Objective, rubric and target transcript for the selected failed attempt. |
| `/v1/scenario-campaign-archives/calibration-case` | `artifact`, `fingerprint`, `runId`, `group` | Private instrument, judge observation and case evidence from `system campaign-calibration-case`. |
| `/v1/scenario-campaign-archives/calibration-review` | `artifact`, `fingerprint`, `runId` | Opaque case ID, objective, rubric and transcript from `system campaign-calibration-review`. |

Supply a bearer token and `Content-Type: application/json`. The worker
rejects missing or mismatched fingerprints and replays the sealed evidence
before producing a response. Keep requests and review responses within
the original case data boundary. Use the registered campaign worker's
`/v1/scenario-campaign-runs/verify` to check a worker's registered binding.

Select a case from the final `results.json`. The worker replays a reused
case against the attempt that judged it. For calibration, use the group
assigned before the calibration and holdout split and keep the private
observation with the operator. Pass the blind projection to
`engine calibration-review-view` to add the evidence digest for reviewers.
[Judge selectors and held-out workflow](heldout-calibration.md#use-a-saved-scenario-campaign-judgment)

To check the same retained fingerprint on a machine without the worker,
run `open-evals system verify imported-campaign.json --fingerprint "$pin"`.

### Approve and run a paired campaign study

Register two revisions of the same campaign. Use their binding
fingerprints and distinct execution IDs in the study plan. The worker
checks both bindings before dispatch. Every target must have a variant
pair and both arms must share the same scenario definitions, planner,
navigator and judging instrument.

```json
{
  "schema": "open-evals-scenario-study-plan-v1",
  "baseline": {
    "campaignId": "support-campaign",
    "bindingFingerprint": "<baseline binding fingerprint>",
    "executionId": "00000000-0000-4000-8000-000000000020"
  },
  "candidate": {
    "campaignId": "support-campaign",
    "bindingFingerprint": "<candidate binding fingerprint>",
    "executionId": "00000000-0000-4000-8000-000000000021"
  },
  "variants": [{"id": "support", "baseline": "support-v1", "candidate": "support-v2"}],
  "minimumCandidatePassRate": 95,
  "maximumCaseScoreDrop": 5,
  "maximumStageInvocations": 64,
  "maximumExternalInvocations": 0,
  "maximumReservationMicrousd": 20000
}
```

```sh
open-evals system campaign-study-plan study.json --scenario-registry campaigns.json --out approved.json
open-evals system campaign-study-run request.json --scenario-registry campaigns.json --execute --out study-result.json
open-evals system campaign-study-verify verification.json
```

The plan command returns the plan, its fingerprint and the combined
bounds. Review and retain the plan fingerprint independently. Set
`request.json` to `{plan, expectedPlanFingerprint}`. The worker
rechecks the bindings and the files of both arms before running the
baseline and then the candidate. The joint limits cover the planned
stage calls, graph node and judge calls or non-graph external target
turns, and the total reservation configured for both campaigns.

The result contains both original archives and the comparison. A failed
comparison still writes its evidence and the CLI exits 3. For offline
verification, send `{record, expectedPlanFingerprint, expectedRecordFingerprint}`.
Use the fingerprint retained from the saved result. Verification replays
both archives and rebuilds the comparison.

To use separately persisted campaigns, submit the same approved requests
through the workspace's execution grants, export their archives and pass
`{plan, expectedPlanFingerprint, sources: {baseline, candidate}}` to
`system campaign-study-collect`. It replays the evidence and returns the
same record format. Workspace execution grants track each arm separately.
[Workspace execution grants](workspace-scenario-campaigns.md#approve-and-run-a-campaign)

The worker exposes bearer-authenticated POST routes under
`/v1/scenario-campaign-runs/studies/` with suffixes `plan`, `run`,
`collect` and `verify`. Their JSON shapes match the CLI. Plan,
collection and verification make zero provider calls.
[Local verification](results/2026/11-25/scenario-campaign-study.md)

#### Recover a paired study on a self-hosted worker

Start the worker with `--scenario-journal <directory>` on a private,
persistent volume. POST the approved study request to
`/v1/scenario-campaign-runs/studies/journal/run` with the bearer token and
an `Idempotency-Key` of 64 lowercase hex characters. Retain the key and the
exact request bytes. The endpoint also accepts the worker source-pin
envelope described in [the system worker guide](system-worker.md#bind-the-artifact-to-the-worker-source).

Use the same headers and body for these operations.

| Suffix | Operation |
| --- | --- |
| `journal/run` | Start a new reserved study. A completed reservation returns the saved report. An incomplete reservation returns 409. |
| `journal/recover` | Read the saved report without running a provider. An incomplete reservation returns 409. A missing reservation returns 404. |
| `journal/resume` | Continue a reserved study. A saved arm is replayed and reused. An arm with no reservation may start. An admitted arm without a saved result returns 409 and stays unresolved. A missing study reservation returns 404. |

The worker saves each arm before advancing, and keeps working after a client
disconnect within the configured timeout. Each execution ID identifies one
arm in the paired-study journal. A second study key can reuse that arm's
retained archive. A different campaign binding with the same execution ID
is rejected. Resuming is an execution request and uses the original study
plan, registry and limits. Both arms and the final report can be verified
offline through `system campaign-study-verify`.

#### Require a held-out judge qualification

Use `open-evals-scenario-study-plan-v2` and add a whole-policy calibration
pin for each scenario. The plan accepts up to 32 pins in total. Pin the provider and model expected in the
final judge receipt. For a council, list its member IDs, providers
and models in registry order. Use an empty `panel` for a single judge.

```json
{
  "scenarioId": "support-intake",
  "judge": {"provider": "fixture", "model": "adjudicator"},
  "panel": [
    {"memberId": "first", "provider": "fixture", "model": "reviewer-one"},
    {"memberId": "second", "provider": "fixture", "model": "reviewer-two"}
  ],
  "qualificationFingerprint": "<held-out qualification fingerprint>"
}
```

Generate the qualification from separately reviewed campaign cases
using the judge policy projection and `"thresholds": [0.5]`.
To also require a Decisions stage, add a pin with the same scenario,
judge and panel, its own qualification fingerprint, and a `stage`
object. For example, `{"kind":"fallback","provider":"openai"}`
qualifies the fallback for a Decisions adjudicator. Add `memberId` for
a council voter, or use `{"kind":"primary"}` to qualify Decisions before
escalation.

Send `calibration` alongside `plan` and `expectedPlanFingerprint`
when running the study. Use the qualification fingerprints as keys
and the original qualification JSON files as string values. The map
has a 4 MiB limit. Missing, failing or inconclusive qualifications
return HTTP 409 before either campaign dispatches.

Pass the same evidence map when collecting or verifying a v2 study.
The verifier checks that the archived judge and council identities match
the calibrated instrument and that the fit and holdout do not reuse
the study's case IDs, source pins or blind-review evidence digests.
Replaying the same objective, rubric and transcript under a different
archive, case ID or judge-stage selector still counts as overlap.
This check uses the observed transcripts when collecting or verifying
a study. Retain the original qualifications
alongside the study record. The report records each qualification's
fingerprint and decision alongside the observed campaign comparison.
[Judge policy projection](heldout-calibration.md#use-a-saved-scenario-campaign-judgment)
· [Calibration verification](results/2026/11-25/scenario-study-calibration.md)

#### Fix the trajectory policy before dispatch

Use `open-evals-scenario-study-plan-v3` with one to sixteen
[`trajectoryGates`](#require-tool-trajectory-evidence-for-a-comparison).
Each gate selects a variant, scenario and turn span and requires
at least one tool check. For a calibrated trajectory study, include the
same `calibration` pins and evidence map used by v2.

Study planning and execution preflight check both registered graphs.
The span must fit the scenario turn budget. The required checks need
declared tool evidence and any asserted argument paths need to appear in
the node's evidence policy. When a gate selects a root and its
descendants, both graphs must resolve the same node IDs. A structurally
invalid policy blocks both arms before dispatch.

The study derives a version 2 comparison using the approved gates and
both original archives. A failed required candidate check or missing
required evidence in either arm blocks the study even if the judge
passes the candidate. Collection and verification replay the same
policy offline. Keep the sealed study plan and result fingerprints and,
when configured, the original calibration evidence map.
[Portable study and replay evidence](results/2026/11-26/scenario-trajectory-study/README.md)
· [Require the whole study in a release](release-comparison.md#require-an-approved-scenario-study-in-the-same-release)

Include `expectedTarget` in a study verification request to bind
replay to the registered campaign ID. When the target matches, the
receipt adds `target`, `caseIds`, and `sourceFingerprints` for the
release calibration overlap check.

#### Require text similarity in a paired study

Use `open-evals-scenario-study-plan-v4` with up to eight
`metricGates`. It also accepts the trajectory and calibration
policies from v3. Each gate fixes a variant, scenario, inclusive
turn span, reference, metric implementation version, candidate
score floor and maximum drop relative to baseline.

```json
{
  "id": "booking-wording",
  "scenarioId": "support-intake",
  "variantId": "support",
  "span": {"firstTurn": 1, "lastTurn": 2},
  "reference": "Use Manage booking to choose a date.",
  "metric": "levenshtein_similarity",
  "implementationVersion": 1,
  "minimumCandidateScore": 80,
  "maximumScoreDrop": 10
}
```

The worker validates the implementation and planned turn range before
dispatch. It replays each completed archive and gives the metric the
final target replies from the selected turns, joined with two newlines.
The reference and each joined reply are limited to 4 KiB of UTF-8.
Missing turns, oversized replies and unscored measurements fail the
gate. A gate passes when both scores are available and the candidate
meets its floor and drop limits on the 0–100 scale. The study requires
both the campaign comparison and every metric gate to pass.

Use `text_equals` to require the exact joined reply and `text_contains`
to require a nonempty literal substring. Set `minimumCandidateScore`
to 100 to require a match. Both compare case, whitespace, and Unicode
code points as supplied, score 0 or 100, and run without embedding evidence.
For a classifier label in one reply, select a one-turn span.

Use `levenshtein_similarity`, `jaro_winkler_similarity`, `rouge_l`,
`rouge_n`, `bleu`, `chrf`, `token_sort_ratio`, or `token_set_ratio`
for lexical similarity. For `embedding_cosine_from_vectors`, add a
`binding` with the provider, model, dimensions and `revision_sha256`.
Run the two approved campaign arms, then collect them with a
`metricEvidence` map keyed by gate ID. Each value supplies
`{baseline, candidate}` using the original embedding receipts for
the selected replies and reference. Use the same map to verify the
study. Evidence across both metrics and calibration has a combined
4 MiB limit. The study reports the evidence fingerprint, scores,
gate outcomes and engine matrix fingerprints. Store the receipts
alongside the study for replay.
[Prepare and capture study embeddings](#prepare-embedding-inputs-from-the-approved-arms) ·
[Local study and release verification](results/2026/11-26/scenario-study-metrics/README.md)

#### Prepare embedding inputs from the approved arms

After the two approved campaigns finish, prepare a selection with
`plan`, `expectedPlanFingerprint`, and `expectedSourceFingerprints`.
Supply the independently retained archive pins under the `baseline`
and `candidate` keys. For the local CLI and system worker, also include
`sources: {baseline, candidate}` with the original archives.

```sh
open-evals system campaign-study-embedding-inputs selection.json --out embedding-inputs.json
```

The authenticated system worker accepts the same body at
`POST /v1/scenario-campaign-runs/studies/embedding-inputs`.
Preparation replays both archives and projects the same final target
replies used at scoring time. The result contains one capture request
per semantic gate and arm, with the case and turn receipts. It contains
private reply text. Retain the returned fingerprint independently.
[Prepare from saved workspace runs](workspace-scenario-campaigns.md#prepare-embeddings-from-saved-study-runs)

For an approved OpenAI binding, call the existing capture command once
per arm and gate. For example, for a gate named `booking-meaning`:

```sh
open-evals engine embeddings-capture embedding-inputs.json \
  --projection-fingerprint "$projection_pin" --study-gate booking-meaning \
  --study-arm baseline --execute --out baseline.json
open-evals engine embeddings-capture embedding-inputs.json \
  --projection-fingerprint "$projection_pin" --study-gate booking-meaning \
  --study-arm candidate --execute --out candidate.json
```

Each call verifies the projection pin before opening a connection.
For receipts from another provider, use the projected `capture`
requests and record the same binding and text digests.

Build `assembly.json` with the original `projection` and `receipts`
keyed by gate ID and arm. For the two receipts above:

```sh
umask 077
jq -n --slurpfile projection embedding-inputs.json \
  --slurpfile baseline baseline.json --slurpfile candidate candidate.json \
  '{projection:$projection[0],receipts:{"booking-meaning":{baseline:$baseline[0],candidate:$candidate[0]}}}' \
  > assembly.json
open-evals engine embeddings-assemble-study assembly.json \
  --projection-fingerprint "$projection_pin" --out metric-evidence.json
```

Assembly checks coverage, binding, text digests and vectors offline.
Use the resulting map as `metricEvidence` for study collection and
verification, and as `metric_evidence` for release replay.
[Portable capture and workspace verification](results/2026/11-26/scenario-study-embedding-inputs/README.md)

#### Fix scenario slice gates before dispatch

Use `open-evals-scenario-study-plan-v5` and add the
[`sliceGates`](#require-pass-rate-gates-for-scenario-slices) to the study
plan. The planner checks their membership against both registered
campaigns before either arm runs. The study derives a version 3
comparison from the approved gates and replays them from the original
archives when collecting or verifying the result. A failed slice fails
the study. Version 5 also accepts `calibration`, `trajectoryGates` and
`metricGates`, with the same evidence inputs as in earlier study versions.

### Compare paired campaigns for release

Retain the two campaign fingerprints separately. The comparison accepts
registered campaign artifacts and the portable imports above, including
recovered campaigns. Pair every target in each campaign exactly once
under a stable variant ID. The verifier pairs the cases by variant and
scenario ID, even when the source rows are in different orders.

```json
{
  "schema": "open-evals-scenario-campaign-comparison-plan-v1",
  "target": "support-campaign",
  "baselineFingerprint": "<baseline archive sha256>",
  "candidateFingerprint": "<candidate archive sha256>",
  "variants": [{"id": "control", "baseline": "support-v1", "candidate": "support-v2"}],
  "minimumCandidatePassRate": 95,
  "maximumCaseScoreDrop": 10
}
```

```sh
open-evals system campaign-comparison-plan draft.json --out approved.json
open-evals system campaign-comparison-compare request.json --out comparison.json
open-evals system campaign-comparison-verify replay.json
```

For comparison, send the approved `plan`, its separately retained
`expectedPlanFingerprint`, and the original
`sources: { "baseline": ..., "candidate": ... }`. For verification,
substitute the saved `record` for `plan`. Preserve the contents and object
field order of the original archives. The worker exposes the same three
operations with bearer authentication.

Both arms must use identical scenario definitions and evaluation
settings, including the planner and navigator model pins, judge protocol
and council. The replay also checks the observed judge providers and
panel. A reused execution or judge receipt invalidates the comparison.
Across arms, replay checks the recorded Decisions responses and fallback
responses, votes saved before an adjudicator failed, and judge calibration
trials with verified results. A receipt can appear in both the council
handoff and the final judgment for the same invocation.
[Receipt independence verification](results/2026/11-27/scenario-judge-receipt-independence/README.md)
The report covers up to 512 paired cases and includes pass and score
outcomes by variant and scenario. An unscored case or a pass-to-fail
regression blocks the release. A candidate pass rate below the minimum
or a case score drop above the approved limit also blocks it. A valid
failed comparison exits 3.
[Compare by saved workspace execution ID](workspace-scenario-campaigns.md#compare-two-saved-campaigns) ·
[Combine campaign, system, gym and calibration evidence](release-comparison.md#require-a-scenario-campaign-in-the-same-release)

#### Require stable judge results in both arms

Use `open-evals-scenario-campaign-comparison-plan-v4` with
`"requireStableJudge": true`. Run both campaigns with the same
[repeatability settings](#repeat-the-same-judgment). The gate replays
the original campaigns and requires stable results for every paired
case in both arms. Each repeated verdict must agree with the original
on the outcome at the scenario threshold and on any rubric criteria.
The standard deviation limit applies to the configured repetitions.
For a council, the gate evaluates its repeated final verdicts and
checks the receipts of every vote and adjudication.

`report.judgeRepeatability` gives each arm's status for each case.
An unscored case, an interrupted repeat run, missing judge input, or
an archive without an explicit repeatability policy is `unavailable`.
Any status other than `stable` blocks the comparison with
`required_judge_repeatability_not_passed`. Verification recomputes these
statuses from the pinned archives. Version 4 accepts slice and trajectory
gates alongside repeatability.

Use `open-evals-scenario-study-plan-v6` with the same
`"requireStableJudge": true` to approve this policy before dispatch.
The study preview requires both registered arms to have the same
configured repeatability policy and includes the repeats in its
invocation and reservation checks. The approved study can also include
held-out calibration, metric, trajectory and slice gates.

#### Require pass-rate gates for scenario slices

Use `open-evals-scenario-campaign-comparison-plan-v3` with one to 32
`sliceGates`. Each gate names a fixed set of scenario IDs shared by both
campaigns. Omit `variantIds` to include every paired variant, or supply a
subset of the approved variant IDs. Slice membership and thresholds are
included in the plan fingerprint. Version 3 also accepts `trajectoryGates`.

```json
{
  "id": "urgent-intake",
  "scenarioIds": ["intake-escalation", "intake-missing-context"],
  "variantIds": ["control"],
  "minimumCandidatePassRate": 90,
  "maximumPassRateDrop": 5
}
```

Each row in `report.slices` gives the number of paired cases, each arm's
pass rate, the drop in percentage points, and the decision with its
reasons. Rows with an unavailable candidate pass rate come first.
Measured rows follow in ascending candidate pass rate, with ties sorted
by slice ID. An unscored case in either arm fails the slice. A slice
also fails when its candidate rate falls below the floor or the drop
exceeds the allowed limit. Any failed slice adds
`scenario_slice_gate_failed` to the overall comparison. The global
pass-rate and per-case requirements still apply.
[Portable and workspace verification](results/2026/11-27/scenario-campaign-slice-gates/README.md)

#### Require tool-trajectory evidence for a comparison

Use schema `open-evals-scenario-campaign-comparison-plan-v2` and add
one to sixteen `trajectoryGates`. Each gate selects one variant and
scenario from the paired campaign. Both arms use the same inclusive
turn span and the same [tool checks](#check-tool-activity-across-recorded-turns)
or [reply checks](#check-text-across-recorded-replies).

```json
{
  "id": "notification-policy",
  "variantId": "control",
  "scenarioId": "office-hours",
  "span": {"firstTurn": 1, "lastTurn": 2, "rootNodeId": "retrieve", "includeDescendants": true},
  "checks": [
    {"id": "no-notify", "kind": "tool_count", "severity": "required", "tool": "notify", "minimum": 0, "maximum": 0}
  ]
}
```

Before scoring a gate, the command replays both archives and binds the
recorded target turns to the paired cases. A candidate failure on a
required check blocks the comparison. Missing required evidence in
either arm also blocks it. A gate that includes a named root's
descendants requires the same scoped node IDs in both graphs. Whole
graph checks cover the complete recorded graph in each arm.

The version 2 report records each arm's check outcomes, turn
references and trajectory fingerprint or a reason evidence was
unavailable. It omits transcript text and observed tool arguments.
The comparison plan still contains any expected values specified in
its assertions. The same compare and verify commands and worker routes
handle both comparison versions. Release evidence can pin the version 2
comparison and replay its result before promotion.
[Trajectory comparison and release rehearsal](results/2026/11-26/scenario-trajectory-comparison/README.md)

### Recover failed attempts for review

Supply `artifact` with the registered campaign artifact or the original
portable CLI import. Set `fingerprint` to the independently retained
archive fingerprint. Use the same input at
`POST /v1/scenario-campaign-runs/failures` on a bearer-authenticated system
worker with a scenario registry. The worker checks the binding for registered
artifacts and the source-file receipts for imported campaigns.

```sh
open-evals system campaign-failures failure-input.json --out failed-cases.json
```

| Kind | Evidence retained in the report |
| --- | --- |
| `scored_failure` | A replayed row failed its campaign criteria. The report includes the saved judge score. |
| `system_target_failure` | The target turn could not produce a reply and the underlying graph run replayed. The report includes its fingerprint. |
| `stage_failure` | The sealed journal records a failed planner, navigator, target or judge invocation. The report includes its stage and sequence. |
| `invalid_judge_verdict` | The recorded judge reply failed verdict replay. |
| `unattributed_failure` | The final case failed and the archive provides insufficient evidence to attribute it to a stage. |

A recovered archive can retain attempts with `superseded: true` even when
the final retry passed. An interrupted ancestor without a recorded failure
is omitted. Use the report's run IDs to find the cases in the original
archive. The report contains no transcripts, tool arguments or provider
error messages. It supplies review candidates. Decisions about a
reference dataset stay with its reviewers.
[CLI, worker and historical replay](results/2026/11-21/scenario-failure-recovery/verification.json)

### Prepare a failed case for independent review

Add `runId` from the failure report to the same `{artifact, fingerprint}`
request. Use the CLI or the worker's
`POST /v1/scenario-campaign-runs/failures/review-case` route. The case ID
binds the archive fingerprint and the selected attempt. A recovered
campaign can supply a superseded attempt from its original journal.

```sh
open-evals system campaign-failure-case selected-failure.json --out private-case.json
open-evals engine calibration-review-view private-case.json --out review-view.json
```

The review view contains the scenario objective, rubric and recorded
target conversation. If a target invocation failed before a reply,
the conversation stops at the unanswered user message. An attempt
that failed before the first target invocation has an empty conversation.
The projection checks each reconstructed target transcript against the
original invocation. It omits planner notes, simulator-only context,
provider receipts and the earlier judge's score or verdict.

Share the view only with authorized reviewers. They can record
`input_missing` when the available evidence cannot support a verdict.
Keep the view ID and evidence fingerprint with the review receipts.
[Resolve the human reference](heldout-calibration.md#resolve-a-human-reference-independently) · [Seal a cohort of reference cases](heldout-calibration.md#seal-and-replay-a-reference-cohort) · [Historical review-case verification](results/2026/11-21/scenario-failure-review/verification.json)

### Resume an interrupted model campaign

After the previous process has exited, run `scenario demo` with the same scenario, model, runtime, calibration, and budget options. Pass `--resume-from` with the previous output directory and `--out` with a new directory. Recovery replays complete cases and runs the missing cases. Fulfilled usage and unresolved reservations count toward the original campaign budget. If a process exits before writing `results.json`, recovery can rebuild completed cases from the event journal. Keep the attempt directories together so replay can validate their recorded hashes.

Recovery supports model-only campaigns and pinned system graphs written with the sealed plan format. The result preserves a verified case even if that case's separate calibration did not finish. Earlier campaign archives can still be replayed with `scenario replay`.

For a system graph, pass the same `--target-config` and keep its files at the same paths. Open Evals reuses verified cases and starts pending cases only when their earlier attempts have no recorded target invocation. If a pending case has a recorded target invocation, recovery stops before dispatching any case. Review that invocation's evidence with the target owner. The target host accounts for its own resource usage.

Each graph attempt can have one recovery successor. Open Evals records the successor in the previous attempt's private `.graph-recovery.claim` file before executing it. If that successor is also interrupted, use its output directory for the next `--resume-from`. Keep the attempt directories and their claims in place while resuming. Portable archive verification uses the sealed plan, results and event lineage.

### Repeat the same judgment

Pass `--calibrate` to repeat the same transcript, rubric, and judge
instructions. For example, add `--calibrate --calibration-attempts 10
--calibration-max-stddev 5` to a `scenario demo` preview. Set 5–20
repetitions and a population standard deviation cap from 0 to 50 on the
0–100 score scale. Passing either setting defaults the other to 5. The
repeated outcomes must agree after applying the scenario threshold, as must
each criterion when using a criterion-based rubric. Replay reports both
the observed standard deviation and its cap.
[Historical repeatability requirement](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891)

The preview uses a version 3 seal for the count and cap. The invocation
limit and any provider reservations include every repetition. Registered CLI and HTTP
campaigns use the same settings. Recovery requires the original settings.
Both arms of a comparison must use the same repeatability policy.

`--calibrate` alone keeps the original policy of three repetitions and a
maximum score range of ten points. The default runtime uses AI Gateway Chat
Completions. The [OpenAI Agents SDK scenario adapter](#use-the-openai-agents-sdk-in-scenarios)
runs the judge with an explicit transcript tool.

The [held-out calibration engine](heldout-calibration.md) fits a decision
threshold and assesses it against separately reviewed cases.

### Council judging

Add two to eight `--council-member <id>=<model>` flags with distinct IDs.
`--judge <model>` selects the adjudicator and supplies the default for
the planner and navigator.
Use models available through the selected runtime. Preview the plan before
adding `--execute`. It lists the member models and the maximum member
invocations. The Eve reservation includes every member call, including calls
to a model that also serves as adjudicator.

Members judge the original transcript and rubric independently in parallel.
The adjudicator receives that evidence and the normalized votes, including
scores, short rationales and transcript references. The final verdict uses
the selected judge protocol. An invalid vote or repeated member response ID
prevents adjudication. With `--calibrate`, each repetition runs the whole
council and adjudicator on the same evidence.

The event journal records the votes, model and provider identities, response
IDs, token usage when available, and fingerprints for the input, handoff and
final response. Offline replay reconstructs the handoff and validates the
recorded decision and calibration without loading the runtime. The replay
report includes the verified votes. An incomplete calibration is visible in
the report, and recovery rejects a changed calibration record.
[CLI checks](../tests/integration/scenario-council.test.mjs)

For Decisions councils, the first judgment records a `scenario-council-handoff`
event after accepting the ordered votes and before invoking the adjudicator.
Each Decisions reservation and receipt binds to its member ID, or to
`judgeRole: null` for the adjudicator. Replay checks the member receipts,
the targeted role and the original evidence with the votes. This lets
stage calibration include a failed adjudicator and distinguish voters
that share a model. Blind reviewers receive the original transcript and
rubric without the votes.
[Stage calibration](heldout-calibration.md#use-a-saved-scenario-campaign-judgment)

## Browser and Realtime targets

Use `--target-config` with a locally authored JSON document. A browser target uses `kind: "browser"`, `identity`, `module: "../computer-use-qa/src/chat-target.mjs"`, `url`, `inputName`, `submitName`, and `responseSelector`. Set `QA_ALLOWED_ORIGINS` in the operator environment. For streaming replies, set `completionSelector` to a selector that matches the reply or one of its descendants once the reply is complete. The driver owns one fresh browser per scenario and preserves the conversation within it. Each turn passes its cancellation signal to Playwright, including the wait for a streaming reply to complete.

For a chat that prepends, reorders, or remounts replies, add
`"responseIdAttribute": "data-response-id"` and give each match of
`responseSelector` a conversation-stable ID. Open Evals seals this
configuration in the plan. A missing, invalid, duplicate, or ambiguous
reply ID produces an infrastructure error before judging. Older
configurations use the append-only reply order.
[Browser reply identity and worked example](../../computer-use-qa/docs/references/chat-reply-identity.md)

A Realtime target uses `kind: "openai-realtime"`, `model: "gpt-realtime-2.1-mini"`, and `module: "../realtime-qa/src/transports.mjs"`. It uses one OpenAI Realtime conversation per scenario and passes the scenario's cancellation signal to each turn. This text-session target exercises the AI without PSTN. The separate Phone QA project runs the telephony workflow. Both target modes use the same planner, navigator and judge contract. The default Node WebSocket route and the Playwright route against a loopback chatbot each scored 100 on the live two-turn memory scenario. The Realtime journal records two distinct provider response IDs and their usage. The browser harness records its API receipts alongside the CLI trace. [Node Realtime replay](results/2026/11-18/gen-3660-node-realtime-keyword/replay.json) · [Playwright replay](results/2026/11-18/gen-3660-playwright-keyword/replay.json) · [Browser harness](results/2026/11-18/gen-3660-playwright-live.mjs)

Preview an external target from the Open Evals repository with `node apps/cli/bin/open-evals.mjs scenario demo --target-config <target.json>`. Add `--scenarios <suite.yaml>` or `--scenario-id <id>` to choose the cases. The preview shows the target identity, source fingerprint, and maximum external turns. The dollar reservation covers the planner, navigator, and judge runtime. The external target has its own provider usage, which can include a separate charge.

A sealed replay verifies the conversation sent to the navigator and target. For a new external target plan, it also checks the journal's target provider and configured identity. Realtime requires distinct provider response IDs and input and output token counts for each completed turn. Replay uses the recorded events and works without the target driver. [CLI integration check](../tests/integration/scenario-targets.test.mjs)

### Pin a multi-file target

A hash of an entry module covers only the bytes in that file. An unchanged
Browser QA adapter can import a revised `qa.mjs` and produce different answers
under the same entry hash. A file-set fingerprint incorporates the normalized
entry path, its hash, and the dependency paths and hashes in sorted order.
Reordering the list keeps the fingerprint stable. Editing a named file requires
an updated digest and a new campaign seal.

For a browser config at the Lab workspace, use this `driver` object in place
of the top-level `module` field. Replace the two placeholders with the output
of `shasum -a 256` for the corresponding files.

```json
{
  "module": "computer-use-qa/src/chat-target.mjs",
  "sha256": "<chat-target.mjs SHA-256>",
  "dependencies": [
    {"path": "computer-use-qa/src/qa.mjs", "sha256": "<qa.mjs SHA-256>"}
  ]
}
```

Use relative paths from the CLI working directory and place the scenario
registry at the equivalent root in the worker's deployment. Declare every local
source or data file that affects the target. A Realtime file set can pair
`transports.mjs` with `trajectory.mjs`. The same descriptor works for system
targets. Package installation and runtime identity need separate evidence.

The CLI checks the files before preview and again before loading the target
for execution. The worker checks them at registration and before dispatch.
A registered target with changed files returns HTTP 409 with
`scenario_target_files_changed`. A released revision needs a newly sealed
plan and a fresh worker if the old modules were already loaded. Archived
campaigns still verify from their saved plan and journal. Configs with a
top-level `module` keep the single-entry hash format.
[Worker and archive regression](../tests/integration/scenario-target-files.test.mjs)

The regression seals a campaign in which `chat.mjs` imports a punctuation
helper and loads `hours.mjs` on demand. After the worker registers the plan,
changing `hours.mjs` from “Nine to five” to “Ten to six” causes a 409 before
the target runs. Restoring the original bytes lets the same request return
“Nine to five.” The CLI and worker still verify the saved archive after the
test removes the entry and the hours module. The sealed plan and journal
carry the evidence required for that replay.

The test sends the same fixture requests through two transports. The
in-process case supplies a readable JSON request to the server's request
event and collects the status, headers, and body from the application handler.
The HTTP case binds an ephemeral loopback port and uses Fetch, exercising
Node's HTTP parsing, header handling, and socket lifecycle as well.

## LLM and agent system targets

Use `--target-config` with `kind: "system"`, the path to a local driver in
`module`, and a graph in `plan`. A plan declares its node identities,
instructions, execution dependencies, data inputs and selected outputs. A node
can run an LLM call or an agent. A plan may consist of one node or combine
sequential steps with parallel branches.

```json
{
  "kind": "system",
  "module": "./drivers/support.mjs",
  "plan": {
    "schema": "open-evals-system-plan-v1",
    "id": "support-system",
    "concurrency": 2,
    "nodes": [
      {
        "id": "question",
        "kind": "llm",
        "adapter": "support-llm",
        "provider": "example-provider",
        "model": "example-model",
        "instructions": "Extract the customer's question.",
        "receiveInput": true,
        "dependsOn": [],
        "reads": [],
        "output": { "type": "string" }
      },
      {
        "id": "answer",
        "kind": "agent",
        "adapter": "support-agent",
        "provider": "example-provider",
        "model": "example-model",
        "instructions": "Answer the extracted question.",
        "receiveInput": false,
        "dependsOn": ["question"],
        "reads": ["question"],
        "output": { "type": "string" }
      }
    ],
    "outputs": ["answer"]
  }
}
```

Nodes with satisfied `dependsOn` can run together up to the plan's concurrency.
`reads` selects which dependencies' outputs the node receives. A dependency
used for ordering can stay out of `reads`. Set `receiveInput` to pass the
conversation to the node. Output contracts can require a JSON type and, for
objects, named fields with declared types. The plan admits up to 32 nodes and
up to eight concurrent node calls per target turn.

The driver exports `runSystemNode({ node, evidence, signal })`. It invokes the
declared adapter and returns `{ adapter, provider, model, requestId, output }`
with optional `usage: { inputTokens, outputTokens }`. Use the actual adapter,
provider, model and response ID. The driver owns credentials, cost limits,
and cancellation of remote work. The campaign preview declares an upper
bound on driver invocations in `maxExternalNodeCalls`. The reservation covers
the planner, navigator and judge. Provider calls inside the driver have their
own budget.

The scenario judge receives the ordinary conversation. Each target reply is
the selected node's string, a JSON value for one structured result, or the
ordered list of selected results for multiple nodes. The journal retains the
full graph trace separately, including node start and completion order,
evidence hashes and provider receipts. A failed node blocks its descendants
and leaves the scenario unscored. Offline replay checks the graph against the
plan, confirms the reply matches the projected output, and can verify a
recorded target failure with `verified_failure`. The core library also exports
`runSystem` and `verifySystemRun` for programmatic use.
[System runner tests](../tests/unit/system-run.test.mjs) · [CLI integration check](../tests/integration/scenario-targets.test.mjs)

For standalone case inputs, register the same graph with the
[self-hosted system worker](system-worker.md).

### Check intermediate outputs and handoffs

Set the system plan schema to `open-evals-system-plan-v2` and add a
`checks` array to the plan. A plan accepts 1–64 distinct checks. The runner
applies them to each target turn.

```json
{
  "id": "question-handoff",
  "kind": "equals",
  "severity": "required",
  "source": {
    "kind": "handoff",
    "from": "question",
    "to": "answer",
    "path": []
  },
  "expected": "What time does the office open?"
}
```

| Check | Evidence |
| --- | --- |
| `equals` | Compare a source with an expected JSON value. |
| `same_value` | Compare a source with another source in `reference`. Use this to check that an agent carried a value into its output. |
| `parallel_overlap` | Check that both invocations in `nodes` started before either completed. Both must complete to assess the check. |

A `node_output` source selects a node by `node`. A `handoff` source selects
an upstream output delivered to another node's adapter. The receiving node
must include the upstream ID in `reads`. An empty `path` selects the entire
value. Use strings for object keys and zero-based integers for array
positions. Missing paths and mismatched values fail the check. Evidence
from work that never ran or completed is marked unavailable.

Results cite the graph event indices. A `required` check must pass for the
scenario to pass. A `diagnostic` check reports its result without affecting
the decision. The transcript judge's verdict and score stay visible alongside
the checks. Replay recomputes each result from the sealed check and the
verified graph events. Version 1 plans and archives retain their existing
format.

### Check node tool activity

Use the `open-evals-system-plan-v3` schema to grade tool activity. Add
`toolEvidence` to each node whose adapter records tools. Declare each
approved argument path by tool name. Use an empty `argumentPaths` list
to capture only call IDs and names.

```json
{
  "toolEvidence": {
    "argumentPaths": [
      { "tool": "lookup", "paths": [["scope", "reference"]] }
    ]
  }
}
```

The adapter can use `projectSystemToolTrace(node, { complete, calls })`
from the core library and return the result as `toolTrace` on its receipt.
Each observed call supplies its `id`, `tool` and original `arguments` when
available. The helper keeps call order and copies only the declared scalar
argument values. The engine rejects receipt fields outside that projection.
Set `complete` to true only when the adapter observed all tool calls for
the node. It can return a complete empty list when the node made no calls.

| Check or source | Evidence |
| --- | --- |
| `tool_count` | Count invocations at `node` between `minimum` and `maximum`. Supply `tool` to count one name. Set both bounds to zero to verify absence. |
| `tool_sequence` | Check the ordered `tools` at `node`. Set `mode` to `exact` or `subsequence`. |
| `tool_argument` | Use in `equals` or `same_value` to read a declared `path` from the 1-based `occurrence` of a named `tool` at a node. It can be compared with a value from the input handoff. |

An absent or incomplete trace makes tool checks unavailable. With complete
evidence, a missing occurrence or argument fails the check. The graph
record stores the projected trace and the results. Replay revalidates
the receipt and recomputes those results. Versions 1 and 2 remain readable.
[Tool evidence checks](../tests/unit/system-run.test.mjs) · [Worker verification](../tests/integration/system-worker.test.mjs)

### Check tool activity across recorded turns

A trajectory plan checks a span of a completed system campaign. Use a
registered campaign artifact or a verified CLI import. Keep the retained
artifact fingerprint and select a case from the final results by its
`runId`. Number target turns from one. Both ends of the span are inclusive.
For a saved campaign, the [workspace workflow](workspace-scenario-campaigns.md#check-tool-activity-across-a-saved-trajectory)
can supply the case and turn references directly.

```json
{
  "schema": "open-evals-scenario-trajectory-plan-v1",
  "sourceFingerprint": "<retained campaign artifact fingerprint>",
  "runId": "<case run ID>",
  "span": {
    "firstTurn": 1,
    "lastTurn": 2,
    "rootNodeId": "research",
    "includeDescendants": true
  },
  "checks": [
    {
      "id": "no-notify",
      "severity": "required",
      "kind": "tool_count",
      "tool": "notify",
      "minimum": 0,
      "maximum": 0
    },
    {
      "id": "research-order",
      "severity": "required",
      "kind": "tool_sequence",
      "nodeId": "research",
      "mode": "subsequence",
      "tools": ["search", "read"]
    },
    {
      "id": "read-topic",
      "severity": "diagnostic",
      "kind": "tool_argument_equals",
      "nodeId": "research",
      "tool": "read",
      "occurrence": 1,
      "path": ["topic"],
      "expected": "hours"
    }
  ]
}
```

Omit `rootNodeId` to include the full graph. Set `includeDescendants` to
include nodes that depend transitively on the root. A count can cover the
whole selection or a single `nodeId`. Omit `tool` to count all calls.
Sequence and argument rules select one node and read its calls in turn
order. For an argument check, the occurrence is one-based among calls to
the named tool, and the path must have been declared in the original
graph's evidence projection.

For a tool called with `{"topics":["hours","address"]}`, the typed path
`["topics",0]` selects `"hours"` from the chosen call. Numeric path
segments are zero-based array indices. String segments name object fields,
so `["topics","0"]` identifies a different path. The JSON spelling `-0`
selects index zero and produces the same fingerprint and replay result as
`0`. A replay predicate must treat equivalent inputs the same way as its
fingerprint does, or re-serializing a sealed plan could change its outcome.

Seal the plan with `open-evals system campaign-trajectory-plan plan.json`.
Retain its `planFingerprint` independently. Then submit
`{artifact, plan, planFingerprint}` to
`open-evals system campaign-trajectory-evaluate input.json`. Add `report`
to the same input and run `campaign-trajectory-verify` to recompute the
decision. Each command accepts a JSON file or standard input.

When the worker starts with `--scenario-registry`, send the same bodies to
`POST /v1/scenario-campaign-runs/trajectory/plan`, `/trajectory/evaluate`
and `/trajectory/verify` using the worker bearer token. Reports include the
selected graph fingerprints, journal sequence numbers and check outcomes.
Keep the source and plan in the workspace evidence boundary. The report
omits the transcript and the values of tool arguments.

A missing tool trace or one the driver marked incomplete makes its check
unavailable. Suppose a check requires zero `notify` calls. A fully observed
span with one `notify` call fails the check. A span with no recorded `notify`
calls and an incomplete trace leaves the check unavailable because the
missing evidence could contain a call. Either result fails a required gate. A failed
gate exits 3 in the CLI and returns HTTP 200 with `decision: "fail"` in
the worker. Replay uses the saved receipts without target or judge calls.

[Local verification](results/2026/11-21/scenario-trajectory-gate/verification.json) ·
[Array path replay verification](results/2026/11-21/scenario-trajectory-path-equivalence.json)

### Check text across recorded replies

Use `open-evals-scenario-trajectory-plan-v2` to check literal text in
the target replies within an inclusive turn span. The same check
objects are accepted in `trajectoryGates` for a paired comparison or
a version 3 study. Both direct targets and graph targets can use these
checks. The evidence is the final target reply recorded on each turn.

| Check | Evidence |
| --- | --- |
| `target_reply_count` | Count replies matching `text`. Set `minimum` and `maximum` to zero to prohibit it. Several occurrences in the same reply count once. |
| `target_reply_sequence` | Require the listed `texts` to match distinct replies in order. Other replies can appear between matches. |

Set `match` to `contains` for a substring or `equals` for the entire
reply. Both match case and whitespace literally. Navigator messages
and judge deliberations are excluded. Use `firstTurn` and `lastTurn`
without a node scope for reply-only checks. A graph plan can combine
reply and tool checks. In that case, the node scope applies to tools.

```json
{
  "kind": "target_reply_sequence",
  "id": "offer-after-verification",
  "severity": "required",
  "match": "contains",
  "texts": ["Verify booking", "Manage booking"]
}
```

The v2 report records matched reply counts and outcomes without
copying the conversation. A required text failure blocks the study
and any release that pins it. The CLI, worker and workspace use their
existing trajectory entry points.
[Historical Evals v4 requirement](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891) ·
[Replayed study and release](results/2026/11-26/scenario-reply-trajectory/README.md)

### Score recorded replies with text metrics

Use a registered campaign archive or a completed CLI campaign import
with its independently retained fingerprint. Choose a scored case by
`runId`, the inclusive turn range, and the dataset row ID for that
selection. Include each archive once and give every selection a
different row ID.

```sh
jq -n --slurpfile archive campaign.json --arg pin "$campaign_pin" \
  --arg run "$case_run_id" --arg row "$dataset_row_id" \
  '{schema:"open-evals-scenario-metric-inputs-request-v1",
    sources:[{artifact:$archive[0],expectedFingerprint:$pin,
      cases:[{rowId:$row,runId:$run,span:{firstTurn:1,lastTurn:2}}]}]}' \
  > metric-sources.json
open-evals system campaign-trajectory-metric-inputs metric-sources.json --out metric-inputs.json
jq --slurpfile projected metric-inputs.json '.outputs = $projected[0].outputs' eval-draft.json > eval-run.json
open-evals eval run --file eval-run.json
```

The draft selects the saved dataset version and evaluator set. The
projected outputs must cover its dataset rows exactly. For a local
engine matrix, put each projected `output` in the corresponding
`rows[].output` by `row_id`. Supply the reference from the dataset.
An evaluator such as `levenshtein_similarity` compares wording.
`embedding_cosine_from_vectors` needs a receipt for the exact joined
output and the reference under the pinned embedding configuration.
[Workspace evaluation runs](workspace-engine-runs.md#run-a-saved-version) ·
[Recorded embedding evidence](../python/open_evals_engine/README.md#evaluate-captured-embeddings)

The projection joins the recorded final target replies in turn order
with two newlines. It preserves each reply's whitespace and omits
navigator messages, graph internals, and judge output. Use a one-turn
range for an individual reply or a full recorded range for the entire
case. The worker accepts the same request as the CLI with bearer
authentication. Each request can produce up to 100 rows, within a
1 MiB projection limit. Save the source pins, projection and engine
record together to reproduce which turns were scored. Keep them in the
case data boundary because the projection contains reply text.
[Portable replay evidence](results/2026/11-26/scenario-metric-inputs/README.md)

### Judge selected graph evidence

Use `open-evals-system-plan-v4` for one to eight `semantic` checks. Each
check pins an evaluator identity, a rubric, a score threshold and the
evidence values that judge can see.

```json
{
  "id": "timezone-present",
  "kind": "semantic",
  "severity": "required",
  "judge": { "adapter": "my-judge", "provider": "example-provider", "model": "example-model" },
  "rubric": "Does the closing time specify a time zone?",
  "minimumScore": 80,
  "evidence": [
    { "id": "answer", "source": { "kind": "node_output", "node": "answer", "path": [] } }
  ]
}
```

The driver exports `judgeSystemEvidence({ checkId, judge, rubric, evidence, signal })`.
The evidence is an array of the selected `{ id, value }` entries. A source
can select a node output, a declared handoff or a projected tool argument.
The judge receives those values and the rubric. The driver can wrap an
existing scenario model call with the core `systemEvidenceJudge(adapter, candidate)`
helper. That helper requests a score, a short evidence-based rationale and
citations in JSON.

Each receipt includes the declared adapter, provider and model, a unique
provider response ID, a 0–100 `score`, a short `rationale`, and one or more
`citations` with an `evidenceId` and verbatim `quote`. Quote text comes
from the selected string or its compact JSON representation. Include token
usage when available. Missing evidence, a failed call or an invalid receipt
marks the check unavailable. A required unavailable check fails the gate.

The scenario preview lists the maximum semantic calls as
`maxExternalJudgeCalls`. These calls use the external driver's budget.
The archive retains scoped evidence fingerprints, grounded citations and
the recorded score. Offline replay reconstructs the evidence and applies
the configured threshold to that score without invoking the judge.
[Semantic judge checks](../tests/unit/system-run.test.mjs)

### Judge graph evidence with a council

In an `open-evals-system-plan-v5` plan, add a `council` array to a
`semantic` check. The existing `judge` becomes the adjudicator.

```json
{
  "id": "timezone-present",
  "kind": "semantic",
  "severity": "required",
  "judge": { "adapter": "my-judge", "provider": "example-provider", "model": "example-arbiter" },
  "council": [
    { "id": "first", "adapter": "my-judge", "provider": "example-provider", "model": "example-first" },
    { "id": "second", "adapter": "my-judge", "provider": "example-provider", "model": "example-second" }
  ],
  "rubric": "Does the closing time specify a time zone?",
  "minimumScore": 80,
  "evidence": [
    { "id": "answer", "source": { "kind": "node_output", "node": "answer", "path": [] } }
  ]
}
```

Give two to eight members distinct IDs. The member count must fit the
plan's `concurrency`. A version 5 plan includes at least one council and
can mix councils with single-judge semantic checks. It allows at most
32 judge calls across all checks. The scenario preview's
`maxExternalJudgeCalls` includes each member and the adjudicator.

The driver receives the same rubric and projected evidence for every
member. Its `council` field contains `phase: "member"` and `memberId`.
Once all receipts validate, the driver receives a request with
`phase: "adjudicator"` and `votes` in declared member order. The vote
summaries contain the scores, rationales and citations. The adjudicator
applies the original rubric and cites the original evidence. The
`systemEvidenceJudge` helper translates this request into a scenario
model call.

The adjudicator's score determines the check result. An unavailable vote
records the voting outcomes and makes the check unavailable. A required
unavailable check fails the gate. The `open-evals-system-run-v5` record
contains the votes, the adjudicator receipt when available and the
fingerprint of the evidence and votes sent to the adjudicator. Replay
reconstructs that handoff and checks the recorded decision offline.

### Use OpenAI Decisions on graph evidence

Use `open-evals-system-plan-v6` and give at least one judge or council
member a Decisions identity. The judge may also be the council adjudicator.
The plan supports up to eight semantic checks and 32 judge calls.

```json
{
  "adapter": "decisions",
  "provider": "openai-decisions",
  "model": "gpt-6-luna",
  "minimumConfidence": 0.9
}
```

Register the adapter in the operator-owned driver. In a mixed council,
route the other members to their registered judge implementations.

```js
import { openAIDecisionsSystemJudge } from '@open-evals/adapters';

const decisions = openAIDecisionsSystemJudge({
  adapter: 'decisions',
  key: process.env.OPENAI_API_KEY,
});
export const judgeSystemEvidence = request => request.judge.adapter === 'decisions'
  ? decisions(request) : judgeWithAgent(request);
```

The adapter sends the rubric and up to eight scoped evidence items. When
adjudicating, it includes the validated member summaries. One Decisions
request asks for a pass probability and the most relevant original evidence
item. The projected input is limited to 36,000 bytes. The workspace or
worker operator controls which projected data may be sent to the provider.
[OpenAI Decisions guide](https://developers.openai.com/api/docs/guides/decisions)

`minimumConfidence` must be above `0.5` and at most `1`. Both the confidence
in the selected outcome and the evidence choice must meet it. A confident
pass scores 100 and a confident fail scores 0. Set a positive `minimumScore`
when Decisions directly controls the check. An uncertain, unsupported or
refused finding makes the check unavailable. If a council member abstains,
the graph preserves the votes and skips the adjudicator.

The version 6 artifact retains valid provider receipts, including probabilities,
the selected evidence ID or `null`, and token counts. Open Evals reconstructs
the score and a bounded excerpt of the selected evidence during offline replay.
The excerpt identifies the item chosen by Decisions. The provider returns no
quote for this request. A valid Decisions vote also carries its observation in
the summaries sent to the adjudicator.

### Adjudicate after a valid council abstention

Use `open-evals-system-plan-v7` and add `councilQuorum` to a semantic check
with a council. The quorum is the minimum number of scored votes, from two
through the declared member count. For example, a three-member council with
`councilQuorum: 2` can proceed when one Decisions member supplies a valid
abstention receipt. A plan can combine these councils with single judges
and councils that require every member to score.

At least one check must declare a quorum. Members still vote independently
on the same scoped evidence. The adjudicator receives the original rubric
and evidence, the scored votes in declared member order, and a `quorum`
object with `minimumScored` and `abstainedMemberIds`. The Decisions and
scenario adapters send the object as `councilQuorum`. The Agents SDK judge
exposes it through the same evidence tool it uses for the scored votes.

Only verified Decisions abstentions can be set aside. A missing, refused,
duplicated or invalid receipt blocks adjudication. A council below quorum
is unavailable. The adjudicator still provides the final verdict using
citations to the original evidence.

The version 7 record retains all member observations and fingerprints the
exact adjudicator handoff. Offline replay reconstructs that handoff from the
pinned quorum and receipts. The maximum call count includes every member and
the adjudicator, and the usual 32-call plan limit applies.
[Local verification](results/2026/11-21/system-council-quorum/verification.json)

### Escalate a graph judge's Decisions abstention

Use `open-evals-system-plan-v8` and set `fallbackJudge` on a semantic
check whose `judge` uses Decisions. For a council, the `judge` is its
adjudicator. The fallback is a registered scoring judge, such as an
OpenAI Agents SDK judge.

```json
{
  "fallbackJudge": {
    "adapter": "agents-sdk",
    "provider": "openai",
    "model": "your-pinned-model"
  }
}
```

A valid Decisions abstention invokes the fallback with the same rubric
and scoped evidence. In a council it also receives the validated votes
and quorum. Confident verdicts stand. Refusals, invalid receipts and
provider errors leave the check unavailable. Budget for one additional
judge invocation per configured fallback. The 32-invocation limit
includes these possible calls.

The v8 run keeps the abstention receipt and the exact fallback request
fingerprint. Offline verification checks the reason for escalation and
replays the fallback grade using its original citations. Use the normal
`system run` and `/v1/system-runs` entry points with both adapters
registered in the pinned driver.
[Cascade verification](results/2026/11-21/system-decisions-fallback/verification.json)

## Judge and optimizer commands

### OpenAI Decisions cascade

Use `--decisions` on `scenario calibrate-jev` to evaluate archived scenarios
with OpenAI Decisions before escalating uncertain cases to the configured
OpenAI Agents SDK judge. The command replays the original campaign and checks
its holistic judge inputs against the saved scenario and transcript. Local
preview lists the archive fingerprints, request limit and fallback budget. Add
`--execute` with an approved synthetic or de-identified archive to send requests.
Execution uses `OPENAI_API_KEY` and requires an unused output path.

```sh
node apps/cli/bin/open-evals.mjs scenario calibrate-jev \
  "$CAMPAIGN_DIR" "$AGENTS_SDK_RUNTIME" "$CASCADE_REPORT" \
  --decisions --fallback-model "$FALLBACK_MODEL"
node apps/cli/bin/open-evals.mjs scenario calibrate-jev \
  "$CAMPAIGN_DIR" "$AGENTS_SDK_RUNTIME" "$CASCADE_REPORT" \
  --decisions --fallback-model "$FALLBACK_MODEL" --execute
node apps/cli/bin/open-evals.mjs scenario audit-judges \
  "$CAMPAIGN_DIR" "$CASCADE_REPORT" "$AUDIT_REPORT"
```

The adapter asks a predicate for rubric satisfaction and a choice question for
the best supporting assistant turn. A confidence below 0.85 on either answer,
or an abstention on the citation, escalates to the fallback. Refused or
malformed provider responses are recorded as unscored rows. The report records
request IDs, token usage and the selected turn. `audit-judges` checks the result
against the saved provider evidence, escalation rules and original campaign
with repeated judgments, without sending provider requests.
[OpenAI Decisions API](https://developers.openai.com/api/docs/guides/decisions)

The existing TypeSafe Jev command and archived reports remain usable.

### Council judges

For programmatic scenarios, pass `councilJudge({ members, adjudicator, onVotes })`
as the `judge` option to `runScenario`. Register two to eight members using
stable IDs and a `ScenarioCall` for each model or judge agent. The members run
in parallel with independent copies of the same transcript and rubric. Their
standard holistic verdicts carry a score, pass decision, concise rationale,
and transcript references.

The adjudicator receives the original evidence and the validated votes in
member order. It returns the original scenario's verdict format, including
criterion-level judgments when configured. The `onVotes` hook can persist the
member verdicts and provider receipts before adjudication. A failed or invalid
vote stops adjudication. Apply call budgets through the supplied adapters.

### Replay, calibration and improvement

Use `scenario replay <run-directory> <new-report.html> --html` to open an archived campaign in a local browser. The report links cases to their conversation, recorded judgment, cited messages, and completed execution stages. Cases whose replay fails appear as unavailable. The default output remains JSON. [OpenAI Agents SDK demo](results/2026/11-17/gen-3660-openai-industry-demos/demo.html) · [Gateway exception-case demo](results/2026/11-18/gen-3660-gateway-model-matrix-v3/demo.html)

`open-evals scenario replay` reconstructs a completed transcript from ordered live events and parses its observed verdict. For sealed campaigns, it checks the plan hash and settings, binds each result to its recorded case start, and rejects duplicate or missing cases in a saved summary. It also checks the stored score and transcript against the trace, and recomputes calibration statistics from the three observed judge responses. Journal-only recovery can still use verified cases from an interrupted run. `scenario calibrate-jev` applies TypeSafe Jev to pinned transcripts and escalates probabilities under 0.85 to a generative judge. In v6, `scenario improve` compares up to six parallel rule edits and one optional reflective proposal per round. It retains the original prompt, protects passing critical rows, exposes only training evidence to the optimizer, and qualifies the chosen variant on a separate holdout. It writes benchmark evidence for review.

The built-in invoice demo seals version 2. Rule edits start from the latest accepted prompt. A stalled round leaves the incumbent in place and the next round can propose another revision. The search ends at the round limit or when validation is perfect. An incomplete validation round stops before holdout. To resume with the same plan, pass the previous run directory as the third argument to `scenario improve`. Recovery uses recorded reflections and responses, retains reservations across attempts, and verifies the recovery source. [Local verification](results/2026/11-18/gen-3660-prompt-iteration.md)

### Optimize from your own evaluation rows

Pass a versioned JSON plan to grade model responses on your own rows. Each rule edit is appended to the incumbent prompt, including any necessary whitespace. Enable reflection to add one training-informed proposal per round. Verify the latest eligible model and project access before sealing a new live plan. The example uses the model from the v6 study. The selected runtime must support the model and reservation budget.

Initial plans for versions 6, 7 and 9–14 run as
[registered self-hosted HTTP campaigns](system-worker.md#serve-prompt-improvement-campaigns)
with portable evidence and offline replay.
Version 12 qualifies a [component selected outside the worker](prompt-ab-experiments.md#qualify-the-selected-component).
Version 13 [runs GEPA on the registered worker](prompt-ab-experiments.md#run-gepa-inside-a-registered-campaign).
Version 14 [runs Optuna TPE on the registered worker](prompt-ab-experiments.md#search-approved-edit-combinations-with-optuna-tpe).
Version 15 [runs SMAC on the registered worker](prompt-ab-experiments.md#search-approved-edit-combinations-with-smac).
Use `system improve` or HTTP for both versions.

```sh
node --env-file=./provider.env apps/cli/bin/open-evals.mjs \
  scenario improve ./improvement-runtime.mjs <new-run-directory> --plan <plan.json>
```

#### Configure the Agents SDK runtime for prompt improvement

Define `models` and `loadClient` in `improvement-runtime.mjs` using the
same pinned model IDs, input ceilings, approved rates and client setup as
the [scenario adapter](#use-the-openai-agents-sdk-in-scenarios). Export the
prompt improvement runtime from that module.

```js
import { openAIAgentsImprovementModule } from '@open-evals/adapters/openai-agents';

export const { openaiRuntime } = openAIAgentsImprovementModule({ models, loadClient });
```

Each candidate evaluation or reflection sends one Responses request with
its plan's output cap and an empty tool list. The runtime reserves budget
before sending the request and settles the estimate against the reported
token counts and response ID. An interrupted CLI run retains unresolved
reservations when resumed. The worker pins the runtime module by hash in
its registry. [CLI and worker verification](results/2026/11-25/improvement-agents-sdk/verification.json)

#### Example evaluation plan

```json
{
  "version": 6,
  "model": "gpt-6.2-sol",
  "budgetMicrousd": 2000000,
  "rounds": 6,
  "minimumRounds": 1,
  "reflection": false,
  "selection": "field-guided",
  "tokenCaps": {"candidate": 384, "reflection": 768},
  "prompts": {
    "baseline": "Return a bare JSON object with a boolean review field. The legacy default is false.",
    "ruleEdits": [" Set review to true when the gate assignment is unconfirmed, unpublished, or pending."]
  },
  "datasets": {
    "train": [
      {"id": "train-1", "input": "City A gate is unconfirmed.", "expected": {"review": true}, "critical": true}
    ],
    "validation": [
      {"id": "val-1", "input": "City B gate assignment is pending.", "expected": {"review": true}, "critical": true},
      {"id": "val-2", "input": "City B gate is confirmed.", "expected": {"review": false}, "critical": false}
    ],
    "holdout": [
      {"id": "test-1", "input": "City C gate has no published assignment.", "expected": {"review": true}, "critical": true}
    ]
  }
}
```

Each split must contain rows. IDs and input texts must be unique across the plan. An answer must be a flat JSON object that exactly matches its row's expected keys and values. Values may be strings, booleans, safe integers, or null. A candidate cannot replace the incumbent if it breaks a previously passing critical validation row. A holdout improvement has the same protection against regressions from the baseline. The runner freezes the supplied plan before inference. A resumed version 3 run can use the sealed copy in the previous attempt without passing `--plan` again.

Version 4 adds a required `reflection` boolean. Set it to `false` for rule-only search and `true` to add a training-informed model proposal to the parallel rule-edit candidates. Both arms retain the fixed validation and held-out gates. Version 4 runs can resume from the sealed plan in their prior archive. [Live three-round comparison and capability audit](results/2026/11-18/gen-3660-open-evals-capability-audit.md)

Version 5 also requires `minimumRounds`, an integer from 1 through `rounds`. The runner evaluates challengers through that minimum even if the incumbent already passed every validation row. The acceptance gate still requires better validation performance and protects previously passing critical rows. The holdout runs after search finishes. [Multi-task three-round results](results/2026/11-18/gen-3660-multi-task-prompt-improvement.md)

Version 6 supports up to six rounds and six rule edits. Set `selection` to `strict` for exact-score search or `field-guided` to accept a gain in correctly matched fields when the exact validation score is tied. Both settings preserve passing critical rows. Holdout scores still require an exact match on every field. Provide `tokenCaps` with integer `candidate` and `reflection` output limits from 32 to 2,048. Each round records the incumbent score, candidate scores, critical row regressions, and each selection decision.

#### Protect holdout rows by source identity

Version 6 and later plans can carry `dataClassification`. Include
exactly one entry for every row ID in the campaign. This example shows
the entry for `test-1`.

```json
{
  "dataClassification": {
    "schema": "open-evals-improvement-data-classification-v2",
    "rows": {
      "test-1": {
        "source": {
          "datasetId": "fixtures/airport-operations",
          "revisionSha256": "<reviewed source revision digest>",
          "rowId": "gate-017"
        },
        "groupId": "airport-operations:gate-delay-017",
        "generationMode": "synthetic_output",
        "sourceProvenance": "synthetic",
        "qualityRole": "holdout",
        "evidenceRole": "evaluated_subject",
        "sensitivity": "internal"
      }
    }
  }
}
```

Keep the original dataset ID and source row ID through copies,
format conversions and source revisions. Take the revision digest from
the reviewed input artifact. The worker binds all three fields to the
approved campaign plan. The dataset ID and source row ID identify the
same case across revisions, even when its campaign ID or input changes.

Assign the same `groupId` to related inputs, such as paraphrases of one case
or variants derived from one original fixture. Use a stable ID across
datasets and revisions. Every row in a grouped campaign needs an ID, and
all rows sharing an ID must belong to a single split. Version 1
classifications continue to protect individual source rows. Group
protection applies to campaigns that carry version 2 classification.

Use `generationMode` for `live_generated`, `replayed_output`,
`synthetic_output` or `imported_observation`. The quality role must
match the row's `train`, `validation` or `holdout` split. The evidence
role must be `evaluated_subject` because the entry describes the
target input. The classified optimizer path accepts `curated`,
`synthetic` and `public_benchmark` sources with `public` or `internal`
sensitivity. Keep the reviewed lineage from ingestion with the plan.

The registry checks the classification before dispatch, and offline
replay checks the same plan. The worker keeps the classification in
the evidence artifact, outside the model call payloads. A study of
different optimizer policies requires identical classified cohorts
across arms.
[Continue a classified campaign](prompt-ab-experiments.md#start-the-next-campaign-from-ab-evidence) ·
[Prepare cohorts from verified fixtures](datasets-and-benchmarks.md#prepare-classified-optimizer-cohorts) ·
[Portable verification](results/2026/11-27/optimizer-cohort-provenance/README.md) ·
[Historical Evals v4 data classification requirement](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891)

#### Explore combinations with beam search

Set `"version": 9`, `"search": {"algorithm": "beam", "width": 2}`
and `"reflection": false` on a version 6 or 7 plan. Width can be 2–4.
The runner starts with the baseline and expands each retained prompt by
appending one authored edit. It evaluates each distinct prompt on validation
and discards branches that regress a passing critical row in their parent.
The frontier can retain tied or lower-scoring branches so a combination
can improve even when its individual edits do not.

To become the incumbent, an arm must improve under the selected policy
and preserve all critical rows the incumbent passes. The runner records
each arm's parent hash and the frontier before and after each round.
Validation finishes before the baseline and selected prompt are evaluated
on holdout. A holdout critical regression blocks qualification.

Use the same CLI or HTTP registry as for other improvement plans. The
maximum of 256 logical calls includes validation for the baseline and all
allowed expansions, plus both holdout evaluations. An optional `component`
keeps the surrounding prompt fixed. A qualified artifact can seed a
[prompt A/B comparison](prompt-ab-experiments.md).
[Compare search policies on paired holdout cases](system-worker.md#compare-two-optimizer-policies-on-the-same-cases)

#### Combine authored edits with genetic search

Set `"version": 10`, `"reflection": false` and
`"search": {"algorithm": "genetic", "population": 2, "offspring": 3, "seed": 7}`.
Use the same prompt, data splits and optional component scope as for beam
search. Population size ranges from 2 to 4. Later generations evaluate
up to 1–12 offspring per generation. The seed is an unsigned 32-bit
integer that fixes the proposal order.

The first generation evaluates each authored edit separately. Later
generations recombine the edit sets of two retained parents and mutate
one parent's edit set by adding or removing one edit. A child's edits
render in the order declared in the plan. For a component campaign the
surrounding text stays fixed. The runner evaluates each distinct prompt
once per split and protects every critical validation row passed by the
incumbent or a parent. It records each child's operation, parent prompt
hashes, edit mask and selection decision.

The call ceiling covers one baseline validation, every initial edit,
the offspring limit in every following generation and two holdout
evaluations. A campaign may reserve at most 256 logical calls. Register
genetic, beam and greedy campaigns over the same cases to compare them in
an [optimizer study](system-worker.md#compare-several-optimizer-policies).
Holdout starts after selection and retains the ordinary critical-row gate.
A qualified result can prepare an A/B experiment and a version 10 plan
can continue it using the retained report.
[Genetic search verification](results/2026/11-22/genetic-prompt-search/verification.json)

#### Explore complementary candidates with Pareto reflection

Use plan version 11 with `reflection: true` and this search policy.

```json
{"algorithm":"pareto-reflection","parents":2,"seed":27}
```

The first round scores edits, if supplied, and one reflection of the baseline.
Later rounds reflect on up to three distinct parents in parallel. The algorithm
keeps candidates that lead on at least one validation row and removes
candidates that another prompt matches on every row and beats on some row.
With `selection: "strict"`, row scores are exact passes. With
`selection: "field-guided"`, row scores are the counts of matching fields.
The seeded draw weights parents by the number of validation rows they lead.
The reflection receives training examples, expected values and observable
outputs. Validation scores control parent selection. The holdout runs after
the search selects one challenger.

Each candidate must preserve the passing critical rows of its parent and the
incumbent. The incumbent changes only when the candidate improves the
configured validation score. Held-out qualification requires a gain in exact
passes and zero critical regressions against the original baseline. When a
plan defines a component, every proposal preserves the surrounding prompt.

Plans can supply zero to six authored edits. The worst-case call budget covers
baseline validation, validation of each authored edit, training and validation
for every allowed reflection plus its optimizer call, and both holdout arms.
The first round uses one parent. The total ceiling is 256 logical calls.
The report records the seed, the candidates' winning row IDs, sampled parents,
reflected proposals and acceptance or rejection decisions. Offline verification
repeats the search against the saved responses.

Run through `scenario improve` with the plan file or register it for the
[system worker](system-worker.md#serve-prompt-improvement-campaigns).
Use an [optimizer study](system-worker.md#compare-several-optimizer-policies)
with the same data, prompt, runtime and budget to compare it with another
search policy. A qualified result can seed a [prompt A/B experiment](prompt-ab-experiments.md).
The built-in policy adapts instance-wise parent selection and reflection from
the [GEPA paper](https://arxiv.org/html/2507.19457v2#S3.SS1).
[Historical optimization requirement](https://app.notion.com/p/3aea1ee8bd0680859e7cee9846b5e891) ·
[Pareto reflection verification](results/2026/11-24/pareto-reflection/verification.json)

A live supplied-plan run selected a prompt after one round and passed two of three holdout rows. The recorded baseline replies contained the correct values in prose. The selected prompt satisfied the JSON format but used the wrong value on the critical travel row. The archived result reproduced offline without provider calls. [Live supplied-plan results](results/2026/11-18/gen-3660-prompt-improvement-live-v3.md)

Use `scenario audit-judges <run-directory> <jev-report> <new-report>` to compare a verified campaign's original grades, repeat verdicts, and recorded Jev cascade outcomes. The command verifies the shared journal and emits review flags for unstable repeats or disagreements without sending provider requests or replacing grades.

Add `--reference-labels <file>` to compare the recorded verdicts against criterion annotations. Each annotation must match the scenario and transcript hashes and cite valid evidence turns. A case with missing task input contributes to the coverage count. Agreement uses the cases with enough input to apply every criterion. [Reference audit](results/2026/11-18/gen-3660-judge-reference.md)

### Optimize a prompt component

Version 7 adds a `component` object to the version 6 plan. Set `id`, an
`objective`, and `start` and `end` to the UTF-16 offsets of the
editable text in `prompts.baseline`. Each rule edit appends to the current
component. Reflection receives the component, objective and training
diagnostics. The runner inserts every proposal into the same full prompt
and evaluates it with the original text before and after the component.

A replacement must be nonempty and fit within 2,500 UTF-8 bytes. A proposal
with an instruction component header, invalid Unicode or a size beyond the
campaign limits is recorded as `invalid_component` before validation.
The full compiled prompt is limited to 16 KiB. The same critical-row,
holdout and replay checks apply. The selected component is available under
`result.component` in the worker artifact and under `component` in the
CLI's `results.json`.

Use the [saved request endpoint](workspace-improvement-runs.md#prepare-a-component-execution-plan)
to derive the offsets and source fingerprint from a saved prompt version.

### Criterion-based judge

Add `--judge-protocol criteria-v4` to a new `scenario demo` plan to use numbered transcript lines as evidence. The judge marks each criterion as `met`, `missed`, or `input_missing` and submits at least one distinct line ID. The engine resolves IDs to the exact source text and rejects unknown or duplicate IDs. It derives the score from the share of criteria met. Every criterion must be met to pass. Use `verdict.inputMissing` to identify runs with insufficient source facts.

The previous `criteria-v1` version records message indices. The experimental `criteria-v2` version checks model-supplied quotes verbatim. In a live rejudge of the same archived finance trace, the quote version rejected all four responses because the judge rewrote parts of the source excerpts. The numbered-line version verified all four citations. [Citation calibration](results/2026/11-18/gen-3660-criterion-citations.md)

With `--calibrate`, all repeats must agree on the case outcome and on every criterion to meet the agreement threshold. Replay checks the exact rubric, transcript and recorded judge instructions, then resolves each citation again. Recovery requires the same judge protocol. The default for `scenario demo` uses the original holistic verdict, which the Jev calibration command accepts. [Criterion-based judge verification](results/2026/11-18/gen-3660-criterion-judge.md)

### Rejudge frozen transcripts

Run `scenario rejudge <source-directory>` to preview the judge-only plan. Add repeated `--run-id <id>` options to select cases. The command verifies the archived case outcomes and seals the original rubric, transcript and judge configuration in a new plan. It applies `criteria-v4` with Claude Haiku 4.5 via Gateway by default. Use `--judge-protocol`, `--judge`, and `--budget-usd` to adjust the plan.

```sh
node --env-file="$HOME/.config/gen-3660/provider.env" apps/cli/bin/open-evals.mjs \
  scenario rejudge <source-directory> --budget-usd 5 --execute --out <new-directory>
node apps/cli/bin/open-evals.mjs scenario rejudge <new-directory> --replay
```

The run records one initial judgment and three repeats per selected case. Replay checks the source fingerprints, receipt journal and verdicts without provider access. The earlier numbered-line protocol `criteria-v3` permits up to six lines per criterion. The v4 protocol accepted the longer citation lists observed in the finance and legal transcripts. [Frozen industry rejudge](results/2026/11-18/gen-3660-frozen-industry-rejudge.md)

The November 18 model refresh uses `--judge anthropic/claude-haiku-5.5`. For a Jev calibration with explicit versions, pass `--jev-model typesafe-ai/jev-1.14.0 --fallback-model gpt-6.2-sol` to `scenario calibrate-jev`. The receipt records both requested model IDs and identifies the model that judged each row. [Model refresh](../../lab/docs/results/2026/11-18/gen-3660-model-release-refresh.md)

The expanded November 18 campaign uses 12 scenarios. Three are the original cases and nine add thresholds, conflicting sources, missing facts, and clock or rounding boundaries. The fixture was sealed before the matrix ran. Reuse the case IDs and model IDs in the design receipt to reproduce a shard. [Sealed scenario suite](results/2026/11-18/gen-3660-expanded-scenarios.json) · [Expanded campaign](../../lab/docs/results/2026/11-18/gen-3660-expanded-campaign.md)

## GEN-3660 evidence

- The original Gateway run completed seven full traces and interrupted two. The first parser rejected fenced JSON. Replay scored the seven preserved traces. Two scoped recovery runs ultimately scored the remaining two combinations. [Original replay](results/2026/11-17/gen-3660-gateway-industry-replay.json) · [Completed recovery](results/2026/11-17/gen-3660-gateway-industry-recovery-v2/results.json)
- The OpenAI Agents SDK scored nine combinations across three models and three industries. Seven passed. Replay reverified all nine traces and their 27 calibration responses. Six of nine judge traces met the repeated-score agreement and range thresholds. [OpenAI runs](results/2026/11-17/gen-3660-openai-industry-demos/results.json) · [Calibration replay](results/2026/11-17/gen-3660-openai-industry-calibration-replay.json)
- Three later OpenAI judge runs required the evidence tool. Each judge accessed the transcript before returning its verdict. [Agent Judge results](results/2026/11-17/gen-3660-agent-judge-tool/results.json) · [Evidence tool events](results/2026/11-17/gen-3660-agent-judge-tool/events.jsonl)
- Jev scored nine archived traces. Three escalated through the fallback judge. [Cascade receipt](results/2026/11-17/gen-3660-jev.json)
- The paired audit flagged four traces for review. For GPT-4.1 mini, the air transport decision was consistently negative but had a 13-point spread. The GPT-5 mini air transport repeats agreed at 96, while the cascade returned a failing verdict. The GPT-5.4 mini legal and air transport cases showed mixed repeat verdicts and cascade disagreement. The audit does not establish which judge was correct. [Judge audit](results/2026/11-18/gen-3660-judge-audit.json)
- The live prompt lab evaluated five variants. Its selected prompt passed all four held-out invoice cases against zero for the starting prompt. This measures the prescribed output contract on four synthetic cases. [Optimization results](results/2026/11-17/gen-3660-prompt-improve-recovery/results.json)
- The five-model Gateway run used the criterion-based judge on all three v2 scenarios. All 15 cases passed, and offline replay verified all 45 repeated judgments. [Five-model Gateway industry demo](results/2026/11-18/gen-3660-gateway-model-matrix.md)
- The v3 exception cases produced 14 passes out of 15. The finance miss held across all three repeated judgments. Trace inspection found that the judge cited the earlier answer for a value from the final answer. [Gateway v3 exception cases](results/2026/11-18/gen-3660-gateway-model-matrix-v3.md)
- The scenario engine exercised both target adapters with simulated drivers. The test verifies session reuse across turns, the user messages visible to the target, Realtime metadata handling, and cleanup after cancellation. [Local adapter checks](../tests/unit/scenario-run.test.mjs)
- A separate local check ran the scenario engine through the Phone QA Realtime adapter with simulated WebSocket events. It retained both response IDs, token counts, and all four transcript messages, and closed the shared session after grading. [Socket fixture checks](../../realtime-qa/test/transports.test.mjs)

[Notion brief](https://app.notion.com/p/41ba1ee8bd0680e3889dcc61a28a0df5) · [iBot scenario reference](https://github.com/alvarovillalbaa/ibot-qa-ops/blob/main/agents/check-in/scenarios/v3/happy-paths.yaml) · [Agent-as-a-Judge paper](https://arxiv.org/abs/2410.10934) · [Jev-as-a-Judge paper](https://arxiv.org/abs/2609.26550)
