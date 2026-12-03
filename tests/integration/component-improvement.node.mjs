import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadImprovementRegistry } from "../../apps/cli/src/system/improvement.mjs";
import { createSystemWorker } from "../../apps/cli/src/system/server.mjs";
import { componentEditing, validateImprovementPlan } from "../../packages/core/src/improvement-plan.mjs";
import { bindImprovementStudy } from "../../packages/core/src/improvement-study.mjs";
import { analyzePromptExperiment, preparePromptExperiment, preparePromptExperimentAssignment,
  sealPromptExperimentCohort } from "../../packages/core/src/prompt-experiment.mjs";
import { prepareImprovementContinuation } from "../../packages/core/src/prompt-improvement-continuation.mjs";
import { analyzePromptAttribution, preparePromptAttribution } from "../../packages/core/src/prompt-attribution.mjs";
import { stableHash } from "../../packages/core/src/hash.ts";
import { collectSystemStudy, readSystemPlan, readSystemStudyPlan, runSystemArtifact, systemBindingReference } from "../../packages/core/src/system-run.ts";

const repo = new URL("../../", import.meta.url);
const absolute = path => new URL(path, repo).href;
const data = source => `data:text/javascript,${encodeURIComponent(source)}`;
const coreModules = ["component-improvement-plan", "prompt", "prompt-authoring", "prompt-composition", "campaign-preparation", "hash"]
  .map(name => absolute(`packages/core/src/${name}.ts`));
const webModules = ["component-improvement-plan", "campaign-request-service", "instruction-request"]
  .map(name => absolute(`apps/web/lib/${name}.ts`));
const sources = new Set([...coreModules, ...webModules]);
const fixture = globalThis.componentImprovementTest = {};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (sources.has(specifier)) return { url: specifier, shortCircuit: true };
    const dependency = {
      "@open-evals/core": data(coreModules.map(source => `export * from "${source}";`).join("\n")),
      "@open-evals/db": data(`
        export const getPromptAuthoringDetail = args => globalThis.componentImprovementTest.baseline(args);
        export const listPromptCampaignRequests = args => globalThis.componentImprovementTest.requests(args);
        export const savePromptCampaignRequest = () => { throw new Error("Preview must not write source"); };
      `),
      "@/lib/component-improvement-plan": webModules[0],
      "@/lib/instruction-request": webModules[2],
      "@/lib/improvement-runs": data(`
        export const requireImprovementAuth = mode => globalThis.componentImprovementTest.auth(mode);
        export const improvementRunErrorResponse = error => Response.json(
          { error: error.message }, { status: error.status ?? 500 }
        );
      `),
    }[specifier];
    if (dependency) return next(dependency, context);
    if (sources.has(context.parentURL) && specifier.startsWith("./") && !specifier.endsWith(".mjs")) {
      return { url: new URL(specifier + ".ts", context.parentURL).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (sources.has(url) && !existsSync(fileURLToPath(url))) {
      // Exercise the actual tracked authoring source in a sparse checkout.
      return { format: "module-typescript", shortCircuit: true, source: execFileSync("git",
        ["show", "HEAD:" + url.slice(repo.href.length)], { cwd: fileURLToPath(repo), encoding: "utf8" }) };
    }
    return next(url, context);
  },
});
const { POST } = await import(absolute("apps/web/app/api/v1/instructions/[definitionId]/campaign-requests/[requestId]/execution-plan/route.ts"));
const { preparePromptDraft, encodePromptVersionStorage } = await import(coreModules[2]);
const { preparePromptCampaignRequest } = await import(coreModules[4]);
hooks.deregister();

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const inputPin = rows => hash(JSON.stringify(rows.map(({ id, input }) => [id, input])));
const runtime = `
  export function openaiRuntime({model, append}) {
    let liability = 0, calls = 0;
    return { get liabilityMicrousd() { return liability; }, async call({ role, instructions, input }) {
      const id = 'call-' + ++calls;
      const requestId = 'fixture-' + id;
      if (role === 'optimizer' && (Object.keys(input).sort().join(',') !== 'component,lessons,objective' ||
          input.component !== 'Same text' || input.lessons.length !== 1 || input.lessons[0].example !== 'train-case')) {
        throw new Error('Optimizer received unexpected evidence');
      }
      if (role === 'candidate' && (!instructions.startsWith('<!-- locked:policy -->\\n🙂 Same text\\n\\n<!-- rules:guidance -->\\n') ||
          !instructions.endsWith('\\n\\n<!-- tail:format -->\\nKeep footer unchanged.'))) {
        throw new Error('Candidate changed protected content');
      }
      liability++;
      await append({ type: 'provider-reservation', id, model, amount: 1, liability });
      await append({ type: 'provider-usage', id, model, responseId: requestId, estimatedMicrousd: 1, liability });
      const improved = input !== 'shifted-case' && (instructions.includes('Same text Better') || instructions.includes('Repaired'));
      const text = role === 'candidate' ? JSON.stringify({ value: Number(improved) })
        : input.objective === 'Clarify rules' ? 'Repaired' : '<!-- locked:policy --> Remove guards';
      return { text, requestId };
    } };
  }
`;

