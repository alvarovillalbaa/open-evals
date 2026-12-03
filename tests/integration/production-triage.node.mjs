import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, stat, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { stableHash } from "../../packages/core/src/hash.ts";
import { extractPortableCli } from "./portable-workspace-cli.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const python = process.env.OPEN_EVALS_TEST_PYTHON ?? "python3.12";
const token = "local-triage-test-only-not-a-credential";
const driver = `
export async function runSystemNode({ node, evidence }) {
  const { messages, userTurnCount } = evidence.input;
  if (Object.keys(evidence.input).length !== 2 ||
      messages[0].role !== "user" || messages[1].role !== "assistant" ||
      messages[0].content !== "What about my initial request?" ||
      messages[1].content !== "I can check that.") throw Error("unscoped input");
  if (userTurnCount === 1 ? messages.length !== 2 :
      userTurnCount !== 2 || messages.length !== 4 || messages[2].role !== "user" ||
      messages[3].role !== "assistant" || messages[2].content !== "Private fixture input") {
    throw Error("unscoped input");
  }
  const eligible = messages.at(-1).content === "Exact match";
  return { adapter: node.adapter, provider: node.provider, model: node.model, requestId: crypto.randomUUID(),
    output: eligible ? { decision: "include", reason: "representative" } : { decision: "exclude", reason: "incomplete" } };
}
`;
const plan = {
  schema: "open-evals-system-plan-v1", id: "production-triage", concurrency: 1, outputs: ["classify"],
  nodes: [{ id: "classify", kind: "llm", adapter: "fixture", provider: "fixture", model: "local-label-fixture",
    instructions: "Recommend a structured disposition using the reviewed exchange.",
    dependsOn: [], reads: [], receiveInput: true, output: { type: "object", required: { decision: "string", reason: "string" } } }],
};

function selection(binding) {
  const script = `
import json
import sys
from test_production_snapshot import candidate_source, select_production_review_candidates
history = [
    {"role": "developer", "content": "hidden fixture instructions"},
    {"role": "user", "content": [
        {"type": "input_text", "text": "What about my initial request?"},
        {"type": "input_image", "image_url": "hidden image"},
    ]},
    {"role": "assistant", "content": [
        {"type": "reasoning", "text": "hidden reasoning"},
        {"type": "output_text", "text": "I can check that."},
    ]},
    {"role": "tool", "content": "hidden tool body"},
]
snapshot = candidate_source("triage-conversations", ["pass", "fail", "pass"],
                            histories=[history, history, []],
                            exchanges=[
                                ("Private fixture input", [{"type": "output_text", "text": "Exact match"}]),
                                ("Private fixture input", "Different answer"),
                                ({"attachment": "hidden single turn"}, "Exact match"),
                            ])
report = select_production_review_candidates({
    "snapshots": [snapshot], "evaluator": "reference-match",
    "top_percent": 50, "bottom_percent": 40,
})
print(json.dumps({"candidate_report": report, "expected_candidate_fingerprint": report["fingerprint"],
                  "snapshot": snapshot, "binding": json.loads(sys.argv[1]), "scope": "multi_turn"}))
`;
  return execFileSync(python, ["-P", "-B", "-c", script, JSON.stringify(binding)], {
    cwd: root, encoding: "utf8", env: {
      ...process.env, PYTHONPATH: `${root}python/open_evals_engine/src:${root}python/open_evals_engine/tests`,
    },
  });
}

