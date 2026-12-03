import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repo = new URL("../../", import.meta.url);
const url = path => new URL(path, repo).href;
const sourceModule = url("packages/core/src/benchmarks.ts");
const strictJson = url("packages/core/src/strict-json.ts");
const requestModule = url("apps/web/lib/instruction-request.ts");
const inline = source => `data:text/javascript,${encodeURIComponent(source)}`;
const endpoint = "http://127.0.0.1:3216";
const token = "benchmark-test-key";
const secrets = "PRIVATE_UNPROJECTED_SOURCE_FIELD";
const fixture = `{"question":"What is 2+2?","answer":"Reference details.\\n#### 4","note":"${secrets}"}\r\n`;
const sourceSha256 = createHash("sha256").update(fixture).digest("hex");
const manifest = { family: "gsm8k", version: "fixture-01", sourceName: "test/gsm8k", license: "MIT", sourceSha256 };
const benchmarkId = "benchmark_gsm8k_" + "a".repeat(32);
const benchmarkVersionId = benchmarkId + "_" + createHash("sha256").update(manifest.version).digest("hex").slice(0, 24);
const datasetId = "dataset_" + benchmarkVersionId;
const evalSetVersionId = "eval_set_benchmark_" + createHash("sha256").update(benchmarkVersionId).digest("hex").slice(0, 32) + "_v1";
const datasetVersionId = datasetId + "_v1";
const invalid = () => { throw new Error("unrelated command"); };
const state = globalThis.openEvalsBenchmarkTest = { persisted: [], invalidReceipt: false, auth: invalid };

// Exercise the actual CLI, file I/O, input adapter and route. Authorization and
// persistence use fixture seams so the check does not provision a database.
state.persist = (workspaceId, result, source) => {
  const replayed = state.persisted.length > 0;
  state.persisted.push({ workspaceId, result, source });
  const receipt = { schema: "open-evals-benchmark-import-v1", ...source,
    family: result.family, license: result.license, fingerprint: result.fingerprint, rowCount: result.datasetRows.length,
    benchmarkId, benchmarkVersionId, datasetId, datasetVersionId: state.invalidReceipt ? "wrong-dataset" : datasetVersionId,
    evalSetVersionId };
  return { ...result, persisted: true, receipt, replayed };
};

const modules = new Map([
  ["@open-evals/core", inline(`export * from "${sourceModule}"; export * from "${strictJson}";
    export * from "${url("packages/core/src/hash.ts")}";
    export const ENGINE_RECORD_BYTES = 4194304;
    export const isEngineRunId = () => false;
    export const validatePromptDraftInput = () => undefined;`)],
  ["@open-evals/db", inline(`export const persistBenchmarkImport = (...args) => globalThis.openEvalsBenchmarkTest.persist(...args);
    export const getPinnedBenchmarkInputs = (...args) => globalThis.openEvalsBenchmarkTest.inputs(...args);
    export const isDatabaseUnavailable = () => false;`)],
  ["pg", inline("export class Pool { connect() { return globalThis.openEvalsBenchmarkTest.client; } }")],
  ["./dataset-snapshots", inline(`export { assertDatasetSnapshotBounds } from "${url("packages/db/src/dataset-snapshots.ts")}";
    export const loadDatasetSnapshot = (...args) => globalThis.openEvalsBenchmarkTest.snapshot(...args);`)],
  ["@/lib/auth", inline("export const requireRouteAuth = (...args) => globalThis.openEvalsBenchmarkTest.auth(...args);")],
  ["@/lib/instruction-request", requestModule],
  ["./workspace-calibration", inline("export const runWorkspaceCalibration = () => {};")],
  ["./workspace-experiments", inline("export const runWorkspaceExperiment = () => {};")],
  ["./workspace-optimize", inline("export const runWorkspaceOptimizer = () => {};")],
  ["./workspace-release", inline("export const runWorkspaceRelease = () => {};")],
  ["@open-evals/sdk", inline(`export const normalizePromptEndpoint = value => value;
    export class OpenEvalsClient { constructor() { throw Error("unexpected SDK client"); } }
    export class OpenEvalsHttpError extends Error {}
    export const parsePromptDefinitionDetail = () => {};
    export const parsePromptDraftPreview = () => {};`)]
]);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    specifier = modules.get(specifier) ?? specifier;
    if (specifier.startsWith(".") && context.parentURL?.startsWith(repo.href) && !/\.[mt]?[js]s?$/.test(specifier)) {
      specifier = new URL(specifier + ".ts", context.parentURL).href;
    }
    if (specifier.startsWith(repo.href) && specifier.endsWith(".ts") && !existsSync(fileURLToPath(specifier))) {
      return { url: specifier, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(id, context, next) {
    if (id.startsWith(repo.href) && id.endsWith(".ts") && !existsSync(fileURLToPath(id))) {
      const path = fileURLToPath(id).slice(fileURLToPath(repo).length);
      return { source: execFileSync("git", ["show", `:${path}`], { cwd: repo }), format: "module-typescript", shortCircuit: true };
    }
    return next(id, context);
  }
});
const { runCli } = await import(url("apps/cli/src/program.ts"));
const { POST } = await import(url("apps/web/app/api/v1/benchmarks/import/route.ts"));
const { GET } = await import(url("apps/web/app/api/v1/benchmarks/[benchmarkVersionId]/inputs/route.ts"));
const { prepareBenchmarkImport } = await import(sourceModule);
const { getPinnedBenchmarkInputs, persistBenchmarkImport } = await import(url("packages/db/src/service.ts"));
const { buildWorkspaceEnginePlan, prepareWorkspaceEngineDraft } = await import(url("packages/core/src/workspace-engine-run.ts"));

