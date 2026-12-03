import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createContext, runInContext, SourceTextModule, SyntheticModule } from "node:vm";
import { buildWorkspaceEnginePlan, prepareWorkspaceEngineDraft } from "../../packages/core/src/workspace-engine-run.ts";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../..", import.meta.url));
const python = process.env.OPEN_EVALS_PYTHON ?? "python3.12";
const pythonPath = `${root}/python/open_evals_engine/src:${root}/python/open_evals_engine/tests`;
const portableCli = process.env.OPEN_EVALS_TEST_REFERENCE_CLI;
const cli = portableCli ?? process.execPath;
const prefix = portableCli ? [] : [`${root}/apps/cli/bin/open-evals.mjs`];
const workspaceId = "reference-workspace";
const base = "/api/v1/custom-datasets";

async function loadCore() {
  const context = createContext({ TextEncoder });
  const crypto = new SyntheticModule(["createHash"], function () {
    this.setExport("createHash", createHash);
  }, { context });
  const modules = new Map();
  for (const name of ["hash", "custom-evals", "eval-engine", "provided-output-runs", "custom-datasets"]) {
    const path = `packages/core/src/${name}.ts`;
    const absolute = join(root, path);
    const source = existsSync(absolute) ? readFileSync(absolute, "utf8") : execFileSync(
      "git", ["show", ":" + path], { cwd: root, encoding: "utf8" },
    );
    modules.set("./" + name, new SourceTextModule(stripTypeScriptTypes(source), { context, identifier: path }));
  }
  const module = modules.get("./custom-datasets");
  await module.link(specifier => {
    if (specifier === "node:crypto") return crypto;
    assert.ok(modules.has(specifier), specifier);
    return modules.get(specifier);
  });
  await module.evaluate();
  const parse = runInContext("JSON.parse", context);
  return { core: module.namespace, realm: value => parse(JSON.stringify(value)) };
}

function fixture() {
  const script = `
from test_production_snapshot import (
    candidate_source, encode_artifact, prepare_production_reference, reference_request,
    reviewed_reference_row, select_production_review_candidates,
)
report = select_production_review_candidates({
    "snapshots": [candidate_source("workspace-day", ["pass", "fail"])],
    "evaluator": "reference-match", "top_percent": 1, "bottom_percent": 1,
})
rows = [reviewed_reference_row(report, "highest"), reviewed_reference_row(report, "lowest")]
for row in rows:
    row["trace"] = [{"name": "lookup_status", "arguments": {"request": "reference-only"}}]
request = reference_request(report, rows)
record = prepare_production_reference(request)
print(encode_artifact({
    "verification": {"request": request, "record": record, "expected_fingerprint": record["fingerprint"]},
    "destination": {
        "workspaceId": "reference-workspace",
        "datasetId": "11111111-1111-4111-8111-111111111111",
        "versionId": "22222222-2222-4222-8222-222222222222",
        "version": 1,
        "expectedVersionId": None,
        "name": "Reviewed reference fixture",
    },
}).decode("utf-8"))
`;
  return JSON.parse(execFileSync(python, ["-P", "-B", "-c", script], {
    cwd: root, encoding: "utf8", env: { ...process.env, PYTHONPATH: pythonPath },
  }));
}

