import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { isEngineRunId } from "../../core/src/workspace-engine-run.ts";

const payload = { schemaVersion: "workspace-engine-run-request-v2", runId: "fixture", outputs: [] };
const sessionCookie = "workspace-session=fixture; sb-auth-token.0=opaque";
const artifact = '{ "runId": "fixture", "passed": false }\n';

async function sdk(send = fetch) {
  const context = createContext({ URL, fetch: send });
  const source = (name) => new SourceTextModule(
    stripTypeScriptTypes(readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8")), { context },
  );
  const dependencies = {
    "@open-evals/core": new SyntheticModule(["normalizeGenericTrace", "isEngineRunId"], function () {
      this.setExport("normalizeGenericTrace", () => {});
      this.setExport("isEngineRunId", isEngineRunId);
    }, { context }),
    "./prompts": new SourceTextModule("export class PromptClient {}", { context }),
    "./harbor": new SourceTextModule("", { context }),
    "./http-endpoint": source("http-endpoint"),
  };
  const module = source("index");
  await module.link((name) => dependencies[name]);
  await module.evaluate();
  return module.namespace;
}

async function endpoint(t, handleRequest) {
  const server = createServer(handleRequest);
  server.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
  await new Promise((resolve, reject) => server.once("listening", resolve).once("error", reject));
  return `http://127.0.0.1:${server.address().port}`;
}

test("both SDK entry points submit workspace evidence and expose original artifact and replay metadata", async (t) => {
  const requests = [];
  const base = await endpoint(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    const status = requests.length === 1 ? 201 : 200;
    res.writeHead(status, { "content-type": "application/json", "x-open-evals-replayed": String(status === 200) });
    res.end(artifact);
  });
  const { OpenEvalsClient, evaluate } = await sdk();
  const client = new OpenEvalsClient({ endpoint: `${base}/`, apiKey: "fixture-key" });
  const first = await client.evaluate(payload, { sessionCookie });
  const replay = await evaluate(payload, { endpoint: base, sessionCookie });

  assert.equal(first.status, 201);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("x-open-evals-replayed"), "true");
  assert.equal(await first.text(), artifact);
  assert.equal(await replay.text(), artifact);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.method, "POST");
    assert.equal(request.path, "/api/v1/eval-runs");
    assert.equal(request.headers.cookie, sessionCookie);
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(request.body), payload);
  }
});

test("a workspace submission rejects redirects without sending a second request", async (t) => {
  const paths = [];
  const base = await endpoint(t, (req, res) => {
    paths.push(req.url);
    req.resume();
    res.writeHead(302, { location: "/unexpected" }).end();
  });
  const { evaluate } = await sdk();
  await assert.rejects(evaluate(payload, { endpoint: base, sessionCookie }), TypeError);
  assert.deepEqual(paths, ["/api/v1/eval-runs"]);
});

test("unsafe credentials and origins fail locally and trace authentication stays project-scoped", async () => {
  const requests = [];
  const { OpenEvalsClient } = await sdk((url, init) => {
    requests.push(new Request(url, init));
    return new Response(null, { status: 201 });
  });
  const options = { sessionCookie };
  for (const endpoint of ["http://remote.invalid", "https://user@service.invalid", "https://service.invalid/?q=1"]) {
    await assert.rejects(new OpenEvalsClient({ endpoint }).evaluate(payload, options), /eval_(endpoint_invalid|session_requires_https)/);
  }
  const client = new OpenEvalsClient({ endpoint: "https://service.invalid", apiKey: "fixture-key" });
  for (const cookie of ["", "a=x\r\nnew: header", "a=x; a=y", "a=" + "b".repeat(16 * 1024)]) {
    await assert.rejects(client.evaluate(payload, { sessionCookie: cookie }), /eval_session_cookie_invalid/);
  }
  assert.equal(requests.length, 0);

  const pending = new AbortController();
  await client.evaluate(payload, { sessionCookie, signal: pending.signal });
  pending.abort();
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[0].redirect, "error");
  assert.equal(requests[0].headers.get("cookie"), sessionCookie);
  await client.evaluate(payload);
  await client.submitTrace({ traceId: "fixture-trace" });
  for (const request of requests.slice(1)) {
    assert.equal(request.headers.get("authorization"), "Bearer fixture-key");
    assert.equal(request.headers.get("cookie"), null);
  }
});

test("graph SDK submits, reads and compares workspace runs with their original HTTP semantics", async (t) => {
  const runId = "00000000-0000-4000-8000-000000000001";
  const draft = { schemaVersion: "workspace-system-run-request-v2", runId, rowId: "row",
    datasetVersionId: "dataset", systemId: "fixture", bindingFingerprint: "a".repeat(64),
    expectedInputFingerprint: "b".repeat(64) };
  const release = { schemaVersion: "workspace-system-release-request-v1", plan: { calibration: [{ checkId: "judge",
    stage: { kind: "primary" }, qualificationFingerprint: "c".repeat(64) }] }, runs: [] };
  const running = JSON.stringify({ runId, state: "running" });
  const report = '{ "decision": "fail", "fingerprint": "report" }\n';
  const replies = [[201, artifact, "false"], [202, running], [200, running], [200, artifact, "true"], [200, report], [409, running]];
  const requests = [];
  const base = await endpoint(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    const [status, bytes, replayed] = replies.shift();
    res.writeHead(status, { "content-type": "application/json", ...(replayed ? { "x-open-evals-replayed": replayed } : {}) });
    res.end(bytes);
  });
  const { OpenEvalsClient } = await sdk();
  const client = new OpenEvalsClient({ endpoint: base, apiKey: "fixture-key" });
  const options = { sessionCookie };
  const start = () => client.startSystemRun(draft, options);
  for (const [call, status, bytes, replayed] of [
    [start, 201, artifact, "false"], [start, 202, running, null],
    [() => client.getSystemRun(runId, options), 200, running, null], [start, 200, artifact, "true"],
    [() => client.compareSystemRuns(release, options), 200, report, null], [start, 409, running, null],
  ]) {
    const response = await call();
    assert.equal(response.status, status);
    assert.equal(response.headers.get("x-open-evals-replayed"), replayed);
    assert.equal(await response.text(), bytes);
  }
  const graphPath = "/api/v1/system-runs";
  assert.deepEqual(requests.map(req => [req.method, req.path, req.body ? JSON.parse(req.body) : null]), [
    ["POST", graphPath, draft], ["POST", graphPath, draft], ["GET", graphPath + "/" + runId, null],
    ["POST", graphPath, draft], ["POST", graphPath + "/compare", release], ["POST", graphPath, draft],
  ]);
  for (const req of requests) {
    assert.equal(req.headers.cookie, sessionCookie);
    assert.equal(req.headers.authorization, undefined);
  }
  for (const invalid of ["..", "compare", runId + "?other=true"]) {
    await assert.rejects(client.getSystemRun(invalid, options), /system_run_id_invalid/);
  }
  await assert.rejects(client.startSystemRun(draft), /eval_session_cookie_invalid/);
  assert.equal(requests.length, 6);
});