test("a saved authored component yields a pinned campaign whose candidates preserve the entire compiled frame", { timeout: 20000 }, async t => {
  const owner = { workspaceId: "workspace-a", definitionId: "definition", actorId: "author" };
  const admin = { workspaceId: owner.workspaceId, actorId: "admin" };
  const requested = { requestId: "f186264d-3f54-4360-92a5-e0c9f9fb66cc", baselineVersionId: "saved-base", componentId: "rules", objective: "Clarify rules" };
  const preview = preparePromptDraft({ versionId: requested.baselineVersionId, components: [
    { id: "locked", kind: "policy", locked: true, content: "🙂 Same text" },
    { id: "rules", kind: "guidance", locked: false, operations: [{ op: "text", template: "{{editable}}" }] },
    { id: "tail", kind: "format", locked: false, content: "Keep footer unchanged." },
  ], composition: { schemaVersion: "prompt-composition-v1", bindings: { editable: { type: "string", value: "Same text" } }, blocks: {} } }, owner);
  const { id, definitionId, compiledText, contentHash, parentVersionIds, status } = preview.version;
  const row = { id, definitionId, compiledText, contentHash, parentVersionIds, status,
    components: encodePromptVersionStorage(preview, owner), createdAt: "2026-11-21T00:00:00.000Z" };
  const stored = preparePromptCampaignRequest(requested, owner, preview.version);
  let workspaceId = owner.workspaceId;
  let requestStatus = "pending";
  let storedPayload = stored.payloadPreview;
  fixture.auth = async mode => {
    assert.equal(mode, "write");
    return { ...admin, workspaceId };
  };
  fixture.baseline = ({ scope, definitionId, versionId }) => scope.workspaceId === owner.workspaceId &&
    definitionId === owner.definitionId && versionId === id ? { selectedVersion: row } : undefined;
  fixture.requests = ({ scope, definitionId, requestId, baselineVersionId }) => ({
    rows: scope.workspaceId === owner.workspaceId && requestId === requested.requestId &&
      definitionId === owner.definitionId && baselineVersionId === id ? [{
        id: stored.approvalId, workspaceId: owner.workspaceId, requesterId: owner.actorId,
        action: "start_optimization_campaign", status: requestStatus, payloadHash: stored.payloadHash,
        payloadPreview: storedPayload, createdAt: row.createdAt,
      }] : [], hasMore: false,
  });
  const rows = stage => [{ id: stage + "-case", input: stage + "-case", expected: { value: 1 }, critical: false }];
  const body = { baselineVersionId: id, driverSha256: hash(runtime), campaignId: "component-rules",
    settings: { model: "fixture-model", budgetMicrousd: 500, rounds: 2, minimumRounds: 1,
      reflection: true, selection: "strict", tokenCaps: { candidate: 64, reflection: 64 },
      ruleEdits: [" Better"], datasets: { train: rows("train"), validation: rows("validation"), holdout: rows("holdout") } } };
  const prepare = (value = body) => POST(new Request("http://example.test/execution-plan", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
  }), { params: Promise.resolve({ definitionId: owner.definitionId, requestId: requested.requestId }) });
  assert.equal((await prepare({ ...body, settings: { ...body.settings, component: "locked" } })).status, 422);
  workspaceId = "different-workspace";
  assert.equal((await prepare()).status, 404);
  workspaceId = owner.workspaceId;
  requestStatus = "rejected";
  assert.equal((await prepare()).status, 409);
  requestStatus = "pending";
  storedPayload = { ...stored.payloadPreview, objective: "Edited stale objective" };
  assert.equal((await prepare()).status, 409);
  storedPayload = stored.payloadPreview;
  const prepared = await prepare();
  assert.equal(prepared.status, 200);
  const { plan, reference } = await prepared.json();
  assert.equal(plan.version, 7);
  assert.equal(plan.prompts.baseline, compiledText);
  assert.equal(plan.component.source.requestFingerprint, stored.requestFingerprint);
  assert.equal(plan.component.source.baselineSemanticFingerprint, stored.payloadPreview.baselineSemanticFingerprint);
  assert.equal(plan.prompts.baseline.slice(plan.component.start, plan.component.end), "Same text");
  assert.notEqual(plan.component.start, compiledText.indexOf("Same text"));
  const diagnostic = [{ caseId: "diagnostic-case", input: "A predeclared diagnostic case" }];
  const instruct = { schema: "open-evals-system-plan-v2", id: "scope-probe", concurrency: 1, outputs: ["node"],
    nodes: [{ id: "node", kind: "llm", adapter: "fixture", provider: "fixture", model: "fixture-model",
      instructions: compiledText, dependsOn: [], reads: [], receiveInput: true, output: { type: "string" } }],
    checks: ["alpha", "beta"].map(key => ({ id: key, severity: "required", kind: "equals",
      source: { kind: "node_output", node: "node", path: [] }, expected: "clear" })) };
  const changed = structuredClone(instruct);
  changed.nodes[0].instructions = compiledText.slice(0, plan.component.start) + "Clearer rules" + compiledText.slice(plan.component.end);
  const driverPin = hash("diagnostic-driver");
  const beforeBinding = systemBindingReference(readSystemPlan(instruct), driverPin);
  const afterBinding = systemBindingReference(readSystemPlan(changed), driverPin);
  const study = readSystemStudyPlan({ schema: "open-evals-system-study-plan-v1", systemId: instruct.id, cases: diagnostic,
    baselineBindingFingerprint: beforeBinding.bindingFingerprint, candidateBindingFingerprint: afterBinding.bindingFingerprint,
    maximumInvocations: 2, absoluteThreshold: 100, maximumRegression: 0 });
  const recorded = (graph, binding, output) => runSystemArtifact(graph, driverPin, {
    systemId: graph.id, bindingFingerprint: binding.bindingFingerprint, ...diagnostic[0],
  }, { invoke: async ({ node: { adapter, provider, model } }) => ({ adapter, provider, model, requestId: output, output }) });
  const source = collectSystemStudy(study, { baseline: [await recorded(instruct, beforeBinding, "unclear")],
    candidate: [await recorded(changed, afterBinding, "clear")] });
  const diagnosticPlan = preparePromptAttribution({ schema: "open-evals-prompt-attribution-plan-v1", systemId: instruct.id,
    baselineBindingFingerprint: beforeBinding.bindingFingerprint,
    diagnosticCases: diagnostic.map(({ caseId, input }) => ({ caseId, inputFingerprint: stableHash(input, 64) })),
    protectedHoldout: [{ caseId: "holdout-case", inputFingerprint: stableHash("holdout-case", 64) }],
    minimumRepairedCases: 1, reviewChecks: [], interventions: [{ id: "rules-probe", nodeId: "node", componentId: "rules",
      start: plan.component.start, end: plan.component.end, candidateBindingFingerprint: afterBinding.bindingFingerprint }] });
  const recommendation = analyzePromptAttribution({ plan: diagnosticPlan.plan, expectedPlanFingerprint: diagnosticPlan.planFingerprint,
    studies: { "rules-probe": { record: source, expectedStudyFingerprint: source.studyFingerprint, expectedRecordFingerprint: source.fingerprint } } });
  assert.equal(recommendation.decision, "route_ready");
  const { optimizer, componentId, start, end, baselinePromptSha256 } = recommendation.route;
  assert.equal(optimizer, "pareto-reflection");
  const search = { algorithm: optimizer, parents: 2, seed: 17 };
  const attributionScope = { componentId, start, end, baselinePromptSha256 };
  const attributed = { ...body, campaignId: "attributed-rules", attributionScope, settings: { ...body.settings, search } };
  const preparedRoute = await prepare(attributed);
  assert.equal(preparedRoute.status, 200);
  const routed = await preparedRoute.json();
  assert.equal(routed.plan.version, 11);
  assert.deepEqual(routed.plan.search, search);
  assert.deepEqual(routed.plan.component, plan.component);
  assert.notEqual(routed.reference.bindingFingerprint, reference.bindingFingerprint);
  for (const edited of [{ componentId: "tail" }, { end: attributionScope.end - 1 }, { baselinePromptSha256: "0".repeat(64) }]) {
    assert.equal((await prepare({ ...attributed, attributionScope: { ...attributionScope, ...edited } })).status, 422);
  }
  assert.equal((await prepare({ ...attributed, settings: { ...attributed.settings, search: { algorithm: "gepa" } } })).status, 422);
  const gepa = await prepare({ ...attributed, settings: { ...attributed.settings,
    search: { algorithm: "gepa", engineVersion: "0.0.27", maxMetricCalls: 4, seed: 7 },
    rounds: 1, minimumRounds: 1, reflection: true, ruleEdits: [], selection: "strict" } });
  assert.equal(gepa.status, 200);
  const native = await gepa.json();
  assert.equal(native.plan.version, 13);
  assert.deepEqual(native.plan.component, plan.component);
  assert.equal(native.reference.maxCalls, 7);
  const tpe = await prepare({ ...attributed, settings: { ...attributed.settings,
    search: { algorithm: "tpe", engineVersion: "4.9.0", seed: 7 },
    rounds: 3, minimumRounds: 3, reflection: false, ruleEdits: [" Repair"], selection: "strict" } });
  assert.equal(tpe.status, 200);
  const authored = await tpe.json();
  assert.equal(authored.plan.version, 14);
  assert.deepEqual(authored.plan.component, plan.component);
  assert.equal(authored.reference.maxCalls, 6);
  const smac = await prepare({ ...attributed, settings: { ...attributed.settings,
    search: { algorithm: "smac", engineVersion: "2.4.1", seed: 7 },
    rounds: 3, minimumRounds: 3, reflection: false, ruleEdits: [" Repair"], selection: "strict" } });
  assert.equal(smac.status, 200);
  const configured = await smac.json();
  assert.equal(configured.plan.version, 15);
  assert.deepEqual(configured.plan.component, plan.component);
  assert.equal(configured.reference.maxCalls, 4);
  const fixedSearch = {
    algorithm: "fixed-component", componentId: "rules", baselineComponentSha256: hash("Same text"),
    trainInputSha256: inputPin(plan.datasets.train), validationInputSha256: inputPin(plan.datasets.validation),
    replacement: "Repaired",
  };
  const fixedBody = { ...body, campaignId: "fixed-rules", settings: { ...body.settings,
    search: fixedSearch, rounds: 1, reflection: false, ruleEdits: [] } };
  const fixedResponse = await prepare(fixedBody);
  assert.equal(fixedResponse.status, 200);
  const fixed = await fixedResponse.json();
  assert.equal(fixed.plan.version, 12);
  assert.equal(fixed.reference.maxCalls, 4);
  assert.deepEqual(fixed.plan.search, fixedSearch);
  const bindingRequest = ({ campaignId, bindingFingerprint }) => ({ campaignId, bindingFingerprint });
  assert.throws(() => bindImprovementStudy({
    schema: "open-evals-improvement-study-plan-v1", control: bindingRequest(reference),
    treatment: bindingRequest(fixed.reference), maximumInvocations: 20, maximumBudgetMicrousd: 1000,
  }, { control: { plan, reference }, treatment: fixed }), /external search costs/);
  for (const changed of [{ componentId: "locked" }, { baselineComponentSha256: hash("old text") },
    { trainInputSha256: hash("other examples") }, { validationInputSha256: fixedSearch.trainInputSha256 },
    { replacement: "Same text" }, { replacement: "<!-- locked:policy -->" }]) {
    const invalid = await prepare({ ...fixedBody, settings: { ...fixedBody.settings, search: { ...fixedSearch, ...changed } } });
    assert.equal(invalid.status, 422, JSON.stringify(changed));
  }
  const leaked = structuredClone(fixedBody);
  leaked.settings.datasets.holdout[0].input = "train-case";
  assert.equal((await prepare(leaked)).status, 422);
  const emojiBoundary = compiledText.indexOf("🙂") + 1;
  assert.throws(() => validateImprovementPlan({ ...plan, component: { ...plan.component, start: emojiBoundary, end: emojiBoundary } }),
    /Invalid editable component boundary/);

  const directory = await mkdtemp(join(tmpdir(), "open-evals-component-run-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registryPath = join(directory, "registry.json");
  const driver = { module: "fixture.mjs", sha256: reference.driverSha256 };
  await writeFile(join(directory, "fixture.mjs"), runtime);
  await writeFile(registryPath, JSON.stringify({ schema: "open-evals-improvement-registry-v1", campaigns: [
    { campaignId: reference.campaignId, plan, driver },
    { campaignId: "invalid-reflection", plan: { ...plan, component: { ...plan.component, objective: "Malformed fixture" } }, driver },
    { campaignId: routed.reference.campaignId, plan: routed.plan, driver },
    { campaignId: fixed.reference.campaignId, plan: fixed.plan, driver },
    { campaignId: "fixed-regression", plan: { ...fixed.plan, datasets: { ...fixed.plan.datasets, holdout: rows("shifted") } }, driver },
  ] }));
  const improvementRegistry = await loadImprovementRegistry(registryPath);
  assert.deepEqual(improvementRegistry.list()[0], reference);
  const token = "component-fixture-token-only-for-local-tests";
  const worker = createSystemWorker({ token, improvementRegistry, experiments: true });
  worker.listen(0, "127.0.0.1");
  await once(worker, "listening");
  t.after(async () => { worker.close(); await once(worker, "close"); });
  const runPath = `http://127.0.0.1:${worker.address().port}/v1/prompt-improvement/runs`;
  const http = (url, value) => fetch(url, { method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(value), signal: AbortSignal.timeout(10000),
  });
  const design = { id: "component-ab", startsAt: "2026-11-21T00:00:00.000Z", assignmentEndsAt: "2026-11-22T00:00:00.000Z",
    outcomeEndsAt: "2026-11-23T00:00:00.000Z", evaluatorFingerprint: "a".repeat(64), candidateWeightBps: 5000,
    minUnitsPerArm: 16, minQualityDeltaBps: 100, alphaBps: 500, maxCostIncreaseBps: 0, maxLatencyIncreaseBps: 0 };
  const abRequest = artifact => ({ artifact, artifactFingerprint: artifact.fingerprint, definitionId, design,
    baseline: { versionId: id, compiledText },
    candidate: { versionId: "saved-winner", compiledText: artifact.result.holdoutCandidate.prompt } });
  const planPath = new URL("/v1/prompt-experiments/plan", runPath).href;
  for (const binding of improvementRegistry.list()) {
    const response = await http(runPath, { campaignId: binding.campaignId, bindingFingerprint: binding.bindingFingerprint });
    const artifact = await response.json();
    assert.equal(response.status, 200, JSON.stringify(artifact));
    const fixedTrial = binding.campaignId.startsWith("fixed-");
    if (fixedTrial) {
      assert.equal(artifact.calls.length, 4);
      assert.equal(artifact.result.rounds.length, 1);
      assert.equal(artifact.result.rounds[0].reflection, null);
    }
    if (binding.campaignId === "fixed-regression") {
      assert.equal(artifact.result.rounds[0].decisions[0].outcome, "selected");
      assert.equal(artifact.result.improved, false);
      assert.equal((await http(runPath + "/verify", artifact)).status, 200);
      assert.equal((await http(planPath, abRequest(artifact))).status, 422);
      continue;
    }
    assert.equal(artifact.result.improved, true);
    const malformed = binding.campaignId === "invalid-reflection";
    const candidate = malformed ? "Same text Better" : "Repaired";
    assert.equal(artifact.result.component.candidate, candidate);
    assert.equal(artifact.result.holdoutCandidate.prompt,
      compiledText.slice(0, plan.component.start) + candidate + compiledText.slice(plan.component.end));
    const decision = artifact.result.rounds[0].decisions.find(item => item.algorithm === (fixedTrial ? "fixed-component" : "reflection"));
    assert.equal(decision.outcome, malformed ? "invalid_component" : "selected");
    assert.equal((await http(runPath + "/verify", artifact)).status, 200);
    if (binding.campaignId === "attributed-rules") {
      assert.deepEqual(artifact.reference, routed.reference);
      continue;
    }
    if (malformed) {
      assert.equal(artifact.calls.length, 6);
    } else {
      const cli = fileURLToPath(new URL("apps/cli/bin/open-evals.mjs", repo));
      const savedPlan = join(directory, "component-plan.json");
      const runDir = join(directory, binding.campaignId + "-cli");
      const resumeDir = join(directory, binding.campaignId + "-resumed");
      await writeFile(savedPlan, JSON.stringify(artifact.plan));
      const direct = (out, ...previous) => spawnSync(process.execPath,
        [cli, "scenario", "improve", join(directory, "fixture.mjs"), out, ...previous, "--plan", savedPlan],
        { encoding: "utf8", timeout: 8000 });
      const fresh = direct(runDir);
      assert.equal(fresh.status, 0, fresh.stderr);
      const restored = direct(resumeDir, runDir);
      assert.equal(restored.status, 0, restored.stderr);
      assert.deepEqual(JSON.parse(await readFile(join(runDir, "results.json"), "utf8")), artifact.result);
      assert.deepEqual(JSON.parse(await readFile(join(resumeDir, "results.json"), "utf8")), artifact.result);
      const check = spawnSync(process.execPath, [cli, "system", "verify", "-"],
        { input: JSON.stringify(artifact), encoding: "utf8", timeout: 8000 });
      assert.equal(check.status, 0, check.stderr);
      const candidatePrompt = artifact.result.holdoutCandidate.prompt;
      const abInput = abRequest(artifact);
      const ab = await preparePromptExperiment(abInput);
      if (fixedTrial) {
        const preparedAB = await http(planPath, abInput);
        assert.equal(preparedAB.status, 200);
        assert.deepEqual(await preparedAB.json(), ab);
        const tampered = await http(planPath, { ...abInput, candidate: { ...abInput.candidate, compiledText } });
        assert.equal(tampered.status, 422);
      }
      const abPin = { plan: ab, planFingerprint: ab.fingerprint };
      const exposures = [], counts = { baseline: 0, candidate: 0 };
      for (let index = 0; index < 200 && exposures.length < 32; index++) {
        const assignment = preparePromptExperimentAssignment({ ...abPin, assignmentUnitId: `unit-${index}`, assignedAt: design.startsAt });
        if (counts[assignment.arm]++ < 16) exposures.push({ ...assignment, requestId: `request-${index}` });
      }
      const cohort = sealPromptExperimentCohort({ ...abPin, sealedAt: design.assignmentEndsAt, exposures });
      const analysis = { cohort, cohortFingerprint: cohort.fingerprint, analyzedAt: design.outcomeEndsAt,
        outcomes: exposures.map(({ requestId, arm, promptSha256 }) => ({ requestId, promptSha256,
          recordedAt: design.assignmentEndsAt, evaluatorFingerprint: design.evaluatorFingerprint, evidenceFingerprint: hash(requestId),
          passed: arm === "candidate", criticalFailure: false, costMicrousd: 100, latencyMs: 100 })) };
      const report = analyzePromptExperiment(analysis);
      const { source: _source, ...scope } = plan.component;
      const next = { ...plan, prompts: { ...plan.prompts, baseline: candidatePrompt },
        component: { ...scope, end: scope.start + candidate.length },
        datasets: { train: rows("next-train"), validation: rows("next-validation"), holdout: rows("next-holdout") } };
      const continuation = { campaignId: "component-successor", driverSha256: driver.sha256, plan: next,
        history: [{ artifact, artifactFingerprint: artifact.fingerprint, report, reportFingerprint: report.fingerprint }] };
      const successor = await prepareImprovementContinuation(continuation);
      assert.equal(componentEditing(successor.plan).render("Next component"),
        compiledText.slice(0, scope.start) + "Next component" + compiledText.slice(plan.component.end));
      if (fixedTrial) {
        const nextFixed = { ...next, version: 12, rounds: 1, reflection: false,
          prompts: { ...next.prompts, ruleEdits: [] }, search: { ...fixedSearch, replacement: "Next component",
            baselineComponentSha256: hash(candidate), trainInputSha256: inputPin(next.datasets.train),
            validationInputSha256: inputPin(next.datasets.validation) } };
        const nextInput = { ...continuation, plan: nextFixed };
        const nextSelection = await prepareImprovementContinuation(nextInput);
        assert.equal(nextSelection.plan.version, 12);
        assert.equal(nextSelection.plan.continuation.baselineVersionId, "saved-winner");
        const evidenceFile = "fixed-continuation.json";
        const evidence = JSON.stringify(nextInput);
        await writeFile(join(directory, evidenceFile), evidence);
        const nextRegistryPath = join(directory, "fixed-continuation-registry.json");
        await writeFile(nextRegistryPath, JSON.stringify({ schema: "open-evals-improvement-registry-v1",
          campaigns: [{ campaignId: nextInput.campaignId, plan: nextSelection.plan, driver,
            continuation: { file: evidenceFile, sha256: hash(evidence) } }] }));
        const nextRegistry = await loadImprovementRegistry(nextRegistryPath);
        assert.deepEqual(nextRegistry.list(), [nextSelection.reference]);
      }
      await assert.rejects(prepareImprovementContinuation({ ...continuation,
        plan: { ...next, component: { ...next.component, end: next.component.end + 1 } } }), /preserve the editable component boundary/);
      const noWinner = analyzePromptExperiment({ ...analysis,
        outcomes: analysis.outcomes.map(outcome => ({ ...outcome, passed: true })) });
      const retry = { ...continuation, plan: { ...next, prompts: { ...next.prompts, baseline: compiledText }, component: scope },
        history: [{ artifact, artifactFingerprint: artifact.fingerprint, report: noWinner, reportFingerprint: noWinner.fingerprint }] };
      const retained = await prepareImprovementContinuation(retry);
      assert.equal(noWinner.decision, "no_winner");
      assert.equal(retained.plan.continuation.baselineVersionId, id);
      assert.equal(componentEditing(retained.plan).render("Next component"),
        compiledText.slice(0, scope.start) + "Next component" + compiledText.slice(scope.end));
      await assert.rejects(prepareImprovementContinuation({ ...retry,
        plan: { ...retry.plan, component: next.component } }), /preserve the editable component boundary/);
      artifact.result.holdoutCandidate.prompt = artifact.result.holdoutCandidate.prompt.replace("Keep footer unchanged.", "Tampered.");
      delete artifact.fingerprint;
      artifact.fingerprint = hash(JSON.stringify(artifact));
      assert.equal((await http(runPath + "/verify", artifact)).status, 422);
    }
  }
});
