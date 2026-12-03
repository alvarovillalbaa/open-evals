import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const readJson = async path => JSON.parse(await readFile(path, "utf8"));

export async function verifyWorkspaceSuiteFrontier(context) {
  const { scratch, workspaceId, dataset, runCli, startWorker, saveFile, saveJson,
    suite, editorSession, viewerSession, foreignSession, restartWeb, counts, workerSourceSha256 } = context;
  const systemId = "saved-inference";
  const fixtureDriver = `
    import { appendFile } from "node:fs/promises";
    import { randomUUID } from "node:crypto";
    import { setTimeout as delay } from "node:timers/promises";
    export async function runSystemNode({node}) {
      const variants = { control: [60, 6], faster: [6, 10], slower: [155, 20] };
      const [milliseconds, tokens] = variants[node.model];
      await appendFile(process.env.OE_FIXTURE_CALLS, node.model + "\\n");
      await delay(milliseconds);
      return {adapter: node.adapter, provider: node.provider, model: node.model, output: "covered",
        requestId: randomUUID(), usage: {inputTokens: tokens, outputTokens: 1}};
    }`;
  await saveFile("frontier-driver.mjs", fixtureDriver);
  const models = ["control", "faster", "slower"];
  const registry = await saveJson("frontier-registry.json", {
    schema: "open-evals-system-registry-v1",
    systems: models.map(model => ({
      driver: { module: "frontier-driver.mjs", sha256: sha(fixtureDriver) },
      plan: { schema: "open-evals-system-plan-v10", id: systemId, concurrency: 1,
        nodes: [{ id: "answer", kind: "llm", adapter: "fixture", provider: "fixture", model, instructions: "Return the fixture.",
          dependsOn: [], reads: [], receiveInput: true, output: { type: "string" } }],
        outputs: ["answer"], checks: [{ id: "covered", kind: "equals", severity: "required",
          source: { kind: "node_output", node: "answer", path: [] }, expected: "covered" }],
      },
    })),
  });
  const { systems } = runCli(["system", "list", "--registry", registry], null);
  assert.equal(systems.length, models.length);
  const token = randomBytes(32).toString("hex");
  const callFile = join(scratch, "frontier-calls.txt");
  const server = startWorker(["system", "serve", "--registry", registry, "--port", "0",
    ...(workerSourceSha256 ? ["--worker-source-sha256", workerSourceSha256] : [])],
    { OPEN_EVALS_SYSTEM_TOKEN: token, OE_FIXTURE_CALLS: callFile });
  const stopped = once(server, "close");
  async function stopWorker() {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await stopped;
  }
  const lines = createInterface({ input: server.stdout });
  try {
    const [line] = await Promise.race([once(lines, "line", { signal: AbortSignal.timeout(8000) }),
      stopped.then(() => assert.fail("System worker exited before listening"))]);
    assert.match(line, /127\.0\.0\.1:\d+$/);
    const origin = "http://" + line.split(" ").at(-1);
    const wire = { OPEN_EVALS_SYSTEM_ORIGIN: origin, OPEN_EVALS_SYSTEM_TOKEN: token,
      ...(workerSourceSha256 ? { OPEN_EVALS_SYSTEM_WORKER_SOURCE_SHA256: workerSourceSha256 } : {}) };
    await restartWeb({ ...wire, OPEN_EVALS_SYSTEM_GRANTS: JSON.stringify(systems.map(({ bindingFingerprint }) => ({
      workspaceId, systemId, bindingFingerprint,
    }))) });
    const ids = ["baseline", "fast", "slow", "pending"];
    const caseCount = dataset.rows.length;
    assert.equal(caseCount, 3, "The fixture includes both sibling holdout rows");
    const expectedDispatches = models.length * caseCount;
    const arm = {};
    const readyView = {};
    for (const [index, id] of ids.entries()) {
      const draft = await saveJson("frontier-" + id + ".draft", {
        schemaVersion: "workspace-system-suite-draft-v2", executionId: randomUUID(), maximumInvocations: caseCount,
        stopPolicy: { batchSize: caseCount, stopOnUnreachableDataset: false },
        agents: [{ systemId, bindingFingerprint: systems[index % 3].bindingFingerprint, riskProfile: "critical_risk",
          evalSetThreshold: 100, datasetPassRateThreshold: 100, datasets: [{ id: "support", threshold: 100,
            datasetVersionId: dataset.datasetVersionId, rowIds: dataset.rows.map(row => row.rowId) }] }],
        policy: { overallThreshold: 100, ciThreshold: 100, criticalityThresholds: { critical: 100 } },
      });
      const file = join(scratch, id + ".approval");
      const pending = suite("approve", draft, file, editorSession);
      assert.equal(pending.status, "pending");
      assert.equal(pending.workerSourceSha256, workerSourceSha256);
      const view = id === "pending" ? pending : suite("step", file, join(scratch, id + ".ready"), editorSession);
      assert.equal(view.status, id === "pending" ? "pending" : "ready");
      arm[id] = { executionId: view.executionId, expectedApprovalFingerprint: view.approvalFingerprint,
        expectedCheckpointFingerprint: view.checkpointFingerprint };
      if (id !== "pending") readyView[id] = view;
    }
    const calls = await readFile(callFile, "utf8");
    assert.equal(calls.trim().split("\n").length, expectedDispatches);
    const before = counts();
    assert.equal(before.runs, expectedDispatches);
    await restartWeb({ ...wire, OPEN_EVALS_SYSTEM_GRANTS: "[]" });
    const baselineReport = suite("report", join(scratch, "baseline.ready"), join(scratch, "baseline.report"), editorSession);
    assert.equal(baselineReport.decision, "pass");
    const comparison = {
      schemaVersion: "workspace-system-suite-frontier-selection-v1", baseline: arm.baseline,
      candidates: { fast: arm.fast, slow: arm.slow },
      costPolicy: { rates: models.map(model => ({ provider: "fixture", model, inputMicrousdPerMillion: 1_250_001,
        outputMicrousdPerMillion: 2_000_000 })), limits: [{ systemId, scope: "combined", maximumIncreaseMicrousd: 100 }] },
      latencyLimits: [{ systemId, scope: "full_case", maximumP95IncreaseMicros: 500_000 }],
    };
    const selection = await saveJson("frontier.selection", comparison);
    const out = join(scratch, "frontier.proof");
    const result = suite("frontier", selection, out, editorSession);
    assert.equal(result.artifactWrite, "created");
    assert.deepEqual(result.frontier, ["baseline", "fast"]);
    assert.equal((await stat(out)).mode & 0o777, 0o600);
    assert.equal(suite("frontier", selection, out, editorSession).artifactWrite, "unchanged");
    const proof = await readJson(out);
    assert.equal(proof.expectedRecordFingerprint, result.fingerprint);
    assert.equal(proof.record.arms.find(item => item.id === "baseline").suiteFingerprint, baselineReport.fingerprint);
    assert.deepEqual(runCli(["system", "suite-frontier-verify", "-"], proof), {
      verified: true, fingerprint: result.fingerprint, decision: result.decision,
    });
    const expected = Object.fromEntries(Object.entries(readyView).map(([id, view]) => [id, view.executionId]));
    assert.equal(proof.record.plan.baseline.plan.suite_id, expected.baseline);
    for (const side of ["fast", "slow"]) {
      assert.equal(proof.record.plan.candidates[side].plan.suite_id, expected[side]);
    }
    for (const [name, source, session, error, status] of [
      ["changed-checkpoint", { ...comparison, baseline: { ...arm.baseline, expectedCheckpointFingerprint: "0".repeat(64) } }, editorSession, "suite_frontier_checkpoint_mismatch"],
      ["changed-approval", { ...comparison, candidates: { fast: { ...arm.fast, expectedApprovalFingerprint: "0".repeat(64) } } }, editorSession, "suite_frontier_checkpoint_mismatch"],
      ["pending", { ...comparison, candidates: { fast: arm.pending } }, editorSession, "suite_not_ready"],
      ["peer", comparison, viewerSession, "http_request_failed", 404],
      ["foreign", comparison, foreignSession, "http_request_failed", 404],
    ]) {
      const file = await saveJson("frontier-" + name + ".selection", source);
      const missing = join(scratch, "frontier-" + name + ".proof");
      assert.throws(() => suite("frontier", file, missing, session), failure => {
        const response = JSON.parse(failure.stderr);
        return failure.status === 1 && response.error === error && response.status === status;
      }, name);
      await assert.rejects(access(missing), { code: "ENOENT" });
    }
    const dominated = await saveJson("frontier-dominated.selection", { ...comparison, candidates: { slow: arm.slow } });
    const dominatedProof = join(scratch, "frontier-dominated.proof");
    assert.throws(() => suite("frontier", dominated, dominatedProof, editorSession), failure =>
      failure.status === 3 && JSON.parse(failure.stdout).decision === "no_candidate_on_frontier");
    assert.deepEqual((await readJson(dominatedProof)).record.frontier, ["baseline"]);
    assert.equal(await readFile(callFile, "utf8"), calls);
    assert.deepEqual(counts(), before);
    const checks = [
      `three signed workspace suites dispatched exactly ${expectedDispatches} recorded graph calls`,
      "frontier replayed saved PostgreSQL cases after restart and grant removal",
      "frontier generated a private deterministic proof and offline replay reproduced it",
      "stale pins, pending arm, other actor and foreign workspace rejected",
      "a dominated-only comparison retained its report and exited 3",
      "collection and replay preserved stored rows, counts and driver calls",
    ];
    if (workerSourceSha256) {
      const artifacts = [proof.sources.baseline, ...Object.values(proof.sources.candidates)].flatMap(Object.values);
      assert.equal(artifacts.length, expectedDispatches);
      for (const artifact of artifacts) {
        assert.equal(artifact.schema, "open-evals-system-artifact-v3");
        assert.equal(artifact.runtime.sourceManifestSha256, workerSourceSha256);
      }
      await stopWorker();
      assert.deepEqual(runCli(["system", "suite-frontier-verify", "-"], proof), {
        verified: true, fingerprint: result.fingerprint, decision: result.decision,
      });
      assert.deepEqual(counts(), before);
      checks.push("all v3 artifacts retained the approved worker manifest and replayed after the worker stopped");
    }
    return checks;
  } finally {
    lines.close();
    await stopWorker();
  }
}
