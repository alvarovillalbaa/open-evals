import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { createSystemWorker } from "../../apps/cli/src/system/server.mjs";
import { SystemWorkerError } from "../../apps/cli/src/system/registry.mjs";
import { projectSystemToolTrace, readSystemPlan, runSystemArtifact, systemBindingReference } from "../../packages/core/src/system-run.ts";
import { projectSystemSpanInputs } from "../../packages/core/src/system-span-inputs.ts";
import { buildWorkspaceEnginePlan, prepareWorkspaceEngineDraft } from "../../packages/core/src/workspace-engine-run.ts";
import { extractPortableCli } from "./portable-workspace-cli.mjs";

const token = "system-span-local-fixture-token-not-a-secret";
const node = id => ({
  id, kind: "agent", adapter: "fixture-driver", provider: "fixture-provider", model: "fixture-model",
  instructions: "Private fixture instructions", receiveInput: true, dependsOn: [], reads: [],
  output: { type: "string" }, toolEvidence: { argumentPaths: [{ tool: "lookup", paths: [["scope", "reference"], ["flags", 1]] }] },
});
const plan = readSystemPlan({
  schema: "open-evals-system-plan-v3", id: "parallel-fixtures", concurrency: 2,
  nodes: [node("inspection"), node("notification")], outputs: ["inspection"],
  checks: [{ id: "looked-up", kind: "tool_count", node: "inspection", severity: "required", tool: "lookup", minimum: 1, maximum: 64 }],
});
const driver = "e".repeat(64);

async function capture(caseId, { complete = true, calls, driverSha = driver } = {}) {
  const artifact = await runSystemArtifact(plan, driverSha, {
    systemId: plan.id, bindingFingerprint: systemBindingReference(plan, driverSha).bindingFingerprint,
    caseId, input: "private graph input",
  }, {
    async invoke({ node }) {
      const observed = node.id === "inspection" ? calls ?? [
        { id: "lookup", tool: "lookup", arguments: { scope: { reference: "north", secret: "undisclosed" }, flags: [true, null] } },
        { id: "review", tool: "review" },
      ] : [{ id: "send", tool: "send_message" }];
      return {
        adapter: node.adapter, provider: node.provider, model: node.model, requestId: "request-" + node.id,
        output: "private graph output",
        toolTrace: projectSystemToolTrace(node, { complete, calls: observed }),
      };
    }
  });
  return { artifact, expectedFingerprint: artifact.fingerprint };
}

const request = (...sources) => ({ schema: "open-evals-system-span-inputs-request-v1", nodeId: "inspection", sources });

test("projected graph receipts keep complete, independent tool traces and reject bad source pins", async () => {
  const source = await capture("row-a");
  const zeroCalls = await capture("row-b", { calls: [] });
  assert.equal(zeroCalls.artifact.decision, "fail");
  const projected = projectSystemSpanInputs(request(zeroCalls, source));
  assert.deepEqual(projected, projectSystemSpanInputs(request(source, zeroCalls)));
  assert.deepEqual(projected.outputs.map(row => row.trace.map(({ id }) => id)), [
    ["node", "tool:lookup", "tool:review"], ["node"],
  ]);
  const [lookup] = projected.outputs[0].trace.slice(1);
  assert.equal(lookup.trace_id, source.expectedFingerprint);
  assert.deepEqual(lookup.arguments, { '["scope","reference"]': { value: "north" }, '["flags",1]': { value: null } });
  assert.equal(lookup.parent_id, "node");
  assert.doesNotMatch(JSON.stringify(projected), /private graph|secret|undisclosed|send_message|Private fixture/);
  assert.ok(projected.outputs.every(row => row.output === null));
  assert.throws(() => projectSystemSpanInputs(request(source, source)), /system_span_source_duplicate_case/);
  assert.throws(() => projectSystemSpanInputs(request({ ...source, expectedFingerprint: "0".repeat(64) })),
    /system_span_source_pin_mismatch/);
  const incomplete = await capture("row-c", { complete: false });
  assert.throws(() => projectSystemSpanInputs(request(incomplete)), /system_span_complete_trace_required/);
  const unrelated = await capture("row-d", { driverSha: "f".repeat(64) });
  assert.throws(() => projectSystemSpanInputs(request(source, unrelated)), /system_span_source_binding_changed/);
  const edited = structuredClone(source);
  edited.artifact.run.events.find(event => event.type === "completed").receipt.toolTrace.calls = [];
  assert.throws(() => projectSystemSpanInputs(request(edited)), /match replay/);
});