test("benchmark pin covers original bytes and requires unique JSON row keys", () => {
  assert.equal(prepareBenchmarkImport({ ...manifest, payload: fixture }).result.datasetRows[0].expectedOutput, "Reference details.\n#### 4");
  assert.throws(() => prepareBenchmarkImport({ ...manifest, payload: fixture.replace("\r\n", "\n") }), /benchmark_source_pin_mismatch/);
  assert.throws(() => prepareBenchmarkImport({ ...manifest, payload: fixture + "\ud800" }), /benchmark_source_pin_invalid/);
  const duplicate = '{"prompt":"first","prompt":"second","expected_tool_call":{"tool":"add"}}';
  assert.throws(() => prepareBenchmarkImport({ family: "bfcl", payload: duplicate }), /benchmark_rows_invalid/);
  assert.equal(prepareBenchmarkImport({ family: "bfcl", payload: [{ prompt: "add", expected_tool_call: { name: "add" } }] })
    .result.datasetRows[0].reviewStatus, "golden");
});

test("benchmark route requires eval write access before parsing and rejects an incorrect pin", async () => {
  state.auth = (role, scope) => {
    assert.deepEqual([role, scope], ["editor", "evals:write"]);
    throw Object.assign(new Error("authentication_required"), { status: 401 });
  };
  const request = body => new Request(endpoint + "/api/v1/benchmarks/import", {
    method: "POST", body, headers: { "content-type": "application/json" }
  });
  const denied = request("invalid");
  assert.equal((await POST(denied)).status, 401);
  assert.equal(denied.bodyUsed, false);
  state.auth = () => ({ workspaceId: "fixture-workspace" });
  const bad = await POST(request(JSON.stringify({ ...manifest, payload: fixture + " " })));
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: "benchmark_source_pin_mismatch" });
  assert.equal(state.persisted.length, 0);
});

