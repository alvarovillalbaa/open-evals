# Check self-hosted Open Evals workers

Last updated: 2026-12-02

Open Evals uses a Python worker for portable matrices, calibration, imports
and gym episodes. A Node worker serves registered system graphs, scenario
campaigns, prompt improvement and A/B experiment operations. Host either
worker independently when only its routes are needed.
[Engine setup](../python/open_evals_engine/README.md#self-host-the-engine-api) ·
[System worker setup](system-worker.md#serve-a-registry)

## Import the worker images offline

The December 2 candidate provides both worker roles for Linux ARM64 and
x86-64. Fresh Docker daemons restored the archives and passed authenticated
engine, gym, graph, optimizer, and archived regrading checks using the
bundled wheel. [December 2 archives and import instructions](results/2026/12-02/current-worker-images/README.md)

The Build 81 Docker archives include both worker roles and the pinned
Python wheel for Linux ARM64 and x86-64. Verify the selected archive before
using `docker image load`. The installation check covers dedicated Harbor
verification, release replay, graph study recovery and calibrated gym
studies across separate workers.
[Build 81 archives and verification](results/2026/11-28/build81-harbor-images/README.md)

Earlier worker releases are also available.
[Build 80 journal recovery archives](results/2026/11-28/journaled-worker-images/README.md) ·
[Build 80 archives and calibrated gym studies](results/2026/11-27/build80-offline-images/README.md) ·
[Build 79 archives and graph suite early stopping](results/2026/11-27/build79-offline-images/README.md) ·
[Build 78 archives and v7 Clous release replay](results/2026/11-27/build78-offline-images/README.md) ·
[Build 72 archives and installation check](results/2026/11-27/build72-offline-images/README.md) ·
[Build 71 archives and wheel-bound release replay](results/2026/11-27/build71-offline-images/README.md) ·
[Build 68 archives, ranking and shutdown checks](results/2026/11-27/build68-offline-images/README.md) ·
[Build 67 archives](results/2026/11-27/build67-offline-images/README.md) ·
[Build 64 archives](results/2026/11-27/build64-offline-images/README.md)

## Build the headless container images

Use the shared Dockerfile to build separate `engine` and `system` images.
Prepare a private build context called `release` containing these files.

| Path | Input |
| --- | --- |
| `open-evals-workers.tar.gz` | Reviewed worker archive |
| `engine-pin.json` | Wheel pin from the same engine release |
| `wheel/*.whl` | One wheel that matches the pin |
| `apks/*.apk` | Signed Alpine 3.23 runtime packages for the target architecture, including Python, pip and Node |
| `SHA256SUMS` | Independently retained digest list in the order below |

To prepare `release` from a sealed headless archive, supply its approved
SHA-256, the pinned Alpine package catalog and the directory that holds those
APKs. `prepare-worker-image` verifies the archive, the embedded wheel and pin,
and the package bytes for the selected architecture. Use a new directory for
`release` and retain the reported `releaseManifestSha256` as `manifest_sha`.

```sh
python3.12 scripts/export-engine-wheel-context.py prepare-worker-image \
  --headless "$headless" --headless-sha256 "$headless_sha" \
  --platform "$platform" --apk-catalog "$apk_catalog" \
  --apk-catalog-sha256 "$apk_catalog_sha" --apks "$apk_directory" \
  --out "$release"
```

For a manually assembled context, generate the manifest from the `release`
directory after checking the inputs against their approved digests. Retain
the manifest digest separately.

```sh
LC_ALL=C sh -c 'sha256sum open-evals-workers.tar.gz engine-pin.json wheel/*.whl apks/*.apk' > SHA256SUMS
sha256sum SHA256SUMS
```

Build on a host with Docker Buildx. Set `platform` to `linux/amd64` or
`linux/arm64`. Use the approved manifest digest and the release
directory for that platform's package set.

```sh
for role in engine system; do
  docker buildx build --load --platform "$platform" \
    --build-context release="$release" \
    --build-arg RELEASE_MANIFEST_SHA256="$manifest_sha" \
    --target "$role" -t "open-evals-$role:local" \
    "$repo/containers/headless-workers"
done
```

The build uses a digest-pinned Alpine base. Its install step runs with
network access disabled, verifies the input manifest and packaged worker
files, and checks the installer's wheel receipt. Both image targets use
the installed wheel and run as UID and GID 65532. The image installs
the verified wheel pin as root-owned and read-only so either worker
can read it regardless of the incoming file mode.
[Worker Dockerfile](../containers/headless-workers/Dockerfile) ·
[Image verification with the scenario replay CLI](results/2026/11-27/scenario-replay-probe-images/README.md) ·
[Dockerfile build options](https://docs.docker.com/reference/dockerfile/#run---network) ·
[Build 63 ARM64 verification](results/2026/11-27/headless-worker-images/README.md) ·
[Build 63 x86-64 verification under translation](results/2026/11-27/headless-worker-images-amd64/README.md)

Pass the corresponding worker token at runtime. The two entrypoints
verify the bundled wheel pin and listen on loopback. The system worker
also needs its operator-owned registry. Mount its registry and driver
files from a location readable by UID 65532, and pass `--registry`
with the mounted path. For a remote caller, place its HTTPS reverse
proxy in the worker's network namespace. The worker token is still
required through the proxy.

For a local engine smoke check, export `OPEN_EVALS_ENGINE_TOKEN` in
the invoking shell and use the approved wheel digest.

```sh
engine_container=$(docker run -d --rm --init --network none \
  --read-only --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  --cap-drop=ALL --security-opt=no-new-privileges \
  -e OPEN_EVALS_ENGINE_TOKEN open-evals-engine:local)
docker exec -e OPEN_EVALS_ENGINE_ORIGIN=http://127.0.0.1:3217 \
  "$engine_container" node /opt/open-evals/apps/cli/bin/open-evals.mjs \
  workers check engine --probe --probe-batches --wheel-sha256 "$wheel_sha"
docker stop "$engine_container"
```

### Persist the system study journal in Docker

Use a dedicated named volume for the system worker's study journal. Set
`system_image` to the tag containing journal recovery, `journal_volume` to a
new volume name, and `registry_dir` to the absolute path containing the
registry and its drivers. Initialize the journal so that UID and GID 65532
own the volume root with mode 0700.

```sh
docker volume create "$journal_volume"
docker run --rm --read-only --network none --user 0:0 \
  --cap-drop=ALL --cap-add=CHOWN --security-opt=no-new-privileges \
  --mount "type=volume,src=$journal_volume,dst=/study-journal" \
  --entrypoint /bin/sh "$system_image" -ec \
  'chmod 0700 /study-journal && chown 65532:65532 /study-journal'
```

Start the worker with a read-only root filesystem and a writable journal
mount. The worker checks private, durable writes before listening.

```sh
docker run -d --name open-evals-system --init --read-only --network none \
  --cap-drop=ALL --security-opt=no-new-privileges -e OPEN_EVALS_SYSTEM_TOKEN \
  --mount "type=bind,src=$registry_dir,dst=/registry,readonly" \
  --mount "type=volume,src=$journal_volume,dst=/study-journal" \
  "$system_image" --registry /registry/registry.json --study-journal /study-journal
```

Reuse the same journal volume and mount path when replacing the container.
Keep the volume in the study evidence boundary because it stores original
checkpoints and terminal archives. The example uses an isolated network for
loopback tests. For workspace traffic, use the worker's HTTPS proxy and the
same journal-backed deployment for dispatch and recovery.
[Workspace configuration](workspace-system-runs.md#run-a-paired-study-with-workspace-checkpoints) ·
[System worker journal API](system-worker.md#recover-a-paired-study-after-a-lost-http-response)

## Transfer the headless workers as source

Create a source archive from the reviewed checkout. The exporter uses Python's
standard library. It includes the engine, the system and scenario runtimes,
the headless CLI, and the synthetic suite, optimizer and gym probes.

```sh
python3.12 scripts/export-worker-source.py --out open-evals-workers.tar.gz
shasum -a 256 open-evals-workers.tar.gz
```

Save the archive hash independently. On the destination host, compare the
archive hash with the saved value before extracting. Verify the individual
files from the extracted directory.

```sh
tar -xzf open-evals-workers.tar.gz
cd open-evals-workers
shasum -a 256 -c SHA256SUMS
./open-evals --help
./open-evals engine distribution-source-pin python/open_evals_engine --out engine-source-lock.json
```

Use Node.js with native TypeScript stripping and Python 3.12 or later. The
included CLI runs the `engine`, `system`, `workers`, `scenario`,
`benchmark`, `suite`, `gym`, `campaign`, `calibration`, `eval`, `optimize`,
`experiment` and `release` commands without installing workspace dependencies. Set
`OPEN_EVALS_PYTHON` if `python3` points to another interpreter. Local
Python gym registries can be added through `PYTHONPATH`. Provider and target
drivers supply their own SDKs and credentials. The archive includes the Agents
SDK judge and improvement adapters, the Decisions adapter and the
[system judge router](system-worker.md#route-a-mixed-council-or-fallback) for direct
imports from `packages/adapters/src`. The portable CLI can collect a
pinned batch of rubric scores with the Agents SDK or Decisions.
[Agents SDK collection](../python/open_evals_engine/README.md#collect-scores-with-the-openai-agents-sdk) ·
[Decisions collection](../python/open_evals_engine/README.md#collect-scores-with-openai-decisions) ·
[Portable CLI verification](results/2026/12-02/clous-decisions-score-collection/README.md)

For workspace commands, point
`OPEN_EVALS_URL` at a running workspace application and provide its private
session file. The extracted CLI can submit batches, run gym
episodes and campaigns, export evidence, compare saved results and
calibrate judges against reviewed evidence. The `eval` commands cover
saved LLM evaluations, comparisons and offline replay. The prompt commands
resume an optimizer study, prepare and close an A/B experiment, and operate
release requests under the workspace's enrollment and approval rules. Use the
[workspace deployment](deployment.md) procedure for the application itself.
[Saved suite commands](workspace-system-runs.md#operate-a-saved-suite-from-the-cli) ·
[Workspace gym commands](gym-episodes.md#operate-workspace-gyms-from-the-cli) ·
[Workspace campaign commands](workspace-scenario-campaigns.md#operate-the-campaign-from-the-cli) ·
[Workspace calibration packets](heldout-calibration.md#issue-blind-packets-from-a-workspace) ·
[Workspace evaluation and comparison](workspace-engine-runs.md#compare-and-replay-from-the-portable-cli) ·
[Prompt A/B commands](prompt-ab-experiments.md#operate-the-workspace-experiment-from-the-cli)
[Verified source archive](results/2026/11-26/scenario-council-handoff/open-evals-workers.tar.gz) ·
[Linux worker installation and replay](results/2026/11-26/open-evals-linux-workers/README.md) ·
[macOS worker installation and replay](results/2026/11-26/scenario-council-handoff/README.md)
[Node.js TypeScript support](https://nodejs.org/download/release/v22.18.0/docs/api/typescript.html)

Build 59 projects pinned host run archives into receipts for staged
suite gating.
[Build 59 archive and Clous verification](results/2026/11-27/clous-staged-receipt/README.md) ·
[Governed execution receipts](multi-dataset-suites.md#continue-from-governed-execution-receipts)

Build 64 prepares target outputs and records usage, latency and trace
evidence through a host-supplied adapter. The staged Clous candidate
delegates that work to the installed wheel.
[Build 64 archive and Clous parity](results/2026/11-27/clous-target-execution/README.md)

Build 65 pins and reads run-plan snapshots for authorized gym and scenario
execution. The staged Clous candidate reproduces the previous snapshot
bytes and replays plans pinned by the previous adapter.
[Build 65 wheel and Clous parity](results/2026/11-27/clous-context-snapshot/README.md)

The Build 89 Clous candidate passed the web, worker, and MCP startup
checks with the role locks from PR #338. The installed web environment
replayed the retained PostgreSQL-backed release report. The same candidate
passed the full fresh-schema bootstrap and replayed the blind review
workflow on that PostgreSQL database. Production image integration and
hosted checks remain pending.
[Build 89 role verification](results/2026/11-28/clous-exact-role-wheelhouses/README.md) ·
[Migrated review verification](results/2026/12-02/clous-migrated-review-roster/README.md) ·
[Clous image wheel admission on amd64](results/2026/12-02/clous-build89-image-admission/README.md)

The Build 63 Clous candidate starts the web, worker and MCP roles
against their separate Linux dependency locks and one exact wheel pin.
The rehearsal exercises Gunicorn, MCP initialization and Celery
delivery over Redis TLS with synthetic persistence.
[Build 63 Clous role verification](results/2026/11-27/clous-build63-linux-roles/README.md)

Build 58 exports classified optimizer cohorts directly from replayed
fixture preparations.
[Build 58 archive and verification](results/2026/11-27/optimizer-dataset-intake/README.md) ·
[Dataset intake workflow](datasets-and-benchmarks.md#prepare-classified-optimizer-cohorts)

Build 57 verifies no-op and oracle controls for native gym tasks and
can require the approved reset for both arms before comparing policies.
[Build 57 archive and verification](results/2026/11-27/gym-fixture-controls/README.md) ·
[Gym controls workflow](gym-episodes.md#qualify-a-task-before-comparing-policies)

Build 56 can require the original FAPO optimizer ledger and both final
test bundles for a routed release. Use its matching wheel and worker
archive for the optimizer handoff.
[Build 56 archive and verification on macOS and Linux](results/2026/11-27/fapo-optimizer-release/README.md) ·
[Optimizer release workflow](release-comparison.md#require-the-fapo-optimizers-final-test)

For Build 55, use the matching archive and wheel pin. The archive
includes the deterministic plan used by the engine's first-run example.
The installation receipt covers both workers from a fresh extraction.
[Build 55 archive and verification](results/2026/11-26/build55-portable-workers/README.md)

Use Build 51 and its matching worker archive to review captured outputs,
run order-balanced Decisions studies in resumable parallel batches, and
export offline qualification evidence for a release calibration suite.
[Build 51 and export verification](results/2026/11-26/study-release-evidence-export/README.md) ·
[Build 50 and release verification](results/2026/11-26/pairwise-release-gate/README.md) ·
[Build 49 and qualification evidence](results/2026/11-26/pairwise-qualification/README.md) ·
[Build 48 upgrade evidence](results/2026/11-26/parallel-pairwise-study/README.md) ·
[Captured-output workflow](results/2026/11-26/captured-output-review/README.md) ·
[Study commands](../python/open_evals_engine/README.md#resume-a-pairwise-study) ·
[Build 46 Linux installation checks](results/2026/11-26/pairwise-study-recovery/linux.md)

Build 53 compares completed FAPO archives and can require the comparison
in a routed release check.
[Build 53 release verification on macOS and Linux](results/2026/11-26/fapo-release-gate/README.md)

For the pending Clous cutover, the Build 51 rehearsal combines the
clean-source patch with the exact wheel pin and verifies the scheduled
worker and routed release check.
[Clous Build 51 handoff](results/2026/11-26/clous-build-51-handoff/README.md) ·
[Clous published-base check](results/2026/11-26/clous-build-44-rollout-rehearsal/README.md)

### Transfer the workers with a matching engine wheel

Use the wheel built from the reviewed checkout. The exporter checks the
wheel's version and Python module hashes against the engine in the archive.
It includes the original wheel bytes, the install pin, and the source lock
under `engine-release/`. The same `SHA256SUMS` covers the CLI, workers,
and the three engine artifacts.

```sh
python3.12 scripts/export-worker-source.py --engine-wheel "$engine_wheel" \
  --out open-evals-headless.tar.gz
shasum -a 256 open-evals-headless.tar.gz
```

On the destination host, check the archive against the retained digest
before extraction. Then install the included wheel with Python 3.12 or later.

```sh
tar -xzf open-evals-headless.tar.gz
cd open-evals-workers
shasum -a 256 -c SHA256SUMS
python3.12 -m venv .venv
.venv/bin/python -m pip --isolated install --no-index --no-deps engine-release/*.whl
export OPEN_EVALS_PYTHON="$PWD/.venv/bin/python"
./open-evals engine distribution-attest engine-release/wheel-pin.json --require-wheel-receipt
```

Use `--distribution-pin engine-release/wheel-pin.json` when starting either
worker with that interpreter. Use `--source-lock engine-release/source-lock.json`
to run from the bundled engine modules. The `distribution-source-attest`
command verifies those bundled modules even when the configured interpreter
also has the wheel installed. The optional optimizer environments follow the
locked installation procedure below.

### Install the optional optimizer engines

The archive includes the optional Python optimizer project and its lockfile.
For [registered GEPA campaigns](prompt-ab-experiments.md#run-gepa-inside-a-registered-campaign),
provision the locked engine on the system worker host and set its executable.

```sh
uv sync --project python/open_evals_optimizers --locked --extra gepa
export OPEN_EVALS_GEPA_PYTHON="$PWD/python/open_evals_optimizers/.venv/bin/python"
```

For [registered Optuna TPE campaigns](prompt-ab-experiments.md#search-approved-edit-combinations-with-optuna-tpe),
use the locked `search` extra. Keep both `--extra` arguments when hosting
both algorithms in the same Python environment.

```sh
uv sync --project python/open_evals_optimizers --locked --extra search
export OPEN_EVALS_TPE_PYTHON="$PWD/python/open_evals_optimizers/.venv/bin/python"
```

For [registered SMAC campaigns](prompt-ab-experiments.md#search-approved-edit-combinations-with-smac),
install the `smac` extra and point the worker to its absolute Python path.
Pass both `--extra search` and `--extra smac` to keep both engines in the
same environment.

```sh
uv sync --project python/open_evals_optimizers --locked --extra smac
export OPEN_EVALS_SMAC_PYTHON="$PWD/python/open_evals_optimizers/.venv/bin/python"
```

With `OPEN_EVALS_ENGINE_TOKEN` and `OPEN_EVALS_SYSTEM_TOKEN` configured in
their respective shells, start the engine and system workers in separate
processes. These commands use the packaged synthetic graph and optimizer
registries.

```sh
./open-evals engine serve --source-lock engine-source-lock.json
```

```sh
./open-evals system serve --source-lock engine-source-lock.json --experiments \
  --registry apps/cli/examples/system-suite-probe/registry.json \
  --improvement-registry apps/cli/examples/optimizer-probe/registry.json
```

Use the [engine probe](#exercise-the-engine-api-from-the-cli), [gym probe](#exercise-gym-episodes-on-a-self-hosted-worker),
[system suite probe](#exercise-a-system-suite-on-a-self-hosted-worker) and
[optimizer probe](#exercise-a-prompt-optimization-round-on-a-self-hosted-worker)
with the extracted `./open-evals` launcher.
[Fresh extraction verification](results/2026/11-25/portable-gym-probe/verification.json)

For Planner–Navigator–Judge campaigns, use an operator-owned scenario
registry and pin the local files used by the runtime. The extracted CLI
seals the plan and independently verifies the worker's campaign archive.
[Pin a multi-file scenario runtime](scenario-campaigns.md#pin-a-multi-file-scenario-runtime) · [Portable campaign verification](results/2026/11-25/portable-scenario-runtime/verification.json)

Use `--scenario-journal` with a private persistent mount to recover a
completed workspace campaign after a lost response. The worker advertises
`POST /v1/scenario-campaign-runs/journal/run` and `POST /v1/scenario-campaign-runs/journal/recover`
when the journal is configured. Both require the worker bearer token, the
same request bytes, and the workspace-generated idempotency key.
[Workspace recovery setup](workspace-scenario-campaigns.md#recover-a-campaign-after-a-lost-response)

The same mount supports [paired study recovery](scenario-campaigns.md#recover-a-paired-study-on-a-self-hosted-worker).
Each study keeps the final report and the receipts for its two arms. Budget
persistent storage for retained archives across studies and preserve the
journal across worker restarts.

## Check enabled routes

Both workers expose `GET /v1/capabilities` with their existing bearer token.
The response identifies the worker type and lists its enabled routes, HTTP
methods and POST body limits in bytes. For example, gym routes appear with an
environment registry, and agent episodes also require an agent registry.
System routes reflect the registered graph, scenario, improvement and
experiment options. The inventory excludes registry entries and file paths.

From the CLI, use the same server-only origin and token settings as the
workspace application. Run the checks from the application's network
boundary when validating its configuration.

```sh
open-evals workers check engine \
  --require /v1/runs --require /v1/runs/verify \
  --require /v1/calibration/reference

open-evals workers check system \
  --require /v1/system-runs --require /v1/scenario-campaign-runs
```

The engine check reads `OPEN_EVALS_ENGINE_ORIGIN` and
`OPEN_EVALS_ENGINE_TOKEN`. The system check reads
`OPEN_EVALS_SYSTEM_ORIGIN` and `OPEN_EVALS_SYSTEM_TOKEN`. Origins are HTTPS
or loopback HTTP. The check emits the authenticated inventory and a `missing`
array. It exits with status 0 when every required route is enabled, status 3
when routes are missing, or status 2 when the endpoint, credentials or
inventory cannot be verified. Omit `--require` to inspect the current inventory.

The inventory check confirms route registration and reachability from the
calling host. To verify execution and replay from that host, run the
[deterministic engine example](../python/open_evals_engine/README.md#self-host-the-engine-api).
[Local verification](results/2026/11-21/self-hosted-worker-checks/verification.json)

## Replay a registered scenario through the worker

Use a completed registered scenario campaign artifact exported by the
system worker or written by `system campaign-run`. Run the check from
the host that will call the worker. The file may contain transcripts
and rubric data, so use a worker authorized to receive it.

```sh
open-evals workers check system \
  --wheel-sha256 "$approved_wheel_sha256" \
  --probe-scenario-replay campaign-archive.json
```

The CLI checks the worker identity and advertised POST route before
reading the file. It replays the artifact locally, sends the original
bytes to `/v1/scenario-campaign-runs/verify` and compares the receipts.
The route checks the campaign binding against the worker's registry.
Replay makes no provider calls. Status 0 confirms matching receipts.
Status 3 signals a missing route, an identity pin mismatch or a
different receipt. Status 2 signals an invalid artifact or failed
request, including a worker that rejects the campaign binding. The
`scenarioReplayProbe` result includes the archive and binding
fingerprints, case counts and reserved budget.
[Fresh extraction and HTTPS replay](results/2026/11-27/scenario-replay-probe/README.md) ·
[HTTPS replay in both system images](results/2026/11-27/scenario-replay-probe-images/README.md)

## Check reviewed-cohort calibration

Use the engine inventory to check for the fit and qualification routes
before sending any review evidence.

```sh
open-evals workers check engine \
  --require /v1/calibration/reference-cohorts/fit \
  --require /v1/calibration/reference-cohorts/qualify
```

Build 26 reports both routes missing. The current source lists both routes
and returns status 0. Use a wheel matched to the source lock for deployments.
[Release rehearsal](results/2026/11-22/engine-cutover/post-build-26-source/README.md)

## Exercise the engine API from the CLI

Run the probe against an instance-specific origin from the host that will
call the worker. Pass the approved wheel SHA-256 when checking an installed
deployment.

```sh
open-evals workers check engine --probe --wheel-sha256 "$approved_wheel_sha256"
```

The probe runs a fixed synthetic case, verifies the resulting evaluation,
checks that replay rejects an edited record, and projects a calibration
preview from synthetic receipts. It uses deterministic metrics and sends
only fixture data. A successful result includes the run fingerprint in
`probe.runFingerprint`.

The command checks the route methods and requested wheel identity before
sending the probe. Missing routes or a wheel mismatch exit 3. Transport
errors or invalid probe responses exit 2 and name the failed step. Omit
`--wheel-sha256` and provide `--source-lock-sha256` when checking a
[source-locked worker](#verify-the-engine-source-at-startup).
[Probe verification](results/2026/11-21/engine-worker-probe/verification.json)

Use `--probe-batches` to check workers used for resumable matrix grading.

```sh
open-evals workers check engine --probe-batches --wheel-sha256 "$approved_wheel_sha256"
```

The probe pins a two-row synthetic matrix, grades the first row, verifies
that an incorrect checkpoint fingerprint is rejected, then resumes with
the saved fingerprint. It compares the completed artifact to a full run and
replays it through the worker's verification route. The result includes
the plan, checkpoint and run fingerprints under `batchProbe`.

Run both flags in one command to check both workflows. The CLI checks all
required route methods and wheel identity before dispatching either probe.
[Batch probe verification](results/2026/11-21/engine-batch-worker-probe/verification.json)

## Exercise gym episodes on a self-hosted worker

From the extracted archive directory, enable the included local environment
and policy on a fixture worker. Use the same fixture file on the probing host
and on the worker. Set `OPEN_EVALS_ENGINE_TOKEN` in both processes.

```sh
PYTHONPATH="$PWD/python/open_evals_engine/examples${PYTHONPATH:+:$PYTHONPATH}" \
  ./open-evals engine serve --source-lock engine-source-lock.json \
    --gym-registry gym_worker_probe --gym-agent-registry gym_worker_probe
```

```sh
OPEN_EVALS_ENGINE_ORIGIN=http://127.0.0.1:3217 ./open-evals workers check engine --probe-gym
```

The probe verifies that the worker rejects a changed fixture fingerprint. It
runs one scripted episode and one episode with the deterministic policy, then
checks the exact transitions, final state and policy token receipts. It
replays both records against the fixture and checks each archive through the
inspection route. It uses synthetic inputs and makes no model calls. A
successful response includes both episode fingerprints under `gymProbe`.
Missing gym routes or a checked source-lock mismatch exit 3 before execution.
An execution or replay mismatch exits 2.
[Gym verification](results/2026/11-25/portable-gym-probe/verification.json)

### Replay a gym judgment on a worker

Start the engine with `--system-verifier` pointing to its trusted
`open-evals` executable. From the probing host, use the worker's
`OPEN_EVALS_ENGINE_ORIGIN` and `OPEN_EVALS_ENGINE_TOKEN`. Supply an
[archived gym judgment proof](gym-episodes.md#judge-a-selected-part-of-an-archived-episode)
and the independently retained SHA-256 of the exact verification
receipt. Use the canonical source lock digest printed by
`distribution-source-attest`, or use `--wheel-sha256` for an installed
distribution.

```sh
open-evals workers check engine --source-lock-sha256 "$source_lock_sha" \
  --require /v1/gym/episodes/judge-case \
  --probe-gym-judgment proof.json --gym-judgment-receipt-sha256 "$receipt_sha"
```

The probe reports `gymJudgmentProbe` and exits 0 when the worker returns
the exact receipt. The archived decision may be `pass`, `fail`, or
`incomplete`. A receipt digest mismatch exits 3. A missing required
route or mismatched worker identity also exits 3, before opening the
proof. A request error or invalid receipt exits 2.
[Source-locked worker rehearsal](results/2026/11-25/clous-gym-cutover/README.md)

### Run a judged study across both workers

With both workers running, use `gym-study-execute --workers` from the
coordinator host. The engine needs its environment registry, agent
registry and system verifier. The system worker needs the registered
judge graph. The CLI uses the existing engine and system origin and
token variables for their respective requests and stores the journal
locally.
[Split-worker study execution](gym-episodes.md#execute-a-study-across-separate-workers) ·
[Restored-container study verification](results/2026/11-27/build80-offline-images/README.md#verification)

## Exercise a system suite on a self-hosted worker

Start a system worker with the bundled synthetic registry and a configured
`OPEN_EVALS_SYSTEM_TOKEN`. Use a Python interpreter with the Open Evals
engine available on the worker host. Set `OPEN_EVALS_PYTHON` to that
interpreter if needed.

```sh
node apps/cli/bin/open-evals.mjs system serve \
  --registry apps/cli/examples/system-suite-probe/registry.json --port 3218
```

From the calling host, set `OPEN_EVALS_SYSTEM_ORIGIN` to the worker's HTTPS
origin or to `http://127.0.0.1:3218` for a local worker. Use the same token.

```sh
node apps/cli/bin/open-evals.mjs workers check system --probe-suites
```

The probe pins two synthetic cases. Each graph runs parallel classification
and priority branches, then checks their combined result. The probe runs
the first case, checks that the worker rejects a wrong checkpoint
fingerprint, and resumes using the original checkpoint. The system
worker aggregates the saved results with the Python engine and verifies
the report. The fixture uses local functions and needs no model credentials.
The probe emits fingerprints for the binding, plan, checkpoint, execution
and report under `suiteProbe`.

Exit 3 indicates a missing suite route or POST method. An unavailable
Python aggregator exits 2 with `worker_suite_probe_aggregation_unavailable`.
For HTTP 409 at the plan step, check that the worker loaded the bundled
registry and its exact driver. The probe covers the worker HTTP boundary.
[System suite probe verification](results/2026/11-22/system-suite-worker-probe/verification.json)

## Exercise a prompt optimization round on a self-hosted worker

Start a system worker with the bundled synthetic improvement registry and
the usual `OPEN_EVALS_SYSTEM_TOKEN` configured in both processes.

```sh
node apps/cli/bin/open-evals.mjs system serve --experiments --port 3218 \
  --improvement-registry apps/cli/examples/optimizer-probe/registry.json

OPEN_EVALS_SYSTEM_ORIGIN=http://127.0.0.1:3218 \
  node apps/cli/bin/open-evals.mjs workers check system --probe-optimizer
```

The check matches both registered bindings to the fixture before starting.
It compares hill climbing and beam search, verifies the saved selection,
rejects a wrong holdout progress pin and resumes each arm with its saved
receipts. It collects the winner, replays the study and sends the derived
A/B plan and synthetic outcomes to the worker. The worker prepares a
successor from the verified A/B report. The CLI runs that successor locally
with fresh fixture rows. Everything uses the bundled driver.

A successful response includes the study, report and successor fingerprints
under `optimizerProbe`. Recorded response IDs are unique, so evidence
fingerprints can vary across executions. Missing routes or a requested
wheel mismatch exit 3. A different improvement registry exits 2 before
selection. The probe exercises the direct worker HTTP API and local replay.
Use the [workspace commands](prompt-ab-experiments.md#operate-the-workspace-experiment-from-the-cli)
when verifying a deployment's session, grant and persistence path.
[Optimizer worker probe verification](results/2026/11-24/optimizer-worker-probe/verification.json)

## Verify the engine wheel at startup

Start the worker with the deployed Python interpreter and the pin retained
when the wheel was approved.

```sh
open-evals engine serve --distribution-pin engine-pin.json
```

From the extracted archive, set `OPEN_EVALS_PYTHON` to the interpreter
with the installed wheel. A worker using `--distribution-pin` uses that
environment and verifies the installed wheel. A worker using
`--source-lock` and the `engine distribution-source-attest` command verify
the bundled source. For unpinned execution the launcher honors an engine
already available through an explicit `OPEN_EVALS_PYTHON` or `PYTHONPATH`.
An explicit interpreter without the engine can still run the bundled
source.

```sh
./open-evals engine serve --distribution-pin engine-pin.json \
  --system-verifier "$PWD/open-evals"
```

The archive preserves the entry point's executable mode for the engine
worker's verifier subprocess.
[Installed calibrated gym study](results/2026/11-26/portable-calibrated-gym/README.md) ·
[Installed split-worker gym study](results/2026/11-27/split-worker-gym-study/installed/README.md) ·
[Installed scenario-study release](results/2026/11-26/portable-scenario-study-release/README.md)

The worker verifies the installed metadata, source bytes and installer's
wheel receipt before listening. It repeats attestation in the same child
environment used for evaluation jobs. Both attestations must agree. The
authenticated inventory then uses `open-evals-worker-capabilities-v2`
and includes the distribution version, source SHA-256 and wheel SHA-256.

### Set the startup attestation deadline

Both `engine serve` and `system serve` allow 15 seconds for the startup
attestation subprocess by default. On a constrained host, pass
`--attestation-timeout-seconds` with an integer from 1 to 120 alongside
`--distribution-pin` or `--source-lock`. For a Docker image built from
source that includes this option, append the flag after the image tag.
The worker listens only after attestation passes. The system worker
allows 15 seconds for each request-time source-lock check.

```sh
open-evals engine serve --distribution-pin engine-pin.json --attestation-timeout-seconds 60
open-evals system serve --registry registry.json --distribution-pin engine-pin.json \
  --attestation-timeout-seconds 60
```

### Check the running worker's wheel

```sh
open-evals workers check engine --require /v1/release/evidence/check \
  --wheel-sha256 "$approved_wheel_sha256"
```

With this option the command emits `wheelMatches`. It exits 3 for a
different wheel, a worker that started without attestation, or a missing
required route. Run against each deployed worker instance when verifying
a rollout. [Create the engine pin](../python/open_evals_engine/README.md#pin-an-engine-distribution)

To check a release that requires system comparisons, set
`--system-verifier "$(command -v open-evals)"` when you start the engine
worker. This uses the local Open Evals CLI to replay the archived graph
or suite before applying the release rules.
[System release evidence](release-comparison.md#require-a-system-comparison-in-the-same-release)

The system worker also accepts the same pin when started with a graph
registry, a scenario registry, `--experiments`, or `--harbor`. Point
`OPEN_EVALS_PYTHON` at the interpreter that imports the approved wheel.

```sh
open-evals system serve --registry registry.json --distribution-pin engine-pin.json
open-evals workers check system --require /v1/system-suite-comparisons/verify \
  --wheel-sha256 "$approved_wheel_sha256"
```

The system worker verifies the package and wheel receipt before loading
the registry and opening the listener. Suite aggregation and calibration
replay use that same interpreter, module search path and working directory.
The authenticated inventory exposes the version and hashes. Restart the
worker with the new pin whenever you replace the deployed engine.

For a dedicated Harbor worker, start only the Harbor routes and check
the advertised wheel and comparison verifier.

```sh
./open-evals system serve --harbor --distribution-pin engine-pin.json
open-evals workers check system --require /v1/harbor/results/comparison-verify \
  --wheel-sha256 "$approved_wheel_sha256"
```

The Harbor adapter uses the attested interpreter for grading and archive
replay. With the Docker system image, pass `--harbor` to its entrypoint,
which already supplies the pin. To use Harbor as release evidence with
the Docker engine image, pass
`--system-verifier /opt/open-evals/apps/cli/bin/open-evals.mjs`.
[Harbor release checks](harbor-results.md#require-a-harbor-comparison-in-a-release)

For a worker that replays A/B experiments, configure the trusted gym
registry and verifier.

```sh
./open-evals system serve --experiments --distribution-pin engine-pin.json \
  --gym-registry my_gym_registry --system-verifier "$PWD/open-evals"
```

[Gym admission for A/B continuation](prompt-ab-experiments.md#require-a-calibrated-gym-comparison-in-each-round) ·
[Installed continuation and diagnosis replay](results/2026/11-26/portable-graph-gym-continuation/README.md)

When using the bundled synthetic registry, add `--probe-suites` to the
check to verify execution and replay after checking the wheel identity.
[System worker verification](results/2026/11-22/system-worker-engine-pin/verification.json)

### Transfer a pinned wheel as a build context

The wheel context contains a universal engine wheel, its distribution
pin and a SHA-256 manifest. Pack it from the Open Evals checkout and
retain the archive digest with the release approval. At the consumer,
verify the archive against that digest and the consumer's own pin before
adding the extracted wheel to a role wheelhouse.

```sh
python3.12 -I -B scripts/export-engine-wheel-context.py pack \
  --wheel "$engine_wheel" --pin "$engine_pin" --out open-evals-wheel.tar.gz
python3.12 -I -B scripts/export-engine-wheel-context.py unpack \
  --archive open-evals-wheel.tar.gz --archive-sha256 "$approved_context_sha256" \
  --pin "$consumer_pin" --out open-evals-wheel
```

The extracted directory can be passed as a named context to a build
recipe that consumes these files. Supply the explicit wheel path to
pip so the installed distribution retains the wheel digest. Verify the
installation after removing the wheelhouse.
[Clous Build 80 role wheelhouse rehearsal](results/2026/11-27/clous-build80-role-wheelhouses/README.md)

To install just the engine into a new package directory, use the
`install` action with the consumer's Python 3.12+ interpreter and pip.
The portable worker source archive includes this script. It checks the
context digest and the consumer pin, installs the exact local wheel without
an index or dependencies, and verifies installed source and the pip archive
receipt before exposing `site-packages`. Each install takes a new directory,
so versions with different wheel hashes can be kept side by side.

```sh
engine_site=$("$deployed_python" -I -B scripts/export-engine-wheel-context.py install \
  --archive open-evals-wheel.tar.gz --archive-sha256 "$approved_context_sha256" \
  --pin "$consumer_pin" --out "$new_engine_dir")
PYTHONPATH="$engine_site" "$deployed_python" -P -B -m open_evals_engine \
  distribution-attest "$engine_site/wheel-pin.json" --require-wheel-receipt
```

Use that `PYTHONPATH` and pin when starting the consumer. The wheel archive
can be removed after installation. Applications that use the optional YAML
extra provide PyYAML through their own dependency environment.
[pip local wheel installation](https://pip.pypa.io/en/stable/cli/pip_install/) ·
[Installer archive receipt](https://packaging.python.org/en/latest/specifications/direct-url/)

## Verify the engine source at startup

For a source deployment, retain the reviewed engine project and a lock that
lists every Python package file and pins `pyproject.toml` and `README.md`.
Keep the layout `src/open_evals_engine` under that project and point the
worker interpreter's `PYTHONPATH` at its `src` directory.

```sh
open-evals engine distribution-source-pin "$engine_project" --out engine-source-lock.json
open-evals engine distribution-source-attest engine-source-lock.json

open-evals engine serve --source-lock engine-source-lock.json
open-evals system serve --registry registry.json --source-lock engine-source-lock.json
```

Retain the attestation's `source_lock_sha256` independently. It is the
SHA-256 of the canonical JSON lock, which pins the source and the build
inputs. The engine worker verifies its interpreter and evaluation subprocess
before listening. The system worker uses the lock for the Python engine that
supports suites, calibration and release replay. Its graph and adapter pins
still come from the system registry.

The authenticated capabilities response uses
`open-evals-worker-capabilities-v3` and reports the engine version, source
SHA-256 and source lock SHA-256 under `source`. The CLI checks that identity
before dispatching probes. It returns status 3 for a lock mismatch or a
missing route. Source drift returns HTTP 503 at runtime. Python evaluation
subprocesses check the retained lock before reading the job.

```sh
open-evals workers check engine --probe --source-lock-sha256 "$approved_source_lock_sha256"
open-evals workers check system --probe-suites --source-lock-sha256 "$approved_source_lock_sha256"
```

Use the wheel attestation workflow above when the release requires
installed distribution metadata and an installer receipt.
[Source worker verification](results/2026/11-24/source-locked-workers/verification.json)

## Verify the portable system worker source

From a reviewed archive, record the SHA-256 of `SHA256SUMS` and share it
through the same trusted channel as the archive hash. The two digests cover
different files. Use the saved manifest digest on the host and in the client.

```sh
tar -xOf open-evals-workers.tar.gz open-evals-workers/SHA256SUMS | shasum -a 256

# On the host, from the extracted archive with OPEN_EVALS_SYSTEM_TOKEN set
./open-evals system serve --registry registry.json \
  --worker-source-sha256 "$approved_worker_source_sha256"

# On the client, with OPEN_EVALS_SYSTEM_ORIGIN and OPEN_EVALS_SYSTEM_TOKEN set
./open-evals workers check system --worker-source-sha256 "$approved_worker_source_sha256"
```

The worker verifies the manifest and every listed file before listening and
before dispatching authenticated requests. When enabled, the capabilities
inventory advertises `GET /v1/runtime-identity`. The endpoint returns the
manifest digest, the number of checked files and the Node version. Drift
returns HTTP 503 with `system_worker_source_mismatch`. A missing identity
route or a different digest makes the client exit 3 before running probes.

The digest covers the extracted source files. Apply driver registry pins and
the Python source lock or wheel pin independently for their respective
runtime inputs. Keep the worker directory stable during operation.
[Bind a graph artifact to the worker source](system-worker.md#bind-the-artifact-to-the-worker-source) ·
[Fresh extraction verification](results/2026/11-27/portable-system-runtime-identity/README.md)

## Replay an archived release decision

Use an archived release check request and the SHA-256 of the exact report
file retained from its original `engine release-evidence-check --out` run.
Keep the hash alongside the approved evidence. The hash covers the report
bytes, including the trailing newline.

```sh
open-evals workers check engine \
  --wheel-sha256 "$approved_wheel_sha256" \
  --probe-release completed-evidence.json \
  --release-report-sha256 "$approved_report_sha256"
```

The CLI checks the worker's identity and POST route before opening the
request file. It submits the original bytes to the configured engine
origin. Use an origin authorized to receive the archived request. Configure
the engine's system verifier and gym registry when the archive needs them.

Status 0 confirms an exact replay of the report, including an archived
decision of `fail`. Read `releaseProbe.decision` for the release outcome.
Status 3 indicates a missing route, wheel mismatch or different report
bytes. Status 2 indicates a request, response or transport error. The probe
emits the plan and report fingerprints and the observed report SHA-256.
[Release check request](release-comparison.md#require-a-system-comparison-in-the-same-release)
· [Local replay and Clous source rehearsal](results/2026/11-24/worker-release-replay/verification.json)

## Set the Python engine's job limit

Use `open-evals engine serve --max-jobs 2` to allow two concurrent jobs on
loopback. The supported range is one to eight. An authenticated POST with
valid headers receives HTTP 503 with `engine_worker_busy` when all job slots
are occupied. A busy response occurs before launching a child. Capability
requests use the HTTP connection budget and can be served while jobs run.
The engine holds a job slot until its child process completes or exits
after timeout.

The Engine's standard request deadline defaults to 15 seconds. On slower
hosts, set `OPEN_EVALS_ENGINE_REQUEST_TIMEOUT_SECONDS` to an integer from
1 to 120 in the Engine, the CLI process that runs worker checks, and the
workspace web server. The CLI and workspace Engine run and batch routes
allow at least five additional seconds for HTTP transport. The setting
preserves the separate startup, agent episode, and system replay rules.

The workspace retries an explicit `engine_worker_busy` response within
its original deadline for deterministic matrix runs, evaluator validation,
source comparisons and calibration preparation.

The loopback runner allows four additional connection handlers beyond the
job limit and applies a ten-second socket idle timeout. It closes excess
connections. For a custom deployment, configure `max_active_jobs` per WSGI
application instance, multiply by the number of worker processes when
setting capacity, and configure TLS and request deadlines at the ingress.
[Python WSGI server guidance](https://docs.python.org/3.12/library/wsgiref.html)
[Capacity and loopback TLS verification](results/2026/11-21/engine-worker-capacity/verification.json)

### Stop the standalone engine

On POSIX, send `SIGTERM` or `SIGINT` to the `open-evals engine serve`
launcher PID. Starting with Build 67, the launcher forwards the signal
to Python and waits for the server to exit. The engine closes its loopback
listener and lets already
accepted requests finish under the existing connection and job deadlines.
The direct Python entrypoint used by the engine container handles the
same signals. Set the supervisor's grace period to cover any active job
deadlines. A supervisor that signals the entire process group can also
interrupt the request's own subprocess.
[Shutdown verification](results/2026/11-27/engine-worker-shutdown/README.md) ·
[Python server shutdown behavior](https://docs.python.org/3.12/library/socketserver.html#socketserver.ThreadingMixIn) ·
[Node signal events](https://nodejs.org/docs/latest-v22.x/api/process.html#signal-events)