test("portable CLI and authenticated projection supply the workspace span plan without a driver", { timeout: 20_000 }, async t => {
  const sources = await Promise.all([capture("row-a"), capture("row-b")]);
  const input = request(...sources);
  const expected = projectSystemSpanInputs(input);
  const registry = {
    get(systemId, fingerprint) {
      if (systemId !== expected.systemId || fingerprint !== expected.bindingFingerprint) {
        throw new SystemWorkerError(404, "system_binding_not_registered");
      }
    }
  };
  const server = createSystemWorker({ token, registry });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const url = "http://127.0.0.1:" + server.address().port + "/v1/system-runs/span-inputs";
  const submit = (data, authorization) => fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: authorization },
    body: JSON.stringify(data),
  });
  assert.equal((await submit(input, "Bearer wrong")).status, 401);
  const unknown = await capture("row-x", { driverSha: "f".repeat(64) });
  assert.equal((await submit(request(unknown), "Bearer " + token)).status, 404);
  const response = await submit(input, "Bearer " + token);
  assert.equal(response.status, 200);
  const raw = await response.text();

  const portable = await extractPortableCli(t);
  await writeFile(portable.file("span-inputs.json"), JSON.stringify(input), { mode: 0o600 });
  const projected = await portable.invoke(["system", "span-inputs", portable.file("span-inputs.json")]);
  assert.equal(projected.code, 0, projected.stderr);
  assert.equal(projected.stdout, raw + "\n");
  assert.deepEqual(JSON.parse(raw), expected);

  const setId = "00000000-0000-4000-8000-000000000095";
  const versionId = "00000000-0000-4000-8000-000000000096";
  const runId = "00000000-0000-4000-8000-000000000097";
  const datasetVersionId = "system-fixtures";
  const draft = prepareWorkspaceEngineDraft({
    schemaVersion: "workspace-engine-run-request-v4", runId, datasetVersionId,
    evalSetVersion: { setId, versionId, fingerprint: "a".repeat(64) },
    unit: { kind: "trace_span", selector: { start_event_id: "node", phase_labels: ["inspection"] } },
    outputs: JSON.parse(raw).outputs,
  });
  const evaluator = { name: "expected-args", metric_id: "trajectory_tool_args_match", threshold: 100,
    params: { tool: "lookup", expected: { '["scope","reference"]': { value: "north" }, '["flags",1]': { value: null } } } };
  const dataset = {
    dataset: { kind: "golden" }, version: { id: datasetVersionId },
    rows: expected.outputs.map(({ rowId: id }) => ({
      id, input: null, metadata: {}, reviewStatus: "golden",
      ...Object.fromEntries(["expectedOutput", "context", "history", "traceFixture"].map(key => [key, { present: false, value: null }])),
    })),
  };
  const matrix = buildWorkspaceEnginePlan(draft, dataset, {
    draft: { setId, versionId, name: "projected-tools", threshold: 100, evaluators: [evaluator] },
    implementations: [{ name: "expected-args", metric_id: evaluator.metric_id, implementation_id: "core:trajectory_tool_args_match", version: 1 }],
  });
  await writeFile(portable.file("matrix.json"), JSON.stringify(matrix), { mode: 0o600 });
  const env = { OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_TEST_PYTHON ?? "python3.12" };
  const run = await portable.invoke(["engine", "run", portable.file("matrix.json")], env);
  assert.equal(run.code, 0, run.stderr);
  const record = JSON.parse(run.stdout);
  assert.deepEqual(record.trace_spans.map(row => row.tool_event_ids), [["tool:lookup", "tool:review"], ["tool:lookup", "tool:review"]]);
  assert.deepEqual(record.results.map(result => result.value), [100, 100]);
  await writeFile(portable.file("matrix-record.json"), run.stdout, { mode: 0o600 });
  const verification = await portable.invoke(["engine", "verify", portable.file("matrix-record.json")], env);
  assert.equal(verification.code, 0, verification.stderr);
  assert.deepEqual(JSON.parse(verification.stdout), { verified: true, decision: "pass", fingerprint: record.fingerprint });
  t.diagnostic(`Trace projection ${expected.fingerprint}; replayed matrix ${record.fingerprint}`);
});