test("approved dataset CLI verifies the source, binds the workspace and reads back an exact retry", async t => {
  const { core, realm } = await loadCore();
  const request = fixture();
  const directory = await mkdtemp(join(tmpdir(), "open-evals-reference-import-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const destination = join(directory, "destination.json");
  const intentPath = join(directory, "intent.json");
  const receiptPath = join(directory, "receipt.json");
  const inputsPath = join(directory, "inputs.json");
  const session = join(directory, "session");
  const otherSession = join(directory, "other-session");
  await writeFile(session, "fixture_session=owner", { mode: 0o600 });
  await writeFile(otherSession, "fixture_session=other", { mode: 0o600 });
  await writeFile(destination, JSON.stringify(request), { mode: 0o600 });

  let saved, savedRequest, failReadback = false;
  let calls = 0, posts = 0;
  const server = createServer(async (incoming, outgoing) => {
    calls++;
    const reply = (status, payload) => {
      outgoing.writeHead(status, { "content-type": "application/json" });
      outgoing.end(JSON.stringify(payload));
    };
    const cookie = incoming.headers.cookie;
    if (!["fixture_session=owner", "fixture_session=other"].includes(cookie)) return reply(401, {});
    const currentWorkspace = cookie === "fixture_session=owner" ? workspaceId : "other-workspace";
    try {
      if (incoming.method === "GET" && incoming.url === "/api/v1/auth/session") {
        return reply(200, { authenticated: true, workspaceId: currentWorkspace });
      }
      if (incoming.method === "GET") {
        assert.equal(incoming.url, `${base}/${request.destination.datasetId}/versions/${request.destination.versionId}`);
        if (failReadback) return reply(503, {});
        if (currentWorkspace !== workspaceId || !saved) return reply(404, {});
        return reply(200, { record: core.parseCustomDatasetVersionRecord(saved) });
      }
      posts++;
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString("utf8");
      const value = JSON.parse(body);
      if (incoming.url === base + "/preview") {
        return reply(200, { preview: core.resolveCustomDatasetPreview(realm({
          workspaceId: currentWorkspace, draft: value, head: null,
        })) });
      }
      assert.equal(incoming.url, base);
      if (saved && currentWorkspace === workspaceId && savedRequest === body) {
        return reply(200, { record: saved, replayed: true });
      }
      const record = core.prepareCustomDatasetVersionRecord(realm({
        workspaceId: currentWorkspace, request: value, head: null, createdAt: "2026-11-25T00:00:00.000Z",
      }));
      assert.equal(currentWorkspace, workspaceId);
      saved = record;
      savedRequest = body;
      return reply(201, { record, replayed: false });
    } catch (error) {
      return reply(error.status ?? 500, { error: error.message });
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const cliEnv = { ...process.env, OPEN_EVALS_PYTHON: python, PYTHONPATH: pythonPath };
  if (portableCli) delete cliEnv.PYTHONPATH;
  const run = (command, path, out, { sessionFile = session, url = endpoint, pin } = {}) => exec(cli, [
    ...prefix, "dataset", command, "--file", path, "--out", out, "--session-file", sessionFile, "--endpoint", url,
    ...(pin ? ["--artifact-fingerprint", pin] : []), "--json",
  ], { env: cliEnv, timeout: 30_000 });
  const rejects = (promise, error, status) => assert.rejects(promise, failed => {
    const body = JSON.parse(failed.stderr);
    return body.error === error && body.status === status;
  });

  const changed = structuredClone(request);
  changed.verification.record.revision.rows_jsonl += "\n";
  const tampered = join(directory, "tampered.json");
  await writeFile(tampered, JSON.stringify(changed));
  await rejects(run("reference-preview", tampered, intentPath), "dataset_reference_verification_failed");
  assert.equal(calls, 0);
  await rejects(run("reference-preview", destination, intentPath, { sessionFile: otherSession }), "dataset_reference_workspace_mismatch");
  assert.equal(posts, 0);
  assert.equal(saved, undefined);

  const preview = JSON.parse((await run("reference-preview", destination, intentPath)).stdout);
  assert.equal(preview.workspaceId, workspaceId);
  assert.equal(preview.referenceFingerprint, request.verification.expected_fingerprint);
  assert.equal((await stat(intentPath)).mode & 0o777, 0o600);
  const pin = preview.fingerprint;
  const before = calls;
  await rejects(run("reference-save", intentPath, receiptPath, { pin: "a".repeat(64) }), "dataset_reference_intent_mismatch");
  await rejects(run("reference-save", intentPath, receiptPath, { pin, url: endpoint + "/other" }), "dataset_reference_intent_mismatch");
  assert.equal(calls, before);
  await rejects(run("reference-save", intentPath, receiptPath, { pin, sessionFile: otherSession }), "dataset_reference_workspace_mismatch");
  assert.equal(posts, 1);
  assert.equal(saved, undefined);

  failReadback = true;
  await rejects(run("reference-save", intentPath, receiptPath, { pin }), "http_request_failed", 503);
  assert.ok(saved);
  assert.equal(existsSync(receiptPath), false);
  failReadback = false;
  const recovered = JSON.parse((await run("reference-save", intentPath, receiptPath, { pin })).stdout);
  assert.equal(recovered.replayed, true);
  assert.equal(recovered.receiptWrite, "created");
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.equal((await stat(receiptPath)).mode & 0o777, 0o600);
  assert.equal(receipt.datasetVersionId, saved.content.version.id);
  assert.equal(receipt.recordFingerprint, saved.fingerprint);
  assert.equal(receipt.intentFingerprint, pin);
  assert.equal(receipt.referenceFingerprint, request.verification.expected_fingerprint);
  for (const row of saved.content.rows) {
    assert.equal(row.expectedOutput.value, "Independently reviewed answer");
    assert.equal(row.reviewStatus, "golden");
    assert.equal(row.history.value[0].content, "Earlier reviewed request");
    assert.equal(row.metadata.production_candidate.reference_fingerprint, receipt.referenceFingerprint);
  }
  const retry = JSON.parse((await run("reference-save", intentPath, receiptPath, { pin })).stdout);
  assert.equal(retry.receiptWrite, "unchanged");

  const beforeExport = calls;
  await rejects(run("reference-inputs", receiptPath, inputsPath, { pin: "a".repeat(64) }), "dataset_reference_receipt_mismatch");
  assert.equal(calls, beforeExport);
  await rejects(run("reference-inputs", receiptPath, inputsPath, {
    pin: receipt.recordFingerprint, sessionFile: otherSession,
  }), "dataset_reference_workspace_mismatch");
  assert.equal(calls, beforeExport + 1);

  const exported = JSON.parse((await run("reference-inputs", receiptPath, inputsPath, { pin: receipt.recordFingerprint })).stdout);
  assert.equal(exported.datasetVersionId, receipt.datasetVersionId);
  assert.equal(exported.recordFingerprint, receipt.recordFingerprint);
  assert.equal(exported.rowCount, 2);
  const rawInputs = await readFile(inputsPath, "utf8");
  const { rows: targetInputs } = JSON.parse(rawInputs);
  assert.deepEqual(targetInputs, Array.from(saved.content.rows, row => ({ rowId: row.id, input: "Reviewed request" })));
  assert.ok(!rawInputs.includes("reference-only"));
  assert.ok(!rawInputs.includes("Earlier reviewed request"));
  assert.ok(!rawInputs.includes("Independently reviewed answer"));

  const snapshot = core.parseCustomDatasetVersionRecord(saved).snapshot;
  const results = targetInputs.map(row => ({ rowId: row.rowId, output: "Independently reviewed answer" }));
  const evaluation = {
    schemaVersion: "workspace-engine-run-request-v1",
    datasetVersionId: receipt.datasetVersionId,
    runId: "33333333-3333-4333-8333-333333333333",
    evalSet: "reference-confirmation",
    threshold: 90,
    evaluators: [
      { name: "answer", metric_id: "rouge_l", threshold: 100 },
      { name: "lookup", metric_id: "trajectory_tool_used", threshold: 100, critical: true,
        params: { tool: "lookup_status", trace: "$trace" } },
    ],
    outputs: results,
  };
  const planWith = outputs => buildWorkspaceEnginePlan(prepareWorkspaceEngineDraft({ ...evaluation, outputs }), snapshot);
  assert.throws(() => planWith(results), { message: "engine_observed_trace_required" });
  const capturedEmpty = planWith(results.map(row => ({ ...row, trace: [] })));
  const observed = [{ name: "lookup_status", arguments: { request: "fresh-output" } }];
  const captured = planWith(results.map(row => ({ ...row, trace: observed })));
  for (const row of captured.rows) {
    assert.deepEqual(row.trace, observed);
    assert.equal(row.metadata.production_candidate.reference_fingerprint, receipt.referenceFingerprint);
  }
  assert.ok(!JSON.stringify(captured).includes("reference-only"));

  const engine = (operation, input) => spawnSync(cli, [...prefix, "engine", operation, "-"], {
    input: JSON.stringify(input), encoding: "utf8", env: cliEnv, timeout: 30_000,
  });
  const failed = engine("run", capturedEmpty);
  assert.equal(failed.status, 3, failed.stderr);
  const failedRecord = JSON.parse(failed.stdout);
  const lookupResults = failedRecord.results.filter(item => item.evaluator_name === "lookup");
  assert.deepEqual(lookupResults.map(item => item.passed), [false, false]);
  const passing = engine("run", captured);
  assert.equal(passing.status, 0, passing.stderr);
  const passed = JSON.parse(passing.stdout);
  const verified = engine("verify", passed);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).fingerprint, passed.fingerprint);
  t.diagnostic(`Reference ${receipt.referenceFingerprint}, passed run ${passed.fingerprint}, empty trace ${failedRecord.fingerprint}`);
});

for (const kind of ["fixture", "revision"]) test(`${kind} import saves a pinned workspace version and feeds its exact evaluation rows`, {
  skip: kind === "fixture" && spawnSync(python, ["-B", "-c", "import yaml"]).status !== 0 && "YAML decoder is optional",
}, async t => {
  const { core, realm } = await loadCore();
  const results = `${root}/docs/results/2026/11-25`;
  const readJson = async path => JSON.parse(await readFile(join(results, path), "utf8"));
  let verification;
  if (kind === "revision") {
    verification = {
      request: {
        ...await readJson("reviewed-promptfoo-dataset/review-selection.json"),
        candidate_request: await readJson("promptfoo-dataset-candidates/golden-request.json"),
      },
      record: await readJson("reviewed-promptfoo-dataset/revision.json"),
      expected_fingerprint: "a68671b49075675a99a3ce3b833f4152e05d2f281a2963dabd9495b8e48159a7",
    };
  } else {
    verification = await readJson("yaml-dataset-preparation/verification-request.json");
  }
  const destination = kind === "revision" ? await readJson("workspace-reviewed-revisions/destination.json")
    : { workspaceId, datasetId: "11111111-1111-4111-8111-111111111111",
    versionId: "22222222-2222-4222-8222-222222222222", version: 1, expectedVersionId: null,
    name: "Prepared YAML fixtures" };
  const directory = await mkdtemp(join(tmpdir(), `open-evals-${kind}-import-`));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = name => join(directory, name);
  const input = file("fixture.json");
  const edited = file("edited.json");
  const intent = file("intent.json");
  const receipt = file("receipt.json");
  const exported = file("inputs.json");
  const session = file("session");
  const draft = { verification, destination };
  await writeFile(input, JSON.stringify(draft));
  const tampered = structuredClone(draft);
  if (kind === "revision") tampered.verification.record.rows_jsonl += "\n";
  else tampered.verification.request.source.text += "\n";
  await writeFile(edited, JSON.stringify(tampered));
  await writeFile(session, "fixture_session=owner", { mode: 0o600 });

  let saved, saveRequest, calls = 0, writes = 0;
  const server = createServer(async (incoming, outgoing) => {
    calls++;
    const reply = (status, value) => {
      outgoing.writeHead(status, { "content-type": "application/json" });
      outgoing.end(JSON.stringify(value));
    };
    if (incoming.headers.cookie !== "fixture_session=owner") return reply(401, {});
    try {
      if (incoming.url === "/api/v1/auth/session") return reply(200, { authenticated: true, workspaceId });
      if (incoming.method === "GET") {
        assert.equal(incoming.url, `${base}/${destination.datasetId}/versions/${destination.versionId}`);
        return saved ? reply(200, { record: core.parseCustomDatasetVersionRecord(saved) }) : reply(404, {});
      }
      const buffers = [];
      for await (const chunk of incoming) buffers.push(chunk);
      const raw = Buffer.concat(buffers).toString("utf8");
      const value = JSON.parse(raw);
      if (incoming.url === base + "/preview") {
        return reply(200, { preview: core.resolveCustomDatasetPreview(realm({ workspaceId, draft: value, head: null })) });
      }
      assert.equal(incoming.url, base);
      if (saved) return raw === saveRequest ? reply(200, { record: saved, replayed: true }) : reply(409, {});
      saved = core.prepareCustomDatasetVersionRecord(realm({
        workspaceId, request: value, head: null, createdAt: "2026-11-25T00:00:00.000Z",
      }));
      writes++;
      saveRequest = raw;
      return reply(201, { record: saved, replayed: false });
    } catch (error) {
      return reply(error.status ?? 500, { error: error.message });
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, OPEN_EVALS_PYTHON: python, PYTHONPATH: pythonPath };
  if (portableCli) delete env.PYTHONPATH;
  async function run(command, path, out, pin) {
    const response = await exec(cli, [...prefix, "dataset", `${kind}-${command}`, "--file", path, "--out", out,
      "--session-file", session, "--endpoint", endpoint, ...(pin ? ["--artifact-fingerprint", pin] : []), "--json"],
    { env, timeout: 30_000 });
    return JSON.parse(response.stdout);
  }

  await assert.rejects(run("preview", edited, intent), error => JSON.parse(error.stderr).error === `dataset_${kind}_verification_failed`);
  assert.equal(calls, 0);
  const preview = await run("preview", input, intent);
  const sourcePin = kind === "revision" ? "revisionFingerprint" : "preparationFingerprint";
  assert.equal(preview[sourcePin], verification.expected_fingerprint);
  assert.equal(writes, 0);
  const count = calls;
  await assert.rejects(run("save", intent, receipt, "a".repeat(64)),
    error => JSON.parse(error.stderr).error === `dataset_${kind}_intent_mismatch`);
  assert.equal(calls, count);
  const publication = await run("save", intent, receipt, preview.fingerprint);
  assert.equal(publication[sourcePin], verification.expected_fingerprint);
  assert.equal(publication.recordFingerprint, saved.fingerprint);
  assert.equal((await run("save", intent, receipt, preview.fingerprint)).receiptWrite, "unchanged");
  assert.equal(writes, 1);
  assert.equal((await stat(receipt)).mode & 0o777, 0o600);
  if (kind === "revision") {
    assert.deepEqual(Array.from(saved.content.rows, row => row.expectedOutput.value),
      ["Reviewed fixture answer", "reviewed answer"]);
    for (const row of saved.content.rows) {
      assert.equal(row.reviewStatus, "golden");
      assert.equal(row.metadata.reviewed_revision.revision_fingerprint, preview.revisionFingerprint);
      assert.equal(row.metadata.reviewed_revision.rows_checksum, verification.record.plan.rows_checksum);
      assert.equal(row.metadata.candidate_source.draft_fingerprint, verification.request.expected_candidate_fingerprint);
    }
  } else {
    const [approved, withheld] = saved.content.rows;
    assert.equal(approved.rowKey, "001");
    assert.equal(approved.expectedOutput.value, "false");
    assert.equal(approved.reviewStatus, "synthetic");
    assert.equal(withheld.rowKey, "002");
    assert.equal(withheld.expectedOutput.present, false);
    assert.equal(withheld.reviewStatus, "synthetic");
    assert.equal(approved.traceFixture.present, false);
    for (const row of saved.content.rows) {
      assert.equal(row.metadata.fixture_preparation.source_sha256, verification.request.source.sha256);
      assert.equal(row.metadata.fixture_preparation.preparation_fingerprint, preview.preparationFingerprint);
    }
  }
  await run("inputs", receipt, exported, publication.recordFingerprint);
  const projected = JSON.parse(await readFile(exported, "utf8"));
  assert.deepEqual(projected.rows.map(row => Object.keys(row).sort()), [["input", "rowId", "rowKey"], ["input", "rowId", "rowKey"]]);
  assert.deepEqual(projected.rows.map(row => row.rowKey), kind === "revision" ? ["fail", "labeled"] : ["001", "002"]);
  assert.ok(!JSON.stringify(projected).includes("Reviewed fixture answer"));
  const snapshot = core.parseCustomDatasetVersionRecord(saved).snapshot;
  const plan = buildWorkspaceEnginePlan(prepareWorkspaceEngineDraft({
    schemaVersion: "workspace-engine-run-request-v1", datasetVersionId: projected.datasetVersionId,
    runId: "33333333-3333-4333-8333-333333333333", threshold: 100,
    evalSet: kind === "revision" ? "revision-evaluation" : "fixture-format",
    evaluators: kind === "revision" ? [{ name: "answer", metric_id: "rouge_l", threshold: 100 }]
      : [{ name: "valid-json", metric_id: "json_valid", threshold: 100 }],
    outputs: projected.rows.map((row, index) => ({
      rowId: row.rowId,
      output: kind === "revision" ? ["Reviewed fixture answer", "reviewed answer"][index] : '{"status":"complete"}',
    })),
  }), snapshot);
  const measured = spawnSync(cli, [...prefix, "engine", "run", "-"], {
    input: JSON.stringify(plan), encoding: "utf8", env, timeout: 30_000,
  });
  assert.equal(measured.status, 0, measured.stderr);
  const result = JSON.parse(measured.stdout);
  assert.equal(result.decision, "pass");
  assert.equal(result.results.length, 2);
  if (kind === "revision") {
    const verify = spawnSync(cli, [...prefix, "engine", "verify", "-"], {
      input: measured.stdout, encoding: "utf8", env, timeout: 30_000,
    });
    assert.equal(verify.status, 0, verify.stderr);
    assert.equal(JSON.parse(verify.stdout).fingerprint, result.fingerprint);
  }
  t.diagnostic(`${kind} ${preview[sourcePin]}, saved ${publication.recordFingerprint}, evaluation ${result.fingerprint}`);
});
