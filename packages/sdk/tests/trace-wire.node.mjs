// T2: real SDK, batch route and adapter. Network, auth and persistence are fixtures.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve, sep } from "node:path";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const root = process.env.OPEN_EVALS_TRACE_SOURCE
  ? pathToFileURL(resolve(process.env.OPEN_EVALS_TRACE_SOURCE) + sep)
  : new URL("../../../", import.meta.url);
const endpoint = "https://evaluations.example.invalid";
const startedAt = "2026-11-20T09:26:04.123456Z";
const endedAt = "2026-11-20T09:26:05.654321Z";
const rootSpan = { spanId: "caller-root", name: "Answer", startTime: startedAt, endTime: endedAt,
  attributes: { "gen_ai.request.model": "fixture-model", "gen_ai.usage.input_tokens": 11 } };
const trace = { traceId: "caller-trace", startedAt, endedAt, provider: "fixture-provider",
  input: { query: "Two plus two?" }, output: { answer: 4 }, spans: [rootSpan] };

async function setup({ responseStatus = 201 } = {}) {
  const requests = [], imports = [];
  const routes = new Map();
  const context = createContext({
    Request, Response,
    fetch(url, init) {
      const request = new Request(url, init);
      assert.equal(request.method, "POST");
      assert.equal(request.headers.get("authorization"), "Bearer fixture-key");
      const route = routes.get(request.url);
      assert.ok(route, `unexpected test destination ${request.url}`);
      requests.push(request.clone());
      if (responseStatus !== 201) return Response.json({ error: "fixture-private-failure" }, { status: responseStatus });
      return route.namespace.POST(request);
    },
  }, { codeGeneration: { strings: false, wasm: false } });

  const actual = (path) => new SourceTextModule(
    stripTypeScriptTypes(readFileSync(new URL(path, root), "utf8")),
    { context, identifier: path },
  );
  const fake = (exports) => new SyntheticModule(Object.keys(exports), function () {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  }, { context });
  const modules = new Map([
    ["@open-evals/adapters/trace-sources", actual("packages/adapters/src/trace-sources.ts")],
    ["./redaction", actual("packages/adapters/src/redaction.ts")],
    ["@open-evals/core", new SourceTextModule(
      'export { isTraceTimestamp, normalizeGenericTrace } from "./trace"; export { stableHash } from "./hash"; \n' +
        'export function isEngineRunId() { throw new Error("unexpected workspace operation"); }', { context },
    )],
    ["./trace", actual("packages/core/src/trace.ts")],
    ["./hash", actual("packages/core/src/hash.ts")],
    ["./http-endpoint", actual("packages/sdk/src/http-endpoint.ts")],
    ["node:crypto", fake({ createHash })],
    ["./prompts", fake({ PromptClient() { throw new Error("unexpected prompt operation"); } })],
    ["./harbor", fake({})],
    ["@/lib/auth", fake({
      requireRouteAuth(role, scope) {
        assert.equal(role, "editor");
        assert.equal(scope, "traces:write");
        return { workspaceId: "fixture-workspace", projectId: "fixture-project" };
      },
      authErrorResponse(error) { throw error; },
    })],
    ["@open-evals/db", fake({
      persistTraceImport(_workspaceId, result) {
        imports.push(JSON.parse(JSON.stringify(result)));
        return { persistedCount: result.traceCount };
      },
    })],
  ]);

  const link = (specifier) => {
    assert.ok(modules.has(specifier), `unexpected source import: ${specifier}`);
    return modules.get(specifier);
  };
  for (const path of ["traces", "traces/batch"]) {
    const route = actual(`apps/web/app/api/v1/${path}/route.ts`);
    routes.set(`${endpoint}/api/v1/${path}`, route);
    await route.link(link);
    await route.evaluate();
  }
  const sdk = actual("packages/sdk/src/index.ts");
  await sdk.link(link);
  await sdk.evaluate();
  return { sdk: new sdk.namespace.OpenEvalsClient({ endpoint, apiKey: "fixture-key" }), imports, requests };
}

test("buffered traces preserve external identities, precision and observed attributes at ingestion", async () => {
  const { sdk, imports, requests } = await setup();
  const buffered = sdk.startTrace(trace);
  buffered.output = { answer: 5 };
  assert.equal(requests.length, 0);
  assert.equal(await sdk.flush(), 1);
  const [row] = imports[0].traces;
  assert.equal(row.externalTraceId, trace.traceId);
  assert.equal(row.startedAt, startedAt);
  assert.equal(row.endedAt, endedAt);
  assert.deepEqual(row.output, { answer: 5 });
  assert.equal(row.spans[0].externalSpanId, rootSpan.spanId);
  assert.equal(row.spans[0].startedAt, startedAt);
  assert.equal(row.spans[0].endedAt, endedAt);
  assert.equal(row.spans[0].provider, "fixture-provider");
  assert.equal(row.spans[0].model, "fixture-model");
  assert.equal(row.spans[0].usage.inputTokens, 11);
  assert.equal(await sdk.flush(), 0);
  assert.equal(requests.length, 1);
});

