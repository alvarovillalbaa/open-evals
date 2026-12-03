# Deployment

Open Evals can run on a Node.js host with PostgreSQL, or on Vercel with a
PostgreSQL connection. The hosted session path supports Supabase Auth. Verify
login, storage and worker replay on the chosen deployment. See the dated
[hosted readiness receipt](results/2026/10-28/hosted-readiness.md).

For a headless deployment, export and transfer the CLI and both workers using
the [standalone source archive](self-hosted-workers.md#transfer-the-headless-workers-as-source).

## Run your first local evaluation

Initialize a development database with the [quick start](../README.md#quick-start).
From the checkout root, export `OPEN_EVALS_ENGINE_TOKEN` in both the worker
and web shells with the same private random value of at least 32 ASCII
characters.
The seeded example uses deterministic text grading and needs no model
credentials. Keep both processes on loopback for this local session.

In the worker shell:

```sh
export OPEN_EVALS_PYTHON=python3.12
export PYTHONPATH="$PWD/python/open_evals_engine/src"
node apps/cli/bin/open-evals.mjs engine serve --port 3217
```

In the web shell, keep the `DATABASE_URL` from setup and start the app with
the worker origin:

```sh
AUTH_MODE=local OPEN_EVALS_ENGINE_ORIGIN=http://127.0.0.1:3217 pnpm dev
```

Run the seeded golden case through the workspace API and export its record.

```sh
node apps/cli/bin/open-evals.mjs eval run --file apps/cli/examples/local-workspace-eval.json
node apps/cli/bin/open-evals.mjs eval export \
  --run-id ee794360-3253-499c-859c-fe4c24ec9e66 --out first-run.json
OPEN_EVALS_PYTHON=python3.12 PYTHONPATH="$PWD/python/open_evals_engine/src" \
  node apps/cli/bin/open-evals.mjs engine verify first-run.json
```

Expect a passing decision and `verified: true`. Repeat the run with the same
file to read the stored artifact. Assign a fresh run ID when changing the
payload.
[Workspace evaluation contract](workspace-engine-runs.md) ·
[Local setup verification](results/2026/11-25/workspace-local-bootstrap.md)

## Required configuration

The current source reads these values for the Supabase hosted path:

- `AUTH_MODE=hosted`.
- `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`.
  `NEXT_PUBLIC_SUPABASE_ANON_KEY` remains a source-supported fallback.
- A private server connection in `DATABASE_URL`, `POSTGRES_URL` or
  `SUPABASE_DB_URL`, in that precedence order.
- Private `API_KEY_PEPPER` for persisted project API keys.
- Private `AUTH_SECRET` for the separately implemented signed-session/OAuth
  path. GitHub OAuth also reads `AUTH_BASE_URL`, `AUTH_GITHUB_ID` and
  `AUTH_GITHUB_SECRET`; it is not a prerequisite for Supabase login.

Keep database credentials, API keys and signing secrets server-only. Public
Supabase keys identify the project and do not replace server authorization.
Configure Auth callbacks for the approved deployment through the provider's
settings workflow before claiming login works.

The standalone rehearsal verified the browser password flow against
self-hosted Supabase Auth. The workspace API and CLI used the issued
Supabase session to complete a study and replay its continuation.
[Linux Chromium and self-hosted Auth verification](results/2026/11-26/open-evals-linux-self-hosted-auth/README.md) ·
[macOS self-hosted Auth verification](results/2026/11-26/open-evals-self-hosted-auth/README.md)

Project API keys must be persisted, unrevoked, scoped and attached to their
project. Instruction access additionally requires a definition targeted to that
project. `HOSTED_DEMO_API_KEY_HASH` supplies no project ownership and cannot be
used to enable instruction authoring. Hosted local/demo ownership also cannot
write instructions. The [authoring contract](proposals/prompt-authoring-contract.md)
describes the approved access boundary.

## Database enablement gate

Provisioning, migrations, database roles/RLS and production configuration need
owner approval before changes. Inspect the target and existing objects first.

The initial migration creates PostgreSQL's `pgcrypto` extension. Check that
the database server exposes it before running the migration. For PostgreSQL 17
on Alpine 3.23, the extension is in `postgresql17-contrib`.
[PostgreSQL pgcrypto documentation](https://www.postgresql.org/docs/17/pgcrypto.html)

```sql
select name, default_version from pg_available_extensions where name = 'pgcrypto';
```

The existing migrations include unqualified application tables and
`0003_supabase_hosted_auth_rls.sql` revokes access to **all tables in public** for
Supabase `anon` and `authenticated` roles before adding application grants.
Do not apply these unchanged to a shared project: they can affect another app.

### Inspect database privileges before hosting

Run the inspection through the same database role that the application will
use. The command uses the configured libpq connection, such as a private
service profile in `PGSERVICE`. It runs a read-only transaction and emits
schema and grant metadata as JSON.

```sh
PGSERVICE=open-evals-app psql -X -qAtw -v ON_ERROR_STOP=1 \
  -f scripts/inspect-workspace-db.sql
```

`currentRole` shows superuser, RLS-bypass and public-schema creation
privileges. `protectedTables` reports the presence of the listed storage
tables, RLS options, ownership and table-wide application grants.
`browserPrivileges` reports table and column privileges, including grants
inherited by `anon` and `authenticated`. A grant is evaluated alongside
schema access and RLS at query time. An empty grant list covers only the
listed tables and roles. Inspect it separately from sign-in, tenant
isolation and application writes.

`directPublicBrowserTableGrants` lists direct grants to the two browser
roles across relations in `public`. Use this inventory to identify other
applications with grants that the hosted migration may revoke.

On disposable PostgreSQL the existing hosted migration restricted project
reads to workspace members. It also granted `authenticated` writes subject
to workspace policies on evaluation plans, runs, queue messages, workflows,
approvals and audit events. An exposed Supabase Data API can therefore
offer write privileges outside the Open Evals application routes. Review
those grants before enabling a direct browser data path on an approved
target. A dedicated PostgreSQL database can stay private to the application
while Supabase provides identity, because the server database connection
and the Supabase Auth client are configured separately.
[PostgreSQL rehearsal and scope](results/2026/11-25/workspace-db-inspection.md)

## Run on a Node.js host

Use the same checkout for the CLI and Next.js application. A single host
can keep both workers on loopback and expose the application through its
HTTPS reverse proxy. Use authenticated HTTPS origins when workers run on
separate hosts. Configure the application with the database URL and hosted
session settings above. The public Supabase settings must be available when
building the web app. In the hosted workspace API, use a workspace session
with the required role and scope.

From the checkout root, install the locked workspace dependencies and build
the web application. Apply migrations with `pnpm db:migrate` against the
approved, dedicated database using the same `DATABASE_URL` as the application.

```sh
pnpm install --frozen-lockfile
pnpm --filter @open-evals/web build
pnpm --filter @open-evals/web exec next start --hostname 127.0.0.1 --port 3216
```

Run the workers under their own process supervisor. Use the approved engine
distribution and the worker's matching server-side token.

```sh
node apps/cli/bin/open-evals.mjs engine serve --port 3217 --distribution-pin "$ENGINE_PIN"
node apps/cli/bin/open-evals.mjs system serve --host 127.0.0.1 --port 3218 \
  --registry "$SYSTEM_REGISTRY" --distribution-pin "$ENGINE_PIN"
```

Set `OPEN_EVALS_ENGINE_ORIGIN=http://127.0.0.1:3217` and
`OPEN_EVALS_SYSTEM_ORIGIN=http://127.0.0.1:3218` on the application when
both workers run on the same host. The corresponding tokens stay in the
application and worker environment. Enable additional system or gym
capabilities with their existing registries as needed.
[Worker configuration and capability checks](self-hosted-workers.md)

### Transfer a standalone web build

Build from a clean source copy for the destination operating system and
architecture. Use Node.js 24 and the repository's pinned pnpm version.
Supply any public Supabase settings to the build environment and keep
private credentials in the runtime environment. The export command uses
Python 3.12 and packages the traced Next.js server, static chunks, and
any public assets. It preserves internal workspace package links and
checks that the server and assets have the same build ID.
[Next.js standalone output](https://nextjs.org/docs/app/api-reference/config/next-config-js/output)

```sh
pnpm install --frozen-lockfile
AUTH_MODE=hosted OPEN_EVALS_WEB_STANDALONE=1 pnpm --filter @open-evals/web build
python3.12 scripts/export-web-standalone.py --out open-evals-web.tar.gz
```

Retain the printed SHA-256 with the build ID. Export writes a new archive
at the requested path. It rejects links outside the packaged trees and
copies of dotenv or npm registry configuration. Export twice from the
same completed build to obtain identical archive bytes.

Verify the archive against the retained SHA-256 on the destination and
extract into an empty directory. The web process uses Node.js and the
dependencies already in the archive. Configure its session, database
and private worker settings as described above. When using local
artifact storage, point `LOCAL_DATA_DIR` at persistent writable storage
outside the extracted directory.

```sh
mkdir open-evals-web
tar -xzf open-evals-web.tar.gz -C open-evals-web
cd open-evals-web
AUTH_MODE=hosted HOSTNAME=127.0.0.1 PORT=3216 node apps/web/server.js
```

Run PostgreSQL and the workers separately. The headless distribution
provides the CLI and both workers. Keep the web process on loopback
behind the host's HTTPS reverse proxy.
[Headless distribution](self-hosted-workers.md#transfer-the-headless-workers-as-source) ·
[Standalone exporter and current worker verification](results/2026/12-02/workspace-standalone-export/README.md) ·
[Current Alpine arm64 candidate and offline replay](results/2026/11-26/open-evals-published-linux-arm64/README.md) ·
[Current Alpine x86_64 candidate and offline replay](results/2026/11-26/open-evals-published-linux-x64/README.md) ·
[Debian arm64 and glibc runtime verification](results/2026/11-26/open-evals-published-linux-glibc-arm64/README.md) ·
[macOS arm64 standalone scenario comparison and signed-session replay](results/2026/11-27/scenario-comparison-standalone/README.md) ·
[macOS arm64 standalone comparison of attested workspace suites](results/2026/11-27/workspace-suite-frontier-attested-standalone/README.md) ·
[Alpine arm64 standalone comparison of attested workspace suites](results/2026/11-27/workspace-suite-frontier-linux-arm64/README.md) ·
[Alpine arm64 standalone scenario comparison and campaign replay](results/2026/11-27/scenario-comparison-linux-arm64/README.md) ·
[Alpine x86_64 standalone archive and replay](results/2026/11-26/open-evals-standalone-linux-x64/README.md) ·
[Linux arm64 standalone archive and replay](results/2026/11-26/open-evals-standalone-linux-arm64/README.md) ·
[Standalone build and restart verification](results/2026/11-25/workspace-standalone/README.md) ·
[Evaluator transfer between installations](results/2026/11-25/workspace-evaluator-transfer-standalone/README.md)

### Verify the hosted application path

Sign in to the target deployment and use a terminal synthetic matrix from an
approved workspace. Keep the run ID and its original artifact fingerprint
from the test run. Verify them through the target's normal ingress with the
workspace's existing session.

```sh
node apps/cli/bin/open-evals.mjs eval verify \
  --endpoint "$OPEN_EVALS_URL" --session-file "$OPEN_EVALS_SESSION_FILE" \
  --run-id "$RUN_ID" --artifact-fingerprint "$ARTIFACT_FINGERPRINT" --json
```

Expect `verified: true`, the supplied fingerprint and the original
decision. The application reads the saved bytes under the requested
workspace and sends them to its private worker for replay. The CLI receives
only the verification receipt. A stale pin, missing run, expired session
or mismatched replay yields a nonzero exit. The replay check does not
create evaluation records. For a fresh installation, first execute and
save an approved synthetic test run.
[Matrix lifecycle and session-file format](workspace-engine-runs.md#inspect-and-operate-from-the-cli)

The production-build rehearsal used `next start`, a dedicated loopback
PostgreSQL instance and the pinned engine worker. The CLI verified a
saved artifact and exported its original bytes through the application.
[Self-hosted HTTP verification](results/2026/11-25/workspace-production-http/README.md)

## Optional services

Basic builds must not require production credentials. Vercel Blob private
artifacts, AI Gateway judges/authoring, Workflow/Queue/Sandbox adapters and
Python optimizer extras remain optional and capability-gated. Enable their
dependencies, flags, credentials and provider configuration only within an
approved scope. No optional service is required for the deterministic prompt
compiler or the authored SDK/CLI flow.