test("benchmark CLI saves and recovers a private receipt without copying source rows", async t => {
  const dir = await mkdtemp(join(tmpdir(), "open-evals-benchmark-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifestFile = join(dir, "source.json"), sourceFile = join(dir, "data.jsonl"), out = join(dir, "receipt.json");
  await writeFile(manifestFile, JSON.stringify(manifest));
  await writeFile(sourceFile, fixture);
  t.mock.method(globalThis, "fetch", (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.headers.get("authorization"), `Bearer ${token}`);
    assert.equal(request.redirect, "error");
    return POST(request);
  });
  state.auth = () => ({ workspaceId: "fixture-workspace" });
  async function invoke(output = out) {
    let stdout = "", stderr = "";
    const code = await runCli(["benchmark", "import", "--file", manifestFile, "--source-file", sourceFile, "--out", output, "--json"],
      { env: { OPEN_EVALS_URL: endpoint, OPEN_EVALS_API_KEY: token },
        stdout: chunk => { stdout += chunk; }, stderr: chunk => { stderr += chunk; } });
    return { code, stdout, stderr };
  }
  const first = await invoke();
  assert.equal(first.code, 0, first.stderr);
  const saved = await readFile(out, "utf8");
  assert.equal(JSON.parse(saved).datasetVersionId, datasetVersionId);
  assert.equal(JSON.parse(saved).sourceSha256, sourceSha256);
  assert.equal((await stat(out)).mode & 0o777, 0o600);
  assert.ok(![saved, first.stdout, first.stderr].join("").includes(secrets));
  assert.equal(state.persisted[0].workspaceId, "fixture-workspace");
  assert.deepEqual(state.persisted[0].result.datasetRows[0].metadata, { benchmarkFamily: "gsm8k", benchmarkVersion: "fixture-01" });
  const replay = await invoke();
  assert.equal(replay.code, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).replayed, true);
  assert.equal(await readFile(out, "utf8"), saved);
  state.invalidReceipt = true;
  const protectedPath = join(dir, "wrong.json");
  const invalid = await invoke(protectedPath);
  assert.equal(JSON.parse(invalid.stderr).error, "invalid_response");
  assert.equal(existsSync(protectedPath), false);
});

