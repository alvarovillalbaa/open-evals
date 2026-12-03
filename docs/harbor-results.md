# Evaluate archived Harbor jobs

Open Evals applies its suite gates to verifier rewards from a completed
Harbor job. Harbor stores the job summary and lock at the job root and
writes each final trial result and lock in its own subdirectory. Open Evals
accepts job lock schema 2 with trial lock schema 1, as written by Harbor
0.20, and job lock schema 3 with trial lock schema 2, as written by Harbor
0.22. Keep the archive in the benchmark's authorized storage boundary.
[Harbor 0.20 lock models](https://github.com/harbor-framework/harbor/blob/v0.20.0/src/harbor/models/job/lock.py) ·
[Harbor job writer](https://github.com/harbor-framework/harbor/blob/v0.22.0/src/harbor/job.py) ·
[Trial result contract](https://github.com/harbor-framework/harbor/blob/v0.22.0/src/harbor/models/trial/result.py)

## Run native controls with shared setup

For a Linux task that ships an approved setup script in its environment
directory, use the bundled
[setup agents](../python/open_evals_engine/examples/harbor_setup_agents.py)
with Harbor 0.22. Both agents run the script inside the task container under
Harbor's no-network policy. The Oracle then invokes the original solution.
The no-op leaves the initialized workspace for the original verifier.

Set `task_directory` to the absolute path of the approved task and
`plugin_directory` to the directory containing the setup agents. Set
`jobs_directory` to a private output directory. Prepare the task's approved
image in an isolated Docker host before running either control.

```sh
PYTHONPATH="$plugin_directory" harbor run --path "$task_directory" --env docker \
  --agent harbor_setup_agents:SetupNop --ak setup_script=setup.sh \
  --n-concurrent 1 --jobs-dir "$jobs_directory" --job-name initialized-nop

PYTHONPATH="$plugin_directory" harbor run --path "$task_directory" --env docker \
  --agent harbor_setup_agents:SetupOracle --ak setup_script=setup.sh \
  --ak "task_directory=$task_directory" --n-concurrent 1 \
  --jobs-dir "$jobs_directory" --job-name initialized-oracle
```

Import each job directory with `harbor-job-source`. Use the native locked
task name and each trial's recorded `agent_info` when building the plans.
Evaluate the verifier rewards even when Harbor exits successfully.
The lock binds the task bytes and the resolved Harbor configuration.
Retain the Docker image digest separately when using a local image tag.
[Native Docker verification](results/2026/11-26/harbor-native-controls/README.md)

### Initialize packaged fixtures in a multi-task job

For tasks that carry setup inputs in their `environment/` directories, use
the bundled setup agent with explicit filenames in the managed job's
`agents` array.

```json
[{
  "import_path": "harbor_setup_agents:SetupOracle",
  "kwargs": {"setup_script": "setup.sh", "stage_files": ["fixture.json"]}
}]
```

The agent uploads the named setup script and companion files from each
trial's own task package. Files excluded by Harbor's package rules are
rejected. The agent runs setup inside the network-disabled container and
removes the staging directory before running Harbor's native reference
solution. It resolves that solution from the active task, so one managed
job can cover several task directories.

Use `harbor_setup_agents:SetupNop` with the same setup options for the
no-op control. The grading draft's agent names are
`open-evals-setup-oracle` and `open-evals-setup-nop`, both version `1.0.0`.
Keep separate approvals for the two controls. The managed runner loads
the bundled agents from its own worker archive. To use a script that
the image already makes available, omit `stage_files`. An explicit
absolute `task_directory` still binds the oracle to one task.

## Approve a task catalog before running Harbor

Assign stable IDs to the reviewed task directories. With Harbor 0.22
installed in your operator's Python environment, run the collector
from the Open Evals checkout or the extracted worker archive. It uses
Harbor's package digest for each task, including the instructions,
environment, verifier, solution and steps that Harbor packages. The
catalog contains stable IDs, lock names and digests. Task files stay
in the benchmark owner's storage.
[Harbor task package digest](https://github.com/harbor-framework/harbor/blob/v0.22.0/src/harbor/publisher/packager.py#L76-L89)

```json
{
  "schema": "open-evals-harbor-task-selection-v1",
  "tasks": [{ "id": "confirm-arrival", "path": "support/confirm-arrival" }]
}
```

Paths are relative to the approved task root. The lock name defaults
to the directory basename. Set `task_name` explicitly when the
execution environment stages the task under a different approved
name. Stable IDs and lock names must each be unique.

```sh
"$harbor_python" -I -B python/open_evals_engine/examples/harbor_task_catalog.py \
  --root "$task_root" selection.json > catalog.json
open-evals system harbor-catalog-pin catalog.json --out approved-catalog.json
```

Retain the reviewed `catalogFingerprint` independently before running
Harbor. Once Harbor resolves the job lock, use the draft from the next
section and supply the catalog and its previously retained fingerprint.
Approval requires the same ID, lock name and digest for each selected
task. Keep the returned plan and its fingerprint for grading.

```sh
jq -n --slurpfile draft draft.json --rawfile lock "$job_lock" \
  --slurpfile catalog approved-catalog.json --arg pin "$approved_catalog_fingerprint" \
  '{draft: $draft[0], jobLock: $lock, catalog: $catalog[0].catalog, expectedCatalogFingerprint: $pin}' |
  open-evals system harbor-lock-plan - --out approved-plan.json
```

The authenticated system worker exposes the same operations at
`POST /v1/harbor/results/catalog-pin` and
`POST /v1/harbor/results/lock-plan` when started with `--harbor`.
[Archived native verification](results/2026/11-27/harbor-task-catalog/README.md)

## Run an approved local Harbor job

Use a native Harbor 0.22.0 job configuration with explicit local tasks,
the Docker environment, and verification enabled. Run in the directory
where the configuration's task paths resolve. Keep reviewed task inputs
immutable and use approved Docker images. The managed runner is included
in the portable worker archive.

First retain the SHA-256 of the reviewed configuration and the approved
catalog fingerprint. Resolve the native job lock and review the resulting
managed plan before starting the trials.

```sh
runner=python/open_evals_engine/examples/harbor_managed_job.py
"$harbor_python" -I -B "$runner" plan \
  --config "$job_config" --expected-config-sha256 "$config_sha" \
  --draft "$draft" --catalog "$approved_catalog" \
  --expected-catalog-fingerprint "$catalog_pin" > managed-plan.json
```

Retain the reviewed `managedPlanFingerprint` for the launch. It binds
the exact configuration bytes, the catalog and the resolved lock-based
grading plan. Set `OPEN_EVALS_PYTHON` to the engine interpreter and choose
a new job directory under an existing parent.

```sh
"$harbor_python" -I -B "$runner" run \
  --config "$job_config" --expected-config-sha256 "$config_sha" \
  --draft "$draft" --catalog "$approved_catalog" \
  --expected-catalog-fingerprint "$catalog_pin" \
  --expected-managed-plan-fingerprint "$managed_pin" \
  --job-directory "$job_directory" > managed-result.json
```

Harbor resolves the lock again. Open Evals checks it before Harbor queues
trials, then uses the saved native job and trial locks to grade the
result. The output includes the job ID, the approved plan and the graded
record. A completed grade that fails the threshold returns exit 3.
Keep the job directory for audit and offline replay. Each launch claims
its directory once so retrying the same path preserves the original
job.
[Native managed execution verification](results/2026/11-27/harbor-managed-execution/README.md)

### Dispatch a registered job from a private worker

An operator can register a managed plan to dispatch through the system
worker. Keep its registry beside the approved job configuration, draft,
catalog receipt and task directories. Use the managed preparation above
to obtain the two fingerprints. Record the SHA-256 of each input file.

```json
{
  "schema": "open-evals-harbor-execution-registry-v1",
  "jobs": [{
    "id": "support-control",
    "config": "config.json",
    "configSha256": "<sha256>",
    "draft": "draft.json",
    "draftSha256": "<sha256>",
    "catalog": "approved-catalog.json",
    "catalogSha256": "<sha256>",
    "catalogFingerprint": "<sha256>",
    "managedPlanFingerprint": "<sha256>",
    "timeoutMs": 90000
  }]
}
```

Use a dedicated execution host with the approved Docker environment.
Set `OPEN_EVALS_HARBOR_PYTHON` to the absolute path of the interpreter with
Harbor 0.22.0. Set `OPEN_EVALS_PYTHON` to the interpreter with the approved
engine wheel. Keep the registry and task inputs read-only for the worker
and the jobs directory private, writable and durable across restarts.
Start with the worker token in `OPEN_EVALS_SYSTEM_TOKEN`.

```sh
./apps/cli/bin/open-evals.mjs system serve --harbor \
  --distribution-pin engine-pin.json --harbor-registry registry.json \
  --harbor-jobs "$jobs_dir"
```

Clients use the system worker origin and token. `open-evals workers
harbor-list` returns the registered IDs and approved plan fingerprints.
Choose a fresh lowercase UUID and save a request with `executionId`,
`registrationId` and the independently approved `managedPlanFingerprint`.

```sh
open-evals workers harbor-start request.json
open-evals workers harbor-status request.json
open-evals workers harbor-sources request.json --out approved-run.json
```

The same operations use authenticated `GET /v1/harbor/executions/registrations`
and `POST /v1/harbor/executions/{start,status,sources}`. Start returns a
durable reservation while Harbor runs asynchronously. The worker hashes
the approved files again at dispatch and checks the resolved Harbor lock
before queuing trials. `--max-runs` bounds concurrent Harbor launches in
the worker. A busy worker returns 503 before admitting another job.

Repeating the same request returns the current state or the saved receipt
once the claim commits.
Reusing its UUID with different approval fields returns 409. A terminal
grade returns `completed` with `record`; a runner error returns `failed`.
After an interruption, a reservation without a receipt may report
`outcome_unavailable`. It stays reserved for operator reconciliation.
The CLI returns exit 3 for an unsuccessful terminal grade, a failed
runner or an unavailable outcome. Source export verifies the archived
bytes against the saved result pin and produces the input for
[comparing two jobs](#compare-two-jobs).
[Native worker verification](results/2026/11-28/harbor-worker-dispatch/README.md)

### Dispatch an approved job from a workspace

Point the control plane at the registered execution worker with
`OPEN_EVALS_HARBOR_WORKER_ORIGIN` and `OPEN_EVALS_HARBOR_WORKER_TOKEN`.
The operator supplies `OPEN_EVALS_HARBOR_GRANTS` as a JSON array. Each
entry contains `workspaceId`, `actorId`, `executionId`, `registrationId`
and the approved `managedPlanFingerprint`. Use a fresh execution UUID
for each approval. Keep the worker token on the server.

The approved actor needs an admin session and `evals:write` to start.
The same actor can read and export the run with `evals:read`. Use the
worker request fields `executionId`, `registrationId` and
`managedPlanFingerprint` in `request.json`.

```sh
open-evals system workspace-harbor-start --file request.json
open-evals system workspace-harbor-status --file request.json
open-evals system workspace-harbor-sources --file request.json --out approved-run.json
```

The workspace routes are `POST /api/v1/harbor-runs`,
`GET /api/v1/harbor-runs/{executionId}` and
`GET /api/v1/harbor-runs/{executionId}/sources`. The workspace reserves
the public ID before dispatch and uses a separate internal worker ID.
After a lost start response, a retry only reads the worker's existing
reservation. A run with uncertain delivery remains `outcome_unavailable`
until the configured worker can prove its state. Terminal receipts are
saved in PostgreSQL. Export requires the original worker origin and
checks the source and plan pins against the terminal receipt.

Use the source files in [Compare two jobs](#compare-two-jobs), then
[save the comparison in the workspace](#save-a-comparison-in-a-workspace)
to check it as release evidence. [Local workspace verification](results/2026/11-28/workspace-harbor-dispatch/README.md)

## Prepare a plan from a resolved Harbor lock

Use the resolved Harbor job `lock.json` from an authorized benchmark
workspace or a retained reference run. Supply the independent catalog
when a review pinned the task inputs. Map each native `TaskLock.name`
to your stable task ID. The task name in the trial result can differ
from this lock identity. [Harbor lock and task identity](https://github.com/harbor-framework/harbor/blob/v0.22.0/src/harbor/models/job/lock.py#L559-L591)

Save a draft with the suite's reward policy and task IDs.

```json
{
  "schema": "open-evals-harbor-lock-draft-v1",
  "suite_id": "support-sandbox",
  "dataset": "support-fixtures",
  "agent": { "name": "oracle", "version": "1.0.0", "model_info": null },
  "reward": { "key": "reward", "minimum": 1 },
  "task_pass_rate": 100,
  "tasks": [{ "id": "confirm-arrival", "task_name": "support/confirm-arrival" }]
}
```

```sh
jq -n --slurpfile draft draft.json --rawfile lock /private/reviewed/lock.json \
  '{draft: $draft[0], jobLock: $lock}' |
  open-evals system harbor-lock-plan - --out approved-plan.json
jq '.plan' approved-plan.json > plan.json
```

Review and retain `approved-plan.json`. Its `planFingerprint` is the
value to use as `expectedPlanFingerprint` when grading. The version 2
plan derives each task's `task_digest` and trial count from the lock.
It pins the lock's Harbor metadata, scheduler and retry settings, and
all resolved trial entries. The lock fingerprint survives a change in
formatting, creation timestamp, trial order or the order of retry
exception sets under Harbor job lock schema 3. The separate archive
fingerprint still binds the original file bytes.

Version 2 grading requires a complete lock archive. Each standalone trial
lock must match the job lock. A different resolved job fingerprint or
ambiguous task identity blocks grading. Setup-only, regrade and
verifier-disabled plans are rejected. Launch Harbor through the benchmark
owner's approval process.

## Approve a version 1 plan

Prepare a plan using the task checksums from the reviewed Harbor task
directories. Harbor 0.22 computes `task_checksum` over the task directory.
Use the checksums recorded by the Harbor tooling for those exact inputs.
Use your own stable task IDs across jobs. Pin the agent's name and version,
and its model and provider when present. Set `model_info` to `null` for an
agent that records no model. [Harbor task checksum](https://github.com/harbor-framework/harbor/blob/v0.22.0/src/harbor/models/task/task.py#L187-L201)

```json
{
  "schema": "open-evals-harbor-plan-v1",
  "suite_id": "support-sandbox",
  "dataset": "support-fixtures",
  "agent": { "name": "oracle", "version": "1.0.0", "model_info": null },
  "reward": { "key": "reward", "minimum": 1 },
  "task_pass_rate": 100,
  "tasks": [{
    "id": "confirm-arrival",
    "task_name": "confirm-arrival",
    "task_checksum": "<64 lowercase hexadecimal characters>",
    "trials": 2
  }]
}
```

## Pin a completed archive

Import a completed Harbor directory using its original job and trial
files. Use a private output file because this step retains the exact
results and configuration, including whitespace.

```sh
open-evals system harbor-job-source "$job_directory" --out sources.json
open-evals system harbor-plan plan.json --out plan-pin.json
open-evals system harbor-source-pin sources.json --out source-pin.json
```

Review and retain both fingerprints. Directory import checks that each
trial name matches its subdirectory. The locked archive verifies that the
trial results carry the same job ID and that the individual trial locks
match the job lock, counting repeated trials. The source fingerprint binds
the original bytes of the job summary, job lock, and each trial result and
lock. Open Evals checks the completed job count, distinct trial IDs and
names, exact coverage of the approved tasks, each task checksum and the
observed agent identity.
[Harbor job and trial lock models](https://github.com/harbor-framework/harbor/blob/v0.22.0/src/harbor/models/job/lock.py)

Previously assembled source envelopes still accept `{job, trials}` with
the job result and trial results as JSON strings. Include `jobLock` as a
JSON string and `trialLocks` keyed by trial UUID to verify the resolved
inputs. Use the CLI for directory import and send the resulting envelope
to the worker when using the HTTP API.

## Evaluate and replay

```sh
jq -n --slurpfile plan plan.json --slurpfile p plan-pin.json \
  --slurpfile sources sources.json --slurpfile s source-pin.json \
  '{plan: $plan[0], expectedPlanFingerprint: $p[0].planFingerprint,
    sources: $sources[0], expectedSourceFingerprint: $s[0].sourceFingerprint}' > run.json
open-evals system harbor-run run.json --out report.json
jq --slurpfile report report.json 'del(.plan) + {record: $report[0]}' run.json |
  open-evals system harbor-verify -
```

A task passes when every planned trial has the named numeric reward and
meets its minimum. The native suite then applies the required percentage
of passing tasks. A missing reward or an exception makes the Harbor
report a hard failure, even when the rate of passing tasks meets the
threshold. Use the Harbor report's top-level `decision` for gating. The
embedded native suite reports the task pass-rate gates. The CLI writes
the report and exits 3 for a failed run.
The report retains stable task IDs, trial IDs, statuses, selected rewards,
file hashes and the suite gates. Keep the source archive separately for
verification. Trial configurations, local paths, exception text and
trajectories stay in the source archive.

## Compare two jobs

Use `harbor-compare` to gate a candidate job against a baseline. Both jobs
need complete lock archives and plans of the same version. Use the same stable task IDs, task bytes,
number of trials per task, reward criterion and task pass-rate threshold.
The comparison checks that the locked environment, verifier, timeouts,
skills and other resolved trial settings match for each task. It allows
changes in the primary agent configuration and the local task directory.
Each job has its own source pin and may have a different agent identity.
Version 2 also requires the same locked Harbor build, scheduler and retry settings.
Harbor 0.22 serializes retry exception sets as arrays. The comparator
accepts equivalent members in a different order while each source pin
still binds the original array bytes.
[Harbor trial lock fields](https://github.com/harbor-framework/harbor/blob/v0.22.0/src/harbor/models/job/lock.py)

Save the inputs from [Evaluate and replay](#evaluate-and-replay) as
`baseline-run.json` and `candidate-run.json`. Create and review a comparison
plan with the independently retained pins for both jobs. Use a private
working directory since `compare.json` contains both source archives.

```sh
jq -n --slurpfile before baseline-run.json --slurpfile after candidate-run.json '
  def pins: {expectedPlanFingerprint, expectedSourceFingerprint};
  {schema: "open-evals-harbor-comparison-plan-v1",
   baseline: ($before[0] | pins), candidate: ($after[0] | pins),
   maximumRegressionRate: 5}
' > comparison-plan.json
open-evals system harbor-comparison-plan comparison-plan.json --out comparison-pin.json

jq -n --slurpfile plan comparison-plan.json --slurpfile pin comparison-pin.json \
  --slurpfile before baseline-run.json --slurpfile after candidate-run.json '
  {plan: $plan[0], expectedComparisonFingerprint: $pin[0].comparisonFingerprint,
   sources: {baseline: ($before[0] | {plan, sources}), candidate: ($after[0] | {plan, sources})}}
' > compare.json
open-evals system harbor-compare compare.json --out comparison.json
jq --slurpfile report comparison.json 'del(.plan) + {record: $report[0]}' compare.json |
  open-evals system harbor-comparison-verify -
```

The regression rate is the percentage of baseline-passing tasks that
failed in the candidate. An improvement on another task does not offset
a regression. When the baseline has no passing tasks the rate is null
and the candidate's absolute gate still applies. A task without a valid
reward on either side makes the comparison fail and the rate becomes
null. A comparison also fails if the candidate misses its absolute gate
or the rate exceeds the approved maximum. The CLI writes the report and
exits 3 for a completed failure. Verification accepts either decision and
rebuilds both run fingerprints from the original archives.

## Require a Harbor comparison in a release

Route the change to the shared `suite_id` from the two Harbor run plans.
In the [v2 release evidence plan](release-comparison.md#check-the-release-evidence-required-by-a-change),
add that target to `comparison_plans` with `kind: "harbor"` and set
`plan_fingerprint` to the approved `comparisonFingerprint` from
`harbor-comparison-plan`. The release can require other comparisons and
holdout calibrations in the same plan.

Under the same target in `comparisons`, supply the `harbor-compare`
report as `record` and both original `sources` from `compare.json`.
Each of `sources.baseline` and `sources.candidate` contains its job `plan`
and `sources` with the original lock and result files. Set
`expected_plan_fingerprint` to the approved comparison pin and
`expected_record_fingerprint` to the independently retained report
`fingerprint`. Keep the completed evidence packet in a private directory.

```sh
open-evals engine release-evidence-check completed-evidence.json \
  --system-verifier "$(command -v open-evals)" --out evidence-report.json
```

Configure the Python worker with the same `--system-verifier` to check
the packet via authenticated `POST /v1/release/evidence/check`. The gate
replays both archives, checks the suite and pins, and returns a compact
report. Required evidence that is missing or has a failing decision
blocks the release and the CLI exits 3 with a report. Invalid evidence
returns HTTP 422. Harbor task IDs and the verified evidence fingerprints
participate in release calibration overlap checks.
[Installed worker and CLI verification](results/2026/11-28/harbor-release-gate/README.md)

### Save a comparison in a workspace

Save the comparison entry described above as `harbor-evidence.json`.
It contains `record`, `sources`, `expected_plan_fingerprint`, and
`expected_record_fingerprint`. Keep the independent comparison pins and
choose a UUID for the saved comparison. The destination workspace uses
its configured `OPEN_EVALS_SYSTEM_ORIGIN` and `OPEN_EVALS_SYSTEM_TOKEN`
to replay the entry on a system worker started with `--harbor`.

With an editor session, import the entry using the workspace CLI. Use a
reader or editor session to export it. `OPEN_EVALS_URL` identifies the
workspace installation and `OPEN_EVALS_SESSION_FILE` contains its session
cookie in a private file. The export command replays the recovered archive
with the locally configured `OPEN_EVALS_PYTHON` before writing it.

```sh
open-evals system workspace-harbor-comparison-import --comparison-id "$comparison_id" \
  --workspace-id "$workspace_id" --record-fingerprint "$record_pin" \
  --file harbor-evidence.json --out harbor-import-receipt.json
open-evals system workspace-harbor-comparison-export --comparison-id "$comparison_id" \
  --record-fingerprint "$record_pin" --out exported-harbor-evidence.json
```

The workspace API uses `POST /api/v1/harbor-comparisons/{comparisonId}`
with `workspaceId` and `evidenceJson`, where `evidenceJson` is the original
file contents encoded as a JSON string. The first successful import returns
201. An identical retry returns 200. Changing the bytes under the same ID
returns 409. The authenticated `GET` returns the exact evidence bytes and
their SHA-256 digest. Passing and failing comparisons can both be archived.

For a workspace release check, put `{comparisonId, expected_plan_fingerprint,
expected_record_fingerprint}` under the approved suite ID in `comparisons`.
The workspace resolves its own archive and checks both pins and the suite
before engine replay. [Workspace release check](release-comparison.md#check-release-evidence-from-a-workspace-session) ·
[Installed workspace verification](results/2026/11-28/workspace-harbor-comparison/README.md)

## Self-host the archive adapter

Start `open-evals system serve --harbor` with `OPEN_EVALS_SYSTEM_TOKEN`.
Run and verification use the native Python engine configured through
`OPEN_EVALS_PYTHON`. A dedicated Harbor worker accepts the installed
wheel pin at startup. [Verify the pinned worker](self-hosted-workers.md#verify-the-engine-wheel-at-startup)

Send the same request bodies over authenticated POST
to `/v1/harbor/results/plan`, `/lock-plan`, `/source-pin`, `/run`, `/verify`,
`/comparison-plan`, `/compare` and `/comparison-verify`.
Responses use HTTP 200 for both passing and failing reports. An invalid
approval, an incomplete job, incompatible work or a changed archive
returns HTTP 422.
One import accepts 128 trials and up to 8 MiB of source JSON, including
locks, within a 12 MiB request envelope. The two-archive comparison
accepts a 24 MiB request envelope with the same limits per archive.

Launch environments and run Harbor through the benchmark owner's approved
runtime. The Open Evals adapter evaluates saved results under its own
approval and can replay them offline with the same evidence.
[Result import verification](results/2026/11-22/harbor-result-import/verification.json) ·
[Directory and lock verification](results/2026/11-22/harbor-job-archive/verification.json) ·
[Paired comparison verification](results/2026/11-22/harbor-comparison/verification.json) ·
[Resolved workload verification](results/2026/11-22/harbor-lock-plan/verification.json) ·
[Published Harbor 0.20 archive replay](results/2026/11-22/native-harbor-archive-replay/verification.json)
