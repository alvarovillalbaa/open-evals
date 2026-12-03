import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { extractPortableCli } from "./portable-workspace-cli.mjs";

const checks = {
  "context-faithfulness": { fields: ["answer", "documents"], score: 66.6667 },
  "context-relevance": { fields: ["question", "documents"], score: 50 },
  "context-recall": { fields: ["reference", "documents"], score: 66.6667 },
  "answer-relevance": { fields: ["question", "answer"], score: 100 },
  "citation-correctness": { fields: ["answer", "citations", "documents"], score: 66.6667 },
  "answer-completeness": { fields: ["answer", "reference"], score: 66.6667 },
};

const driver = `
import assert from "node:assert/strict";
const checks = ${JSON.stringify(checks)};
export const calls = [];
export async function judgeSystemEvidence({ checkId, judge, evidence }) {
  calls.push(checkId);
  const { fields, score } = checks[checkId];
  assert.deepEqual(evidence.map(item => item.id), fields);
  assert.doesNotMatch(JSON.stringify(evidence), /private reviewer sentence/);
  const { id, value } = evidence[0];
  const ordinal = calls.filter(id => id === checkId).length;
  return { ...judge, score, requestId: "review-fixture-" + checkId + "-" + ordinal, rationale: "Scripted review score",
    citations: [{ evidenceId: id, quote: typeof value === "string" ? value : JSON.stringify(value) }] };
}
`;

