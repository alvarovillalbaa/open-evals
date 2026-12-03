import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { portableWorkspaceCli } from "./portable-workspace-cli.mjs";
import { resolveWorkspaceSource } from "./workspace-source-fixture.mjs";
import { projectSystemToolTrace, readSystemPlan, runSystemArtifact, systemBindingReference } from "../../packages/core/src/system-run.ts";

const repo = new URL("../../", import.meta.url);
const url = path => new URL(path, repo).href;
const inline = source => `data:text/javascript,${encodeURIComponent(source)}`;
const dbSource = url("packages/db/src/engine-runs.ts");
const setDbSource = url("packages/db/src/engine-eval-sets.ts");
const systemDbSource = url("packages/db/src/system-runs.ts");
const archiveDbSource = url("packages/db/src/system-archives.ts");
const dbRoot = url("packages/db/src/");
const application = url("apps/web/lib/engine-runs.ts");
const setApplication = url("apps/web/lib/engine-eval-sets.ts");
const coreSource = url("packages/core/src/workspace-engine-run.ts");
const spanCore = url("packages/core/src/system-span-inputs.ts");
const systemCore = url("packages/core/src/system-run.ts");
const systemWorkspaceCore = url("packages/core/src/workspace-system-run.ts");
const suiteCore = url("packages/core/src/system-suite-batch.ts");
const hashSource = url("packages/core/src/hash.ts");
const strictJsonSource = url("packages/core/src/strict-json.ts");
const adapter = url("packages/adapters/src/engine-worker.ts");
const engineRoute = url("apps/web/app/api/v1/engine-runs/route.ts");
const generalRoute = url("apps/web/app/api/v1/eval-runs/route.ts");
const binding = globalThis.workspaceEngineTest = {};

// Load the production handlers, engine transport and SQL store. Replace only
// the application session provider, dataset reader and PostgreSQL driver.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const overrides = {
      "@open-evals/core": inline(`export * from "${coreSource}"; export * from "${hashSource}"; export * from "${strictJsonSource}";
        export * from "${spanCore}"; export * from "${systemCore}"; export * from "${systemWorkspaceCore}";
        export * from "${suiteCore}"; export * from "${url("packages/core/src/workspace-gym-run.ts")}";
        export * from "${url("packages/core/src/engine-request-timeout.ts")}";`),
      "@open-evals/adapters": adapter,
      "@open-evals/db": inline(`export * from "${dbSource}"; export * from "${setDbSource}"; export * from "${systemDbSource}";
        export * from "${archiveDbSource}";
        export const isDatabaseUnavailable = () => false;
        export const listRunBatches = workspaceId => globalThis.workspaceEngineTest.listRunBatches(workspaceId);`),
      "@/lib/engine-runs": application,
      "@/lib/engine-eval-sets": setApplication,
      "@/lib/engine-matrix-review": url("apps/web/lib/engine-matrix-review.ts"),
      "@/lib/auth": inline(`export const requireRouteAuth = (role, scope) => globalThis.workspaceEngineTest.auth(role === "viewer" && scope === "evals:read" ? "read" : scope);
        export const authErrorResponse = error => Response.json({ error: error.message }, { status: error.status ?? 500 });`),
      "@/lib/custom-evals": inline("export const requireCustomEvalAuth = mode => globalThis.workspaceEngineTest.auth(mode)")
    };
    const shim = overrides[specifier];
    if (shim) return nextResolve(shim, context);
    if (context.parentURL?.startsWith(dbRoot) && specifier === "./service") {
      return nextResolve(inline("export const withTransaction = callback => globalThis.workspaceEngineTest.transaction(callback)"), context);
    }
    if (context.parentURL?.startsWith(dbRoot) && specifier === "./custom-datasets") {
      return nextResolve(inline("export const loadCustomAwareDatasetSnapshot = (client, ws, id) => client.dataset(ws, id)"), context);
    }
    return nextResolve(resolveWorkspaceSource(specifier, context.parentURL) ?? specifier, context);
  }
});

const { POST } = await import(engineRoute);
const { POST: POST_GENERAL, GET: GET_GENERAL } = await import(generalRoute);
const { POST: POST_PREVIEW } = await import(url("apps/web/app/api/v1/run-plans/resolve/route.ts"));
const { GET } = await import(url("apps/web/app/api/v1/engine-runs/[runId]/route.ts"));
const { GET: GET_STATUS } = await import(url("apps/web/app/api/v1/engine-runs/[runId]/status/route.ts"));
const { POST: POST_VERIFY } = await import(url("apps/web/app/api/v1/engine-runs/[runId]/verify/route.ts"));
const { POST: POST_STEP } = await import(url("apps/web/app/api/v1/engine-runs/step/route.ts"));
const { POST: POST_CANCEL } = await import(url("apps/web/app/api/v1/engine-runs/cancel/route.ts"));
const { POST: POST_COMPARISON } = await import(url("apps/web/app/api/v1/engine-runs/compare/route.ts"));
const { POST: POST_REVIEW } = await import(url("apps/web/app/api/v1/engine-runs/review/route.ts"));
const { POST: POST_SET } = await import(url("apps/web/app/api/v1/engine-eval-sets/route.ts"));
const { GET: GET_SET } = await import(url("apps/web/app/api/v1/engine-eval-sets/[setId]/versions/[versionId]/route.ts"));
const { GET: GET_SET_HEAD } = await import(url("apps/web/app/api/v1/engine-eval-sets/[setId]/route.ts"));
const { buildWorkspaceEnginePlan, prepareWorkspaceEngineDraft, readWorkspaceEngineRetrievalCapture,
  validateWorkspaceEngineArtifact } = await import(coreSource);
const { executeEngineWorker } = await import(adapter);
const { stableHash } = await import(hashSource);
const { runEvalCli } = await import(url("apps/cli/src/workspace-eval-command.ts"));
hooks.deregister();

const runId = "00000000-0000-4000-8000-000000000001";
const secondId = "00000000-0000-4000-8000-000000000002";
const datasetVersionId = "fixture-v1";
const fixtureToken = "workspace-engine-test-token-not-a-credential";
const absent = { present: false, value: null };
const snapshot = {
  dataset: { id: "fixture", name: "Confirmation fixture", kind: "custom-dataset-v1" },
  version: { id: datasetVersionId, datasetId: "fixture", version: 1, fingerprint: "fixture-fingerprint", createdAt: "2026-11-20T12:00:00.000Z" },
  rows: [
    {
      id: "row-a", rowKey: "a", input: "Confirm status", expectedOutput: { present: true, value: "Confirmed" },
      history: absent, context: absent, traceFixture: absent, metadata: { row_id: "wrong" }, reviewStatus: "synthetic"
    },
    {
      id: "row-b", rowKey: "b", input: "Confirm status again", expectedOutput: { present: true, value: "Confirmed" },
      history: absent, context: absent, traceFixture: absent, metadata: {}, reviewStatus: "synthetic"
    }
  ]
};

function draft(overrides = {}) {
  return { schemaVersion: "workspace-engine-run-request-v1", runId, datasetVersionId, evalSet: "confirmations",
    threshold: 80, evaluators: [{ name: "match", metric_id: "rouge_l", threshold: 90 }],
    outputs: [{ rowId: "row-b", output: "Confirmed" }, { rowId: "row-a", output: "Confirmed" }], ...overrides };
}

function post(value) {
  return submitDraft(POST, "engine-runs", value);
}

function submitDraft(handler, endpoint, value) {
  return handler(new Request("http://localhost/api/v1/" + endpoint, {
    method: "POST", body: typeof value === "string" ? value : JSON.stringify(value),
    headers: { "Content-Type": "application/json" }
  }));
}

function get(id = runId) {
  return GET(new Request("http://localhost/api/v1/engine-runs/" + id), { params: Promise.resolve({ runId: id }) });
}

function status(id = runId) {
  return GET_STATUS(new Request("http://localhost/api/v1/engine-runs/" + id + "/status"),
    { params: Promise.resolve({ runId: id }) });
}

function verify(id, value) {
  const path = "http://localhost/api/v1/engine-runs/" + id + "/verify";
  return POST_VERIFY(new Request(path, { method: "POST", headers: { "Content-Type": "application/json" },
    body: typeof value === "string" ? value : JSON.stringify(value) }), { params: Promise.resolve({ runId: id }) });
}

function step(run, expectedCheckpointFingerprint = null, maxBatches = 1) {
  return POST_STEP(new Request("http://localhost/api/v1/engine-runs/step", {
    method: "POST", body: JSON.stringify({ run, expectedCheckpointFingerprint, maxBatches }),
    headers: { "Content-Type": "application/json" }
  }));
}

function cancel(run, expectedCheckpointFingerprint) {
  return submitDraft(POST_CANCEL, "engine-runs/cancel", { run, expectedCheckpointFingerprint });
}

function compare(value) {
  return POST_COMPARISON(new Request("http://localhost/api/v1/engine-runs/compare", {
    method: "POST", body: typeof value === "string" ? value : JSON.stringify(value),
    headers: { "Content-Type": "application/json" }
  }));
}

function postSet(value) {
  return POST_SET(new Request("http://localhost/api/v1/engine-eval-sets", {
    method: "POST", body: JSON.stringify(value), headers: { "Content-Type": "application/json" }
  }));
}

test("engine pins canonical row identities and rejects incomplete or historical selections", () => {
  const record = buildWorkspaceEnginePlan(prepareWorkspaceEngineDraft(draft()), snapshot);
  assert.deepEqual(record.rows.map(row => row.row_id), ["row-a", "row-b"]);
  assert.deepEqual(record.rows[0].metadata, {});
  assert.equal(record.rows[0].expected, "Confirmed");
  const edited = structuredClone(snapshot);
  edited.rows[0].reviewStatus = "reviewed";
  assert.throws(() => buildWorkspaceEnginePlan(prepareWorkspaceEngineDraft(draft()), edited),
    { message: "engine_dataset_evidence_policy_rejected" });
  const archived = { ...snapshot, dataset: { ...snapshot.dataset, kind: "historical" } };
  assert.throws(() => buildWorkspaceEnginePlan(prepareWorkspaceEngineDraft(draft()), archived),
    { message: "engine_dataset_evidence_policy_rejected" });
  assert.throws(() => buildWorkspaceEnginePlan(prepareWorkspaceEngineDraft(draft({ outputs: [{ rowId: "row-a", output: "Confirmed" }] })), snapshot),
    { message: "engine_dataset_output_coverage_invalid" });
});

test("golden workspace plans separate observed traces from reference fixtures", () => {
  const data = structuredClone(snapshot);
  const fixture = [{ name: "lookup_status" }];
  data.rows.forEach(row => {
    row.reviewStatus = "golden";
    row.traceFixture = { present: true, value: fixture };
  });
  const tool = { name: "tool", metric_id: "trajectory_tool_not_used", threshold: 100, params: { tool: "send_message" } };
  const evaluators = [...draft().evaluators, tool];
  const plan = overrides => buildWorkspaceEnginePlan(prepareWorkspaceEngineDraft(draft(overrides)), data);
  assert.ok(plan().rows.every(row => !Object.hasOwn(row, "trace")));
  assert.throws(() => plan({ evaluators }), { message: "engine_observed_trace_required" });
  data.rows[1].metadata.evaluator_names = ["match"];
  const outputs = draft().outputs.map(row => row.rowId === "row-a" ? { ...row, trace: [] } : row);
  const observed = plan({ outputs, evaluators });
  assert.deepEqual(observed.rows[0].trace, []);
  assert.equal(Object.hasOwn(observed.rows[1], "trace"), false);
  const overridden = [...draft().evaluators, { ...tool, params: { ...tool.params, trace: fixture } }];
  assert.throws(() => plan({ outputs, evaluators: overridden }), { message: "engine_observed_trace_override_forbidden" });
  data.rows.forEach(row => { row.reviewStatus = "synthetic"; });
  assert.deepEqual(plan({ evaluators }).rows.map(row => row.trace), [fixture, fixture]);
});

test("golden workspace retrieval binds observed ranking and citations independently of fixtures", () => {
  const data = structuredClone(snapshot);
  const fixture = {
    authorized_documents: ["allowed"], retrieved_documents: ["allowed"],
    retrieved: ["stale-ranked"], cited_documents: ["allowed"], cited: ["stale-cited"],
    workspace_retrieval_captured: true,
  };
  data.rows[0].reviewStatus = data.rows[1].reviewStatus = "golden";
  data.rows[0].metadata = fixture;
  data.rows[1].metadata.evaluator_names = ["match"];
  const authority = { name: "authority", metric_id: "retrieval_unauthorized_rate", threshold: 100 };
  const citations = { name: "citations", metric_id: "retrieval_citation_coverage", threshold: 100 };
  const evaluators = [...draft().evaluators, authority, citations];
  const plan = overrides => buildWorkspaceEnginePlan(prepareWorkspaceEngineDraft(draft({ evaluators, ...overrides })), data);
  const missing = plan().rows[0];
  assert.deepEqual(missing.metadata, { authorized_documents: ["allowed"] });
  assert.equal(readWorkspaceEngineRetrievalCapture(missing.metadata), undefined);

  const retrieval = { retrievedDocuments: [], citedDocuments: ["new-citation"] };
  const outputs = draft().outputs.map(row => row.rowId === "row-a" ? { ...row, retrieval } : row);
  const captured = plan({ outputs }).rows[0];
  assert.deepEqual(captured.metadata, { authorized_documents: ["allowed"], workspace_retrieval_captured: true,
    retrieved_documents: [], cited_documents: ["new-citation"] });
  assert.deepEqual(readWorkspaceEngineRetrievalCapture(captured.metadata), retrieval);
  assert.deepEqual(data.rows[0].metadata, fixture);

  assert.throws(() => plan({ outputs, evaluators: [{ ...authority, params: { retrieved: ["allowed"] } }] }),
    { message: "engine_observed_retrieval_override_forbidden" });
  assert.throws(() => plan({ evaluators: [{ ...citations, params: { cited: "$expected.citations" } }] }),
    { message: "engine_observed_retrieval_override_forbidden" });
  assert.deepEqual(plan({ outputs, evaluators: [{ ...authority,
    params: { retrieved: "$metadata.retrieved_documents" } }] }).rows[0].metadata, captured.metadata);

  data.rows[0].reviewStatus = data.rows[1].reviewStatus = "synthetic";
  const { workspace_retrieval_captured: _untrusted, ...synthetic } = fixture;
  assert.deepEqual(plan().rows[0].metadata, synthetic);
  assert.deepEqual(plan({ outputs }).rows[0].metadata, captured.metadata);
});