test("startSpan returns a new trace and the active buffer sends its full span tree", async () => {
  const { sdk, imports } = await setup();
  const original = sdk.startTrace(trace);
  const next = sdk.startSpan(original, { name: "Lookup tool", parentSpanId: rootSpan.spanId, startTime: startedAt,
    endTime: endedAt, status: "error", attributes: { "tool.name": "lookup", "tool.result": { rows: 0 } } });
  const last = sdk.startSpan(next, { spanId: "finish", name: "Finish", parentSpanId: "span-2", startTime: startedAt });
  assert.equal(original.spans.length, 1);
  assert.equal(last.externalTraceId, original.externalTraceId);
  assert.equal(last.id, original.id);
  assert.equal(await sdk.flush(), 1);
  const spans = imports[0].traces[0].spans;
  assert.deepEqual(spans.map(span => [span.externalSpanId, span.parentSpanId]), [
    ["caller-root", undefined], ["span-2", "caller-root"], ["finish", "span-2"],
  ]);
  assert.equal(spans[1].status, "error");
  assert.equal(spans[1].toolName, "lookup");
  assert.deepEqual(spans[1].toolResult, { rows: 0 });
});

test("direct single and batch SDK submissions preserve their raw envelope", async () => {
  const { sdk, imports, requests } = await setup();
  assert.equal((await sdk.submitTrace(trace)).status, 201);
  const jsonl = JSON.stringify(trace) + "\n" + JSON.stringify(trace);
  assert.equal((await sdk.submitTraces(jsonl)).status, 201);
  assert.deepEqual(await requests[0].json(), trace);
  assert.equal(requests[1].headers.get("content-type"), "application/jsonl");
  assert.equal(await requests[1].text(), jsonl);
  assert.equal(imports[0].traceCount, 1);
  assert.equal(imports[1].traceCount, 1);
  assert.equal(imports[1].duplicates.length, 1);
  assert.equal(imports[0].traces[0].contentHash, imports[1].traces[0].contentHash);
});

test("offset trace and span times survive redaction on both SDK routes", async () => {
  const { sdk, imports } = await setup();
  const withOffset = {
    ...trace,
    startedAt: "2026-11-20T04:26:04.123456-05:00",
    endedAt: "2026-11-20T14:56:05.654321+05:30",
    input: { startedAt: "+1 202 555 0143", email: "private@example.test" },
    spans: [{ ...rootSpan, startTime: "2026-11-20T04:26:04.123457-05:00",
      endTime: "2026-11-20T14:56:05.654320+05:30" }],
  };
  assert.equal((await sdk.submitTrace(withOffset)).status, 201);
  assert.equal((await sdk.submitTraces([withOffset])).status, 201);
  for (const { traces: [row] } of imports) {
    assert.equal(row.startedAt, withOffset.startedAt);
    assert.equal(row.endedAt, withOffset.endedAt);
    assert.equal(row.spans[0].startedAt, withOffset.spans[0].startTime);
    assert.equal(row.spans[0].endedAt, withOffset.spans[0].endTime);
    assert.deepEqual(row.input, { startedAt: "[redacted-phone]", email: "[redacted]" });
  }
  assert.equal((await sdk.submitTrace({ ...withOffset, startedAt: "+1 202 555 0143" })).status, 201);
  assert.equal(imports[2].traces[0].startedAt, "[redacted-phone]");
});

test("batch SDK delivery returns an unauthorized response without reading its body", async () => {
  const { sdk, imports, requests } = await setup({ responseStatus: 401 });
  const response = await sdk.submitTraces(JSON.stringify(trace) + "\n");
  assert.equal(response.status, 401);
  assert.equal(response.bodyUsed, false);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, endpoint + "/api/v1/traces/batch");
  assert.deepEqual(imports, []);
});

test("receiving equivalent buffered observations produces identical content hashes", async () => {
  const { sdk, imports } = await setup();
  const first = sdk.startTrace(trace);
  first.ingestedAt = "2026-11-20T10:00:00.000Z";
  await sdk.flush();
  const second = sdk.startTrace(trace);
  second.ingestedAt = "2026-11-20T11:00:00.000Z";
  await sdk.flush();
  assert.equal(imports[0].traces[0].contentHash, imports[1].traces[0].contentHash);
});

test("a failed flush is surfaced and does not add an implicit retry", async () => {
  const { sdk, imports, requests } = await setup({ responseStatus: 503 });
  sdk.startTrace(trace);
  await assert.rejects(sdk.flush(), /open_evals_flush_failed:503/);
  assert.equal(await sdk.flush(), 0);
  assert.equal(requests.length, 1);
  assert.deepEqual(imports, []);
});