test("replayed production candidates reach a scoped LLM registry and return verifiable recommendations", async t => {
  const frozenArchive = process.env.OPEN_EVALS_TEST_PORTABLE_ARCHIVE;
  const engineWheel = process.env.OPEN_EVALS_TEST_ENGINE_WHEEL;
  const { file, invoke, archive } = await extractPortableCli(t, { frozenArchive, engineWheel });
  const env = { OPEN_EVALS_PYTHON: python };
  const write = (name, value) => writeFile(file(name), JSON.stringify(value), { mode: 0o600 });
  const read = async name => JSON.parse(await readFile(file(name), "utf8"));
  await writeFile(file("driver.mjs"), driver, { mode: 0o600 });
  await write("registry.json", { schema: "open-evals-system-registry-v1", systems: [
    { plan, driver: { module: "driver.mjs", sha256: createHash("sha256").update(driver).digest("hex") } },
  ] });
  const listed = await invoke(["system", "list", "--registry", file("registry.json")]);
  assert.equal(listed.code, 0, listed.stderr);
  const [{ systemId, bindingFingerprint }] = JSON.parse(listed.stdout).systems;
  const input = selection({ systemId, bindingFingerprint });
  await writeFile(file("selection.json"), input, { mode: 0o600 });
  const staged = await invoke(["engine", "snapshot-triage-plan", file("selection.json"), "--out", file("plan.json")], env);
  assert.equal(staged.code, 0, staged.stderr);
  const reviewed = await read("plan.json");
  assert.deepEqual(reviewed.cases.map(row => row.case_id), ["case-000", "case-001"]);
  assert.doesNotMatch(JSON.stringify(reviewed), /hidden|source_invocation|expected|score/);
  const approval = { plan: reviewed, expectedPlanFingerprint: reviewed.fingerprint };
  await write("approved.json", approval);

  const run = await invoke(["system", "snapshot-triage-run", file("approved.json"), "--registry", file("registry.json"),
    "--out", file("recommendations.json")]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal((await stat(file("recommendations.json"))).mode & 0o777, 0o600);
  const record = await read("recommendations.json");
  const recommendations = record.recommendations.map(({ artifact_fingerprint, ...entry }) => entry);
  assert.deepEqual(recommendations, [
    { case_id: "case-000", decision: "include", reason: "representative" },
    { case_id: "case-001", decision: "exclude", reason: "incomplete" },
  ]);
  assert.equal(record.plan.candidate_report_fingerprint, JSON.parse(input).candidate_report.fingerprint);
  const verification = { record, expectedPlanFingerprint: reviewed.fingerprint, expectedRecordFingerprint: record.fingerprint };
  await write("verification.json", verification);
  const verified = await invoke(["system", "snapshot-triage-verify", file("verification.json")]);
  assert.equal(verified.code, 0, verified.stderr);
  const receipt = { verified: true, planFingerprint: reviewed.fingerprint, fingerprint: record.fingerprint, reviewedCases: 2 };
  assert.deepEqual(JSON.parse(verified.stdout), receipt);

  const { loadSystemRegistry } = await import(pathToFileURL(file("open-evals-workers/apps/cli/src/system/registry.mjs")));
  const { createSystemWorker } = await import(pathToFileURL(file("open-evals-workers/apps/cli/src/system/server.mjs")));
  const registry = await loadSystemRegistry(file("registry.json"));
  let invocations = 0;
  let reuseReceipt = false;
  const observedRegistry = {
    ...registry,
    get(...args) {
      const selected = registry.get(...args);
      return { ...selected, driver: async input => {
        invocations++;
        const result = await selected.driver(input);
        return reuseReceipt ? { ...result, requestId: "reused-review-receipt" } : result;
      } };
    },
  };
  const worker = createSystemWorker({ token, registry: observedRegistry });
  worker.listen(0, "127.0.0.1");
  await once(worker, "listening");
  t.after(() => new Promise(resolve => { worker.closeAllConnections(); worker.close(resolve); }));
  const post = (operation, body, authenticated = true) => fetch(
    `http://127.0.0.1:${worker.address().port}/v1/snapshots/triage/${operation}`, {
      method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...(authenticated ? { authorization: "Bearer " + token } : {}) },
    },
  );
  assert.equal((await post("run", approval, false)).status, 401);
  const stale = await post("run", { ...approval, expectedPlanFingerprint: "0".repeat(64) });
  assert.equal(stale.status, 422);
  assert.deepEqual(await stale.json(), { error: "snapshot_triage_plan_pin_mismatch" });
  assert.equal(invocations, 0);
  const remote = await post("run", approval);
  assert.equal(remote.status, 200);
  const remoteRecord = await remote.json();
  assert.deepEqual(remoteRecord.recommendations.map(({ artifact_fingerprint, ...entry }) => entry), recommendations);
  const replayed = await post("verify", { ...verification, record: remoteRecord, expectedRecordFingerprint: remoteRecord.fingerprint });
  assert.deepEqual(await replayed.json(), { ...receipt, fingerprint: remoteRecord.fingerprint });
  assert.equal(invocations, 2);

  const { fingerprint, ...changed } = structuredClone(record);
  changed.recommendations[0].decision = "exclude";
  const forged = { ...changed, fingerprint: stableHash(changed, 64) };
  const rejected = await post("verify", { ...verification, record: forged, expectedRecordFingerprint: forged.fingerprint });
  assert.equal(rejected.status, 422);
  assert.deepEqual(await rejected.json(), { error: "snapshot_triage_replay_mismatch" });
  assert.equal(invocations, 2);

  await write("window-selection.json", {
    ...JSON.parse(input), scope: "any", case_ids: ["case-000"],
    message_windows: { "case-000": { start: 0, end: 2 } },
  });
  const scoped = await invoke(["engine", "snapshot-triage-plan", file("window-selection.json"),
    "--out", file("window-plan.json")], env);
  assert.equal(scoped.code, 0, scoped.stderr);
  const windowPlan = await read("window-plan.json");
  assert.equal(windowPlan.schema, "open-evals-snapshot-triage-plan-v2");
  assert.deepEqual(windowPlan.cases[0], {
    ...reviewed.cases[0], messages: reviewed.cases[0].messages.slice(0, 2), user_turn_count: 1,
    message_window: { start: 0, end: 2, source_message_count: 4 },
  });
  const windowApproval = { plan: windowPlan, expectedPlanFingerprint: windowPlan.fingerprint };
  await write("window-approved.json", windowApproval);
  const cliWindowRun = await invoke(["system", "snapshot-triage-run", file("window-approved.json"),
    "--registry", file("registry.json"), "--out", file("window-recommendations.json")]);
  assert.equal(cliWindowRun.code, 0, cliWindowRun.stderr);
  const cliWindowRecord = await read("window-recommendations.json");
  assert.doesNotMatch(JSON.stringify(cliWindowRecord), /Private fixture input|Exact match|hidden/);
  const { fingerprint: approvedFingerprint, ...incorrectWindow } = structuredClone(windowPlan);
  incorrectWindow.cases[0].message_window.end = 3;
  const repinned = stableHash(incorrectWindow, 64);
  for (const [planPin, error] of [[approvedFingerprint, "plan_pin_mismatch"], [repinned, "case_invalid"]]) {
    const invalid = await post("run", {
      plan: { ...incorrectWindow, fingerprint: planPin }, expectedPlanFingerprint: planPin,
    });
    assert.equal(invalid.status, 422);
    assert.deepEqual(await invalid.json(), { error: "snapshot_triage_" + error });
  }
  assert.equal(invocations, 2);
  const windowRun = await post("run", windowApproval);
  assert.equal(windowRun.status, 200);
  const windowRecord = await windowRun.json();
  assert.doesNotMatch(JSON.stringify(windowRecord), /Private fixture input|Exact match|hidden/);
  assert.equal(cliWindowRecord.recommendations[0].decision, windowRecord.recommendations[0].decision);
  assert.equal(windowRecord.recommendations[0].decision, "exclude");
  await write("window-verification.json", {
    record: windowRecord, expectedPlanFingerprint: windowPlan.fingerprint, expectedRecordFingerprint: windowRecord.fingerprint,
  });
  const windowReplay = await invoke(["system", "snapshot-triage-verify", file("window-verification.json")]);
  assert.equal(windowReplay.code, 0, windowReplay.stderr);
  assert.deepEqual(JSON.parse(windowReplay.stdout), {
    verified: true, planFingerprint: windowPlan.fingerprint, fingerprint: windowRecord.fingerprint, reviewedCases: 1,
  });
  assert.equal(invocations, 3);

  reuseReceipt = true;
  const duplicate = await post("run", approval);
  assert.equal(duplicate.status, 422);
  assert.deepEqual(await duplicate.json(), { error: "snapshot_triage_receipt_reused" });
  t.diagnostic(`Window plan ${windowPlan.fingerprint}, window receipt ${windowRecord.fingerprint}`);
  t.diagnostic(`Scoped plan ${reviewed.fingerprint}, receipt ${record.fingerprint}, portable archive ${createHash("sha256").update(await readFile(archive)).digest("hex")}`);
});