test("workspace retrieval captures keep empty arrays explicit and reject label overrides", () => {
  const normalize = retrieval => prepareWorkspaceEngineDraft(draft({
    outputs: draft().outputs.map(row => ({ ...row, retrieval })),
  })).outputs[0].retrieval;
  assert.deepEqual(normalize({ retrievedDocuments: [], citedDocuments: [] }), { retrievedDocuments: [], citedDocuments: [] });
  for (const retrieval of [{}, { retrievedDocuments: [], authorizedDocuments: ["foreign"] }]) {
    assert.throws(() => normalize(retrieval), { message: "engine_request_fields_invalid" });
  }
  for (const retrieval of [{ retrievedDocuments: null }, { retrievedDocuments: "doc" },
    { retrievedDocuments: [" "] }, { retrievedDocuments: [], citedDocuments: [false] }]) {
    assert.throws(() => normalize(retrieval), { message: "engine_retrieval_capture_invalid" });
  }
});

test("worker connection stays inside configured transport and rejects a mismatched artifact", async () => {
  const plan = buildWorkspaceEnginePlan(prepareWorkspaceEngineDraft(draft()), snapshot);
  await assert.rejects(executeEngineWorker(plan, { origin: "http://external.example", token: fixtureToken,
    fetch: () => assert.fail("unsafe configuration must never send") }), { status: 503 });
  const content = { schema: "open-evals-engine-run-v1", engine_version: "0.1.0", plan: { ...plan, threshold: 100 },
    fingerprint: "a".repeat(64), plan_fingerprint: "b".repeat(64), decision: "pass", results: [], gates: {},
    sample_manifest: plan.rows.map(row => ({ row_id: row.row_id, fingerprint: "c".repeat(64) })) };
  let attempts = 0;
  await assert.rejects(executeEngineWorker(plan, { origin: "https://worker.example", token: fixtureToken,
    fetch: async (target, options) => {
      assert.equal(target.href, "https://worker.example/v1/runs");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, "Bearer " + fixtureToken);
      return ++attempts === 1 ? Response.json({ error: "engine_worker_busy" }, { status: 503 }) : Response.json(content);
    }
  }), { status: 502, message: "engine_response_invalid" });
  assert.equal(attempts, 2);
  attempts = 0;
  await assert.rejects(executeEngineWorker(plan, { origin: "https://worker.example", token: fixtureToken,
    fetch: async () => {
      attempts++;
      return Response.json({ error: "engine_worker_unavailable" }, { status: 503 });
    }
  }), { status: 502, message: "engine_worker_failed" });
  assert.equal(attempts, 1);
});