test("benchmark writer reuses an identical workspace receipt and checks conflicting revisions and stored rows", async t => {
  const original = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://unused.invalid/source-test";
  t.after(() => {
    if (original === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = original;
  });
  const versions = new Map();
  const owners = new Map();
  const savedRows = new Map();
  const writes = [];
  state.client = {
    release() {},
    async query(sql, values = []) {
      const query = sql.trim();
      if (query.startsWith("select b.id =")) {
        const saved = versions.get(values[0]);
        return { rows: saved ? [{ matches: saved === values[2] }] : [] };
      }
      if (query.startsWith('select b.id as "benchmarkId"')) {
        assert.match(query, /b\.workspace_id = \$1 and v\.id = \$2/);
        const stored = versions.get(values[1]);
        const receipt = stored && JSON.parse(stored).receipt;
        return { rows: receipt && owners.get(receipt.benchmarkId) === values[0] ? [{ benchmarkId: receipt.benchmarkId, receipt }] : [] };
      }
      if (query.startsWith("insert into")) {
        writes.push(query.split(/\s+/)[2]);
        if (query.startsWith("insert into benchmarks (")) owners.set(values[0], values[1]);
        if (query.startsWith("insert into benchmark_versions")) versions.set(values[0], values[3]);
        if (query.startsWith("insert into dataset_rows")) {
          const [id, versionId, rowKey, input, output, , , , metadata, reviewStatus] = values;
          savedRows.set(versionId, { id, rowKey, input: JSON.parse(input), reviewStatus, metadata: JSON.parse(metadata),
            expectedOutput: { present: true, value: JSON.parse(output) },
            context: { present: false }, history: { present: false }, traceFixture: { present: false } });
        }
      }
      return { rowCount: 1, rows: [] };
    }
  };
  state.snapshot = (client, workspace, versionId) => {
    const receipt = [...versions.values()].map(value => JSON.parse(value).receipt).find(item => item.datasetVersionId === versionId);
    assert.equal(owners.get(receipt.benchmarkId), workspace);
    return { dataset: { id: receipt.datasetId, kind: "benchmark" }, version: { id: versionId, fingerprint: receipt.fingerprint },
      rows: [savedRows.get(versionId)] };
  };
  const { result, source } = prepareBenchmarkImport({ ...manifest, payload: fixture });
  const first = await persistBenchmarkImport("workspace-one", result, source);
  const previousWrites = writes.length;
  const replay = await persistBenchmarkImport("workspace-one", result, source);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.receipt, first.receipt);
  assert.equal(writes.length, previousWrites);
  const second = await persistBenchmarkImport("workspace-two", result, source);
  assert.notEqual(first.receipt.datasetVersionId, second.receipt.datasetVersionId);
  assert.notEqual(first.receipt.evalSetVersionId, second.receipt.evalSetVersionId);
  const nextRevision = prepareBenchmarkImport({ ...manifest, version: "fixture-02", payload: fixture });
  const next = await persistBenchmarkImport("workspace-one", nextRevision.result, nextRevision.source);
  assert.equal(first.receipt.benchmarkId, next.receipt.benchmarkId);
  assert.notEqual(first.receipt.datasetVersionId, next.receipt.datasetVersionId);
  state.inputs = getPinnedBenchmarkInputs;
  let workspaceId = "workspace-two";
  state.auth = (role, scope) => {
    assert.deepEqual([role, scope], ["viewer", "evals:read"]);
    return { workspaceId };
  };
  const path = `/api/v1/benchmarks/${first.receipt.benchmarkVersionId}/inputs`;
  const get = request => GET(request, { params: Promise.resolve({ benchmarkVersionId: first.receipt.benchmarkVersionId }) });
  assert.equal((await get(new Request(endpoint + path))).status, 404);
  workspaceId = "workspace-one";
  const exported = await get(new Request(endpoint + path));
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get("Cache-Control"), "no-store");
  const projection = await exported.json();
  assert.equal(projection.datasetVersionId, first.receipt.datasetVersionId);
  assert.deepEqual(projection.rows.map(row => Object.keys(row).sort()), [["input", "rowId", "rowKey"]]);
  const dir = await mkdtemp(join(tmpdir(), "open-evals-benchmark-inputs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "receipt.json"), out = join(dir, "inputs.json");
  await writeFile(file, JSON.stringify(first.receipt));
  let invalidPayload = false;
  t.mock.method(globalThis, "fetch", (input, init) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).pathname, path);
    assert.equal(request.method, "GET");
    assert.equal(request.headers.get("authorization"), `Bearer ${token}`);
    return invalidPayload ? Response.json({ ...projection, rows: [{ ...projection.rows[0], expectedOutput: "#### 4" }] }) : get(request);
  });
  async function exportInputs(output) {
    let stdout = "", stderr = "";
    const code = await runCli(["benchmark", "inputs", "--file", file, "--out", output, "--json"], {
      env: { OPEN_EVALS_URL: endpoint, OPEN_EVALS_API_KEY: token },
      stdout: chunk => { stdout += chunk; }, stderr: chunk => { stderr += chunk; },
    });
    return { code, stdout, stderr };
  }
  const command = await exportInputs(out);
  assert.equal(command.code, 0, command.stderr);
  assert.equal((await stat(out)).mode & 0o777, 0o600);
  assert.ok(!command.stdout.includes("What is 2+2"));
  assert.deepEqual(JSON.parse(await readFile(out, "utf8")), projection);
  invalidPayload = true;
  assert.equal(JSON.parse((await exportInputs(join(dir, "unsafe.json"))).stderr).error, "invalid_response");
  assert.equal(existsSync(join(dir, "unsafe.json")), false);

  const draft = prepareWorkspaceEngineDraft({ schemaVersion: "workspace-engine-run-request-v1",
    runId: "00000000-0000-4000-8000-000000000001", datasetVersionId: projection.datasetVersionId,
    evalSet: "gsm8k-reference-v1", threshold: 100, evaluators: [{ name: "marked-answer", metric_id: "gsm8k_exact_match", threshold: 100 }],
    outputs: projection.rows.map(({ rowId }) => ({ rowId, output: "#### 4" })) });
  const enginePlan = buildWorkspaceEnginePlan(draft, state.snapshot(state.client, workspaceId, projection.datasetVersionId));
  const python = process.env.OPEN_EVALS_TEST_PYTHON ?? "python3.12";
  const engine = spawnSync(python, ["-B", "-m", "open_evals_engine", "run", "-"], {
    input: JSON.stringify(enginePlan), encoding: "utf8",
    env: { ...process.env, PYTHONPATH: fileURLToPath(new URL("python/open_evals_engine/src", repo)) },
  });
  assert.equal(engine.status, 0, engine.stderr);
  const verified = JSON.parse(engine.stdout);
  assert.equal(verified.decision, "pass");
  assert.equal(verified.results[0].row_id, projection.rows[0].rowId);
  assert.equal(verified.results[0].metric_implementation_id, "core:gsm8k_exact_match");
  await assert.rejects(persistBenchmarkImport("workspace-one", { ...result, license: "changed" }, source),
    { status: 409, message: "benchmark_version_conflict" });
  savedRows.get(first.receipt.datasetVersionId).expectedOutput.value = "tampered";
  await assert.rejects(persistBenchmarkImport("workspace-one", result, source),
    { status: 409, message: "benchmark_dataset_conflict" });
});

test.after(() => { hooks.deregister(); delete globalThis.openEvalsBenchmarkTest; });
