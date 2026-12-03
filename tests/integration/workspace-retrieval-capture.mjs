import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function verifyWorkspaceRetrievalCapture(context) {
  const { endpoint, scratch, worker, startWorker, port, startWeb, stopWeb,
    editor, viewer, foreign, session, editorFile, viewerFile, foreignFile, jsonFile, privateFile, workspaceCli } = context;
  const enginePort = await port();
  const origin = `http://127.0.0.1:${enginePort}`;
  const token = randomBytes(32).toString("hex");
  const pinFile = join(worker, "engine-release/wheel-pin.json");
  const { wheel_sha256: wheelSha256 } = JSON.parse(await readFile(pinFile, "utf8"));
  const engine = startWorker(["engine", "serve", "--distribution-pin", pinFile, "--port", String(enginePort)],
    { OPEN_EVALS_ENGINE_TOKEN: token });
  engine.stdout.resume();

  async function web(path, actor, body, expected = body === undefined ? 200 : 201) {
    const result = await fetch(endpoint + `/api/v1/${path}`, {
      headers: { cookie: session(actor), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const raw = await result.text();
    assert.equal(result.status, expected, `${path}: ${raw.slice(0, 1000)}`);
    return { raw, body: JSON.parse(raw) };
  }

  try {
    let capabilities;
    for (let attempt = 0; attempt < 60 && !capabilities; attempt++) {
      assert.equal(engine.exitCode, null, "Packaged Engine stopped during startup");
      const response = await fetch(origin + "/v1/capabilities", {
        headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1000),
      }).catch(() => undefined);
      if (response?.ok) capabilities = await response.json();
      else await delay(150);
    }
    assert.equal(capabilities?.distribution.wheelSha256, wheelSha256);
    await stopWeb();
    await startWeb({ OPEN_EVALS_ENGINE_ORIGIN: origin, OPEN_EVALS_ENGINE_TOKEN: token });

    const golden = { schemaVersion: "custom-dataset-draft-v1", datasetId: randomUUID(), versionId: randomUUID(),
      version: 1, expectedVersionId: null, name: "Retrieval control", format: "json", defaultReviewStatus: "golden",
      sourceText: JSON.stringify([{ rowKey: "one", input: "Find the approved policy", metadata: {
        authorized_documents: ["approved"], retrieved_documents: ["approved"], cited_documents: ["approved"],
      } }]) };
    const { body: { preview } } = await web("custom-datasets/preview", editor, golden, 200);
    const { body: { record } } = await web("custom-datasets", editor, {
      schemaVersion: "custom-dataset-save-v1", draft: golden, expectedPreviewFingerprint: preview.fingerprint,
    });
    const { content: dataset } = record;
    const datasetVersionId = dataset.version.id;
    const rowId = dataset.rows[0].id;
    const evaluators = [{ name: "authority", metric_id: "retrieval_unauthorized_rate", threshold: 40 },
      { name: "citations", metric_id: "retrieval_citation_coverage", threshold: 100 }];
    const { body: { version: instrument } } = await web("engine-eval-sets", editor, {
      schemaVersion: "workspace-engine-eval-set-draft-v1", setId: randomUUID(), versionId: randomUUID(),
      expectedVersionId: null, name: "retrieval", threshold: 40, evaluators,
    });
    const { setId, versionId, fingerprint } = instrument;
    const draft = { schemaVersion: "workspace-engine-run-request-v2", datasetVersionId,
      evalSetVersion: { setId, versionId, fingerprint } };
    const output = { rowId, output: "The policy covers this request." };
    const submit = (result, runId = randomUUID()) => ({ ...draft, runId, outputs: [{ ...output, ...result }] });
    const missing = await web("engine-runs", editor, submit({}));
    assert.equal(missing.body.decision, "hard_fail");
    assert.deepEqual(missing.body.results.map(result => result.value), [null, null]);
    assert.deepEqual(missing.body.plan.rows[0].metadata, { authorized_documents: ["approved"] });

    const run = submit({ retrieval: { retrievedDocuments: ["approved", "foreign"], citedDocuments: ["invented"] } });
    const saved = await web("engine-runs", editor, run);
    assert.equal(saved.body.decision, "hard_fail");
    assert.deepEqual(saved.body.results.map(result => result.value), [50, 0]);
    const captured = saved.body.plan.rows[0].metadata;
    assert.deepEqual(captured, { authorized_documents: ["approved"], workspace_retrieval_captured: true,
      retrieved_documents: ["approved", "foreign"], cited_documents: ["invented"] });
    const empty = await web("engine-runs", editor, submit({ retrieval: { retrievedDocuments: [], citedDocuments: [] } }));
    assert.deepEqual(empty.body.results.map(result => result.value), [100, 0]);
    const clean = submit({ retrieval: { retrievedDocuments: ["approved"], citedDocuments: ["approved"] } });
    assert.equal((await web("engine-runs", editor, clean)).body.decision, "pass");
    assert.equal((await web("engine-runs", editor, run, 200)).raw, saved.raw);
    assert.equal((await web("engine-runs", editor, { ...clean, runId: run.runId }, 409)).body.error, "engine_run_request_conflict");
    const spoof = { schemaVersion: "workspace-engine-run-request-v1", runId: randomUUID(), datasetVersionId,
      evalSet: "spoof", threshold: 100, evaluators: [{ ...evaluators[0], params: { retrieved: ["approved"] } }],
      outputs: run.outputs };
    assert.equal((await web("engine-runs", editor, spoof, 422)).body.error, "engine_observed_retrieval_override_forbidden");

    const sourcePath = await privateFile("retrieval-source.json", saved.raw);
    const transfer = await jsonFile("retrieval-dataset-transfer", { schemaVersion: "custom-dataset-transfer-v1",
      source: dataset, sourceFingerprint: dataset.fingerprint, destination: { workspaceId: foreign.workspaceId,
        datasetId: randomUUID(), versionId: randomUUID(), version: 1, expectedVersionId: null, name: "Imported retrieval" } });
    const intent = join(scratch, "retrieval-dataset.intent");
    const versionReceipt = join(scratch, "retrieval-dataset.receipt");
    const planned = workspaceCli(foreignFile, "dataset", "version-preview", "--file", transfer, "--out", intent);
    workspaceCli(foreignFile, "dataset", "version-save", "--file", intent, "--out", versionReceipt,
      "--artifact-fingerprint", planned.fingerprint);
    const evaluatorPackage = join(scratch, "retrieval-evaluator-package.json");
    const exported = workspaceCli(viewerFile, "eval", "set-export", "--set-id", setId, "--version-id", versionId,
      "--version-fingerprint", fingerprint, "--out", evaluatorPackage);
    const destination = await jsonFile("retrieval-evaluator-destination", { workspaceId: foreign.workspaceId,
      setId: randomUUID(), versionId: randomUUID(), expectedVersionId: null });
    const evaluatorReceipt = join(scratch, "retrieval-evaluator.receipt");
    workspaceCli(foreignFile, "eval", "set-import", "--file", evaluatorPackage, "--destination-file", destination,
      "--package-fingerprint", exported.packageFingerprint, "--out", evaluatorReceipt);
    const transferRun = await jsonFile("retrieval-run-transfer", { schemaVersion: "workspace-engine-run-transfer-v1",
      runId: randomUUID(), sourceDataset: dataset, datasetReceipt: JSON.parse(await readFile(versionReceipt, "utf8")),
      evaluatorReceipt: JSON.parse(await readFile(evaluatorReceipt, "utf8")) });
    const destinationRun = join(scratch, "retrieval-destination-run.json");
    workspaceCli(foreignFile, "eval", "transfer-plan", "--file", transferRun, "--source-file", sourcePath,
      "--artifact-fingerprint", saved.body.fingerprint, "--out", destinationRun);
    const mapped = JSON.parse(await readFile(destinationRun, "utf8"));
    assert.deepEqual(mapped.outputs[0].retrieval, run.outputs[0].retrieval);
    assert.notEqual(mapped.outputs[0].rowId, rowId);
    const imported = await web("engine-runs", foreign, mapped);
    assert.equal(imported.body.decision, "hard_fail");
    assert.deepEqual(imported.body.plan.rows[0].metadata, captured);

    await stopWeb();
    await startWeb();
    const path = `engine-runs/${run.runId}`;
    assert.equal((await web(path, viewer)).raw, saved.raw);
    await web(path, foreign, undefined, 404);
    const reopened = join(scratch, "retrieval-reopened.json");
    workspaceCli(viewerFile, "eval", "export", "--run-id", run.runId,
      "--artifact-fingerprint", saved.body.fingerprint, "--out", reopened);
    assert.deepEqual(await readFile(reopened), Buffer.from(saved.raw));
    return { wheelSha256, missingScores: [null, null], capturedScores: [50, 0], emptyScores: [100, 0],
      cleanDecision: "pass", changedCaptureRejected: true, referenceOverrideRejected: true,
      transferPreservedCapture: true, viewerExportByteIdenticalAfterRestart: true, foreignReadDenied: true };
  } finally {
    if (engine.exitCode === null && engine.signalCode === null) {
      const stopped = once(engine, "exit");
      engine.kill();
      await stopped;
    }
  }
}