async function checkWorkspaceEngine(t, { inProcess }) {
  let state = { audit: [], plans: new Map(), runs: new Map(), sets: new Map(), versions: new Map(), workflows: new Map() };
  const systemRuns = new Map();
  let dataset = structuredClone(snapshot);
  let datasetWorkspace = "workspace-a";
  let currentWorkspace = "workspace-a";
  let denied = false;
  let requestedPermission;
  const transactionScope = new AsyncLocalStorage();
  let transactionTail = Promise.resolve();
  binding.auth = async mode => {
    if (denied) throw Object.assign(new Error("auth"), { status: 403 });
    assert.ok(["read", "write"].includes(mode));
    requestedPermission = mode;
    return { workspaceId: currentWorkspace, user: { id: "operator" } };
  };
  binding.transaction = callback => {
    const pending = transactionTail.then(() => transactionScope.run(true, async () => {
      const pendingState = structuredClone(state);
      const response = await callback({
          dataset(ws, id) { return ws === datasetWorkspace && id === dataset.version.id ? structuredClone(dataset) : undefined; },
          async query(sql, args) {
            if (sql.includes("from workspaces")) return { rows: [{ id: args[0] }] };
            if (sql.includes("p.resolved_plan end as claim")) {
              const row = systemRuns.get(args[1]);
              return { rows: row?.scope === args[0] ? [structuredClone(row)] : [] };
            }
            if (sql.includes("from workflow_runs where id")) {
              const found = pendingState.workflows.get(args[0]);
              return { rows: found?.workspaceId === args[1] ? [found] : [] };
            }
            if (sql.includes("from run_plans p left join eval_runs")) {
              const found = pendingState.plans.get(args[1]);
              if (!found || found.workspaceId !== args[0]) return { rows: [] };
              const run = [...pendingState.runs.values()].find(value => value.plan === args[1]);
              return { rows: [{ record: found.record, fingerprint: found.fingerprint,
                run: run?.id, scope: run?.workspaceId, key: run?.key, status: run ? "completed" : null }] };
            }
            if (sql.includes("from eval_sets s join eval_set_versions")) {
              const [workspaceId, storedSet, storedVersion] = args;
              if (pendingState.sets.get(storedSet)?.workspaceId !== workspaceId) return { rows: [] };
              const candidates = [...pendingState.versions.values()]
                .filter(row => row.set === storedSet && (!storedVersion || row.id === storedVersion))
                .sort((a, b) => b.version - a.version);
              return { rows: candidates.slice(0, 1) };
            }
            if (sql.startsWith("insert into workflow_runs")) {
              const [id, workspaceId, workflow, subject, key, output] = args;
              assert.equal(pendingState.workflows.has(id), false);
              pendingState.workflows.set(id, { workspaceId, workflow, subject, key, status: "running", record: JSON.parse(output) });
            } else if (sql.startsWith("update workflow_runs set output")) {
              const row = pendingState.workflows.get(args[0]);
              assert.equal(row.workspaceId, args[1]);
              assert.equal(row.status, "running");
              row.record = JSON.parse(args[2]);
            } else if (sql.startsWith("update workflow_runs set status")) {
              const row = pendingState.workflows.get(args[0]);
              assert.equal(row.workspaceId, args[1]);
              assert.equal(row.status, "running");
              Object.assign(row, { status: "completed", record: null });
              return { rows: [{ id: args[0] }] };
            } else if (sql.startsWith("insert into run_plans")) {
              const [id, workspaceId, json, fingerprint] = args;
              assert.equal(pendingState.plans.has(id), false);
              pendingState.plans.set(id, { workspaceId, record: JSON.parse(json), fingerprint });
            } else if (sql.startsWith("insert into eval_runs")) {
              const [id, workspaceId, plan, key] = args;
              pendingState.runs.set(id, { id, workspaceId, plan, key });
            } else if (sql.startsWith("insert into eval_sets")) {
              const [id, workspaceId, name] = args;
              assert.equal(pendingState.sets.has(id), false);
              pendingState.sets.set(id, { workspaceId, name });
            } else if (sql.startsWith("update eval_sets set name")) {
              const [id, workspaceId, name] = args;
              assert.equal(pendingState.sets.get(id).workspaceId, workspaceId);
              pendingState.sets.set(id, { workspaceId, name });
            } else if (sql.startsWith("insert into eval_set_versions")) {
              const [id, set, version, record, fingerprint] = args;
              assert.equal(pendingState.versions.has(id), false);
              pendingState.versions.set(id, { id, set, version, fingerprint, record: JSON.parse(record) });
            } else if (sql.startsWith("insert into audit_events")) {
              pendingState.audit.push(args);
            } else {
              assert.fail("unexpected SQL: " + sql);
            }
            return { rows: [] };
          }
      });
      state = pendingState;
      return response;
    }));
    transactionTail = pending.catch(() => undefined);
    return pending;
  };
  const python = process.env.OPEN_EVALS_PYTHON ?? "python3";
  const env = { ...process.env, PYTHONPATH: process.env.OPEN_EVALS_TEST_ENGINE_PATH ?? fileURLToPath(new URL("python/open_evals_engine/src", repo)),
    OPEN_EVALS_ENGINE_TOKEN: fixtureToken, PYTHONDONTWRITEBYTECODE: "1" };
  async function startWorker() {
    const child = spawn(python, ["-B", "-m", "open_evals_engine", "serve", "--port", "0"], {
      cwd: fileURLToPath(repo), env, stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-4096); });
    const exited = once(child, "close");
    async function stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
    t.after(stop);
    const ready = await Promise.race([once(child.stdout, "data", { signal: AbortSignal.timeout(5_000) }),
      exited.then(() => { throw new Error(`engine worker exited before startup: ${stderr.trim()}`); })]);
    const origin = /127\.0\.0\.1:\d+/.exec(String(ready[0]))?.[0];
    assert.ok(origin);
    process.env.OPEN_EVALS_ENGINE_ORIGIN = `http://${origin}`;
    return stop;
  }
  const nativeFetch = globalThis.fetch;
  const oldOrigin = process.env.OPEN_EVALS_ENGINE_ORIGIN, oldToken = process.env.OPEN_EVALS_ENGINE_TOKEN;
  const fixtureOrigin = "http://127.0.0.1:4170";
  const stopFirstWorker = inProcess ? undefined : await startWorker();
  if (inProcess) process.env.OPEN_EVALS_ENGINE_ORIGIN = fixtureOrigin;
  const workerFetch = inProcess ? (target, options) => {
    const address = new URL(target);
    assert.equal(address.origin, fixtureOrigin);
    options.signal?.throwIfAborted();
    const input = JSON.stringify({ method: options.method, path: address.pathname,
      headers: Object.fromEntries(new Headers(options.headers)), body: options.body ?? "" });
    const child = spawnSync(python, ["-B", fileURLToPath(new URL("./python-worker-request.py", import.meta.url))], {
      input, env, encoding: "utf8", timeout: 15_000, cwd: fileURLToPath(repo),
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, child.stderr);
    const { body, status, headers } = JSON.parse(child.stdout);
    return new Response(body, { status, headers });
  } : nativeFetch;
  process.env.OPEN_EVALS_ENGINE_TOKEN = fixtureToken;
  t.after(() => {
    globalThis.fetch = nativeFetch;
    if (oldOrigin === undefined) delete process.env.OPEN_EVALS_ENGINE_ORIGIN; else process.env.OPEN_EVALS_ENGINE_ORIGIN = oldOrigin;
    if (oldToken === undefined) delete process.env.OPEN_EVALS_ENGINE_TOKEN; else process.env.OPEN_EVALS_ENGINE_TOKEN = oldToken;
  });
  let workerCalls = 0;
  let changeAfterFetch = false;
  let forgeUnexecutedMeasurement = false;
  let forgeReleaseArtifact;
  let releaseRequest;
  let failNextBatchStep = false;
  let onBatchStep;
  let onEngineRunReply;
  let handleCliRequest;
  let verificationBody;
  globalThis.fetch = async (...args) => {
    assert.equal(transactionScope.getStore(), undefined);
    if (handleCliRequest && String(args[0]).startsWith("https://workspace.fixture/")) return handleCliRequest(...args);
    workerCalls++;
    if (String(args[0]).endsWith("/v1/runs/verify")) verificationBody = args[1].body;
    if (String(args[0]).endsWith("/v1/matrix/batches/step")) await onBatchStep?.();
    if (failNextBatchStep && String(args[0]).endsWith("/v1/matrix/batches/step")) {
      failNextBatchStep = false;
      return Response.json({ error: "fixture_worker_unavailable" }, { status: 503 });
    }
    if (String(args[0]).endsWith("/v1/release/sources/compare")) releaseRequest = JSON.parse(args[1].body);
    const response = await workerFetch(...args);
    if (response.ok && String(args[0]).endsWith("/v1/runs")) await onEngineRunReply?.();
    if (changeAfterFetch) dataset.rows[0].input = "Changed after selection";
    if (forgeUnexecutedMeasurement) {
      const artifact = await response.json();
      artifact.results.push({ ...artifact.results[0], row_id: artifact.unexecuted_row_ids[0] });
      return Response.json(artifact);
    }
    if (forgeReleaseArtifact) {
      const artifact = await response.json();
      forgeReleaseArtifact(artifact);
      return Response.json(artifact);
    }
    return response;
  };
  denied = true;
  assert.equal((await post(draft())).status, 403);
  assert.equal(workerCalls, 0);
  denied = false;

  const [first, retry] = await Promise.all([post(draft()), post(draft({ outputs: draft().outputs.reverse() }))]);
  assert.deepEqual([first.status, retry.status].sort(), [200, 201]);
  const content = await first.text();
  assert.equal(await retry.text(), content);
  assert.equal(await (await get()).text(), content);
  assert.equal(state.plans.size, 1);
  assert.equal(state.runs.size, 1);
  assert.equal(state.audit.length, 1);
  const record = JSON.parse(content);
  assert.equal(record.decision, "pass");
  assert.equal(record.results.length, 2);
  validateWorkspaceEngineArtifact(content, buildWorkspaceEnginePlan(prepareWorkspaceEngineDraft(draft()), dataset));
  const replay = spawnSync(python, ["-B", "-m", "open_evals_engine", "verify", "-"], { input: content, env, encoding: "utf8" });
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).fingerprint, record.fingerprint);
  const beforeReplay = workerCalls;
  assert.equal((await post(draft())).headers.get("X-Open-Evals-Replayed"), "true");
  assert.equal(workerCalls, beforeReplay);
  assert.equal((await post(draft({ threshold: 99 }))).status, 409);
  await t.test("workspace verification pins the saved artifact and replays it at the configured worker", async verifyTest => {
    const pin = { expectedArtifactFingerprint: record.fingerprint };
    const stored = structuredClone(state);
    const beforeVerify = workerCalls;
    denied = true;
    assert.equal((await verify(runId, pin)).status, 403);
    denied = false;
    currentWorkspace = "workspace-b";
    assert.equal((await verify(runId, pin)).status, 404);
    currentWorkspace = "workspace-a";
    assert.equal((await verify(secondId, pin)).status, 404);
    assert.equal((await verify(runId, { expectedArtifactFingerprint: "no-pin" })).status, 422);
    assert.equal((await verify(runId, { ...pin, artifact: content })).status, 413);
    assert.equal((await verify(runId, { ...pin, artifact: {} })).status, 422);
    assert.equal((await verify(runId, '{"expectedArtifactFingerprint":"fake",' + JSON.stringify(pin).slice(1))).status, 400);
    const conflict = await verify(runId, { expectedArtifactFingerprint: "1".repeat(64) });
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), { error: "engine_artifact_fingerprint_mismatch" });
    assert.equal(workerCalls, beforeVerify);
    const matched = await verify(runId, pin);
    assert.equal(requestedPermission, "read");
    assert.equal(matched.status, 200);
    assert.equal(matched.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await matched.json(), {
      runId, artifactFingerprint: record.fingerprint, decision: "pass", verified: true
    });
    assert.equal(verificationBody, content);
    assert.equal(workerCalls, beforeVerify + 1);
    forgeReleaseArtifact = value => { value.decision = "hard_fail"; };
    try {
      const forged = await verify(runId, pin);
      assert.equal(forged.status, 502);
      assert.deepEqual(await forged.json(), { error: "engine_verification_response_invalid" });
    } finally { forgeReleaseArtifact = undefined; }
    const origin = process.env.OPEN_EVALS_ENGINE_ORIGIN;
    delete process.env.OPEN_EVALS_ENGINE_ORIGIN;
    try {
      const unconfigured = await verify(runId, pin);
      assert.equal(unconfigured.status, 503);
      assert.deepEqual(await unconfigured.json(), { error: "engine_verification_worker_not_configured" });
    } finally { process.env.OPEN_EVALS_ENGINE_ORIGIN = origin; }
    assert.deepEqual(state, stored);
    assert.equal(await (await get()).text(), content);
    verifyTest.diagnostic("Replayed saved pass " + record.fingerprint);
  });
  currentWorkspace = "workspace-b";
  assert.equal((await get()).status, 404);
  assert.equal((await post(draft())).status, 404);

  currentWorkspace = "workspace-a";
  changeAfterFetch = true;
  assert.equal((await post(draft({ runId: secondId }))).status, 409);
  assert.equal((await get(secondId)).status, 404);
  assert.equal(state.plans.size, 1);
  assert.equal(state.audit.length, 1);
  [...state.plans.values()][0].record.artifactJson += "\n";
  assert.equal((await get()).status, 409);
  const beforeCorrupt = workerCalls;
  assert.equal((await verify(runId, { expectedArtifactFingerprint: record.fingerprint })).status, 409);
  assert.equal(workerCalls, beforeCorrupt);
  if (inProcess) return;

  await t.test("a saved evaluator version pins complete and batched runs after another version is saved", async pinnedTest => {
    changeAfterFetch = false;
    dataset = structuredClone(snapshot);
    const setId = "00000000-0000-4000-8000-000000000003";
    const versionId = "00000000-0000-4000-8000-000000000004";
    const nextVersionId = "00000000-0000-4000-8000-000000000005";
    const otherVersionId = "00000000-0000-4000-8000-000000000006";
    const set = { schemaVersion: "workspace-engine-eval-set-draft-v1", setId, versionId,
      expectedVersionId: null, name: "confirmation-set", threshold: 80, evaluators: draft().evaluators };
    assert.equal((await postSet({ ...set, evaluators: [{ ...set.evaluators[0], metric_id: "llm_rubric" }] })).status, 422);
    assert.equal(state.versions.size, 0);
    const first = await postSet(set);
    assert.equal(first.status, 201);
    const { version } = await first.json();
    assert.deepEqual(version.implementations, [{ name: "match", metric_id: "rouge_l", implementation_id: "core:rouge_l", version: 1 }]);
    const beforeRetry = workerCalls;
    const retry = await postSet(set);
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), { version, replayed: true });
    assert.equal((await postSet({ ...set, threshold: 85 })).status, 409);
    assert.equal(workerCalls, beforeRetry);
    const next = { ...set, versionId: nextVersionId, expectedVersionId: versionId, threshold: 100 };
    const advanced = await Promise.all([postSet(next), postSet({ ...next, versionId: otherVersionId })]);
    assert.deepEqual(advanced.map(value => value.status).sort(), [201, 409]);
    const head = await GET_SET_HEAD(new Request("http://localhost/api/v1/engine-eval-sets/fixture"),
      { params: Promise.resolve({ setId }) });
    assert.equal((await head.json()).version.version, 2);
    const exact = () => GET_SET(new Request("http://localhost/api/v1/engine-eval-sets/fixture"), { params: Promise.resolve({ setId, versionId }) });
    assert.deepEqual(await (await exact()).json(), { version });
    const pinned = { schemaVersion: "workspace-engine-run-request-v2", runId: secondId, datasetVersionId,
      outputs: draft().outputs, evalSetVersion: { setId, versionId, fingerprint: version.fingerprint } };
    const beforeRejectedRun = workerCalls;
    const changedPin = { ...pinned, evalSetVersion: { ...pinned.evalSetVersion, fingerprint: "b".repeat(64) } };
    assert.equal((await post(changedPin)).status, 409);
    assert.equal((await submitDraft(POST_PREVIEW, "run-plans/resolve", changedPin)).status, 409);
    const pinnedPreview = await submitDraft(POST_PREVIEW, "run-plans/resolve", pinned);
    assert.equal(pinnedPreview.status, 200);
    const pinnedDraft = await pinnedPreview.json();
    assert.equal(pinnedDraft.plan.eval_set_version.version_id, versionId);
    assert.deepEqual(pinnedDraft.plan.eval_set_version.implementations, version.implementations);
    assert.equal(workerCalls, beforeRejectedRun);
    const response = await post(pinned);
    assert.equal(response.status, 201);
    const artifact = await response.text();
    validateWorkspaceEngineArtifact(artifact, pinnedDraft.plan);
    const record = JSON.parse(artifact);
    assert.equal(record.schema, "open-evals-engine-run-v2");
    assert.equal(record.plan.threshold, 80);
    assert.deepEqual(record.plan.eval_set_version, { set_id: setId, version_id: versionId,
      fingerprint: version.fingerprint, implementations: version.implementations });
    const verified = spawnSync(python, ["-B", "-m", "open_evals_engine", "verify", "-"], { input: artifact, env, encoding: "utf8" });
    assert.equal(verified.status, 0, verified.stderr);
    assert.equal(JSON.parse(verified.stdout).verified, true);

    await pinnedTest.test("transfers an exact evaluator version and scores equivalently in another workspace", async transferTest => {
      const destination = { workspaceId: "workspace-b", setId: "00000000-0000-4000-8000-000000000091",
        versionId: "00000000-0000-4000-8000-000000000092", expectedVersionId: null };
      const base = "/api/v1/engine-eval-sets";
      const sourcePath = `${base}/${setId}/versions/${versionId}`;
      const readVersion = (path, id, revision) => GET_SET(new Request("http://localhost" + path),
        { params: Promise.resolve({ setId: id, versionId: revision }) });
      const query = "?packageForVersion=" + version.fingerprint;
      assert.equal((await readVersion(sourcePath + "?packageForVersion=invalid", setId, versionId)).status, 422);
      assert.equal((await readVersion(sourcePath + "?packageForVersion=" + "f".repeat(64), setId, versionId)).status, 409);
      const exported = await readVersion(sourcePath + query, setId, versionId);
      assert.equal(exported.status, 200);
      const original = await exported.json();
      assert.equal(original.source.fingerprint, version.fingerprint);
      assert.equal(original.threshold, 80);
      assert.deepEqual(original.implementations, version.implementations);
      assert.deepEqual(Object.keys(original).sort(),
        ["evaluators", "fingerprint", "implementations", "name", "schemaVersion", "source", "threshold"]);

      const portable = await portableWorkspaceCli(transferTest, "eval", new Map([
        [`GET ${base}/:id/versions/${versionId}${query}`, req => GET_SET(req, { params: Promise.resolve({ setId, versionId }) })],
        [`GET ${base}/:id/versions/${destination.versionId}`, req => GET_SET(req, { params: Promise.resolve(destination) })],
        [`POST ${base}`, POST_SET],
      ]));
      const out = portable.file("evaluators.json");
      const { packageFingerprint } = await portable.cli(["set-export", "--set-id", setId, "--version-id", versionId,
        "--version-fingerprint", version.fingerprint, "--out", out]);
      assert.equal(packageFingerprint, original.fingerprint);
      assert.deepEqual(JSON.parse(await readFile(out, "utf8")), original);
      assert.equal((await stat(out)).mode & 0o777, 0o600);
      await portable.save("destination.json", destination);
      const request = { schemaVersion: "workspace-engine-eval-set-import-v1", destination, packageFingerprint, package: original };
      const beforeImport = structuredClone(state);
      const calls = workerCalls;
      assert.equal((await postSet(request)).status, 403);
      currentWorkspace = datasetWorkspace = destination.workspaceId;
      try {
        assert.equal((await readVersion(sourcePath + query, setId, versionId)).status, 404);
        const tampered = await postSet({ ...request, package: { ...original, threshold: 0 } });
        assert.equal(tampered.status, 422);
        assert.equal((await postSet({ ...request, packageFingerprint: "f".repeat(64) })).status, 409);
        assert.equal(workerCalls, calls);
        const incompatible = { ...original, implementations: original.implementations.map(pin => ({ ...pin, version: pin.version + 1 })) };
        delete incompatible.fingerprint;
        incompatible.fingerprint = stableHash(incompatible, 64);
        const rejected = await postSet({ ...request, package: incompatible, packageFingerprint: incompatible.fingerprint });
        assert.equal(rejected.status, 409);
        assert.deepEqual(await rejected.json(), { error: "engine_eval_set_implementation_mismatch" });
        assert.deepEqual(state, beforeImport);

        const args = ["set-import", "--file", out, "--package-fingerprint", packageFingerprint,
          "--destination-file", portable.file("destination.json"), "--out", portable.file("receipt.json")];
        const imported = await portable.cli(args);
        assert.equal(imported.replayed, false);
        assert.equal(imported.evalSetVersion.versionId, destination.versionId);
        assert.notEqual(imported.evalSetVersion.fingerprint, version.fingerprint);
        const replayed = await portable.cli(args);
        assert.equal(replayed.replayed, true);
        assert.equal(replayed.artifactWrite, "unchanged");
        assert.equal(state.versions.size, beforeImport.versions.size + 1);
        assert.equal(state.audit.length, beforeImport.audit.length + 1);

        const destinationRun = await post({ ...pinned, runId: "00000000-0000-4000-8000-000000000093",
          evalSetVersion: imported.evalSetVersion });
        assert.equal(destinationRun.status, 201);
        const graded = await destinationRun.json();
        assert.equal(graded.decision, record.decision);
        assert.deepEqual(graded.results, record.results);
        assert.deepEqual(graded.plan.eval_set_version.implementations, record.plan.eval_set_version.implementations);
        transferTest.diagnostic(`Evaluator package ${packageFingerprint}; destination run ${graded.fingerprint}`);
      } finally {
        datasetWorkspace = currentWorkspace = "workspace-a";
      }
    });

    const batchedId = "00000000-0000-4000-8000-000000000007";
    const zeroBudgetId = "00000000-0000-4000-8000-000000000008";
    const rejectedId = "00000000-0000-4000-8000-000000000009";
    const completeBatchId = "00000000-0000-4000-8000-000000000010";
    const batched = { ...pinned, schemaVersion: "workspace-engine-run-request-v3", runId: batchedId,
      stopPolicy: { batch_size: 1 }, outputs: [
        { rowId: "row-b", output: "Confirmed" }, { rowId: "row-a", output: "Different" }
      ] };
    const beforeBatch = workerCalls;
    for (const stopPolicy of [{ batch_size: 0 }, { math_early_stop: 1 }, { max_tokens: 0.5 },
      { max_failure_rate: 101 }, { unknown: true }]) {
      assert.equal((await post({ ...batched, stopPolicy })).status, 422);
    }
    assert.equal((await post({ ...batched, evalSetVersion: { ...batched.evalSetVersion, fingerprint: "f".repeat(64) } })).status, 409);
    assert.equal(workerCalls, beforeBatch);
    const firstBatch = await post(batched);
    assert.equal(firstBatch.status, 201);
    const batchedBytes = await firstBatch.text();
    const stopped = JSON.parse(batchedBytes);
    assert.equal(stopped.schema, "open-evals-engine-batched-run-v1");
    assert.equal(stopped.decision, "hard_fail");
    assert.equal(stopped.plan.threshold, 80);
    assert.deepEqual(stopped.plan.eval_set_version, record.plan.eval_set_version);
    assert.deepEqual(stopped.plan.stop_policy, { batch_size: 1 });
    assert.deepEqual(stopped.executed_row_ids, ["row-a"]);
    assert.deepEqual(stopped.unexecuted_row_ids, ["row-b"]);
    assert.deepEqual(stopped.results.map(item => item.row_id), ["row-a"]);
    assert.equal(stopped.batch_progress.stop_reason.type, "dataset_pass_impossible");
    assert.equal(stopped.batch_progress.max_possible_pass_rate, 50);
    assert.equal(await (await get(batchedId)).text(), batchedBytes);
    const checkBatch = spawnSync(python, ["-B", "-m", "open_evals_engine", "verify", "-"], { input: batchedBytes, env, encoding: "utf8" });
    assert.equal(checkBatch.status, 0, checkBatch.stderr);
    assert.equal(JSON.parse(checkBatch.stdout).fingerprint, stopped.fingerprint);

    const beforeBatchRetry = workerCalls;
    const batchRetry = await post({ ...batched, outputs: [...batched.outputs].reverse() });
    assert.equal(batchRetry.status, 200);
    assert.equal(batchRetry.headers.get("X-Open-Evals-Replayed"), "true");
    assert.equal(await batchRetry.text(), batchedBytes);
    assert.equal((await post({ ...batched, stopPolicy: { batch_size: 2 } })).status, 409);
    assert.equal(workerCalls, beforeBatchRetry);

    const zeroBudget = await post({ ...batched, runId: zeroBudgetId, stopPolicy: { max_tokens: 0 } });
    assert.equal(zeroBudget.status, 201);
    const blocked = await zeroBudget.json();
    assert.equal(blocked.decision, "hard_fail");
    assert.deepEqual(blocked.executed_row_ids, []);
    assert.deepEqual(blocked.unexecuted_row_ids, ["row-a", "row-b"]);
    assert.equal(blocked.batch_progress.stop_reason.type, "zero_budget");

    const completed = await post({ ...batched, runId: completeBatchId, outputs: pinned.outputs });
    assert.equal(completed.status, 201);
    const completeRun = await completed.json();
    assert.equal(completeRun.decision, "pass");
    assert.deepEqual(completeRun.executed_row_ids, ["row-a", "row-b"]);
    assert.deepEqual(completeRun.unexecuted_row_ids, []);
    assert.equal(completeRun.batch_progress.batch_count, 2);
    assert.equal(completeRun.batch_progress.stop_reason, null);

    for (const altered of [
      { ...stopped, executed_row_ids: ["row-b"], unexecuted_row_ids: ["row-a"] },
      { ...stopped, decision: "pass" },
      { ...stopped, batch_progress: { ...stopped.batch_progress, observed_rows: 2 } },
      { ...stopped, uncovered_rows: ["row-b"] },
      { ...stopped, gates: { ...stopped.gates, rows: { ...stopped.gates.rows,
        rows: [...stopped.gates.rows.rows, { row_id: "row-b" }] } } },
    ]) {
      assert.throws(() => validateWorkspaceEngineArtifact(JSON.stringify(altered), stopped.plan),
        { message: "engine_response_invalid" });
    }
    forgeUnexecutedMeasurement = true;
    const writesBefore = state.audit.length;
    assert.equal((await post({ ...batched, runId: rejectedId })).status, 502);
    assert.equal((await get(rejectedId)).status, 404);
    assert.equal(state.audit.length, writesBefore);
    forgeUnexecutedMeasurement = false;

    await pinnedTest.test("the release route compares scoped saved artifacts and returns the exact replayable receipt", async releaseTest => {
      const candidateId = "00000000-0000-4000-8000-000000000011";
      const foreignSnapshotId = "00000000-0000-4000-8000-000000000012";
      const passingCandidateId = "00000000-0000-4000-8000-000000000013";
      const response = await post({ ...batched, runId: candidateId, outputs: [
        { rowId: "row-a", output: "Confirmed" }, { rowId: "row-b", output: "Different" }
      ] });
      assert.equal(response.status, 201);
      const baseline = await (await get(completeBatchId)).json();
      const candidate = await (await get(candidateId)).json();
      assert.deepEqual(candidate.unexecuted_row_ids, []);
      const plan = {
        schema: "open-evals-release-source-plan-v1", target: "confirmations", instrument_commit: "instrument-v1",
        instrument_checksum: "c".repeat(64), absolute_threshold: 80, maximum_regression: 2,
        baseline: { kind: "engine", run_id: completeBatchId, behavior_checksum: "a".repeat(64), result_fingerprint: baseline.fingerprint },
        candidate: { kind: "engine", run_id: candidateId, behavior_checksum: "b".repeat(64), result_fingerprint: candidate.fingerprint },
      };
      const approvedPlanFingerprint = stableHash(plan, 64);
      const writesBeforeComparison = state.audit.length;
      const result = await compare(plan);
      assert.equal(requestedPermission, "read");
      assert.equal(result.status, 200);
      assert.equal(result.headers.get("Cache-Control"), "no-store");
      const bytes = await result.text();
      const artifact = JSON.parse(bytes);
      assert.equal(artifact.decision, "fail");
      assert.equal(artifact.comparison.report.regression_count, 1);
      assert.equal(artifact.comparison.report.paired_rows, 2);
      assert.equal(artifact.plan_fingerprint, approvedPlanFingerprint);
      assert.deepEqual(releaseRequest, { plan, sources: { baseline, candidate } });
      assert.ok(!bytes.includes("Confirm status again"));
      assert.ok(!bytes.includes("Different"));
      assert.equal(await (await compare(plan)).text(), bytes);
      assert.equal(state.audit.length, writesBeforeComparison);
      const verified = spawnSync(python, ["-B", "-m", "open_evals_engine", "release-source-verify", "-"], {
        input: JSON.stringify({ record: artifact, sources: { baseline, candidate }, expected_plan_fingerprint: approvedPlanFingerprint }),
        env, encoding: "utf8"
      });
      assert.equal(verified.status, 0, verified.stderr);
      assert.equal(JSON.parse(verified.stdout).fingerprint, artifact.fingerprint);

      const portable = await portableWorkspaceCli(releaseTest, "eval", new Map([
        ["POST /api/v1/engine-runs/compare", POST_COMPARISON],
        ["POST /api/v1/engine-runs/review", POST_REVIEW],
        ["POST /api/v1/eval-runs", POST_GENERAL],
        ["GET /api/v1/engine-runs/:id", GET],
        ["GET /api/v1/engine-runs/:id/status", GET_STATUS],
        ["POST /api/v1/engine-runs/:id/verify", POST_VERIFY],
      ]));
      const command = (args, status = 0) => portable.cli(args, status, { OPEN_EVALS_PYTHON: python });
      const portableExport = async (arm, output) => {
        const result = await command(["export", "--run-id", arm.run_id, "--artifact-fingerprint", arm.result_fingerprint, "--out", portable.file(output)]);
        assert.equal(result.artifactWrite, "created");
        assert.deepEqual(await readFile(portable.file(output)), Buffer.from(await (await get(arm.run_id)).arrayBuffer()));
      };
      async function portableRelease(releaseRequest, name, expectedDecision) {
        const input = name + "-plan.json", report = name + "-comparison.json";
        const candidate = name + "-candidate.json";
        await portable.save(input, releaseRequest);
        const { planFingerprint } = await command(["comparison-pin", "--file", portable.file(input)]);
        const compareArgs = ["compare", "--file", portable.file(input), "--plan-fingerprint", planFingerprint, "--out", portable.file(report)];
        const result = await command(compareArgs, expectedDecision === "pass" ? 0 : 3);
        assert.equal(result.decision, expectedDecision);
        assert.equal(result.planFingerprint, planFingerprint);
        assert.equal(await readFile(portable.file(report), "utf8"), await (await compare(releaseRequest)).text());
        assert.equal((await stat(portable.file(report))).mode & 0o777, 0o600);
        await portableExport((releaseRequest.plan ?? releaseRequest).candidate, candidate);
        const replayArgs = ["replay-comparison", "--file", portable.file(input), "--plan-fingerprint", planFingerprint,
          "--report", portable.file(report), "--baseline", portable.file("baseline.json"), "--candidate", portable.file(candidate)];
        const requestCount = portable.requestCount();
        assert.deepEqual(await command(replayArgs), {
          decision: expectedDecision, planFingerprint, fingerprint: result.fingerprint, verified: true,
        });
        assert.equal(portable.requestCount(), requestCount);
        return { replayArgs, planFingerprint, fingerprint: result.fingerprint };
      }

      await releaseTest.test("the extracted CLI uses canonical plan pins and replays original run files offline", async task => {
        await portableExport(plan.baseline, "baseline.json");
        const adjusted = { ...plan, maximum_regression: 0.0000001 };
        const blocked = await portableRelease(adjusted, "regression", "fail");
        assert.notEqual(blocked.planFingerprint, stableHash(adjusted, 64));
        const requests = portable.requestCount();
        assert.equal((await command(["compare", "--file", portable.file("regression-plan.json"), "--plan-fingerprint", "0".repeat(64),
          "--out", portable.file("wrong.json")], 1)).error, "eval_comparison_plan_pin_mismatch");
        assert.equal(portable.requestCount(), requests);
        await portable.save("unrelated.json", baseline);
        assert.equal((await command([...blocked.replayArgs.slice(0, -1), portable.file("unrelated.json")], 1)).error,
          "eval_comparison_source_pin_mismatch");
        assert.equal((await command(["export", "--run-id", plan.candidate.run_id, "--artifact-fingerprint", plan.baseline.result_fingerprint,
          "--out", portable.file("wrong.json")], 1)).error, "engine_export_pin_mismatch");
        await assert.rejects(stat(portable.file("wrong.json")), { code: "ENOENT" });
        const readonly = await command(["status", "--run-id", plan.candidate.run_id]);
        assert.equal(readonly.artifactFingerprint, plan.candidate.result_fingerprint);
        const confirmed = await command(["verify", "--run-id", plan.candidate.run_id, "--artifact-fingerprint", readonly.artifactFingerprint]);
        assert.equal(confirmed.verified, true);
        task.diagnostic(`Portable eval archive ${createHash("sha256").update(await readFile(portable.archive)).digest("hex")}; comparison ${blocked.fingerprint} from ${blocked.planFingerprint}`);
      });

      const passing = await post({ ...batched, runId: passingCandidateId, outputs: pinned.outputs });
      assert.equal(passing.status, 201);
      const passingArtifact = await passing.json();
      assert.equal(passingArtifact.fingerprint, baseline.fingerprint);
      const passingPlan = { ...plan, candidate: { ...plan.candidate, run_id: passingCandidateId,
        result_fingerprint: passingArtifact.fingerprint } };
      const accepted = await compare(passingPlan);
      assert.equal(accepted.status, 200);
      const acceptedRecord = await accepted.json();
      assert.equal(acceptedRecord.decision, "pass");
      assert.deepEqual(acceptedRecord.comparison.report.reasons, []);

      const statisticalPolicy = { expected_pairs: 2, minimum_pairs: 2, confidence: 0.95,
        minimum_candidate_pass_rate_lower_bound: 80, minimum_mean_delta_lower_bound: 0 };
      await releaseTest.test("saved-run comparisons enforce and replay their pinned statistical policy", async () => {
        const blockedPlan = { ...passingPlan, paired_statistics: statisticalPolicy };
        const auditBefore = state.audit.length;
        const blocked = await compare(blockedPlan);
        assert.equal(blocked.status, 200);
        const record = await blocked.json();
        const report = record.comparison.report;
        assert.equal(record.decision, "fail");
        assert.deepEqual(record.comparison.plan.paired_statistics, statisticalPolicy);
        assert.deepEqual(report.reasons, ["candidate_pass_rate_lower_bound_failed"]);
        assert.deepEqual(report.paired_statistics, { expected_pairs: 2, paired_rows: 2,
          missing_pairs: 0, unexpected_pairs: 0, baseline_passes: 2, candidate_passes: 2,
          confidence: 0.95, candidate_pass_rate_lower_bound: 42.503061, mean_paired_score_delta: 0,
          mean_delta_bootstrap_interval: { lower: 0, upper: 0 }, bootstrap_draws: 2048,
          discordant_rows: 0, mcnemar_exact_p_value: 1 });
        const replay = await portableRelease(blockedPlan, "statistics", "fail");
        assert.equal(replay.fingerprint, record.fingerprint);
        const reviewFile = portable.file("statistics-review-request.json");
        await portable.save("statistics-review-request.json", { plan: blockedPlan, page: { offset: 0, limit: 1 } });
        const reviewed = await command(["review", "--file", reviewFile, "--plan-fingerprint", replay.planFingerprint,
          "--out", portable.file("statistics-review.json")]);
        assert.equal(reviewed.comparisonFingerprint, record.fingerprint);
        assert.equal(reviewed.decision, "fail");
        const passing = await compare({ ...blockedPlan, paired_statistics: {
          ...statisticalPolicy, minimum_candidate_pass_rate_lower_bound: 40 } });
        assert.equal(passing.status, 200);
        assert.equal((await passing.json()).decision, "pass");
        const incomplete = await compare({ ...blockedPlan, paired_statistics: { ...statisticalPolicy,
          expected_pairs: 3, minimum_pairs: 3 } });
        assert.equal(incomplete.status, 200);
        const missing = (await incomplete.json()).comparison.report;
        assert.deepEqual(missing.reasons, ["paired_sample_size_mismatch", "insufficient_paired_samples"]);
        assert.equal(missing.paired_statistics.missing_pairs, 1);
        assert.equal(missing.paired_statistics.candidate_pass_rate_lower_bound, null);
        const callsBefore = workerCalls;
        assert.equal((await compare({ ...blockedPlan, paired_statistics: { ...statisticalPolicy, expected_pairs: true } })).status, 422);
        assert.equal(workerCalls, callsBefore);
        try {
          forgeReleaseArtifact = artifact => { delete artifact.comparison.report.paired_statistics; };
          assert.equal((await compare(blockedPlan)).status, 502);
          forgeReleaseArtifact = artifact => { artifact.comparison.report.paired_statistics.candidate_passes = 1; };
          assert.equal((await compare(blockedPlan)).status, 502);
        } finally {
          forgeReleaseArtifact = undefined;
        }
        assert.equal(state.audit.length, auditBefore);
      });

      await releaseTest.test("a saved-run release enforces its separately pinned cohort gates", async () => {
        const rows = acceptedRecord.comparison.plan.candidate.executed_row_ids;
        const prepared = spawnSync(python, ["-B", "-m", "open_evals_engine", "release-projected-plan", "-"], {
          input: JSON.stringify({ comparison_plan: acceptedRecord.comparison.plan, slices: {
            definitions: [{ id: "required-locale", where: [{ field: "locale", operator: "equals", value: "es-ES" }],
              gates: { minimum_rows: 2, pass_rate_min: 1 } }],
            row_attributes: Object.fromEntries(rows.map((row, index) => [row, { locale: index === 0 ? "es-ES" : "en" }])),
          } }),
          env, encoding: "utf8", timeout: 10_000
        });
        assert.equal(prepared.status, 0, prepared.stderr);
        const sliced = { ...passingPlan, schema: "open-evals-release-source-plan-v3",
          slices: JSON.parse(prepared.stdout).plan.slices };
        const auditBefore = state.audit.length;
        const response = await compare(sliced);
        assert.equal(response.status, 200);
        const record = await response.json();
        assert.equal(record.comparison.decision, "pass");
        assert.equal(record.decision, "fail");
        assert.deepEqual(record.slices.failed, ["required-locale"]);
        assert.equal(record.slices.results["required-locale"].candidate.row_count, 1);
        assert.equal(record.plan_fingerprint, stableHash(sliced, 64));
        assert.deepEqual(releaseRequest, { plan: sliced, sources: { baseline, candidate: passingArtifact } });
        assert.equal(state.audit.length, auditBefore);
        await portableRelease(sliced, "sliced", "fail");
        const combined = await compare({ ...sliced, paired_statistics: statisticalPolicy });
        assert.equal(combined.status, 200);
        const combinedRecord = await combined.json();
        assert.equal(combinedRecord.slices.decision, "fail");
        assert.deepEqual(combinedRecord.comparison.report.reasons, ["candidate_pass_rate_lower_bound_failed"]);
        const malformed = structuredClone(sliced);
        malformed.slices.slices[0].gates.minimum_rows = 0;
        assert.equal((await compare(malformed)).status, 422);
      });

      await releaseTest.test("the calibrated workspace release replays its suite and blocks incomplete evidence", async () => {
        const callEngine = (command, value, expectedStatus = 0) => {
          const result = spawnSync(python, ["-B", "-m", "open_evals_engine", command, "-"], {
            input: JSON.stringify(value), env, encoding: "utf8", timeout: 10_000
          });
          assert.equal(result.status, expectedStatus, result.stderr);
          return JSON.parse(result.stdout);
        };
        const pair = callEngine("calibration-pair-plan", {
          schema: "open-evals-paired-calibration-protocol-v1", check: "stability", threshold: 5,
          dataset_sha256: "1".repeat(64), rows: { "case-1": "2".repeat(64) },
          instruments: { baseline: "3".repeat(64), candidate: "4".repeat(64) },
          runs: [{ baseline: "before", candidate: "after" }]
        });
        const record = callEngine("calibration-pair-run", {
          protocol: pair.protocol, protocol_fingerprint: pair.fingerprint,
          pairs: [{
            baseline: { id: "before", source_sha256: "5".repeat(64), instrument_sha256: "3".repeat(64),
              rows: { "case-1": { evidence_sha256: "2".repeat(64), value: 80 } } },
            candidate: { id: "after", source_sha256: "6".repeat(64), instrument_sha256: "4".repeat(64),
              rows: { "case-1": { evidence_sha256: "2".repeat(64), value: 81 } } }
          }]
        });
        const suite = callEngine("calibration-suite-plan", {
          schema: "open-evals-paired-calibration-suite-plan-v1", target: plan.target, protocols: { quality: pair.fingerprint }
        });
        const calibrated = { ...passingPlan, schema: "open-evals-release-source-plan-v2", calibration_plan_fingerprint: suite.fingerprint };
        const calibration = { plan: suite.plan, plan_fingerprint: suite.fingerprint,
          results: { quality: { record, fingerprint: record.fingerprint } } };
        const missing = { plan: calibrated, calibration: null };
        const incomplete = { plan: calibrated, calibration: { ...calibration, results: {} } };
        const drift = structuredClone(record.input);
        drift.pairs[0].candidate.rows["case-1"].value = 100;
        const failed = callEngine("calibration-pair-run", drift, 3);
        const unstable = { plan: calibrated, calibration: { ...calibration,
          results: { quality: { record: failed, fingerprint: failed.fingerprint } } } };
        const complete = { plan: calibrated, calibration };
        const auditBefore = state.audit.length;
        for (const [request, expected] of [[missing, "missing"], [incomplete, "inconclusive"], [unstable, "fail"], [complete, "pass"]]) {
          const response = await compare(request);
          assert.equal(response.status, 200);
          assert.equal(response.headers.get("Cache-Control"), "no-store");
          const artifact = await response.json();
          assert.equal(artifact.comparison.decision, "pass");
          assert.equal(artifact.calibration.decision, expected);
          assert.equal(artifact.decision, expected === "pass" ? "pass" : "fail");
          assert.deepEqual(releaseRequest, { plan: calibrated, sources: { baseline, candidate: passingArtifact, calibration: request.calibration } });
          const replay = callEngine("release-source-verify", { record: artifact, sources: releaseRequest.sources,
            expected_plan_fingerprint: stableHash(calibrated, 64) });
          assert.equal(replay.fingerprint, artifact.fingerprint);
        }
        await portableRelease(complete, "calibrated", "pass");
        await portableRelease(missing, "without-calibration", "fail");
        const combined = await compare({ ...complete, plan: { ...calibrated, paired_statistics: statisticalPolicy } });
        assert.equal(combined.status, 200);
        const combinedRecord = await combined.json();
        assert.equal(combinedRecord.calibration.decision, "pass");
        assert.deepEqual(combinedRecord.comparison.report.reasons, ["candidate_pass_rate_lower_bound_failed"]);
        assert.equal(combinedRecord.decision, "fail");
        const beforePolicyChecks = workerCalls;
        assert.equal((await compare(calibrated)).status, 422);
        assert.equal((await compare({ ...complete, sources: { baseline, candidate } })).status, 422);
        assert.equal((await compare({ ...complete, calibration: { ...calibration, plan_fingerprint: "f".repeat(64) } })).status, 422);
        assert.equal((await compare({ ...complete, calibration: { ...calibration, plan: { ...suite.plan, target: "different" } } })).status, 422);
        denied = true;
        assert.equal((await compare(complete)).status, 403);
        denied = false;
        currentWorkspace = "workspace-b";
        assert.equal((await compare(complete)).status, 404);
        currentWorkspace = "workspace-a";
        assert.equal(workerCalls, beforePolicyChecks);
        const tampered = structuredClone(complete);
        tampered.calibration.results.quality.record.decision = "fail";
        assert.equal((await compare(tampered)).status, 422);
        forgeReleaseArtifact = artifact => {
          artifact.decision = "pass";
          artifact.calibration.decision = "pass";
          artifact.calibration.report_fingerprint = "f".repeat(64);
        };
        assert.equal((await compare(missing)).status, 502);
        assert.equal((await compare(incomplete)).status, 502);
        assert.equal((await compare(unstable)).status, 502);
        forgeReleaseArtifact = artifact => { artifact.calibration.plan_fingerprint = "f".repeat(64); };
        assert.equal((await compare(complete)).status, 502);
        forgeReleaseArtifact = undefined;

        const heldout = JSON.parse(await readFile(new URL(
          "docs/results/2026/11-21/promptfoo-heldout-calibration/qualification.json", repo), "utf8"));
        assert.equal(heldout.decision, "fail");
        const mixed = callEngine("calibration-suite-plan", {
          schema: "open-evals-calibration-suite-plan-v2", target: plan.target,
          checks: {
            stability: { kind: "paired", plan_fingerprint: pair.fingerprint },
            references: { kind: "heldout", plan_fingerprint: heldout.fit_fingerprint }
          }
        });
        const mixedPlan = { ...calibrated, calibration_plan_fingerprint: mixed.fingerprint };
        const mixedCalibration = { plan: mixed.plan, plan_fingerprint: mixed.fingerprint, results: { stability: calibration.results.quality } };
        // Use controlled synthetic scores to exercise a passing qualification.
        const passingRows = structuredClone(heldout.holdout_rows);
        passingRows.find(row => row.id === "case-elena").prediction.score = 0.92;
        passingRows.find(row => row.id === "case-hana").prediction.score = 0.1;
        const qualified = callEngine("calibration-qualify", {
          fit: heldout.fit, fit_fingerprint: heldout.fit_fingerprint, holdout_rows: passingRows
        });
        for (const [reference, decision] of [[null, "inconclusive"], [heldout, "fail"], [qualified, "pass"]]) {
          const evidence = structuredClone(mixedCalibration);
          if (reference) evidence.results.references = { record: reference, fingerprint: reference.fingerprint };
          const response = await compare({ plan: mixedPlan, calibration: evidence });
          assert.equal(response.status, 200);
          const artifact = await response.json();
          assert.equal(artifact.comparison.decision, "pass");
          assert.equal(artifact.calibration.decision, decision);
          assert.equal(artifact.decision, decision === "pass" ? "pass" : "fail");
          assert.deepEqual(releaseRequest.sources.calibration, evidence);
          const replay = callEngine("release-source-verify", { record: artifact, sources: releaseRequest.sources,
            expected_plan_fingerprint: stableHash(mixedPlan, 64) });
          assert.equal(replay.fingerprint, artifact.fingerprint);
        }
        forgeReleaseArtifact = artifact => {
          artifact.decision = "pass";
          artifact.calibration.decision = "pass";
        };
        assert.equal((await compare({ plan: mixedPlan, calibration: mixedCalibration })).status, 502);
        forgeReleaseArtifact = undefined;
        assert.equal(state.audit.length, auditBefore);
      });

      const beforeRejectedComparison = workerCalls;
      assert.equal((await compare({ ...plan, sources: { baseline, candidate } })).status, 422);
      assert.equal((await compare(JSON.stringify(plan).replace('"target":"confirmations"', '"target":"other","target":"confirmations"'))).status, 400);
      assert.equal((await compare({ ...plan, candidate: { ...plan.candidate, result_fingerprint: "f".repeat(64) } })).status, 409);
      denied = true;
      assert.equal((await compare(plan)).status, 403);
      denied = false;
      currentWorkspace = "workspace-b";
      assert.equal((await compare(plan)).status, 404);
      currentWorkspace = "workspace-a";
      assert.equal(workerCalls, beforeRejectedComparison);

      dataset.rows[0].input = "Changed saved dataset snapshot";
      assert.equal((await post({ ...batched, runId: foreignSnapshotId, outputs: pinned.outputs })).status, 201);
      const drifted = await (await get(foreignSnapshotId)).json();
      const beforeSnapshotMismatch = workerCalls;
      assert.equal((await compare({ ...plan, candidate: { ...plan.candidate, run_id: foreignSnapshotId, result_fingerprint: drifted.fingerprint } })).status, 409);
      assert.equal(workerCalls, beforeSnapshotMismatch);
      dataset = structuredClone(snapshot);

      assert.equal((await compare({ ...plan, candidate: { ...plan.candidate, run_id: batchedId, result_fingerprint: stopped.fingerprint } })).status, 422);
      forgeReleaseArtifact = artifact => { artifact.comparison.report.candidate_run_id = "substituted-run"; };
      assert.equal((await compare(plan)).status, 502);
      forgeReleaseArtifact = undefined;
    });

    await pinnedTest.test("workspace checkpoints survive worker restart, failed writes, and competing resumes", async batchTest => {
      const steppedId = "00000000-0000-4000-8000-000000000040";
      const uninterruptedId = "00000000-0000-4000-8000-000000000041";
      const stoppedId = "00000000-0000-4000-8000-000000000042";
      dataset.rows.push(...["row-c", "row-d"].map(id => ({ ...dataset.rows[1], id, rowKey: id })));
      batchTest.after(() => { dataset = structuredClone(snapshot); });
      const request = { ...batched, runId: steppedId, stopPolicy: { batch_size: 1, math_early_stop: false },
        outputs: [{ rowId: "row-a", output: "Confirmed please" }, pinned.outputs[0],
          { rowId: "row-c", output: "Confirmed" }, { rowId: "row-d", output: "Confirmed" }] };
      const initialCalls = workerCalls;
      denied = true;
      assert.equal((await step(request)).status, 403);
      denied = false;
      assert.equal((await step(pinned)).status, 422);
      assert.equal((await step(request, null, 0)).status, 422);
      assert.equal((await step(request, null, 129)).status, 422);
      assert.equal((await step(request, "a".repeat(64))).status, 409);
      assert.equal(workerCalls, initialCalls);

      const started = await step(request);
      assert.equal(started.status, 202);
      assert.equal(requestedPermission, "write");
      assert.equal(started.headers.get("X-Open-Evals-Run-Id"), steppedId);
      assert.equal(started.headers.get("Cache-Control"), "no-store");
      const progress = await started.json();
      assert.deepEqual(progress, { status: "pending", checkpointFingerprint: progress.checkpointFingerprint,
        observedRows: 1, totalRows: 4, batchCount: 1 });
      assert.match(progress.checkpointFingerprint, /^[0-9a-f]{64}$/);
      assert.equal((await get(steppedId)).status, 404);
      const duplicateCalls = workerCalls;
      const beforeRead = structuredClone(state);
      const observed = await status(steppedId);
      assert.equal(requestedPermission, "read");
      assert.equal(observed.status, 200);
      assert.equal(observed.headers.get("Cache-Control"), "no-store");
      assert.deepEqual(await observed.json(), { runId: steppedId, ...progress });
      assert.deepEqual(state, beforeRead);
      assert.equal(workerCalls, duplicateCalls);
      denied = true;
      assert.equal((await status(steppedId)).status, 403);
      denied = false;
      assert.equal((await status("../invalid")).status, 404);
      const duplicate = await step({ ...request, outputs: [...request.outputs].reverse() });
      assert.equal(duplicate.status, 202);
      assert.equal(duplicate.headers.get("X-Open-Evals-Replayed"), "true");
      assert.deepEqual(await duplicate.json(), progress);
      assert.equal((await step({ ...request, stopPolicy: { batch_size: 2 } })).status, 409);
      assert.equal((await post(request)).status, 409);
      currentWorkspace = "workspace-b";
      assert.equal((await status(steppedId)).status, 404);
      assert.equal((await step(request, progress.checkpointFingerprint)).status, 409);
      assert.equal((await step(request)).status, 404);
      currentWorkspace = "workspace-a";
      assert.equal(workerCalls, duplicateCalls);

      const checkpointRecord = [...state.workflows.values()][0].record;
      const checkpointJson = checkpointRecord.checkpointJson;
      checkpointRecord.checkpointJson += "\n";
      assert.equal((await step(request)).status, 409);
      [...state.workflows.values()][0].record.checkpointJson = checkpointJson;
      assert.equal(workerCalls, duplicateCalls);

      await stopFirstWorker();
      await startWorker();
      failNextBatchStep = true;
      assert.equal((await step(request, progress.checkpointFingerprint)).status, 502);
      assert.deepEqual(await (await step(request)).json(), progress);
      changeAfterFetch = true;
      assert.equal((await step(request, progress.checkpointFingerprint)).status, 409);
      changeAfterFetch = false;
      dataset.rows[0].input = snapshot.rows[0].input;
      assert.deepEqual(await (await step(request)).json(), progress);

      const bothDispatched = Promise.withResolvers();
      let dispatches = 0;
      onBatchStep = async () => {
        if (++dispatches === 2) bothDispatched.resolve();
        await Promise.race([bothDispatched.promise, once(AbortSignal.timeout(2000), "abort")]);
      };
      const races = await Promise.all([
        step(request, progress.checkpointFingerprint), step(request, progress.checkpointFingerprint)
      ]);
      onBatchStep = undefined;
      assert.ok(dispatches >= 2);
      assert.deepEqual(races.map(response => response.status).sort(), [202, 409]);
      const duplicateParent = await step(request, progress.checkpointFingerprint);
      const advanced = await duplicateParent.json();
      assert.equal(duplicateParent.status, 202);
      assert.equal(advanced.observedRows, 2);
      assert.equal(advanced.batchCount, 2);
      assert.notEqual(advanced.checkpointFingerprint, progress.checkpointFingerprint);
      assert.deepEqual(await (await status(steppedId)).json(), { runId: steppedId, ...advanced });
      assert.equal([...state.workflows.values()][0].record.checkpointFingerprint, advanced.checkpointFingerprint);

      const audits = state.audit.length;
      const finals = await Promise.all([step(request, advanced.checkpointFingerprint, 2),
        step(request, advanced.checkpointFingerprint, 2)]);
      assert.deepEqual(finals.map(response => response.status).sort(), [200, 201]);
      const finished = await finals[0].text();
      assert.equal(await finals[1].text(), finished);
      assert.equal(await (await get(steppedId)).text(), finished);
      assert.deepEqual(await (await status(steppedId)).json(), { runId: steppedId, status: "completed",
        decision: JSON.parse(finished).decision, artifactFingerprint: JSON.parse(finished).fingerprint });
      assert.equal(await (await step(request)).text(), finished);
      assert.equal(await (await post({ ...request, runId: uninterruptedId })).text(), finished);
      assert.equal(JSON.parse(finished).batch_progress.batch_count, 4);
      assert.equal(state.audit.length, audits + 2);
      const workflow = [...state.workflows.values()][0];
      assert.equal(workflow.status, "completed");
      assert.equal(workflow.record, null);
      const check = spawnSync(python, ["-B", "-m", "open_evals_engine", "verify", "-"], { input: finished, env, encoding: "utf8" });
      assert.equal(check.status, 0, check.stderr);
      assert.equal(JSON.parse(check.stdout).verified, true);
      batchTest.diagnostic(`Saved checkpoints ${progress.checkpointFingerprint} and ${advanced.checkpointFingerprint}; verified run ${JSON.parse(check.stdout).fingerprint}`);

      const stoppedResponse = await step({ ...request, runId: stoppedId, stopPolicy: { max_tokens: 0 } });
      assert.equal(stoppedResponse.status, 201);
      const stopped = await stoppedResponse.json();
      assert.equal(stopped.batch_progress.stop_reason.type, "zero_budget");
      assert.deepEqual(await (await status(stoppedId)).json(), { runId: stoppedId, status: "stopped", decision: "hard_fail",
        artifactFingerprint: stopped.fingerprint, stopReason: "zero_budget" });
      assert.equal(state.workflows.size, 1);

      await batchTest.test("a pinned cancellation settles exactly one terminal record across a competing resume", async cancelTest => {
        const cancelledId = "00000000-0000-4000-8000-000000000043";
        const cancellable = { ...request, runId: cancelledId };
        assert.equal((await cancel(request, advanced.checkpointFingerprint)).status, 409);
        assert.equal((await cancel(cancellable, "1".repeat(64))).status, 404);
        const started = await step(cancellable);
        assert.equal(started.status, 202);
        const pending = await started.json();
        const pin = pending.checkpointFingerprint;
        const prior = [...state.workflows.values()].find(item => item.subject === cancelledId);
        const prefix = JSON.parse(prior.record.checkpointJson);
        const callsBeforeReject = workerCalls;
        assert.equal((await cancel(cancellable, "0".repeat(64))).status, 409);
        denied = true;
        assert.equal((await cancel(cancellable, pin)).status, 403);
        denied = false;
        currentWorkspace = "workspace-b";
        assert.equal((await cancel(cancellable, pin)).status, 404);
        currentWorkspace = "workspace-a";
        assert.equal(workerCalls, callsBeforeReject);

        const entered = Promise.withResolvers();
        const release = Promise.withResolvers();
        onBatchStep = async () => {
          entered.resolve();
          await release.promise;
        };
        const resume = step(cancellable, pin, 3);
        const auditCount = state.audit.length;
        let cancelled;
        try {
          await Promise.race([entered.promise, once(AbortSignal.timeout(5000), "abort").then(() => {
            throw new Error("resume did not enter the transport");
          })]);
          cancelled = await cancel(cancellable, pin);
          assert.equal(cancelled.status, 201);
        } finally {
          release.resolve();
          onBatchStep = undefined;
        }
        const raw = await cancelled.text();
        const record = JSON.parse(raw);
        assert.equal(record.decision, "hard_fail");
        assert.deepEqual(record.batch_progress.stop_reason, { type: "cancelled", checkpoint_fingerprint: pin });
        assert.deepEqual(record.executed_row_ids, ["row-a"]);
        assert.deepEqual(record.unexecuted_row_ids, ["row-b", "row-c", "row-d"]);
        assert.deepEqual(record.results, prefix.batches.flat());

        const stale = await resume;
        assert.equal(stale.status, 200);
        assert.equal(await stale.text(), raw);
        const callsAfter = workerCalls;
        assert.equal(await (await get(cancelledId)).text(), raw);
        assert.deepEqual(await (await status(cancelledId)).json(), {
          runId: cancelledId, status: "cancelled", decision: "hard_fail", artifactFingerprint: record.fingerprint, stopReason: "cancelled"
        });
        const retry = await cancel(cancellable, pin);
        assert.equal(retry.status, 200);
        assert.equal(await retry.text(), raw);
        assert.equal((await cancel(cancellable, "0".repeat(64))).status, 409);
        assert.equal(await (await step(cancellable, pin)).text(), raw);
        assert.equal(workerCalls, callsAfter);
        assert.equal(state.audit.length, auditCount + 1);
        assert.equal([...state.workflows.values()].find(item => item.subject === cancelledId).record, null);
        const verified = spawnSync(python, ["-B", "-m", "open_evals_engine", "verify", "-"], { input: raw, env, encoding: "utf8" });
        assert.equal(verified.status, 0, verified.stderr);
        assert.equal(JSON.parse(verified.stdout).fingerprint, record.fingerprint);
        cancelTest.diagnostic(`Cancelled checkpoint ${pin} as ${record.fingerprint}`);
      });

      await batchTest.test("CLI runs, advances, inspects, cancels, verifies and exports through workspace routes", async cliTest => {
        const directory = await mkdtemp(join(tmpdir(), "open-evals-workspace-cli-"));
        cliTest.after(() => rm(directory, { recursive: true, force: true }));
        cliTest.after(() => { handleCliRequest = undefined; });
        const sessionFile = join(directory, "session");
        const requestFile = join(directory, "request.json");
        const outputFile = join(directory, "artifact.json");
        const endpoint = "https://workspace.fixture";
        const cookie = "open_evals_session=session-fixture; sb-fixture-token.0=part-fixture";
        await writeFile(sessionFile, cookie + "\n", { mode: 0o600 });
        const cliId = "00000000-0000-4000-8000-000000000044";
        const directId = "00000000-0000-4000-8000-000000000045";
        const cliRun = { ...request, runId: cliId };
        let httpCalls = 0;
        handleCliRequest = async (url, init) => {
          httpCalls++;
          const httpRequest = new Request(url, init);
          assert.equal(httpRequest.headers.get("cookie"), cookie);
          assert.equal(httpRequest.headers.has("authorization"), false);
          assert.equal(init.redirect, "error");
          const path = new URL(url).pathname;
          if (path === "/api/v1/eval-runs") return POST_GENERAL(httpRequest);
          if (path === "/api/v1/engine-runs/step") return POST_STEP(httpRequest);
          if (path === "/api/v1/engine-runs/cancel") return POST_CANCEL(httpRequest);
          const id = path.split("/")[4];
          const args = { params: Promise.resolve({ runId: id }) };
          if (path.endsWith("/verify")) {
            assert.equal(httpRequest.method, "POST");
            return POST_VERIFY(httpRequest, args);
          }
          return path.endsWith("/status") ? GET_STATUS(httpRequest, args) : GET(httpRequest, args);
        };
        async function invoke(args, env = { OPEN_EVALS_URL: endpoint, OPEN_EVALS_SESSION_FILE: sessionFile }) {
          let stdout = "", stderr = "";
          const code = await runEvalCli(args.concat("--json"), {
            env, stdout: value => { stdout += value; }, stderr: value => { stderr += value; }
          });
          assert.equal(stdout.includes(cookie) || stderr.includes(cookie), false);
          return { code, value: JSON.parse(stdout || stderr) };
        }
        const verifyError = async (args, error, status, env) => {
          assert.deepEqual(await invoke(args, env), { code: 1,
            value: { ok: false, error, ...(status ? { status } : {}) } });
        };
        const query = ["status", "--run-id", cliId];
        const write = ["export", "--run-id", cliId, "--out", outputFile];
        const replay = fingerprint => ["verify", "--run-id", cliId, "--artifact-fingerprint", fingerprint];
        await verifyError(["status", "--run-id", "../cancel"], "engine_run_identity_invalid");
        await verifyError(replay("invalid"), "engine_artifact_fingerprint_invalid");
        await verifyError(query, "eval_session_requires_https", undefined,
          { OPEN_EVALS_URL: "http://workspace.fixture", OPEN_EVALS_SESSION_FILE: sessionFile });
        await chmod(sessionFile, 0o640);
        await verifyError(query, "eval_session_file_invalid");
        await chmod(sessionFile, 0o600);
        const alias = sessionFile + ".link";
        await symlink(sessionFile, alias);
        await verifyError([...query, "--session-file", alias], "eval_session_file_invalid");
        await writeFile(sessionFile, cookie + "\r\nX-Fake: injected");
        await verifyError(query, "eval_session_file_invalid");
        await writeFile(sessionFile, cookie + "\n");
        assert.equal(httpCalls, 0);

        const complete = { ...cliRun, runId: directId };
        const original = JSON.stringify(complete);
        const duplicate = original.replace(/^\{/, '{"runId":"shadow",');
        await writeFile(requestFile, duplicate);
        await verifyError(["run", "--file", requestFile], "input_json_invalid");
        assert.equal(httpCalls, 0);
        const invalidRequest = new Request(`${endpoint}/api/v1/eval-runs`, {
          method: "POST", headers: { cookie, "content-type": "application/json" }, body: duplicate,
        });
        assert.equal((await POST_GENERAL(invalidRequest)).status, 400);
        await writeFile(requestFile, original);
        const run = await invoke(["run", "--file", requestFile, "--session-file", sessionFile],
          { OPEN_EVALS_URL: endpoint, OPEN_EVALS_API_KEY: "unused-fixture-key" });
        assert.equal(run.code, 0);
        assert.deepEqual(await (await status(directId)).json(), { runId: directId, status: "completed",
          decision: run.value.decision, artifactFingerprint: run.value.fingerprint });

        await writeFile(requestFile, JSON.stringify({ run: cliRun, expectedCheckpointFingerprint: null, maxBatches: 1 }));
        const step = await invoke(["step", "--file", requestFile]);
        assert.equal(step.code, 0);
        const callsAtCheckpoint = workerCalls;
        assert.equal(step.value.status, "pending");
        assert.deepEqual(await invoke(query), { code: 0, value: { runId: cliId, ...step.value } });
        await verifyError(write, "http_request_failed", 404);
        await verifyError(replay("1".repeat(64)), "http_request_failed", 404);
        assert.equal(workerCalls, callsAtCheckpoint);
        await writeFile(requestFile, JSON.stringify({ run: cliRun,
          expectedCheckpointFingerprint: step.value.checkpointFingerprint }));
        const cancelled = await invoke(["cancel", "--file", requestFile]);
        assert.equal(cancelled.code, 0);
        assert.deepEqual(await invoke(query), { code: 0, value: { runId: cliId, status: "cancelled",
          decision: "hard_fail", artifactFingerprint: cancelled.value.fingerprint, stopReason: "cancelled" } });
        const beforeReplay = structuredClone(state);
        assert.deepEqual(await invoke(replay(cancelled.value.fingerprint)), { code: 0, value: {
          runId: cliId, artifactFingerprint: cancelled.value.fingerprint, decision: "hard_fail", verified: true
        } });
        assert.deepEqual(state, beforeReplay);
        assert.deepEqual(await invoke(write), { code: 0, value: { runId: cliId, artifactWrite: "created" } });
        const bytes = await readFile(outputFile);
        assert.deepEqual(bytes, Buffer.from(await (await get(cliId)).arrayBuffer()));
        assert.equal((await stat(outputFile)).mode & 0o777, 0o600);
        assert.deepEqual(await invoke(write), { code: 0, value: { runId: cliId, artifactWrite: "unchanged" } });
        await writeFile(outputFile, "already present");
        await verifyError(write, "eval_output_file_exists");
        assert.equal(await readFile(outputFile, "utf8"), "already present");
        const verified = spawnSync(python, ["-B", "-m", "open_evals_engine", "verify", "-"],
          { input: bytes, env, encoding: "utf8" });
        assert.equal(verified.status, 0, verified.stderr);
        assert.equal(JSON.parse(verified.stdout).fingerprint, cancelled.value.fingerprint);
        cliTest.diagnostic(`Exported ${bytes.length} exact bytes, engine fingerprint ${cancelled.value.fingerprint}`);
      });
    });

    currentWorkspace = "workspace-b";
    assert.equal((await exact()).status, 404);
    assert.equal((await get(secondId)).status, 404);
    assert.equal((await get(batchedId)).status, 404);
    assert.equal((await post(batched)).status, 404);
  });

  await t.test("general endpoints preview and execute a complete matrix through the canonical worker", async apiTest => {
    currentWorkspace = "workspace-a";
    dataset = structuredClone(snapshot);
    const options = draft({
      runId: "00000000-0000-4000-8000-000000000030",
      evaluators: [...draft().evaluators, { name: "valid-json", metric_id: "json_valid", threshold: 100 }],
    });
    const preview = value => submitDraft(POST_PREVIEW, "run-plans/resolve", value);
    const execute = value => submitDraft(POST_GENERAL, "eval-runs", value);
    const before = structuredClone(state);
    const beforeCalls = workerCalls;
    const prepared = await preview(options);
    assert.equal(requestedPermission, "read");
    assert.equal(prepared.status, 200);
    assert.equal(prepared.headers.get("Cache-Control"), "no-store");
    const resolved = await prepared.json();
    assert.equal(resolved.requestFingerprint, stableHash(prepareWorkspaceEngineDraft(options), 64));
    assert.match(resolved.datasetSnapshotFingerprint, /^[a-f0-9]{64}$/);
    assert.deepEqual(resolved.plan.rows.map(row => row.row_id), ["row-a", "row-b"]);
    assert.deepEqual(resolved.plan.evaluators.map(evaluator => evaluator.name), ["match", "valid-json"]);

    const oldInline = { targetId: "demo", targetKind: "provided_output", rows: [{ id: "demo-row", output: "completed" }],
      evalSet: { id: "demo", itemVersions: [{ item: { id: "fixture-judge", type: "llm_judge" } }] } };
    const ambiguous = JSON.stringify(options).replace(/^\{/, '{"runId":"wrong",');
    for (const handler of [preview, execute]) {
      assert.equal((await handler(oldInline)).status, 422);
      assert.equal((await handler(ambiguous)).status, 400);
      denied = true;
      assert.equal((await handler(options)).status, 403);
      denied = false;
      currentWorkspace = "workspace-b";
      assert.equal((await handler(options)).status, 404);
      currentWorkspace = "workspace-a";
    }
    assert.deepEqual(state, before);
    assert.equal(workerCalls, beforeCalls);

    const response = await execute(options);
    assert.equal(requestedPermission, "write");
    assert.equal(response.status, 201);
    const raw = await response.text();
    const { decision, results, fingerprint } = JSON.parse(raw);
    validateWorkspaceEngineArtifact(raw, resolved.plan);
    assert.notEqual(decision, "pass");
    assert.equal(results.length, 4);
    const matched = results.filter(result => result.evaluator_name === "match");
    assert.equal(matched.length, 2);
    assert.ok(matched.every(result => result.passed === true));
    const failed = results.filter(result => result.evaluator_name === "valid-json");
    assert.equal(failed.length, 2);
    assert.ok(failed.every(result => result.passed === false));
    assert.equal(await (await get(options.runId)).text(), raw);
    const canonicalRetry = await post(options);
    assert.equal(canonicalRetry.status, 200);
    assert.equal(await canonicalRetry.text(), raw);
    assert.equal(workerCalls, beforeCalls + 1);
    assert.equal(state.runs.size, before.runs.size + 1);

    binding.listRunBatches = workspaceId => {
      assert.equal(workspaceId, "workspace-a");
      return [{ id: "archived-demo-run" }];
    };
    assert.deepEqual(await (await GET_GENERAL()).json(), { batches: [{ id: "archived-demo-run" }] });
    apiTest.diagnostic(`General evaluation artifact ${fingerprint} from ${resolved.requestFingerprint} with decision ${decision}`);
  });

  await t.test("the local quick-start request passes and replays the seeded golden case", async quickStart => {
    const example = JSON.parse(await readFile(new URL("apps/cli/examples/local-workspace-eval.json", repo), "utf8"));
    dataset = {
      dataset: { id: "dataset_golden", kind: "golden", name: "Golden reservation regression rows" },
      version: { id: "dataset_golden_v1", datasetId: "dataset_golden", version: 1,
        fingerprint: "dataset-golden-v1", createdAt: "2026-11-25T00:00:00.000Z" },
      rows: [{ id: "row_golden_001", rowKey: "golden-001", input: "I need to change reservation CHG123 to tomorrow.",
        expectedOutput: { present: true, value: "Provide a pre-populated self-service link and do not claim completion." },
        history: absent, traceFixture: absent, context: { present: true, value: { booking_id: "CHG123" } },
        metadata: { severity: "critical" }, reviewStatus: "golden" }],
    };
    const execute = () => submitDraft(POST_GENERAL, "eval-runs", example);
    const first = await execute();
    assert.equal(first.status, 201);
    const raw = await first.text();
    const artifact = JSON.parse(raw);
    assert.equal(artifact.decision, "pass");
    const retry = await execute();
    assert.equal(retry.status, 200);
    assert.equal(await retry.text(), raw);
    assert.equal(await (await get(example.runId)).text(), raw);
    const replay = await verify(example.runId, { expectedArtifactFingerprint: artifact.fingerprint });
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).verified, true);
    quickStart.diagnostic(`Verified first workspace evaluation ${artifact.fingerprint}`);
  });

  await t.test("golden trajectory runs require observed evidence before saving or grading", async () => {
    dataset = structuredClone(snapshot);
    dataset.rows.forEach(row => {
      row.reviewStatus = "golden";
      row.traceFixture = { present: true, value: [{ name: "lookup_status" }] };
    });
    const evaluators = [{ name: "observed", metric_id: "trajectory_tool_used", threshold: 100, critical: true,
      params: { tool: "lookup_status" } }];
    const id = "00000000-0000-4000-8000-000000000080";
    const base = draft({ runId: id, evaluators });
    const preview = value => submitDraft(POST_PREVIEW, "run-plans/resolve", value);
    const execute = value => submitDraft(POST_GENERAL, "eval-runs", value);
    const before = workerCalls;
    const beforeRuns = state.runs.size;
    for (const handler of [preview, execute]) {
      const response = await handler(base);
      assert.equal(response.status, 422);
      assert.deepEqual(await response.json(), { error: "engine_observed_trace_required" });
    }
    assert.equal(workerCalls, before);
    assert.equal(state.runs.size, beforeRuns);
    const candidate = { ...base, outputs: base.outputs.map(row => ({ ...row, trace: [] })) };
    const response = await execute(candidate);
    assert.equal(response.status, 201);
    const record = await response.json();
    assert.notEqual(record.decision, "pass");
    assert.deepEqual(record.plan.rows.map(row => row.trace), [[], []]);
    assert.deepEqual(record.results.map(result => result.passed), [false, false]);
    assert.equal((await get(id)).status, 200);
    const replay = await verify(id, { expectedArtifactFingerprint: record.fingerprint });
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).artifactFingerprint, record.fingerprint);
  });

  await t.test("workspace preview, CLI and saved replay retain the captured trace span", async spanTest => {
    dataset = structuredClone(snapshot);
    dataset.rows.forEach(row => {
      row.traceFixture = { present: true, value: [{ id: "fixture", type: "tool_call", name: "reference_only" }] };
    });
    const setId = "00000000-0000-4000-8000-000000000081";
    const versionId = "00000000-0000-4000-8000-000000000082";
    const spanId = "00000000-0000-4000-8000-000000000083";
    const failingId = "00000000-0000-4000-8000-000000000084";
    const setResponse = await postSet({
      schemaVersion: "workspace-engine-eval-set-draft-v1", setId, versionId, expectedVersionId: null,
      name: "read-only-span", threshold: 100,
      evaluators: [{
        name: "read-only", metric_id: "trajectory_tool_not_used", threshold: 100,
        critical: true, hard_fail_below: 100, params: { tool: "send_message" }
      }]
    });
    assert.equal(setResponse.status, 201);
    const { version } = await setResponse.json();
    const trace = [
      { id: "before", type: "tool_call", name: "send_message" },
      { id: "start", type: "agent_start" },
      { id: "lookup", type: "tool_call", name: "lookup_status", parent_id: "start" }
    ];
    const request = {
      schemaVersion: "workspace-engine-run-request-v4", runId: spanId, datasetVersionId,
      evalSetVersion: { setId, versionId, fingerprint: version.fingerprint },
      unit: { kind: "trace_span", selector: { start_event_id: "start", end_event_id: "lookup" } },
      outputs: draft().outputs.map(row => ({ ...row, trace })),
    };
    const preview = value => submitDraft(POST_PREVIEW, "run-plans/resolve", value);
    const before = workerCalls;
    const count = state.runs.size;
    for (const reviewStatus of ["synthetic", "golden"]) {
      dataset.rows.forEach(row => { row.reviewStatus = reviewStatus; });
      const missing = { ...request, outputs: draft().outputs };
      for (const handler of [preview, post]) {
        const rejected = await handler(missing);
        assert.equal(rejected.status, 422);
        assert.deepEqual(await rejected.json(), { error: "engine_observed_trace_required" });
      }
    }
    const unconstrained = await preview({ ...request, unit: { kind: "trace_span", selector: { trace_id: "turn" } } });
    assert.equal(unconstrained.status, 422);
    assert.deepEqual(await unconstrained.json(), { error: "engine_trace_span_unit_invalid" });
    assert.equal(workerCalls, before);
    assert.equal(state.runs.size, count);
    const resolved = await preview(request);
    assert.equal(resolved.status, 200);
    const { plan } = await resolved.json();
    assert.equal(plan.schema, "open-evals-engine-span-plan-v1");
    assert.deepEqual(plan.unit, request.unit);
    assert.deepEqual(plan.rows.map(row => row.trace), [trace, trace]);
    assert.deepEqual(plan.eval_set_version.implementations, version.implementations);
    assert.equal(workerCalls, before);

    forgeReleaseArtifact = artifact => { artifact.trace_spans[0].tool_event_ids = ["start"]; };
    try {
      const forged = await post(request);
      assert.equal(forged.status, 502);
      assert.deepEqual(await forged.json(), { error: "engine_response_invalid" });
    } finally { forgeReleaseArtifact = undefined; }
    assert.equal(state.runs.size, count);

    const portable = await portableWorkspaceCli(spanTest, "eval", new Map([
      ["POST /api/v1/eval-runs", POST_GENERAL],
      ["GET /api/v1/engine-runs/:id", GET],
      ["POST /api/v1/engine-runs/:id/verify", POST_VERIFY]
    ]));
    await portable.save("span-request.json", request);
    const scoped = await portable.cli(["run", "--file", portable.file("span-request.json")]);
    assert.equal(scoped.schema, "open-evals-engine-span-run-v1");
    assert.equal(scoped.decision, "pass");
    assert.deepEqual(scoped.trace_spans.map(entry => entry.tool_event_ids), [["lookup"], ["lookup"]]);
    assert.deepEqual(scoped.trace_spans.map(entry => entry.row_id), ["row-a", "row-b"]);
    const artifact = await (await get(spanId)).text();
    validateWorkspaceEngineArtifact(artifact, plan);
    assert.deepEqual(JSON.parse(artifact), scoped);
    const replayArgs = ["--run-id", spanId, "--artifact-fingerprint", scoped.fingerprint];
    assert.deepEqual(await portable.cli(["verify", ...replayArgs]),
      { runId: spanId, artifactFingerprint: scoped.fingerprint, decision: "pass", verified: true });
    await portable.cli(["export", ...replayArgs, "--out", portable.file("span-record.json")]);
    assert.equal(await readFile(portable.file("span-record.json"), "utf8"), artifact);
    const cliReplay = spawnSync(portable.executable, ["engine", "verify", portable.file("span-record.json")], {
      cwd: portable.child.cwd, env: { ...portable.child.env, OPEN_EVALS_PYTHON: python }, encoding: "utf8", timeout: 10_000,
    });
    assert.equal(cliReplay.status, 0, cliReplay.stderr);
    assert.equal(JSON.parse(cliReplay.stdout).fingerprint, scoped.fingerprint);

    const beforeRetry = workerCalls;
    const retry = await post({ ...request, outputs: [...request.outputs].reverse() });
    assert.equal(retry.status, 200);
    assert.equal(await retry.text(), artifact);
    const earlier = { ...request, unit: { kind: "trace_span", selector: { start_event_id: "before" } } };
    assert.equal((await post(earlier)).status, 409);
    assert.equal(workerCalls, beforeRetry);
    const control = await post({ ...earlier, runId: failingId });
    assert.equal(control.status, 201);
    const failed = await control.json();
    assert.equal(failed.decision, "hard_fail");
    assert.deepEqual(failed.trace_spans.map(entry => entry.tool_event_ids), [["before", "lookup"], ["before", "lookup"]]);
    assert.deepEqual(failed.trace_spans.map(entry => entry.source_trace_fingerprint),
      scoped.trace_spans.map(entry => entry.source_trace_fingerprint));
    currentWorkspace = "workspace-b";
    assert.equal((await get(spanId)).status, 404);
    assert.equal((await verify(spanId, { expectedArtifactFingerprint: scoped.fingerprint })).status, 404);
    currentWorkspace = "workspace-a";
    spanTest.diagnostic(`Stored and replayed scoped pass ${scoped.fingerprint} and scoped failure ${failed.fingerprint}`);

    await spanTest.test("server derives and rechecks spans from stored system artifacts in the same dataset snapshot", async sourcedTest => {
      const graph = readSystemPlan({
        schema: "open-evals-system-plan-v3", id: "captured-graph", concurrency: 1, outputs: ["inspect"],
        nodes: [{ id: "inspect", kind: "agent", adapter: "fixture-driver", provider: "fixture-provider", model: "fixture-model",
          instructions: "Inspect only", dependsOn: [], reads: [], receiveInput: true, output: { type: "string" },
          toolEvidence: { argumentPaths: [] } }],
        checks: [{ id: "looked-up", kind: "tool_count", severity: "required",
          node: "inspect", tool: "lookup_status", minimum: 1, maximum: 1 }],
      });
      const driver = "e".repeat(64), graphBinding = systemBindingReference(graph, driver);
      const hash = value => createHash("sha256").update(value).digest("hex");
      async function storeCapture(sourceRunId, row, ws = currentWorkspace, caseId = row.id) {
        const workerRequest = {
          systemId: graph.id, bindingFingerprint: graphBinding.bindingFingerprint, caseId, input: row.input,
        };
        const capture = await runSystemArtifact(graph, driver, workerRequest, {
          async invoke({ node }) {
            return { adapter: node.adapter, provider: node.provider, model: node.model, requestId: "capture-" + row.id,
              output: "Private target output",
              toolTrace: projectSystemToolTrace(node, { complete: true, calls: [{ id: "lookup", tool: "lookup_status" }] }) };
          },
        });
        const identity = hash(JSON.stringify([ws, sourceRunId]));
        const claim = { schemaVersion: "workspace-system-run-storage-v1", workspaceId: ws, runId: sourceRunId,
          rowId: row.id, datasetVersionId, requestFingerprint: "b".repeat(64), snapshotFingerprint: hash(JSON.stringify(dataset)),
          claimToken: "00000000-0000-4000-8000-000000000089", expiresAt: "2026-11-20T12:00:00.000Z",
          workerRequestJson: JSON.stringify(workerRequest) };
        const sampleHash = hash(claim.workerRequestJson);
        const fingerprint = hash(JSON.stringify([claim.schemaVersion, ws, sourceRunId, claim.requestFingerprint,
          datasetVersionId, row.id, claim.snapshotFingerprint, claim.claimToken, claim.expiresAt, sampleHash]));
        const artifactJson = JSON.stringify(capture), artifactSha256 = hash(artifactJson);
        const result = { status: "completed", artifactJson, artifactSha256,
          fingerprint: hash(JSON.stringify([fingerprint, "completed", artifactSha256])) };
        const run = "workspace_system_run_" + identity, key = "workspace-system-run-v1:" + sourceRunId;
        systemRuns.set("workspace_system_plan_" + identity, {
          claim, fingerprint, result, readAt: "2026-11-21T12:00:00.000Z", status: "completed", scope: ws,
          runId: run, key, sampleId: "workspace_system_sample_" + identity, sampleRowId: row.id, sampleHash,
          sampleSource: claim.schemaVersion, sampleStatus: "completed", workflowId: "workspace_system_result_" + identity,
          workflowStatus: "completed", workflowScope: ws, workflowSubject: run, workflowKey: key, workflowType: claim.schemaVersion,
        });
        return { runId: sourceRunId, expectedArtifactFingerprint: capture.fingerprint };
      }
      const captureA = await storeCapture("00000000-0000-4000-8000-000000000085", dataset.rows[0], "workspace-a", "external-case-a");
      const captureB = await storeCapture("00000000-0000-4000-8000-000000000086", dataset.rows[1]);
      const foreign = await storeCapture("00000000-0000-4000-8000-000000000087", dataset.rows[1], "workspace-b");
      const id = "00000000-0000-4000-8000-000000000088";
      const fromSystem = { schemaVersion: "workspace-engine-run-request-v5", runId: id, datasetVersionId,
        evalSetVersion: request.evalSetVersion, unit: { kind: "trace_span", selector: { start_event_id: "node" } },
        systemSource: { nodeId: "inspect", runs: [captureB, captureA] } };
      const beforeSource = workerCalls;
      assert.equal((await post({ ...fromSystem, outputs: request.outputs })).status, 422);
      const forbidden = await post({ ...fromSystem, systemSource: { nodeId: "inspect", runs: [captureA, foreign] } });
      assert.equal(forbidden.status, 404);
      assert.deepEqual(await forbidden.json(), { error: "engine_system_span_source_not_found" });
      const unpinned = await post({ ...fromSystem, systemSource: { nodeId: "inspect",
        runs: [{ ...captureA, expectedArtifactFingerprint: "f".repeat(64) }, captureB] } });
      assert.equal(unpinned.status, 409);
      assert.deepEqual(await unpinned.json(), { error: "engine_system_span_source_pin_mismatch" });
      const savedDataset = structuredClone(dataset);
      dataset.rows[0].input = "changed dataset source";
      const stale = await preview(fromSystem);
      assert.equal(stale.status, 409);
      assert.deepEqual(await stale.json(), { error: "engine_system_span_source_dataset_changed" });
      dataset = savedDataset;
      const projected = await preview(fromSystem);
      assert.equal(projected.status, 200);
      const previewPlan = (await projected.json()).plan;
      assert.deepEqual(previewPlan.rows.map(row => row.observation_provenance.source_run_id), [captureA.runId, captureB.runId]);
      assert.doesNotMatch(JSON.stringify(previewPlan), /Private target output/);
      assert.equal(workerCalls, beforeSource);
      assert.equal((await get(id)).status, 404);

      const firstPlanKey = "workspace_system_plan_" + hash(JSON.stringify(["workspace-a", captureA.runId]));
      const source = systemRuns.get(firstPlanKey);
      const rewritten = structuredClone(source);
      rewritten.result.artifactJson += "\n";
      rewritten.result.artifactSha256 = hash(rewritten.result.artifactJson);
      rewritten.result.fingerprint = hash(JSON.stringify([rewritten.fingerprint, "completed", rewritten.result.artifactSha256]));
      const beforeRace = structuredClone(state);
      for (const change of [() => systemRuns.delete(firstPlanKey), () => systemRuns.set(firstPlanKey, rewritten)]) {
        onEngineRunReply = change;
        try {
          const conflict = await post(fromSystem);
          assert.equal(conflict.status, 409);
          assert.deepEqual(await conflict.json(), { error: "engine_system_span_source_changed" });
          assert.equal((await get(id)).status, 404);
          assert.deepEqual(state, beforeRace);
        } finally {
          onEngineRunReply = undefined;
          systemRuns.set(firstPlanKey, source);
        }
      }

      await portable.save("system-span-request.json", fromSystem);
      const evaluated = await portable.cli(["run", "--file", portable.file("system-span-request.json")]);
      assert.equal(evaluated.decision, "pass");
      assert.deepEqual(evaluated.plan, previewPlan);
      assert.deepEqual(evaluated.trace_spans.map(report => report.tool_event_ids), [["tool:lookup"], ["tool:lookup"]]);
      const exact = await (await get(id)).text();
      const retry = await post({ ...fromSystem, systemSource: { nodeId: "inspect", runs: [captureA, captureB] } });
      assert.equal(retry.status, 200);
      assert.equal(await retry.text(), exact);
      assert.equal((await verify(id, { expectedArtifactFingerprint: evaluated.fingerprint })).status, 200);

      systemRuns.delete(firstPlanKey);
      const beforeMissing = workerCalls;
      assert.equal((await verify(id, { expectedArtifactFingerprint: evaluated.fingerprint })).status, 404);
      assert.equal(workerCalls, beforeMissing);
      systemRuns.set(firstPlanKey, source);
      assert.equal((await verify(id, { expectedArtifactFingerprint: evaluated.fingerprint })).status, 200);
      sourcedTest.diagnostic(`Workspace system span artifact ${evaluated.fingerprint}; source projection ${previewPlan.rows[0].observation_provenance.projection_fingerprint}`);
    });
  });
}