test("portable judge-only systems grade and replay scoped evidence from a captured RAG case", async t => {
  const { archive, file, invoke } = await extractPortableCli(t, {
    frozenArchive: process.env.OPEN_EVALS_TEST_PORTABLE_ARCHIVE,
    engineWheel: process.env.OPEN_EVALS_TEST_ENGINE_WHEEL,
  });
  const portable = name => file(`open-evals-workers/${name}`);
  const read = async filename => JSON.parse(await readFile(filename, "utf8"));
  const write = (name, value) => writeFile(file(name), JSON.stringify(value), { mode: 0o600 });
  const engineEnv = { OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_TEST_PYTHON ?? "python3.12" };
  const plan = await read(portable("apps/cli/examples/retrieval-generation/plan.json"));
  const input = await read(portable("apps/cli/examples/retrieval-generation/case.json"));
  input.privateReviewerNotes = "private reviewer sentence";
  await writeFile(file("judge.mjs"), driver);
  const registryDocument = { schema: "open-evals-system-registry-v1", systems: [
    { plan, driver: { module: "judge.mjs", sha256: createHash("sha256").update(driver).digest("hex") } },
  ] };
  await write("registry.json", registryDocument);
  const registryPath = file("registry.json");
  const listed = await invoke(["system", "list", "--registry", registryPath]);
  assert.equal(listed.code, 0, listed.stderr);
  const [{ systemId, bindingFingerprint }] = JSON.parse(listed.stdout).systems;
  const request = { systemId, bindingFingerprint, caseId: "travel-claim", input };
  await write("request.json", request);
  const executed = await invoke(["system", "run", file("request.json"), "--registry", registryPath,
    "--out", file("artifact.json")]);
  assert.equal(executed.code, 3, executed.stderr);
  const record = await read(file("artifact.json"));
  assert.equal(record.run.schema, "open-evals-system-run-v9");
  assert.equal(record.decision, "fail");
  assert.deepEqual(record.run.events, []);
  assert.deepEqual(record.run.outputs, []);
  for (const judgment of record.run.judgments) {
    assert.equal(judgment.status, "scored");
    assert.equal(judgment.receipt.score, checks[judgment.checkId].score);
  }
  const replayed = await invoke(["system", "verify", file("artifact.json")]);
  assert.equal(replayed.code, 0, replayed.stderr);
  assert.deepEqual(JSON.parse(replayed.stdout), {
    verified: true, bindingFingerprint, decision: "fail", fingerprint: record.fingerprint,
  });

  const { readSystemPlan, systemReleaseInstrument } = await import(pathToFileURL(portable("packages/core/src/system-run.ts")));
  const { validateScenarioTargetConfig } = await import(pathToFileURL(portable("packages/core/src/scenario-target.mjs")));
  const entireInput = structuredClone(plan);
  entireInput.checks[0].evidence[0].source.path = [];
  assert.throws(() => readSystemPlan(entireInput), /Invalid system evidence path/);
  assert.throws(() => validateScenarioTargetConfig({ kind: "system", plan, module: "judge.mjs" }), /at least one system node/);
  assert.deepEqual(systemReleaseInstrument(record.plan, record.reference).evidence, []);
  const conventional = { ...plan, schema: "open-evals-system-plan-v4", outputs: ["target"],
    nodes: [{ id: "target", kind: "llm", adapter: "local", provider: "fixture", model: "uninvoked",
      instructions: "Return a captured result", dependsOn: [], reads: [], receiveInput: true, output: { type: "object" } }] };
  assert.throws(() => readSystemPlan(conventional), /Invalid system check source/);

  const { loadSystemRegistry } = await import(pathToFileURL(portable("apps/cli/src/system/registry.mjs")));
  const { createSystemWorker } = await import(pathToFileURL(portable("apps/cli/src/system/server.mjs")));
  const token = "retrieval-generation-fixture-token";
  const worker = createSystemWorker({ token, registry: await loadSystemRegistry(registryPath) });
  worker.listen(0, "127.0.0.1");
  await once(worker, "listening");
  t.after(() => new Promise(resolve => { worker.closeAllConnections(); worker.close(resolve); }));
  const { calls } = await import(pathToFileURL(file("judge.mjs")));
  async function post(route, value, expected = 200) {
    const response = await fetch(`http://127.0.0.1:${worker.address().port}${route}`, {
      method: "POST", body: JSON.stringify(value),
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
    });
    const body = await response.json();
    assert.equal(response.status, expected, JSON.stringify(body));
    return body;
  }
  assert.deepEqual(await post("/v1/system-runs", request), record);
  assert.deepEqual(calls, Object.keys(checks));
  const missing = structuredClone(request);
  delete missing.input.documents;
  const unavailable = await post("/v1/system-runs", missing);
  assert.deepEqual(calls.slice(6), ["answer-relevance", "answer-completeness"]);
  assert.deepEqual(unavailable.run.judgments.filter(item => item.status === "unavailable").map(item => item.checkId),
    ["context-faithfulness", "context-relevance", "context-recall", "citation-correctness"]);
  assert.equal(unavailable.decision, "fail");
  const edited = structuredClone(record);
  edited.request.input.documents[0].text += " Redacted while replaying.";
  assert.equal((await post("/v1/system-runs/verify", edited, 422)).error, "invalid_system_artifact");
  assert.equal(calls.length, 8);

  const projected = await post("/v1/system-runs/calibration-case", {
    artifact: record, fingerprint: record.fingerprint, checkId: "context-faithfulness", group: "travel-policy",
  });
  assert.deepEqual(projected.evidence.output, [
    { id: "answer", value: input.answer }, { id: "documents", value: input.documents },
  ]);
  assert.equal(projected.observation.score, checks["context-faithfulness"].score / 100);
  const repeatability = {
    source: record,
    plan: { schema: "open-evals-system-repeatability-plan-v1", sourceFingerprint: record.fingerprint,
      selection: { kind: "judge_score", checkId: "context-faithfulness" }, trials: 5,
      valueRange: { minimum: 0, maximum: 100 }, maximumDeviationPercent: 0 },
  };
  const route = "/v1/system-runs/repeatability";
  const { planFingerprint } = await post(route + "/plan", repeatability);
  const repeated = await post(route + "/run", { ...repeatability, expectedPlanFingerprint: planFingerprint });
  assert.equal(repeated.status, "completed");
  assert.equal(repeated.decision, "stable");
  assert.deepEqual(calls.slice(8), Array(5).fill("context-faithfulness"));
  assert.equal((await post(route + "/verify", {
    record: repeated, source: record, expectedPlanFingerprint: planFingerprint,
  })).verified, true);

  const draft = { schema: "open-evals-system-suite-execution-draft-v1", suite_id: "retrieval-review", maximum_invocations: 6,
    agents: [{ id: systemId, binding_fingerprint: bindingFingerprint, risk_profile: "critical_risk",
      eval_set_threshold: 100, dataset_pass_rate_threshold: 100,
      datasets: [{ id: "office-policy", threshold: 100, cases: [{ case_id: request.caseId, input }] }] }],
    policy: { overall_threshold: 100, ci_threshold: 100, criticality_thresholds: { critical: 100 } } };
  await write("suite-draft.json", draft);
  const planned = await invoke(["system", "suite-execution-plan", file("suite-draft.json"), "--registry", registryPath]);
  assert.equal(planned.code, 0, planned.stderr);
  const accepted = JSON.parse(planned.stdout);
  assert.equal(accepted.plan.agents[0].invocations_per_case, 6);
  await write("suite-approval.json", accepted);
  const suite = await invoke(["system", "suite-execution-run", file("suite-approval.json"), "--registry", registryPath], engineEnv);
  assert.equal(suite.code, 3, suite.stderr);
  const suiteResult = JSON.parse(suite.stdout);
  assert.equal(suiteResult.status, "completed");
  assert.equal(suiteResult.suite.decision, "hard_fail");
  assert.equal(suiteResult.sources[0].fingerprint, record.fingerprint);

  const retrieval = await read(portable("python/open_evals_engine/examples/retrieval-quality-plan.json"));
  retrieval.rows = [{
    row_id: request.caseId, input: input.question, output: input.answer,
    metadata: {
      retrieved_documents: input.documents.map(item => item.id),
      document_dates: { "travel-policy": "2026-10-26", "booking-policy": "2026-10-25" },
    },
  }];
  await write("retrieval-plan.json", retrieval);
  const measured = await invoke(["engine", "run", file("retrieval-plan.json"), "--out", file("retrieval.json")], engineEnv);
  assert.equal(measured.code, 3, measured.stderr);
  const measurements = await read(file("retrieval.json"));
  assert.deepEqual(measurements.results.map(row => [row.row_id, row.metric_id, row.value]), [
    [record.request.caseId, "retrieval_duplicate_rate", 100],
    [record.request.caseId, "retrieval_freshness", 50],
  ]);
  const retained = await invoke(["engine", "verify", file("retrieval.json")], engineEnv);
  assert.equal(retained.code, 0, retained.stderr);
  assert.equal(JSON.parse(retained.stdout).fingerprint, measurements.fingerprint);
  t.diagnostic(`Case ${record.fingerprint}, repeatability ${repeated.fingerprint}, suite ${suiteResult.fingerprint}, retrieval ${measurements.fingerprint}, portable archive ${createHash("sha256").update(await readFile(archive)).digest("hex")}`);
});