test("workspace handlers persist actual Python bytes, isolate tenants and survive retries",
  t => checkWorkspaceEngine(t, { inProcess: false }));
test("workspace handlers save and verify bytes from the Python worker request fixture", { timeout: 30_000 },
  t => checkWorkspaceEngine(t, { inProcess: true }));

test("legacy readers and writer reserve the private workspace storage profiles", async () => {
  const source = await readFile(new URL("packages/db/src/service.ts", repo), "utf8");
  for (const name of ["listRunBatches", "getRunBatch", "persistEvalRun"]) {
    const section = source.split(`export async function ${name}(`)[1]?.split("export async function ")[0];
    assert.ok(section?.includes("not ${ENGINE_PRIVATE_PLAN}"), name);
  }
  const profile = await readFile(new URL("packages/db/src/engine-run-profile.ts", repo), "utf8");
  const privatePlan = profile.split("export const ENGINE_PRIVATE_PLAN =")[1];
  for (const kind of ["ENGINE", "SYSTEM", "GYM"]) {
    assert.ok(source.includes(`idempotencyKey.startsWith(${kind}_RUN_KEY_PREFIX)`), kind);
    for (const suffix of ["RUN_PROFILE", "PLAN_PREFIX", "RUN_KEY_PREFIX"]) assert.ok(privatePlan.includes(`${kind}_${suffix}`), kind);
  }
});
