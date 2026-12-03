import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { extractPortableCli, portableWorkspaceCli } from "./portable-workspace-cli.mjs";
import { useScenarioStudyPostgres } from "./scenario-study-postgres.mjs";
import { createSystemWorker } from "../../apps/cli/src/system/server.mjs";
import { buildScenarioCampaignPlan, executeScenarioCampaign } from "../../apps/cli/src/scenario/campaign.mjs";
import { buildScenarioCampaignArtifact, projectScenarioCalibrationCase, replayScenarioCampaignArtifact, scenarioReference }
  from "../../packages/core/src/scenario-campaign-artifact.mjs";
import { stableHash } from "../../packages/core/src/hash.ts";
import { improvementBinding, replayImprovementArtifact } from "../../packages/core/src/improvement-evidence.mjs";
import { improvementStudyArmExecutionId, improvementStudyPlanFingerprint, improvementStudyStepExecutionId,
  sealImprovementHoldoutProgress, verifyImprovementStudy, verifyImprovementStudyStep }
  from "../../packages/core/src/improvement-study.mjs";

const url = path => new URL(path, new URL("../../", import.meta.url)).href;
const data = source => `data:text/javascript,${encodeURIComponent(source)}`;
const paths = {
  store: url("packages/db/src/improvement-runs.ts"),
  scenarioStore: url("packages/db/src/scenario-campaign-runs.ts"),
  sharedStore: url("packages/db/src/workspace-campaign-runs.ts"),
  profile: url("packages/db/src/engine-run-profile.ts"),
  web: url("apps/web/lib/improvement-runs.ts"),
  studyWeb: url("apps/web/lib/improvement-studies.ts"),
  stepsWeb: url("apps/web/lib/improvement-study-steps.ts"),
  scenarioWeb: url("apps/web/lib/scenario-campaign-runs.ts"),
  releaseWeb: url("apps/web/lib/release-evidence.ts"),
  calibrationWeb: url("apps/web/lib/workspace-calibration.ts"),
  sharedWeb: url("apps/web/lib/workspace-campaign-run.ts"),
  core: url("packages/core/src/workspace-improvement-run.ts"),
  studyCore: url("packages/core/src/workspace-improvement-study.ts"),
  scenarioCore: url("packages/core/src/workspace-scenario-campaign-run.ts"),
  scenarioArtifact: url("packages/core/src/scenario-campaign-artifact.mjs"),
  scenarioComparison: url("packages/core/src/scenario-campaign-comparison.mjs"),
  scenarioStudy: url("packages/core/src/scenario-study.mjs"),
  scenarioTrajectory: url("packages/core/src/scenario-trajectory.mjs"),
  releaseCore: url("packages/core/src/workspace-release-evidence.ts"),
  strictJson: url("packages/core/src/strict-json.ts"),
  grants: url("packages/core/src/workspace-campaign-grant.ts"),
  engine: url("packages/core/src/workspace-engine-run.ts"),
  gymCore: url("packages/core/src/workspace-gym-run.ts"),
  systemCore: url("packages/core/src/workspace-system-run.ts"),
  graph: url("packages/core/src/system-run.ts"),
  adapter: url("packages/adapters/src/improvement-worker.ts"),
  scenarioAdapter: url("packages/adapters/src/scenario-campaign-worker.ts"),
  transport: url("packages/adapters/src/engine-worker.ts"),
  request: url("apps/web/lib/instruction-request.ts"),
  cli: url("apps/cli/src/program.ts"),
  cliCalibration: url("apps/cli/src/workspace-calibration.ts"),
  cliEval: url("apps/cli/src/workspace-eval.ts"),
  cliOptimize: url("apps/cli/src/workspace-optimize.ts"),
  cliFiles: url("apps/cli/src/prompt-files.ts"),
};
const fixture = globalThis.workspaceImprovementTest = {};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const entry = {
      "@open-evals/core": data([paths.core, paths.studyCore, paths.scenarioCore, paths.scenarioArtifact, paths.scenarioComparison,
        paths.scenarioTrajectory, paths.scenarioStudy, paths.releaseCore, paths.engine, paths.gymCore, paths.systemCore, paths.graph, paths.strictJson,
        url("packages/core/src/hash.ts")]
        .map(source => `export * from "${source}";`).join("\n") + "export const validatePromptDraftInput = () => { throw Error('Unexpected prompt operation'); };"),
      "@open-evals/sdk": data(`export const normalizePromptEndpoint = value => new URL(value).origin;
        export class OpenEvalsHttpError extends Error {}
        export class OpenEvalsClient { constructor() { throw Error('Unexpected prompt client'); } }
        export const parsePromptDefinitionDetail = () => { throw Error('Unexpected prompt operation'); };
        export const parsePromptDraftPreview = parsePromptDefinitionDetail;`),
      "@open-evals/adapters": data([paths.adapter, paths.scenarioAdapter, paths.transport]
        .map(source => `export * from "${source}";`).join("\n")),
      "@open-evals/db": data(`export * from "${paths.store}"; export * from "${paths.scenarioStore}";
        export { EngineRunStoreError } from "${paths.profile}"; export const isDatabaseUnavailable = () => false;
        export const getWorkspaceEngineRun = (...args) => globalThis.workspaceImprovementTest.engineRun(...args);
        export const getWorkspaceGymReleaseArtifacts = (...args) => globalThis.workspaceImprovementTest.gymRuns(...args);
        export const getWorkspaceSystemRun = () => { throw new Error("Unexpected system run lookup"); };
        export const getWorkspaceSystemReleaseArtifacts = () => { throw new Error("Unexpected system lookup"); };
        export const getWorkspaceRepeatabilityRun = () => { throw new Error("Unexpected repeatability lookup"); };
        export const getWorkspaceGymStudy = () => { throw new Error("Unexpected gym study lookup"); };
        export const getWorkspaceHarborComparison = () => { throw new Error("Unexpected Harbor comparison lookup"); };
        export const getWorkspaceSystemStudy = () => { throw new Error("Unexpected system study lookup"); };`),
      "@/lib/improvement-runs": paths.web,
      "@/lib/improvement-studies": paths.studyWeb,
      "@/lib/improvement-study-steps": paths.stepsWeb,
      "@/lib/scenario-campaign-runs": paths.scenarioWeb,
      "@/lib/release-evidence": paths.releaseWeb,
    }[specifier];
    if (entry) return next(entry, context);
    if (context.parentURL === paths.cli && specifier === "./workspace-experiments") {
      return next(data("export const runWorkspaceExperiment = () => { throw Error('Unexpected experiment operation'); };"), context);
    }
    if (context.parentURL === paths.cli && specifier === "./workspace-release") {
      return next(data("export const runWorkspaceRelease = () => { throw Error('Unexpected release operation'); };"), context);
    }
    if (context.parentURL === paths.releaseWeb && specifier === "./system-suites") {
      return next(data("export const prepareWorkspaceSuiteComparison = () => { throw new Error('Unexpected suite lookup'); };"), context);
    }
    if (context.parentURL === paths.sharedStore && specifier === "./service") {
      return next(data("export const withTransaction = callback => globalThis.workspaceImprovementTest.transaction(callback);"), context);
    }
    if (context.parentURL === paths.sharedWeb && specifier === "./auth") {
      return next(data("export const requireRouteAuth = (...args) => globalThis.workspaceImprovementTest.auth(...args);"), context);
    }
    if (Object.values(paths).includes(context.parentURL) && specifier.startsWith("./") && !specifier.endsWith(".mjs") && !specifier.endsWith(".ts")) {
      return next(new URL(`${specifier}.ts`, context.parentURL).href, context);
    }
    return next(specifier, context);
  },
});
const { POST } = await import(url("apps/web/app/api/v1/prompt-improvement/runs/route.ts"));
const { GET } = await import(url("apps/web/app/api/v1/prompt-improvement/runs/[executionId]/route.ts"));
const { POST: studyPost } = await import(url("apps/web/app/api/v1/prompt-improvement/studies/route.ts"));
const { GET: studyGet } = await import(url("apps/web/app/api/v1/prompt-improvement/studies/[executionId]/route.ts"));
const { POST: studySelect } = await import(url("apps/web/app/api/v1/prompt-improvement/studies/select/route.ts"));
const { GET: studySelection } = await import(url("apps/web/app/api/v1/prompt-improvement/studies/[executionId]/selection/route.ts"));
const { POST: studyQualify } = await import(url("apps/web/app/api/v1/prompt-improvement/studies/[executionId]/qualify/route.ts"));
const { POST: studyStep, GET: studyStepGet } = await import(url("apps/web/app/api/v1/prompt-improvement/studies/[executionId]/step/route.ts"));
const { POST: studyCollect } = await import(url("apps/web/app/api/v1/prompt-improvement/studies/[executionId]/collect/route.ts"));
const { runCli } = await import(paths.cli);
const { POST: scenarioPost } = await import(url("apps/web/app/api/v1/scenario-campaign-runs/route.ts"));
const { GET: scenarioGet } = await import(url("apps/web/app/api/v1/scenario-campaign-runs/[executionId]/route.ts"));
const { POST: scenarioReview } = await import(url("apps/web/app/api/v1/scenario-campaign-runs/[executionId]/calibration-review/route.ts"));
const { POST: scenarioManifest } = await import(url("apps/web/app/api/v1/scenario-campaign-runs/[executionId]/calibration-manifest-row/route.ts"));
const { POST: scenarioRow } = await import(url("apps/web/app/api/v1/scenario-campaign-runs/[executionId]/calibration-row/route.ts"));
const { GET: trajectoryGet } = await import(url("apps/web/app/api/v1/scenario-campaign-runs/[executionId]/trajectory/route.ts"));
const { POST: trajectoryPost } = await import(url("apps/web/app/api/v1/scenario-campaign-runs/[executionId]/trajectory/[operation]/route.ts"));
const { POST: comparisonPost } = await import(url("apps/web/app/api/v1/scenario-campaign-runs/comparisons/[operation]/route.ts"));
const { replayScenarioComparison } = await import(url("apps/web/app/(product)/evals/scenario-comparisons/replay.ts"));
const { POST: collectStudyPost } = await import(url("apps/web/app/api/v1/scenario-campaign-runs/studies/collect/route.ts"));
const { POST: embeddingStudyPost } = await import(url("apps/web/app/api/v1/scenario-campaign-runs/studies/embedding-inputs/route.ts"));
const { POST: releaseEvidencePost } = await import(url("apps/web/app/api/v1/release-evidence/[operation]/route.ts"));
const { claimWorkspaceImprovementRun } = await import(paths.store);
const { claimWorkspaceScenarioCampaignRun, settleWorkspaceScenarioCampaignRun } = await import(paths.scenarioStore);
hooks.deregister();

const endpoint = "http://example.invalid/api/v1/prompt-improvement/runs";
const post = value => POST(new Request(endpoint, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
}));
const get = executionId => GET(new Request(`${endpoint}/${executionId}`), { params: Promise.resolve({ executionId }) });

function useCampaignStorage() {
  const state = { runs: new Map(), events: new Map() };
  let serial = Promise.resolve();
  const transactionScope = new AsyncLocalStorage();
  fixture.transaction = operation => {
    const transaction = serial.then(() => transactionScope.run(true, async () => {
      const staged = structuredClone(state);
      const result = await operation({ async query(sql, args) {
        if (sql.includes("from workspaces")) return { rows: [{ id: args[0] }] };
        if (sql === "select clock_timestamp() as now") return { rows: [{ now: new Date() }] };
        if (sql.includes("left join workflow_events c")) {
          const [workspaceId, id, profile, claimed, settled, , claimType, settleType] = args;
          const run = staged.runs.get(id);
          if (!run || run.workspaceId !== workspaceId || run.profile !== profile) return { rows: [] };
          const expected = (eventId, type) => {
            const event = staged.events.get(eventId);
            return event?.type === type && event.run === id ? event : undefined;
          };
          const event = expected(settled, settleType);
          return { rows: [{ ...run, readAt: new Date(), claim: expected(claimed, claimType)?.payload,
            settlementId: event?.id, result: event?.payload }] };
        }
        if (sql.startsWith("insert into workflow_runs")) {
          const [id, workspaceId, profile, subject, key] = args;
          if (staged.runs.has(id)) return { rows: [] };
          staged.runs.set(id, { id, workspaceId, profile, subject, key, status: "running" });
          return { rows: [{ id }] };
        }
        if (sql.startsWith("insert into workflow_events")) {
          const [id, run, raw, type] = args;
          assert.ok(staged.runs.has(run) && !staged.events.has(id));
          staged.events.set(id, { id, run, type, payload: JSON.parse(raw) });
          return { rows: [] };
        }
        if (sql.startsWith("update workflow_runs")) {
          const [id, status] = args;
          const run = staged.runs.get(id);
          if (run?.status !== "running") return { rows: [] };
          run.status = status;
          return { rows: [{ id }] };
        }
        assert.fail(sql);
      } });
      Object.assign(state, staged);
      return result;
    }));
    serial = transaction.catch(() => undefined);
    return transaction;
  };
  return { state, transactionScope };
}

test("only a named, approved execution can dispatch, and workspace readback retains exact verified evidence", { timeout: 15000 }, async t => {
  const workspace = "workspace-a";
  const actor = "operator-a";
  let session = { authKind: "session", workspaceId: workspace, user: { id: actor } };
  fixture.auth = async (role, scope) => {
    assert.ok(role === "admin" && scope === "prompts:write" || role === "viewer" && scope === "prompts:read");
    return session;
  };
  const { state, transactionScope } = useCampaignStorage();
  const rows = stage => [{ id: stage, input: stage, critical: true, expected: { value: 1 } }];
  const plan = { version: 6, model: "fixture-model", budgetMicrousd: 100, rounds: 1, minimumRounds: 1,
    reflection: false, selection: "strict", tokenCaps: { candidate: 64, reflection: 64 },
    prompts: { baseline: "Original", ruleEdits: [" Improved"] },
    datasets: { train: rows("train"), validation: rows("validation"), holdout: rows("holdout") } };
  const reference = improvementBinding("fixture", plan, "a".repeat(64));
  const request = { campaignId: reference.campaignId, bindingFingerprint: reference.bindingFingerprint, executionId: randomUUID() };
  const second = { ...request, executionId: randomUUID() };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let runtimeCount = 0;
  let callCount = 0;
  const token = "local-workspace-improvement-fixture-token";
  const worker = createSystemWorker({ token, improvementRegistry: { get(campaignId, fingerprint) {
    assert.equal(campaignId, request.campaignId);
    assert.equal(fingerprint, request.bindingFingerprint);
    assert.ok([...state.runs.values()].some(run => run.key === request.executionId && run.status === "running"));
    assert.equal(transactionScope.getStore(), undefined);
    return { plan, reference, openaiRuntime({ model, append }) {
      runtimeCount++;
      let liability = 0;
      return { get liabilityMicrousd() { return liability; }, async call({ instructions }) {
        const id = `call-${++callCount}`;
        if (callCount === 1) {
          started.resolve();
          await release.promise;
        }
        const requestId = `response-${id}`;
        liability += 1;
        await append({ type: "provider-reservation", id, model, amount: 1, liability });
        await append({ type: "provider-usage", id, model, responseId: requestId, estimatedMicrousd: 1, liability });
        return { text: JSON.stringify({ value: instructions.includes("Improved") ? 1 : 0 }), requestId };
      } };
    } };
  } } });
  worker.listen(0, "127.0.0.1");
  await once(worker, "listening");
  const env = {
    OPEN_EVALS_SYSTEM_ORIGIN: `http://127.0.0.1:${worker.address().port}`,
    OPEN_EVALS_SYSTEM_TOKEN: token,
    OPEN_EVALS_IMPROVEMENT_GRANTS: JSON.stringify([request, second].map(item => ({ ...item, workspaceId: workspace, actorId: actor }))),
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    release.resolve();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    worker.close();
    await once(worker, "close");
  });

  assert.equal((await post({ ...request, executionId: randomUUID() })).status, 403);
  assert.equal((await post({ ...request, bindingFingerprint: "b".repeat(64) })).status, 403);
  assert.equal((await post({ ...request, model: "override" })).status, 422);
  process.env.OPEN_EVALS_IMPROVEMENT_GRANTS = JSON.stringify([
    { ...request, workspaceId: workspace, actorId: actor },
    { ...request, workspaceId: "workspace-b", actorId: "operator-b" },
  ]);
  assert.equal((await post(request)).status, 503);
  process.env.OPEN_EVALS_IMPROVEMENT_GRANTS = env.OPEN_EVALS_IMPROVEMENT_GRANTS;
  session = { ...session, authKind: "api_key" };
  assert.equal((await post(request)).status, 403);
  session = { ...session, authKind: "session" };
  assert.equal(state.runs.size, 0);

  const pending = post(request);
  await Promise.race([started.promise, pending.then(async response => assert.fail(await response.clone().text()))]);
  const retry = await post(request);
  assert.equal(retry.status, 202);
  assert.deepEqual(await retry.json(), { executionId: request.executionId, state: "running" });
  release.resolve();
  const response = await pending;
  assert.equal(response.status, 201);
  const received = await response.text();
  assert.ok((await replayImprovementArtifact(JSON.parse(received))).improved);
  assert.deepEqual(JSON.parse(received).request, request);
  const completed = await post(request);
  assert.equal(completed.headers.get("X-Open-Evals-Replayed"), "true");
  assert.equal(await completed.text(), received);
  assert.equal(await (await get(request.executionId)).text(), received);
  assert.equal(runtimeCount, 1);
  assert.equal(callCount, 4);
  process.env.OPEN_EVALS_IMPROVEMENT_GRANTS = "[]";
  assert.equal(await (await get(request.executionId)).text(), received);
  assert.equal((await post(request)).status, 403);
  process.env.OPEN_EVALS_IMPROVEMENT_GRANTS = env.OPEN_EVALS_IMPROVEMENT_GRANTS;

  session = { ...session, workspaceId: "workspace-b" };
  assert.equal((await get(request.executionId)).status, 404);
  session = { ...session, workspaceId: workspace, user: { id: "operator-b" } };
  assert.equal((await get(request.executionId)).status, 404);
  assert.equal((await post(request)).status, 403);
  session = { ...session, user: { id: actor } };

  // A valid worker artifact from another execution of the same binding cannot settle this claim.
  const transport = t.mock.method(globalThis, "fetch", async () => new Response(received, {
    headers: { "Content-Type": "application/json" },
  }));
  assert.equal((await post(second)).status, 502);
  assert.deepEqual(await (await get(second.executionId)).json(), { executionId: second.executionId, state: "outcome_unknown" });
  assert.equal((await post(second)).status, 409);
  assert.equal(transport.mock.callCount(), 1);

  const evidence = [...state.events.values()].find(event => event.payload.artifactJson === received);
  evidence.payload.artifactJson += " ";
  assert.equal((await get(request.executionId)).status, 409);
});

test("a workspace optimizer study seals all search selections before holdout and saves one execution", { timeout: 15000 }, async t => {
  const workspaceId = "workspace-study", actorId = "study-owner";
  let session = { authKind: "session", workspaceId, user: { id: actorId } };
  fixture.auth = async (role, scope) => {
    assert.ok(role === "admin" && scope === "prompts:write" || role === "viewer" && scope === "prompts:read");
    return session;
  };
  const { state, transactionScope } = useCampaignStorage();
  const rows = stage => [{ id: stage, input: stage, critical: true, expected: { value: 1 } }];
  const common = { version: 6, model: "fixture-model", budgetMicrousd: 100, rounds: 1, minimumRounds: 1,
    reflection: false, selection: "strict", tokenCaps: { candidate: 64, reflection: 64 },
    prompts: { baseline: "Original", ruleEdits: [" Improved"] },
    datasets: { train: rows("train"), validation: rows("validation"), holdout: rows("holdout") } };
  const plans = new Map([["control", common], ["beam", { ...common, version: 9, search: { algorithm: "beam", width: 2 } }]]);
  const references = new Map([...plans].map(([arm, plan]) => [arm, improvementBinding(arm, plan, "a".repeat(64))]));
  const plan = { schema: "open-evals-improvement-study-plan-v2", arms: Object.fromEntries([...references].map(([arm, pin]) =>
    [arm, { campaignId: pin.campaignId, bindingFingerprint: pin.bindingFingerprint }])),
    maximumInvocations: [...references.values()].reduce((sum, pin) => sum + pin.maxCalls, 0), maximumBudgetMicrousd: 200 };
  const draft = { executionId: "00000000-0000-0000-0000-000000000051", studyFingerprint: improvementStudyPlanFingerprint(plan) };
  const request = { ...draft, plan };
  const entered = Promise.withResolvers();
  const fastValidated = Promise.withResolvers();
  const release = Promise.withResolvers();
  let armCalls = 0;
  let activeExecution = draft.executionId;
  let beforeHoldoutCall;
  const inputs = [];
  const token = "local-only-workspace-study-fixture-token";
  async function startWorker() {
    const improvementRegistry = { get(arm, fingerprint) {
      assert.equal(transactionScope.getStore(), undefined);
      assert.equal([...state.runs.values()].filter(run => run.key === activeExecution && run.status === "running").length, 1);
      const reference = references.get(arm);
      assert.equal(fingerprint, reference.bindingFingerprint);
      return { plan: plans.get(arm), reference, openaiRuntime({ model, append }) {
        let liability = 0;
        return { get liabilityMicrousd() { return liability; }, async call({ input, instructions }) {
          inputs.push({ arm, input });
          const id = arm + "-" + (++armCalls);
          if (input === "validation" && arm === "control") {
            entered.resolve();
            await release.promise;
          } else if (input === "validation") fastValidated.resolve();
          if (input === "holdout") await beforeHoldoutCall?.();
          liability++;
          await append({ type: "provider-reservation", id, model, amount: 1, liability });
          await append({ type: "provider-usage", id, model, responseId: id, estimatedMicrousd: 1, liability });
          return { text: JSON.stringify({ value: arm === "beam" && instructions.includes("Improved") ? 1 : 0 }), requestId: id };
        } };
      } };
    } };
    const worker = createSystemWorker({ token, improvementRegistry });
    worker.listen(0, "127.0.0.1");
    await once(worker, "listening");
    return worker;
  }
  async function stopWorker(worker) {
    const closed = once(worker, "close");
    worker.close();
    await closed;
  }
  let worker = await startWorker();
  const env = {
    OPEN_EVALS_SYSTEM_ORIGIN: "http://127.0.0.1:" + worker.address().port, OPEN_EVALS_SYSTEM_TOKEN: token,
    OPEN_EVALS_IMPROVEMENT_STUDY_GRANTS: JSON.stringify([{ workspaceId, actorId, ...draft }]),
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    release.resolve();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (worker.listening) await stopWorker(worker);
  });
  const path = "http://example.invalid/api/v1/prompt-improvement/studies";
  const submit = value => studyPost(new Request(path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
  }));
  const getStudy = (executionId = draft.executionId) => studyGet(new Request(path + "/" + executionId),
    { params: Promise.resolve({ executionId }) });
  assert.equal((await submit({ ...request, executionId: randomUUID() })).status, 403);
  assert.equal((await submit({ ...request, plan: { ...plan, maximumBudgetMicrousd: 201 } })).status, 422);
  session = { ...session, authKind: "api_key" };
  assert.equal((await submit(request)).status, 403);
  session = { ...session, authKind: "session" };
  assert.equal(state.runs.size, 0);

  const pending = submit(request);
  await Promise.race([Promise.all([entered.promise, fastValidated.promise]),
    pending.then(async response => assert.fail(await response.clone().text()))]);
  const retry = await submit(request);
  assert.equal(retry.status, 202);
  assert.deepEqual(await retry.json(), { executionId: draft.executionId, state: "running" });
  assert.equal(inputs.some(({ input }) => input === "holdout"), false);
  release.resolve();
  const response = await pending;
  assert.equal(response.status, 201, await response.clone().text());
  const bytes = await response.text();
  const record = JSON.parse(bytes);
  assert.equal(record.report.winner, "beam");
  assert.equal(record.report.arms.beam.policy.algorithm, "beam");
  assert.equal(record.report.arms.control.policy.algorithm, "hill-climb");
  assert.deepEqual(await verifyImprovementStudy({ record, expectedStudyFingerprint: draft.studyFingerprint }),
    { verified: true, studyFingerprint: draft.studyFingerprint, fingerprint: record.fingerprint, decision: "winner" });
  for (const [arm, source] of Object.entries(record.sources)) {
    assert.equal(source.request.executionId, improvementStudyArmExecutionId(draft.executionId, draft.studyFingerprint, arm));
  }
  const callCount = armCalls;
  const saved = await submit(request);
  assert.equal(saved.headers.get("X-Open-Evals-Replayed"), "true");
  assert.equal(await saved.text(), bytes);
  process.env.OPEN_EVALS_IMPROVEMENT_STUDY_GRANTS = "[]";
  assert.equal(await (await getStudy()).text(), bytes);
  assert.equal(armCalls, callCount);
  session = { ...session, user: { id: "another-operator" } };
  assert.equal((await getStudy()).status, 404);
  session = { ...session, workspaceId: "another-workspace", user: { id: actorId } };
  assert.equal((await getStudy()).status, 404);
  session = { ...session, workspaceId };
  const second = { ...draft, executionId: randomUUID() };
  process.env.OPEN_EVALS_IMPROVEMENT_STUDY_GRANTS = JSON.stringify([{ workspaceId, actorId, ...second }]);
  const transport = t.mock.method(globalThis, "fetch", async () =>
    new Response(bytes, { headers: { "Content-Type": "application/json" } }));
  assert.equal((await submit({ ...second, plan })).status, 502);
  assert.deepEqual(await (await getStudy(second.executionId)).json(), { executionId: second.executionId, state: "outcome_unknown" });
  assert.equal((await submit({ ...second, plan })).status, 409);
  assert.equal(transport.mock.callCount(), 1);
  transport.mock.restore();
  t.diagnostic("Study " + draft.studyFingerprint + "; archived result " + record.fingerprint + "; winner " + record.report.winner);

  await t.test("staged selection survives a worker restart and qualification only evaluates holdout", async sub => {
    const staged = { ...draft, executionId: "00000000-0000-0000-0000-000000000052" };
    activeExecution = staged.executionId;
    const grant = { workspaceId, actorId, ...staged, mode: "staged" };
    function approve(value) { process.env.OPEN_EVALS_IMPROVEMENT_STUDY_GRANTS = JSON.stringify(value ? [value] : []); }
    approve(grant);
    const select = (executionId = staged.executionId) => studySelect(new Request(path + "/select", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...staged, executionId, plan }),
    }));
    const selection = () => studySelection(new Request(path + "/" + staged.executionId + "/selection"),
      { params: Promise.resolve({ executionId: staged.executionId }) });
    const qualify = (checkpointFingerprint, executionId = staged.executionId) => studyQualify(new Request(path + "/" + executionId + "/qualify", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ checkpointFingerprint }),
    }), { params: Promise.resolve({ executionId }) });

    assert.equal((await qualify("0".repeat(64))).status, 404);
    assert.equal((await submit({ ...staged, plan })).status, 403);
    const firstIndex = inputs.length;
    const selected = await select();
    assert.equal(selected.status, 201, await selected.clone().text());
    const checkpointBytes = await selected.text();
    const checkpoint = JSON.parse(checkpointBytes);
    assert.ok(inputs.length > firstIndex);
    assert.equal(inputs.slice(firstIndex).some(({ input }) => input === "holdout"), false);
    for (const [arm, source] of Object.entries(checkpoint.sources)) {
      assert.equal(source.schema, "open-evals-improvement-selection-v2");
      assert.equal(source.request.executionId, improvementStudyArmExecutionId(staged.executionId, staged.studyFingerprint, arm));
    }
    const selectionIndex = inputs.length;
    const { fingerprint: checkpointFingerprint } = checkpoint;
    assert.deepEqual(await (await getStudy(staged.executionId)).json(),
      { executionId: staged.executionId, state: "selected", checkpointFingerprint });
    assert.equal(await (await select()).text(), checkpointBytes);
    assert.equal((await qualify("0".repeat(64))).status, 409);
    approve({ workspaceId, actorId, ...staged });
    assert.equal((await submit({ ...staged, plan })).status, 409);
    approve(undefined);
    assert.equal(await (await selection()).text(), checkpointBytes);
    assert.equal((await qualify(checkpointFingerprint)).status, 403);
    approve(grant);
    assert.equal(inputs.length, selectionIndex);

    await stopWorker(worker);
    worker = await startWorker();
    process.env.OPEN_EVALS_SYSTEM_ORIGIN = "http://127.0.0.1:" + worker.address().port;
    const holdoutStarted = Promise.withResolvers();
    const releaseHoldout = Promise.withResolvers();
    sub.after(() => releaseHoldout.resolve());
    beforeHoldoutCall = async () => { holdoutStarted.resolve(); await releaseHoldout.promise; };
    const qualifying = qualify(checkpointFingerprint);
    await Promise.race([holdoutStarted.promise, qualifying.then(async response => assert.fail(await response.clone().text()))]);
    assert.deepEqual(await (await getStudy(staged.executionId)).json(), { executionId: staged.executionId, state: "running" });
    assert.equal((await qualify(checkpointFingerprint)).status, 202);
    releaseHoldout.resolve();
    const qualified = await qualifying;
    beforeHoldoutCall = undefined;
    assert.equal(qualified.status, 201, await qualified.clone().text());
    const finalBytes = await qualified.text();
    const stagedRecord = JSON.parse(finalBytes);
    assert.ok(inputs.length > selectionIndex);
    assert.ok(inputs.slice(selectionIndex).every(({ input }) => input === "holdout"));
    const verified = await verifyImprovementStudy({ record: stagedRecord, expectedStudyFingerprint: staged.studyFingerprint,
      checkpoint, expectedCheckpointFingerprint: checkpointFingerprint });
    assert.equal(verified.checkpointFingerprint, checkpointFingerprint);
    assert.equal(verified.decision, "winner");
    const terminalIndex = inputs.length;
    assert.equal((await qualify(checkpointFingerprint)).headers.get("X-Open-Evals-Replayed"), "true");
    approve(undefined);
    assert.equal(await (await selection()).text(), checkpointBytes);
    assert.equal(await (await getStudy(staged.executionId)).text(), finalBytes);
    assert.equal(inputs.length, terminalIndex);

    const lostId = "00000000-0000-0000-0000-000000000053";
    activeExecution = lostId;
    approve({ ...grant, executionId: lostId });
    const anotherSelection = await select(lostId);
    assert.equal(anotherSelection.status, 201);
    const { fingerprint: anotherPin } = await anotherSelection.json();
    const lostWorker = sub.mock.method(globalThis, "fetch", async () => { throw new Error("Transport lost after dispatch"); });
    assert.equal((await qualify(anotherPin, lostId)).status, 502);
    assert.deepEqual(await (await getStudy(lostId)).json(), { executionId: lostId, state: "outcome_unknown" });
    assert.equal((await qualify(anotherPin, lostId)).status, 409);
    assert.equal(lostWorker.mock.callCount(), 1);
    lostWorker.mock.restore();
    sub.diagnostic("Resumed selection " + checkpointFingerprint + "; final study " + stagedRecord.fingerprint);
  });

  await t.test("holdout advances once per arm position and survives a worker restart", async sub => {
    const executionId = "00000000-0000-0000-0000-000000000054";
    activeExecution = executionId;
    const grant = { workspaceId, actorId, ...draft, executionId, mode: "stepped" };
    const approve = () => { process.env.OPEN_EVALS_IMPROVEMENT_STUDY_GRANTS = JSON.stringify([grant]); };
    approve();
    const body = value => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
    const params = { params: Promise.resolve({ executionId }) };
    const starting = await studySelect(new Request(path + "/select", body({
      ...draft, executionId, mode: "stepped", plan,
    })));
    assert.equal(starting.status, 201, await starting.clone().text());
    const checkpoint = await starting.json();
    const { fingerprint: checkpointFingerprint } = checkpoint;
    const step = (arm, index, progressFingerprint) => studyStep(new Request(path + "/" + executionId + "/step",
      body({ checkpointFingerprint, arm, index, progressFingerprint })), params);
    const getStep = (arm, index) => studyStepGet(new Request(path + "/" + executionId + "/step?arm=" + arm + "&index=" + index), params);
    const collect = arms => studyCollect(new Request(path + "/" + executionId + "/collect", body({ checkpointFingerprint, arms })), params);
    assert.equal((await studyQualify(new Request(path + "/" + executionId + "/qualify", body({ checkpointFingerprint })), params)).status, 409);
    assert.equal((await getStep("beam", 0)).status, 404);
    assert.equal((await step("beam", 1, "1".repeat(64))).status, 409);
    assert.equal((await step("unknown", 0, null)).status, 422);
    const beforeFirst = inputs.length;

    activeExecution = improvementStudyStepExecutionId(executionId, "beam", 0);
    const enteredFirst = Promise.withResolvers();
    const releaseFirst = Promise.withResolvers();
    sub.after(() => releaseFirst.resolve());
    beforeHoldoutCall = async () => { enteredFirst.resolve(); await releaseFirst.promise; };
    const running = step("beam", 0, null);
    await Promise.race([enteredFirst.promise, running.then(async response => assert.fail(await response.clone().text()))]);
    assert.deepEqual(await (await getStep("beam", 0)).json(), { state: "running", executionId });
    assert.equal((await step("beam", 0, null)).status, 202);
    releaseFirst.resolve();
    const first = await running;
    beforeHoldoutCall = undefined;
    assert.equal(first.status, 201, await first.clone().text());
    const firstBytes = await first.text();
    const initial = JSON.parse(firstBytes);
    assert.equal(initial.status, "pending");
    assert.equal(initial.progress.calls.length, 1);
    const modifiedCalls = [{ ...initial.progress.calls[0], callSha256: "0".repeat(64) }];
    await assert.rejects(verifyImprovementStudyStep(checkpoint, "beam", null, {
      ...initial, progress: sealImprovementHoldoutProgress(checkpointFingerprint, "beam", {
        calls: modifiedCalls, accounting: initial.progress.accounting,
      }),
    }));
    const { reference, result: selectionResult } = checkpoint.sources.beam;
    const remaining = reference.budgetMicrousd - selectionResult.liabilityMicrousd;
    const [reservation, usage] = initial.progress.accounting;
    const exhausted = sealImprovementHoldoutProgress(checkpointFingerprint, "beam", {
      calls: initial.progress.calls, accounting: [
        { ...reservation, amount: remaining, liability: reference.budgetMicrousd },
        { ...usage, estimatedMicrousd: remaining, liability: reference.budgetMicrousd },
      ],
    });
    await verifyImprovementStudyStep(checkpoint, "beam", null, { status: "pending", progress: exhausted });
    assert.equal(inputs.length, beforeFirst + 1);
    assert.equal(await (await step("beam", 0, null)).text(), firstBytes);
    assert.equal((await step("beam", 1, "f".repeat(64))).status, 409);

    await stopWorker(worker);
    worker = await startWorker();
    process.env.OPEN_EVALS_SYSTEM_ORIGIN = "http://127.0.0.1:" + worker.address().port;
    assert.equal(await (await getStep("beam", 0)).text(), firstBytes);
    activeExecution = improvementStudyStepExecutionId(executionId, "beam", 1);
    const beamStep = await step("beam", 1, initial.progress.fingerprint);
    assert.equal(beamStep.status, 201, await beamStep.clone().text());
    const beam = await beamStep.json();
    assert.equal(beam.status, "complete");
    assert.equal((await step("beam", 2, beam.artifact.fingerprint)).status, 409);
    assert.equal((await collect({ beam: { index: 1, artifactFingerprint: beam.artifact.fingerprint },
      control: { index: 0, artifactFingerprint: "0".repeat(64) } })).status, 409);
    activeExecution = improvementStudyStepExecutionId(executionId, "control", 0);
    const controlStep = await step("control", 0, null);
    assert.equal(controlStep.status, 201, await controlStep.clone().text());
    const control = await controlStep.json();
    assert.equal(control.status, "complete");
    assert.deepEqual(inputs.slice(beforeFirst), [
      { arm: "beam", input: "holdout" }, { arm: "beam", input: "holdout" }, { arm: "control", input: "holdout" },
    ]);
    const arms = { beam: { index: 1, artifactFingerprint: beam.artifact.fingerprint },
      control: { index: 0, artifactFingerprint: control.artifact.fingerprint } };
    const beforeCollect = inputs.length;
    const response = await collect(arms);
    assert.equal(response.status, 201, await response.clone().text());
    const bytes = await response.text();
    const result = JSON.parse(bytes);
    assert.equal((await verifyImprovementStudy({ record: result, checkpoint,
      expectedStudyFingerprint: draft.studyFingerprint, expectedCheckpointFingerprint: checkpointFingerprint })).decision, "winner");
    assert.equal(await (await collect(arms)).text(), bytes);
    process.env.OPEN_EVALS_IMPROVEMENT_STUDY_GRANTS = "[]";
    assert.equal(await (await getStudy(executionId)).text(), bytes);
    assert.equal(await (await getStep("beam", 0)).text(), firstBytes);
    assert.equal(inputs.length, beforeCollect);
    session = { ...session, user: { id: "not-owner" } };
    assert.equal((await getStep("beam", 0)).status, 404);
    session = { ...session, user: { id: actorId } };
    sub.diagnostic("Stepped study " + result.fingerprint + "; retained progress " + initial.progress.fingerprint);
  });

  await t.test("a lost holdout receipt freezes only its arm position", async sub => {
    const executionId = "00000000-0000-0000-0000-000000000055";
    activeExecution = executionId;
    process.env.OPEN_EVALS_IMPROVEMENT_STUDY_GRANTS = JSON.stringify([
      { workspaceId, actorId, ...draft, executionId, mode: "stepped" },
    ]);
    const body = value => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
    const params = { params: Promise.resolve({ executionId }) };
    const starting = await studySelect(new Request(path + "/select", body({ ...draft, executionId, mode: "stepped", plan })));
    assert.equal(starting.status, 201, await starting.clone().text());
    const { fingerprint: checkpointFingerprint } = await starting.json();
    const stepUrl = path + "/" + executionId + "/step";
    const step = (arm, index, progressFingerprint) => studyStep(new Request(stepUrl,
      body({ checkpointFingerprint, arm, index, progressFingerprint })), params);
    const lostWorker = sub.mock.method(globalThis, "fetch", async () => { throw new Error("Transport lost after dispatch"); });
    assert.equal((await step("beam", 0, null)).status, 502);
    assert.deepEqual(await (await studyStepGet(new Request(stepUrl + "?arm=beam&index=0"), params)).json(),
      { state: "outcome_unknown", executionId });
    assert.equal((await step("beam", 0, null)).status, 409);
    assert.equal((await step("beam", 1, "0".repeat(64))).status, 409);
    assert.equal(lostWorker.mock.callCount(), 1);
    lostWorker.mock.restore();

    activeExecution = improvementStudyStepExecutionId(executionId, "control", 0);
    const control = await step("control", 0, null);
    assert.equal(control.status, 201, await control.clone().text());
    assert.equal((await control.json()).status, "complete");
  });

  await t.test("optimize start recovers a settled holdout after losing the HTTP response", async sub => {
    let executionId = "00000000-0000-0000-0000-000000000056";
    const grant = { workspaceId, actorId, ...draft, executionId, mode: "stepped" };
    process.env.OPEN_EVALS_IMPROVEMENT_STUDY_GRANTS = JSON.stringify([grant]);
    const folder = await mkdtemp(join(tmpdir(), "open-evals-optimize-cli-"));
    sub.after(() => rm(folder, { recursive: true, force: true }));
    const sessionFile = join(folder, "session.cookie"), studyFile = join(folder, "approved.json"), outputFile = join(folder, "study.json");
    const cookie = "session=local-optimizer-fixture";
    await writeFile(sessionFile, cookie + "\n", { mode: 0o600 });
    await writeFile(studyFile, JSON.stringify({ ...draft, executionId, mode: "stepped", plan }));
    const routes = new Map([
      ["POST select", studySelect], ["GET selection", studySelection], ["GET run", studyGet],
      ["POST step", studyStep], ["GET step", studyStepGet], ["POST collect", studyCollect],
    ]);
    const positions = [];
    let dropReply = true;
    const api = createServer(async (incoming, outgoing) => {
      try {
        assert.equal(incoming.headers.cookie, cookie);
        const href = new URL(incoming.url, "http://127.0.0.1");
        const operation = href.pathname.split("/").at(-1);
        const command = incoming.method + " " + (operation === executionId ? "run" : operation);
        const parts = [];
        for await (const chunk of incoming) parts.push(chunk);
        const body = parts.length ? Buffer.concat(parts) : undefined;
        if (command === "POST select") activeExecution = executionId;
        if (command === "POST step") {
          const { arm, index } = JSON.parse(body);
          positions.push([arm, index]);
          activeExecution = improvementStudyStepExecutionId(executionId, arm, index);
        }
        const response = await routes.get(command)(new Request(href, { method: incoming.method,
          headers: incoming.headers, body }), { params: Promise.resolve({ executionId }) });
        const bytes = Buffer.from(await response.arrayBuffer());
        if (command === "POST step" && dropReply && response.status === 201) {
          dropReply = false;
          outgoing.destroy();
        } else {
          outgoing.writeHead(response.status, Object.fromEntries(response.headers));
          outgoing.end(bytes);
        }
      } catch {
        outgoing.writeHead(500, { "content-type": "application/json" });
        outgoing.end("{}");
      }
    });
    api.listen(0, "127.0.0.1");
    await once(api, "listening");
    sub.after(() => stopWorker(api));
    const { archive, invoke: runPortable } = await extractPortableCli(sub);
    const invoke = async args => {
      const { code, stdout, stderr } = await runPortable(["optimize", ...args, "--json"], {
        OPEN_EVALS_URL: `http://127.0.0.1:${api.address().port}`, OPEN_EVALS_SESSION_FILE: sessionFile,
      });
      return { code, value: JSON.parse(stdout || stderr) };
    };
    const start = ["start", "--file", studyFile, "--out", outputFile];
    const status = ["status", "--run-id", executionId];
    assert.deepEqual(await invoke(start), { code: 1, value: { ok: false, error: "request_failed" } });
    assert.deepEqual(positions, [["beam", 0]]);
    assert.equal((await invoke(status)).value.state, "selected");
    await assert.rejects(stat(outputFile), { code: "ENOENT" });
    const resumeAt = inputs.length;
    await stopWorker(worker);
    worker = await startWorker();
    process.env.OPEN_EVALS_SYSTEM_ORIGIN = "http://127.0.0.1:" + worker.address().port;
    const recovered = await invoke(start);
    assert.equal(recovered.code, 0, JSON.stringify(recovered.value));
    assert.equal(recovered.value.state, "completed");
    assert.equal(recovered.value.artifactWrite, "created");
    assert.equal(recovered.value.decision, "winner");
    assert.deepEqual(positions, [["beam", 0], ["beam", 1], ["control", 0]]);
    assert.deepEqual(inputs.slice(resumeAt), [{ arm: "beam", input: "holdout" }, { arm: "control", input: "holdout" }]);
    assert.deepEqual(await readFile(outputFile), Buffer.from(await (await getStudy(executionId)).arrayBuffer()));
    assert.equal((await stat(outputFile)).mode & 0o777, 0o600);

    process.env.OPEN_EVALS_IMPROVEMENT_STUDY_GRANTS = "[]";
    const { artifactWrite, ...summary } = recovered.value;
    assert.deepEqual(await invoke(status), { code: 0, value: summary });
    assert.deepEqual(await invoke(start), { code: 0, value: { ...summary, artifactWrite: "unchanged" } });
    assert.equal(positions.length, 3);
    sub.diagnostic(`Portable optimizer archive ${createHash("sha256").update(await readFile(archive)).digest("hex")}; recovered study ${recovered.value.recordFingerprint}`);

    executionId = "00000000-0000-0000-0000-000000000057";
    process.env.OPEN_EVALS_IMPROVEMENT_STUDY_GRANTS = JSON.stringify([{ ...grant, executionId }]);
    await writeFile(studyFile, JSON.stringify({ ...draft, executionId, mode: "stepped", plan }));
    beforeHoldoutCall = async () => { throw Error("Worker lost the fixture reply"); };
    const unknown = await invoke(start);
    beforeHoldoutCall = undefined;
    assert.deepEqual(unknown, { code: 0, value: { executionId, state: "outcome_unknown", phase: "holdout", arm: "beam", index: 0 } });
    assert.deepEqual(await invoke(start), unknown);
    assert.equal(positions.length, 4);
    assert.equal(JSON.parse(await readFile(outputFile, "utf8")).fingerprint, recovered.value.recordFingerprint);
  });
});

test("a workspace scenario campaign claims once and prepares calibration artifacts from its scoped archive", { timeout: 120000 }, async t => {
  const workspaceId = "workspace-scenario", actorId = "operator-scenario";
  let auth = { authKind: "session", workspaceId, user: { id: actorId } };
  fixture.auth = async (role, scope) => {
    assert.ok(role === "admin" && scope === "evals:write" || role === "viewer" && scope === "evals:read");
    return auth;
  };
  const { state, transactionScope } = useCampaignStorage();
  const targets = ["fit-positive", "fit-negative", "holdout-positive", "holdout-negative"];
  const plan = buildScenarioCampaignPlan({ scenarios: [{ id: "hours", objective: "Check hours",
    simulator: { opening_intent: "Ask for hours", scripted_opening: "What are the hours?" },
    execution: { channel: "text", max_user_turns: 1 },
    evaluation: { severity: "S1", success_criteria: ["Confirm hours"] } }], requested: targets,
    judgeModel: "fixture-judge", targetInstructions: "Reply using the scenario conversation.", runtimeId: "eveRuntime",
    runtimeModuleSha256: "a".repeat(64), externalTarget: null, reservationBudgetMicrousd: 150, eveSessionReservationMicrousd: 10 });
  const reference = scenarioReference("hours-campaign", plan.sha256, 1);
  const request = { campaignId: reference.campaignId, bindingFingerprint: reference.bindingFingerprint, executionId: randomUUID() };
  const second = { ...request, executionId: randomUUID() };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let dispatches = 0;
  let calls = 0;
  const token = "local-workspace-scenario-fixture-token";
  const worker = createSystemWorker({ token, scenarioRegistry: { get(observed) {
    assert.deepEqual(observed, request);
    assert.equal(transactionScope.getStore(), undefined);
    assert.ok([...state.runs.values()].some(run => run.profile === "workspace-scenario-campaign-run-v1" &&
      run.key === request.executionId && run.status === "running"));
    dispatches++;
    return { reference, plan, createRuntime({ model, append }) {
      return { identity: { provider: "fixture" }, async call({ role, input }) {
        calls++;
        if (role === "planner") {
          started.resolve();
          await release.promise;
        }
        await append({ type: "eve-reservation", model, reserveMicrousd: 10 });
        let text = "Ask for hours";
        if (role === "target") text = model.endsWith("-positive") ? `Nine to five for ${model}` : `Hours unavailable for ${model}`;
        if (role === "judge") {
          const passed = input.transcript[1].content.startsWith("Nine to five");
          text = JSON.stringify({ passed, score: passed ? 100 : 0, rationale: "Checked hours", evidenceTurns: [2] });
        }
        return { text, requestId: `response-${calls}` };
      } };
    } };
  } } });
  worker.listen(0, "127.0.0.1");
  await once(worker, "listening");
  const grants = JSON.stringify([request, second].map(item => ({ ...item, workspaceId, actorId })));
  const env = { OPEN_EVALS_SYSTEM_ORIGIN: `http://127.0.0.1:${worker.address().port}`,
    OPEN_EVALS_SYSTEM_TOKEN: token, OPEN_EVALS_SCENARIO_CAMPAIGN_GRANTS: grants,
    OPEN_EVALS_ENGINE_ORIGIN: "", OPEN_EVALS_ENGINE_TOKEN: token };
  const previousEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    release.resolve();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise(resolve => worker.close(resolve));
  });
  const route = "http://example.invalid/api/v1/scenario-campaign-runs";
  const create = value => scenarioPost(new Request(route, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value) }));
  const load = executionId => scenarioGet(new Request(`${route}/${executionId}`), { params: Promise.resolve({ executionId }) });
  const calibration = (handler, endpoint, executionId, body) => handler(new Request(`${route}/${executionId}/${endpoint}`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body }),
    { params: Promise.resolve({ executionId }) });
  const review = (executionId, body) => calibration(scenarioReview, "calibration-review", executionId, body);
  const manifest = (executionId, input) => calibration(scenarioManifest, "calibration-manifest-row", executionId, JSON.stringify(input));
  const label = (executionId, input) => calibration(scenarioRow, "calibration-row", executionId, JSON.stringify(input));

  assert.equal((await create({ ...request, scenario: "override" })).status, 422);
  assert.equal((await create({ ...request, executionId: randomUUID() })).status, 403);
  auth = { ...auth, authKind: "api_key" };
  assert.equal((await create(request)).status, 403);
  auth = { ...auth, authKind: "session" };
  assert.equal(state.runs.size, 0);
  assert.equal((await claimWorkspaceImprovementRun({ ...request, workspaceId, actorId })).claimed, true);
  assert.equal((await load(request.executionId)).status, 404);

  const cli = await portableWorkspaceCli(t, "campaign", new Map([
    ["POST /api/v1/scenario-campaign-runs", scenarioPost],
    ["GET /api/v1/scenario-campaign-runs/:id", scenarioGet],
  ]));
  await cli.save("approved.json", request);
  const submit = ["run", "--file", cli.file("approved.json"), "--out", cli.file("archive.json")];
  assert.equal((await cli.cli(submit, 1, { OPEN_EVALS_SESSION_FILE: "" })).error, "campaign_session_required");
  assert.equal((await cli.cli([...submit, "--api-key", "project-key-fixture"], 1)).error, "unsupported_flag");
  const pending = cli.cli(submit);
  await Promise.race([started.promise, pending.then(value => assert.fail(JSON.stringify(value)))]);
  const retry = await create(request);
  assert.equal(retry.status, 202);
  assert.deepEqual(await retry.json(), { executionId: request.executionId, state: "running" });
  assert.deepEqual(await cli.cli(submit), { executionId: request.executionId, state: "running" });
  await assert.rejects(stat(cli.file("archive.json")), { code: "ENOENT" });
  assert.deepEqual(await cli.cli(["status", "--run-id", request.executionId]), { executionId: request.executionId, state: "running" });
  assert.equal((await cli.cli(["export", "--run-id", request.executionId, "--artifact-fingerprint", "0".repeat(64),
    "--out", cli.file("early.json")], 1)).error, "campaign_archive_not_completed");
  assert.equal((await review(request.executionId, "{}")).status, 409);
  release.resolve();
  const receipt = await pending;
  assert.equal(receipt.replayed, false);
  assert.equal(receipt.artifactWrite, "created");
  assert.equal((await stat(cli.file("archive.json"))).mode & 0o777, 0o600);
  const raw = await readFile(cli.file("archive.json"), "utf8");
  const archive = JSON.parse(raw);
  assert.equal(archive.schema, "open-evals-scenario-campaign-artifact-v2");
  assert.deepEqual((await replayScenarioCampaignArtifact(archive)).request, request);
  assert.deepEqual(archive.summary, { planned: 4, scored: 4, reservedMicrousd: 120 });
  assert.equal(receipt.fingerprint, archive.fingerprint);
  assert.deepEqual(receipt.summary, archive.summary);
  assert.equal((await load(request.executionId)).headers.get("Cache-Control"), "no-store");
  const savedRetry = await create(request);
  assert.equal(savedRetry.headers.get("X-Open-Evals-Replayed"), "true");
  assert.equal(await savedRetry.text(), raw);
  const replayed = await cli.cli(submit);
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.artifactWrite, "unchanged");
  assert.equal(dispatches, 1);
  assert.equal(calls, 12);
  const nonGraph = await trajectoryGet(new Request(`${route}/${request.executionId}/trajectory`), {
    params: Promise.resolve({ executionId: request.executionId }),
  });
  assert.equal(nonGraph.status, 200);
  assert.deepEqual(await nonGraph.json(), {
    schema: "open-evals-scenario-trajectory-cases-v2", sourceFingerprint: archive.fingerprint, nodes: [],
    cases: archive.results.map(({ runId, scenarioId }) => ({
      runId, scenarioId, turns: archive.events.filter(event => event.runId === runId && event.stage === "target" &&
        event.type === "completed").map(({ sequence }, index) => ({
        turn: index + 1, targetSequence: sequence, completeToolTraceNodeIds: [],
      })),
    })),
  });
  process.env.OPEN_EVALS_SCENARIO_CAMPAIGN_GRANTS = "[]";
  assert.equal(await (await load(request.executionId)).text(), raw);
  assert.equal((await create(request)).status, 403);
  const exportArgs = ["export", "--run-id", request.executionId, "--out", cli.file("export.json"), "--artifact-fingerprint"];
  assert.equal((await cli.cli([...exportArgs, "f".repeat(64)], 1)).error, "campaign_artifact_pin_mismatch");
  await assert.rejects(stat(cli.file("export.json")), { code: "ENOENT" });
  assert.equal((await cli.cli([...exportArgs, archive.fingerprint])).artifactWrite, "created");
  assert.equal(await readFile(cli.file("export.json"), "utf8"), raw);
  const offline = spawnSync(cli.executable, ["system", "verify", cli.file("export.json")], { ...cli.child, encoding: "utf8" });
  assert.equal(offline.status, 0, offline.stderr);
  assert.equal(JSON.parse(offline.stdout).fingerprint, archive.fingerprint);
  t.diagnostic("Portable archive " + createHash("sha256").update(await readFile(cli.archive)).digest("hex") +
    "; replayed campaign " + archive.fingerprint + "; dispatches " + dispatches);
  process.env.OPEN_EVALS_SCENARIO_CAMPAIGN_GRANTS = grants;
  auth = { ...auth, workspaceId: "other-workspace" };
  assert.equal((await load(request.executionId)).status, 404);
  const selection = { fingerprint: archive.fingerprint, runId: archive.results[0].runId };
  const selectionJson = JSON.stringify(selection);
  const labeledSelection = { ...selection, group: "validation-cohort" };
  assert.equal((await review(request.executionId, selectionJson)).status, 404);
  assert.equal((await manifest(request.executionId, labeledSelection)).status, 404);
  auth = { ...auth, workspaceId, user: { id: "different-operator" } };
  assert.equal((await load(request.executionId)).status, 404);
  assert.equal((await review(request.executionId, selectionJson)).status, 404);
  assert.equal((await label(request.executionId, { ...labeledSelection, reviews: [] })).status, 404);
  auth = { ...auth, user: { id: actorId }, authKind: "api_key" };
  assert.equal((await review(request.executionId, selectionJson)).status, 403);
  assert.equal((await manifest(request.executionId, labeledSelection)).status, 403);
  auth = { ...auth, authKind: "session" };
  assert.equal((await review("invalid", selectionJson)).status, 404);
  assert.equal((await review(request.executionId, '{"runId":"a","runId":"b"}')).status, 400);
  assert.equal((await review(request.executionId, JSON.stringify({ ...selection, extra: true }))).status, 422);
  assert.equal((await review(request.executionId, JSON.stringify({ ...selection, fingerprint: "0".repeat(64) }))).status, 422);
  assert.equal((await review(request.executionId, JSON.stringify({ ...selection, runId: "unknown" }))).status, 422);
  assert.equal((await review(request.executionId, selectionJson)).status, 503);

  const python = process.env.OPEN_EVALS_PYTHON ?? "python3";
  const pythonEnv = { PATH: process.env.PATH, OPEN_EVALS_ENGINE_TOKEN: token,
    PYTHONPATH: fileURLToPath(url("python/open_evals_engine/src")) };
  const engine = spawn(python, ["-P", "-B", "-m", "open_evals_engine", "serve", "--port", "0"],
    { env: pythonEnv, stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(engine, "exit");
  t.after(async () => { if (engine.exitCode === null && engine.signalCode === null) engine.kill(); await exited; });
  const ready = await Promise.race([once(engine.stdout, "data", { signal: AbortSignal.timeout(10_000) }),
    exited.then(() => { throw new Error("calibration worker exited before startup"); })]);
  const origin = /127\.0\.0\.1:\d+/.exec(String(ready[0]))?.[0];
  assert.ok(origin);
  process.env.OPEN_EVALS_ENGINE_ORIGIN = `http://${origin}`;
  process.env.OPEN_EVALS_SCENARIO_CAMPAIGN_GRANTS = "[]";

  const beforeReview = structuredClone(state);
  const nativeFetch = globalThis.fetch;
  const cliOrigin = "http://127.0.0.1:3216";
  const cliRequests = [];
  let sent;
  let forge;
  const reviewTransport = t.mock.method(globalThis, "fetch", async (endpoint, options) => {
    const target = new URL(endpoint);
    if (target.origin === cliOrigin) {
      const request = new Request(target, options);
      assert.equal(request.headers.get("cookie"), "session=calibration-local-fixture");
      assert.equal(request.redirect, "error");
      const match = /^\/api\/v1\/scenario-campaign-runs\/([^/]+)\/(calibration-row|calibration-manifest-row)$/.exec(target.pathname);
      assert.ok(match);
      cliRequests.push({ operation: match[2], body: await request.clone().json() });
      return (match[2] === "calibration-row" ? scenarioRow : scenarioManifest)(request,
        { params: Promise.resolve({ executionId: match[1] }) });
    }
    assert.equal(endpoint.origin, `http://${origin}`);
    assert.ok(["/v1/calibration/review-view", "/v1/calibration/manifest-row", "/v1/calibration/row"].includes(endpoint.pathname));
    assert.equal(transactionScope.getStore(), undefined);
    sent = JSON.parse(options.body);
    const response = await nativeFetch(endpoint, options);
    return forge ? Response.json(forge(await response.json())) : response;
  });
  const offlineArtifact = command => {
    const cli = spawnSync(python, ["-P", "-B", "-m", "open_evals_engine", command, "-"],
      { env: pythonEnv, input: JSON.stringify(sent), encoding: "utf8", timeout: 10000 });
    assert.equal(cli.status, 0, cli.stderr ?? String(cli.error));
    return JSON.parse(cli.stdout);
  };
  const response = await review(request.executionId, selectionJson);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const reviewRaw = await response.text();
  const view = JSON.parse(reviewRaw);
  assert.deepEqual(Object.keys(view).sort(), ["evidence", "evidence_sha256", "id", "schema"]);
  assert.equal(view.schema, "open-evals-calibration-review-view-v1");
  assert.match(view.id, /^scenario:[0-9a-f]{64}$/);
  assert.match(view.evidence_sha256, /^[0-9a-f]{64}$/);
  const judgeEvidence = archive.events.find(event => event.stage === "judge" && event.type === "invoked").input;
  assert.deepEqual(view.evidence, { input: "Check hours", output: judgeEvidence.transcript, rubric: JSON.stringify(judgeEvidence.rubric) });
  assert.deepEqual(sent, { id: view.id, evidence: view.evidence });
  assert.deepEqual(offlineArtifact("calibration-review-view"), view);

  forge = value => ({ ...value, observation: { score: 1 } });
  const rejected = await review(request.executionId, selectionJson);
  assert.equal(rejected.status, 502);
  assert.deepEqual(await rejected.json(), { error: "calibration_review_response_invalid" });
  assert.equal(reviewTransport.mock.callCount(), 2);
  forge = undefined;

  assert.equal((await manifest(request.executionId, { ...labeledSelection, memberId: "unknown" })).status, 422);
  assert.equal((await manifest(request.executionId, selection)).status, 422);
  assert.equal((await label(request.executionId, labeledSelection)).status, 422);
  const reserved = await manifest(request.executionId, labeledSelection);
  assert.equal(reserved.status, 200);
  assert.equal(reserved.headers.get("Cache-Control"), "no-store");
  const reservedRow = await reserved.json();
  assert.deepEqual(reservedRow, { id: view.id, group: labeledSelection.group, source_sha256: sent.source_sha256,
    evidence_sha256: view.evidence_sha256 });
  assert.match(reservedRow.source_sha256, /^[0-9a-f]{64}$/);
  assert.equal(sent.observation, null);
  assert.deepEqual(offlineArtifact("calibration-manifest-row"), reservedRow);

  const receipts = ["fixture-review-1", "fixture-review-2"].map((id, index) => ({
    id, reviewer: `fixture-reviewer-${index}`, role: "primary", label: "pass", score: 0.9,
    critical_failure: false, evidence_sha256: view.evidence_sha256,
  }));
  assert.equal((await label(request.executionId, { ...labeledSelection, reviews: [receipts[0], receipts[0]] })).status, 422);
  assert.equal((await label(request.executionId, { ...labeledSelection,
    reviews: [{ ...receipts[0], evidence_sha256: "0".repeat(64) }] })).status, 422);
  assert.equal((await label(request.executionId, { ...labeledSelection,
    reviews: [{ ...receipts[0], role: "adjudication" }] })).status, 422);
  const reviewedSelection = { ...labeledSelection, reviews: receipts };
  const joined = await label(request.executionId, reviewedSelection);
  assert.equal(joined.status, 200);
  assert.equal(joined.headers.get("Cache-Control"), "no-store");
  const row = await joined.json();
  assert.deepEqual(row, { ...reservedRow, reviews: receipts, instrument: sent.case.instrument,
    prediction: { ...sent.case.instrument, request_id: sent.case.observation.request_id, score: 1,
      evidence_sha256: view.evidence_sha256 } });
  assert.deepEqual(offlineArtifact("calibration-row"), row);
  const policyResponse = await label(request.executionId, { ...reviewedSelection, policy: true });
  assert.equal(policyResponse.status, 200);
  const policyRow = await policyResponse.json();
  assert.equal(policyRow.prediction.score, 1);
  assert.equal(policyRow.evidence_sha256, row.evidence_sha256);
  assert.equal(policyRow.source_sha256, row.source_sha256);
  assert.notEqual(policyRow.instrument.prompt_sha256, row.instrument.prompt_sha256);
  assert.equal((await label(request.executionId, { ...reviewedSelection, policy: true, memberId: "first" })).status, 422);
  forge = value => ({ ...value, source_sha256: "0".repeat(64) });
  const forgedManifest = await manifest(request.executionId, labeledSelection);
  assert.equal(forgedManifest.status, 502);
  assert.deepEqual(await forgedManifest.json(), { error: "calibration_row_response_invalid" });
  forge = value => ({ ...value, prediction: { ...value.prediction, score: 0 } });
  assert.equal((await label(request.executionId, reviewedSelection)).status, 502);
  forge = undefined;

  const armSelection = model => ({ fingerprint: archive.fingerprint, group: model,
    runId: archive.results.find(item => item.model === model).runId });
  const caseFor = model => ({ source: "scenario", executionId: request.executionId, selection: armSelection(model) });
  const reviewArm = async (model, reference) => {
    const { group, ...selection } = armSelection(model);
    const response = await review(request.executionId, JSON.stringify(selection));
    assert.equal(response.status, 200);
    const evidence = await response.json();
    const reviews = ["a", "b"].map(reviewer => ({ id: `${model}-review-${reviewer}`, reviewer: `reviewer-${reviewer}`,
      role: "primary", label: reference, score: reference === "pass" ? 1 : 0,
      critical_failure: false, evidence_sha256: evidence.evidence_sha256 }));
    return { ...caseFor(model), reviews };
  };
  const engineArtifact = async (operation, payload) => {
    const response = await nativeFetch(`http://${origin}/v1/calibration/${operation}`, { method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(payload) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const folder = await mkdtemp(join(tmpdir(), "open-evals-calibration-cli-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const session = join(folder, "session.cookie"), input = join(folder, "request.json");
  const fitFile = join(folder, "fit.json"), qualification = join(folder, "qualification.json");
  await writeFile(session, "session=calibration-local-fixture\n", { mode: 0o600 });
  const invoke = async args => {
    let stdout = "", stderr = "";
    const code = await runCli(["calibration", ...args, "--json"], {
      env: { ...pythonEnv, OPEN_EVALS_PYTHON: python, OPEN_EVALS_URL: cliOrigin, OPEN_EVALS_SESSION_FILE: session },
      stdout: value => { stdout += value; }, stderr: value => { stderr += value; },
    });
    return { code, result: JSON.parse(stdout || stderr) };
  };
  const fitDraft = { instrument: row.instrument, calibration: [
    { ...caseFor("fit-positive"), selection: labeledSelection, reviews: receipts }, await reviewArm("fit-negative", "fail"),
  ], holdout: [caseFor("holdout-positive"), caseFor("holdout-negative")],
  policy: { thresholds: [0.5, 0.9], minimum_labels_per_class: 1, minimum_class_coverage: 1,
    minimum_reference_coverage: 1, maximum_false_positive_rate: 0, maximum_false_negative_rate: 0, agreement_tolerance: 0 } };
  const fitArgs = ["fit", "--file", input, "--out", fitFile];
  await writeFile(input, JSON.stringify({ ...fitDraft, holdout: [{ ...fitDraft.holdout[0], reviews: [] }] }));
  assert.equal((await invoke(fitArgs)).result.error, "calibration_input_invalid");
  assert.deepEqual(cliRequests, []);
  await writeFile(input, JSON.stringify(fitDraft));
  const fitted = await invoke(fitArgs);
  assert.equal(fitted.code, 0, JSON.stringify(fitted.result));
  const fit = JSON.parse(await readFile(fitFile));
  assert.equal(fit.threshold, 0.9);
  assert.deepEqual(fitted.result, { decision: "pass", fingerprint: fit.fingerprint, artifactWrite: "created" });
  assert.deepEqual(cliRequests.map(item => [item.operation, item.body.group]), [
    ["calibration-manifest-row", "holdout-positive"], ["calibration-manifest-row", "holdout-negative"],
    ["calibration-row", "validation-cohort"], ["calibration-row", "fit-negative"],
  ]);
  assert.ok(cliRequests.slice(0, 2).every(item => !Object.hasOwn(item.body, "reviews")));
  const holdout = [await reviewArm("holdout-positive", "pass"), await reviewArm("holdout-negative", "fail")];
  const qualifyArgs = ["qualify", "--file", input, "--fit", fitFile, "--out", qualification];
  await writeFile(input, JSON.stringify({ fit_fingerprint: "0".repeat(64), holdout }));
  assert.equal((await invoke(qualifyArgs)).result.error, "calibration_fit_invalid");
  const editedFit = join(folder, "edited-fit.json");
  await writeFile(editedFit, JSON.stringify({ ...fit, threshold: 0.5 }));
  await writeFile(input, JSON.stringify({ fit_fingerprint: fit.fingerprint, holdout }));
  const editedArgs = qualifyArgs.map(value => value === fitFile ? editedFit : value);
  assert.equal((await invoke(editedArgs)).result.error, "calibration_engine_rejected");
  assert.equal(cliRequests.length, 4);
  const mismatched = { ...holdout[0], selection: { ...holdout[0].selection, group: "another-holdout-group" } };
  await writeFile(input, JSON.stringify({ fit_fingerprint: fit.fingerprint, holdout: [mismatched, holdout[1]] }));
  assert.equal((await invoke(qualifyArgs)).result.error, "calibration_holdout_mismatch");
  assert.deepEqual(cliRequests.slice(4).map(item => item.operation), ["calibration-manifest-row", "calibration-manifest-row"]);
  await writeFile(input, JSON.stringify({ fit_fingerprint: fit.fingerprint, holdout: [...holdout].reverse() }));
  const completed = await invoke(qualifyArgs);
  assert.equal(completed.code, 0, JSON.stringify(completed.result));
  const qualified = JSON.parse(await readFile(qualification));
  assert.deepEqual(completed.result, { decision: "pass", fingerprint: qualified.fingerprint, artifactWrite: "created" });
  assert.equal((await stat(fitFile)).mode & 0o777, 0o600);
  assert.equal((await stat(qualification)).mode & 0o777, 0o600);
  assert.equal(qualified.decision, "pass");
  assert.equal((await engineArtifact("verify", qualified)).verified, true);
  const labelSwap = { ...holdout[0], reviews: holdout[0].reviews.map(entry => ({ ...entry, label: "fail", score: 0 })) };
  await writeFile(input, JSON.stringify({ fit_fingerprint: fit.fingerprint, holdout: [labelSwap, holdout[1]] }));
  const blockingFile = join(folder, "blocked.json");
  const blocked = await invoke([...qualifyArgs.slice(0, -1), blockingFile]);
  assert.equal(blocked.code, 3, JSON.stringify(blocked.result));
  const deniedFit = JSON.parse(await readFile(blockingFile));
  assert.equal(blocked.result.fingerprint, deniedFit.fingerprint);
  assert.equal(deniedFit.decision, "inconclusive");
  assert.equal((await engineArtifact("verify", deniedFit)).verified, true);
  t.diagnostic(`CLI fit ${fit.fingerprint}; qualification ${qualified.fingerprint}; inconclusive ${deniedFit.fingerprint}`);

  await t.test("portable calibration issues blind packets and joins assigned reviewer exports to saved observations", async task => {
    let observationsRead = 0;
    const portable = await portableWorkspaceCli(task, "calibration", new Map([
      ["POST /api/v1/scenario-campaign-runs/:id/calibration-manifest-row", scenarioManifest],
      ["POST /api/v1/scenario-campaign-runs/:id/calibration-review", scenarioReview],
      ["POST /api/v1/scenario-campaign-runs/:id/calibration-row", (...args) => {
        observationsRead++;
        return scenarioRow(...args);
      }],
    ]));
    const command = (operation, input, output, args = [], expected = 0) => portable.cli([
      operation, "--file", portable.file(input), "--out", portable.file(output), ...args,
    ], expected, { OPEN_EVALS_PYTHON: python });
    const selection = ({ reviews: _reviews, ...source }) => source;
    const fitSources = fitDraft.calibration.map(selection);
    const holdoutSources = holdout.map(selection);
    const assignment = ["assigned-a", "assigned-b"].map(reviewer => ({ reviewer, role: "primary" }));
    async function issue(cohort, cases, labels) {
      const planFile = cohort + "-cohort.json";
      await portable.save(cohort + "-draft.json", { cohort_id: cohort, agreement_tolerance: 0, cases });
      const sealedReceipt = await command("cohort", cohort + "-draft.json", planFile);
      const sealed = await portable.read(planFile);
      assert.equal(sealedReceipt.planFingerprint, sealed.plan_fingerprint);
      assert.equal(sealedReceipt.caseCount, 2);
      assert.equal((await stat(portable.file(planFile))).mode & 0o777, 0o600);
      assert.ok(sealed.plan.rows.every(row => Object.keys(row).length === 4));
      const packets = [];
      const submissions = [];
      for (const [index, item] of cases.entries()) {
        const input = cohort + "-packet-draft-" + index + ".json";
        const output = cohort + "-packet-" + index + ".json";
        await portable.save(input, { ...sealed, cases: [item] });
        const receipt = await command("packet", input, output);
        assert.equal(receipt.caseCount, 1);
        const packet = await portable.read(output);
        assert.equal(packet.fingerprint, receipt.fingerprint);
        const [view] = packet.views;
        assert.deepEqual(Object.keys(view).sort(), ["evidence", "evidence_sha256", "id", "schema"]);
        assert.doesNotMatch(JSON.stringify(view), /fixture-judge|response-\d+|reservation|observation|verdict/);
        assert.equal(view.id, sealed.plan.rows.find(row => row.group === item.selection.group).id);
        packets.push({ packet, expected_packet_fingerprint: receipt.fingerprint, assignments: assignment });
        for (const { reviewer, role } of assignment) {
          submissions.push({ schema: "open-evals-reference-review-submission-v1", plan_fingerprint: sealed.plan_fingerprint,
            packet_fingerprint: receipt.fingerprint, reviews: { [view.id]: [{
              id: `${cohort}-${index}-${reviewer}`, reviewer, role, label: labels[index], score: Number(labels[index] === "pass"),
              critical_failure: false, evidence_sha256: view.evidence_sha256,
            }] } });
        }
      }
      const collected = { ...sealed, packets, submissions };
      await portable.save(cohort + "-submissions.json", collected);
      return collected;
    }
    const issuedFit = await issue("fit", fitSources, ["pass", "fail"]);
    const { plan, plan_fingerprint } = issuedFit;
    await portable.save("changed-plan.json", { plan, plan_fingerprint: "f".repeat(64), cases: fitSources });
    const beforeInvalid = portable.requestCount();
    assert.equal((await command("packet", "changed-plan.json", "invalid.json", [], 1)).error,
      "calibration_reference_plan_pin_mismatch");
    assert.equal(portable.requestCount(), beforeInvalid);
    await portable.save("wrong-packet-case.json", { plan, plan_fingerprint, cases: [holdoutSources[0]] });
    assert.equal((await command("packet", "wrong-packet-case.json", "invalid.json", [], 1)).error,
      "calibration_reference_case_mismatch");
    assert.equal(portable.requestCount(), beforeInvalid + 1);
    await assert.rejects(stat(portable.file("invalid.json")), { code: "ENOENT" });

    await portable.save("fit-from-packets.json", { ...fitDraft, calibration: fitSources });
    const swapped = structuredClone(issuedFit);
    Object.values(swapped.submissions[0].reviews)[0][0].reviewer = "outside-assignment";
    await portable.save("wrong-roster.json", swapped);
    const beforeRoster = portable.requestCount();
    assert.equal((await command("fit", "fit-from-packets.json", "invalid.json",
      ["--review-submissions", portable.file("wrong-roster.json")], 1)).error, "calibration_engine_rejected");
    assert.equal(portable.requestCount(), beforeRoster);
    const packetFit = await command("fit", "fit-from-packets.json", "packet-fit.json",
      ["--review-submissions", portable.file("fit-submissions.json")]);
    const fitArtifact = await portable.read("packet-fit.json");
    assert.equal(packetFit.fingerprint, fitArtifact.fingerprint);
    assert.equal(fitArtifact.threshold, fit.threshold);
    const issuedHoldout = await issue("holdout", holdoutSources, ["pass", "fail"]);
    assert.deepEqual(fitArtifact.plan.holdout_manifest, issuedHoldout.plan.rows);
    await portable.save("holdout-from-packets.json", { fit_fingerprint: packetFit.fingerprint, holdout: holdoutSources });
    const packetQualification = await command("qualify", "holdout-from-packets.json", "packet-qualification.json",
      ["--fit", portable.file("packet-fit.json"), "--review-submissions", portable.file("holdout-submissions.json")]);
    const artifact = await portable.read("packet-qualification.json");
    assert.equal(artifact.fingerprint, packetQualification.fingerprint);
    assert.equal(artifact.decision, "pass");
    const verified = spawnSync(portable.executable, ["engine", "calibration-verify", portable.file("packet-qualification.json")],
      { ...portable.child, env: { ...portable.child.env, OPEN_EVALS_PYTHON: python }, encoding: "utf8" });
    assert.equal(verified.status, 0, verified.stderr);
    assert.deepEqual(JSON.parse(verified.stdout), { verified: true, fingerprint: artifact.fingerprint, decision: "pass" });

    function sealReview(operation, request) {
      const native = spawnSync(portable.executable, ["engine", "calibration-reference-" + operation, "-"],
        { ...portable.child, env: { ...portable.child.env, OPEN_EVALS_PYTHON: python },
          input: JSON.stringify(request), encoding: "utf8" });
      assert.equal(native.status, 0, native.stderr);
      return JSON.parse(native.stdout);
    }

    async function stageIntake(name, issued) {
      const primary = structuredClone(issued);
      const [packet] = primary.packets;
      const [view] = packet.packet.views;
      const reviewer = "assigned-adjudicator";
      packet.assignments = [...packet.assignments, { reviewer, role: "adjudication" }];
      const [agreed] = primary.submissions[0].reviews[view.id];
      const [dissent] = primary.submissions[1].reviews[view.id];
      dissent.label = agreed.label === "pass" ? "fail" : "pass";
      dissent.score = 1 - agreed.score;
      const { submissions: _submissions, ...roster } = primary;
      primary.expected_assignment_fingerprint = sealReview("assignments", roster).fingerprint;
      const planned = sealReview("adjudication-plan", primary);
      assert.equal(planned.packets.length, 1);
      const [adjudication] = planned.packets;
      assert.equal(adjudication.reviewer, reviewer);
      assert.deepEqual(adjudication.packet.views, [view]);
      const intake = { primary, expected_adjudication_fingerprint: planned.fingerprint,
        submissions: [{ schema: "open-evals-reference-review-submission-v1",
          plan_fingerprint: adjudication.packet.plan_fingerprint, packet_fingerprint: adjudication.packet.fingerprint,
          reviews: { [view.id]: [{ ...agreed, id: name + "-adjudication", reviewer, role: "adjudication" }] } }] };
      await portable.save(name + "-intake.json", intake);
      return intake;
    }

    const stagedFit = await stageIntake("staged-fit", issuedFit);
    const invalidStage = structuredClone(stagedFit);
    invalidStage.expected_adjudication_fingerprint = "0".repeat(64);
    await portable.save("invalid-adjudication.json", invalidStage);
    const beforeStage = portable.requestCount();
    assert.equal((await command("fit", "fit-from-packets.json", "invalid-adjudication-output.json",
      ["--review-submissions", portable.file("invalid-adjudication.json")], 1)).error, "calibration_engine_rejected");
    assert.equal(portable.requestCount(), beforeStage);
    await assert.rejects(stat(portable.file("invalid-adjudication-output.json")), { code: "ENOENT" });

    await portable.save("wrong-fit-cohort.json", { ...fitDraft, calibration: [holdoutSources[0], fitSources[1]] });
    const observationsBeforeMismatch = observationsRead;
    assert.equal((await command("fit", "wrong-fit-cohort.json", "wrong-fit-output.json",
      ["--review-submissions", portable.file("staged-fit-intake.json")], 1)).error, "calibration_reference_case_mismatch");
    assert.equal(portable.requestCount(), beforeStage + 4);
    assert.equal(observationsRead, observationsBeforeMismatch);
    await assert.rejects(stat(portable.file("wrong-fit-output.json")), { code: "ENOENT" });

    await command("fit", "fit-from-packets.json", "staged-fit.json",
      ["--review-submissions", portable.file("staged-fit-intake.json")]);
    const completedFit = await portable.read("staged-fit.json");
    assert.equal(completedFit.threshold, fitArtifact.threshold);
    assert.ok(completedFit.references.some(row => row.resolution.source_judgment_ids.includes("staged-fit-adjudication")));
    await stageIntake("staged-holdout", issuedHoldout);
    await portable.save("staged-holdout-request.json", { fit_fingerprint: completedFit.fingerprint, holdout: holdoutSources });
    await command("qualify", "staged-holdout-request.json", "staged-qualification.json",
      ["--fit", portable.file("staged-fit.json"), "--review-submissions", portable.file("staged-holdout-intake.json")]);
    const completedQualification = await portable.read("staged-qualification.json");
    assert.equal(completedQualification.decision, "pass");
    assert.ok(completedQualification.references.some(row =>
      row.resolution.source_judgment_ids.includes("staged-holdout-adjudication")));
    const replay = spawnSync(portable.executable, ["engine", "calibration-verify", portable.file("staged-qualification.json")],
      { ...portable.child, env: { ...portable.child.env, OPEN_EVALS_PYTHON: python }, encoding: "utf8" });
    assert.equal(replay.status, 0, replay.stderr);
    assert.deepEqual(JSON.parse(replay.stdout), { verified: true, fingerprint: completedQualification.fingerprint, decision: "pass" });
    task.diagnostic(`Staged adjudication fit ${completedFit.fingerprint}; qualified ${completedQualification.fingerprint}`);
    task.diagnostic(`Portable calibration archive ${createHash("sha256").update(await readFile(portable.archive)).digest("hex")}; comparison ${artifact.fingerprint}; threshold ${fitArtifact.threshold}`);
  });
  reviewTransport.mock.restore();
  assert.equal(calls, 12);
  assert.deepEqual(state, beforeReview);
  assert.equal(await (await load(request.executionId)).text(), raw);
  process.env.OPEN_EVALS_SCENARIO_CAMPAIGN_GRANTS = grants;

  const transport = t.mock.method(globalThis, "fetch", async () => new Response(raw, { headers: { "Content-Type": "application/json" } }));
  assert.equal((await create(second)).status, 502);
  assert.deepEqual(await (await load(second.executionId)).json(), { executionId: second.executionId, state: "outcome_unknown" });
  assert.equal((await review(second.executionId, selectionJson)).status, 409);
  assert.equal((await create(second)).status, 409);
  assert.equal(transport.mock.callCount(), 1);
  const stored = [...state.events.values()].find(event => event.type === "scenario_campaign.settled" && event.payload.artifactJson === raw);
  stored.payload.artifactJson += " ";
  assert.equal((await load(request.executionId)).status, 409);
  assert.equal((await review(request.executionId, selectionJson)).status, 409);
});

test("workspace Decisions calibration reserves stage cohorts and preserves missing fallback observations", { timeout: 60000 }, async t => {
  const scope = { workspaceId: randomUUID(), actorId: randomUUID() };
  const other = { workspaceId: randomUUID(), actorId: randomUUID() };
  const session = { authKind: "session", workspaceId: scope.workspaceId, user: { id: scope.actorId } };
  let auth = session;
  fixture.auth = async (role, permission) => {
    assert.deepEqual([role, permission], ["viewer", "evals:read"]);
    return auth;
  };
  const postgres = process.env.SCENARIO_STUDY_TEST_DATABASE_URL;
  const snapshot = postgres ? await useScenarioStudyPostgres(t, postgres, [scope, other], fixture)
    : (() => { const { state } = useCampaignStorage(); return () => structuredClone(state); })();
  const models = ["fit-pass", "fit-fail", "holdout-pass", "holdout-fail", "failed-pass"];
  const primary = "fixture-decisions", fallback = "fixture-fallback", planner = "fixture-driver", voter = "fixture-voter";
  const settings = {
    scenarios: [{ id: "schedule", objective: "Confirm the meeting status",
      simulator: { opening_intent: "Ask for a status", scripted_opening: "Is the meeting confirmed?" },
      execution: { channel: "text", max_user_turns: 1 },
      evaluation: { severity: "S1", threshold: 0.8, success_criteria: ["Confirm the meeting status"] } }],
    requested: models, judgeModel: primary, stageModels: { planner, navigator: planner },
    runtimeId: "scenarioRuntime", runtimeModuleSha256: "9".repeat(64),
    runtimeDecisionsJudge: { model: primary, minimumConfidence: 0.85, fallbackModel: fallback },
    runtimeCallReservations: Object.fromEntries([primary, fallback, planner, voter, ...models].map(model => [model, 5])),
    targetInstructions: "Give the status.", reservationBudgetMicrousd: 250, externalTarget: null,
  };
  const createRuntime = ({ model }) => ({
    identity: { model, provider: model === primary ? "openai-decisions" : "fixture-sdk" },
    async call({ role, input }) {
      const requestId = randomUUID();
      if (model === primary) {
        const direct = input.transcript[1].content === "holdout-pass";
        return { decisions: { type: "decisions-usage", model, requestId, inputTokens: 17, outputTokens: 0,
          passProbability: direct ? 0.99 : 0.5, evidenceConfidence: 0.99, selectedTurn: 2 } };
      }
      if (role === "judge") {
        if (model === fallback && input.transcript[1].content === "failed-pass") throw new Error("Fixture fallback unavailable");
        const passed = input.transcript[1].content.endsWith("-pass");
        return { requestId, usage: [{ inputTokens: 12, outputTokens: 3 }],
          text: JSON.stringify({ passed, score: passed ? 100 : 0, rationale: "Private fixture grade", evidenceTurns: [2] }) };
      }
      return { requestId, text: role === "target" ? model : "Ask about the status." };
    },
  });
  async function persistCampaign(campaignId, plan) {
    const reference = scenarioReference(campaignId, plan.sha256, 1);
    const request = { campaignId, bindingFingerprint: reference.bindingFingerprint, executionId: randomUUID() };
    const claim = await claimWorkspaceScenarioCampaignRun({ ...scope, ...request });
    assert.ok(claim.claimed);
    const events = [];
    const { results } = await executeScenarioCampaign(plan, {
      append: event => { events.push(event); }, concurrency: 1, signal: AbortSignal.timeout(5000), createRuntime,
    });
    const artifact = await buildScenarioCampaignArtifact(request, reference, plan, events, results);
    await settleWorkspaceScenarioCampaignRun(scope, request, claim.token, JSON.stringify(artifact));
    return { request, artifact };
  }
  const { request, artifact } = await persistCampaign("schedule", buildScenarioCampaignPlan(settings));
  const { results, events } = artifact;
  assert.equal(artifact.summary.scored, models.length - 1);
  assert.equal(results.find(entry => entry.model === "failed-pass").status, "infrastructure_error");
  assert.equal(events.filter(event => event.type === "scenario-decisions-fallback").length, 3);
  const council = await persistCampaign("schedule-council", buildScenarioCampaignPlan({
    ...settings, requested: ["failed-pass"], council: [{ id: "first", model: voter }, { id: "second", model: voter }],
  }));
  assert.equal(council.artifact.results[0].status, "infrastructure_error");

  const token = "workspace-decisions-stage-test-token";
  const python = process.env.OPEN_EVALS_PYTHON ?? "python3.12";
  const pythonPath = fileURLToPath(url("python/open_evals_engine/src"));
  const engine = spawn(python, ["-P", "-B", "-m", "open_evals_engine", "serve", "--port", "0",
    "--system-verifier", fileURLToPath(url("apps/cli/bin/open-evals.mjs"))], {
    env: { PATH: process.env.PATH, OPEN_EVALS_ENGINE_TOKEN: token, PYTHONPATH: pythonPath },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(engine, "exit");
  t.after(async () => { if (engine.exitCode === null && engine.signalCode === null) engine.kill(); await exited; });
  const [ready] = await Promise.race([once(engine.stdout, "data", { signal: AbortSignal.timeout(10000) }),
    exited.then(() => { throw new Error("Calibration worker exited before startup"); })]);
  const address = /127\.0\.0\.1:\d+/.exec(String(ready))?.[0];
  assert.ok(address);
  const origin = "http://" + address;
  const systemToken = "workspace-decisions-stage-system-test-token";
  const system = createSystemWorker({ token: systemToken, scenarioRegistry: {
    get: () => assert.fail("Stage evidence replay must not dispatch a campaign"),
  } });
  system.listen(0, "127.0.0.1");
  await once(system, "listening");
  t.after(() => new Promise(resolve => { system.closeAllConnections(); system.close(resolve); }));
  const systemOrigin = `http://127.0.0.1:${system.address().port}`;
  const environment = { OPEN_EVALS_ENGINE_ORIGIN: origin, OPEN_EVALS_ENGINE_TOKEN: token,
    OPEN_EVALS_SYSTEM_ORIGIN: systemOrigin, OPEN_EVALS_SYSTEM_TOKEN: systemToken,
    OPEN_EVALS_PYTHON: python, PYTHONPATH: pythonPath };
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const nativeFetch = globalThis.fetch;
  const transport = t.mock.method(globalThis, "fetch", (endpoint, options) => {
    const url = new URL(endpoint);
    const collection = url.pathname === "/v1/scenario-campaign-runs/studies/collect";
    assert.equal(url.origin, collection ? systemOrigin : origin);
    assert.equal(options.headers.Authorization, `Bearer ${collection ? systemToken : token}`);
    return nativeFetch(endpoint, options);
  });

  const select = (handler, suffix, input, executionId = request.executionId) => handler(new Request(
    `http://example.invalid/api/v1/scenario-campaign-runs/${executionId}${suffix}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  }), { params: Promise.resolve({ executionId }) });
  const stage = { kind: "fallback", provider: "fixture-sdk" };
  const cases = Object.fromEntries(results.map(entry => [entry.model, { source: "scenario", executionId: request.executionId,
    selection: { fingerprint: artifact.fingerprint, runId: entry.runId, group: entry.model, stage } }]));
  const before = await snapshot();
  const selected = cases["fit-pass"].selection;
  const denied = transport.mock.callCount();
  for (const [as, status] of [[{ workspaceId: other.workspaceId }, 404], [{ user: { id: other.actorId } }, 404], [{ authKind: "api_key" }, 403]]) {
    auth = { ...session, ...as };
    assert.equal((await select(scenarioManifest, "/calibration-manifest-row", selected)).status, status);
    assert.equal((await select(scenarioRow, "/calibration-row", { ...selected, reviews: [] })).status, status);
  }
  auth = session;
  for (const invalid of [{ ...selected, policy: true }, { ...selected, stage: { kind: "fallback" } },
    { ...selected, stage: { ...stage, provider: "wrong-provider" } }]) {
    assert.equal((await select(scenarioManifest, "/calibration-manifest-row", invalid)).status, 422);
  }
  assert.equal(transport.mock.callCount(), denied);

  const portable = await portableWorkspaceCli(t, "calibration", new Map([
    ["POST /api/v1/scenario-campaign-runs/:id/calibration-manifest-row", scenarioManifest],
    ["POST /api/v1/scenario-campaign-runs/:id/calibration-review", scenarioReview],
    ["POST /api/v1/scenario-campaign-runs/:id/calibration-row", scenarioRow],
  ]));
  const run = (command, input, output, options = [], expected = 0) => portable.cli(
    [command, "--file", portable.file(input), "--out", portable.file(output), ...options], expected, { OPEN_EVALS_PYTHON: python });
  await portable.save("cohort-input.json", { cohort_id: "fallback-holdout", agreement_tolerance: 0,
    cases: [cases["holdout-pass"], cases["holdout-fail"]] });
  assert.equal((await run("cohort", "cohort-input.json", "cohort.json")).caseCount, 2);
  const cohort = await portable.read("cohort.json");
  await portable.save("packet-input.json", { ...cohort, cases: [cases["holdout-pass"]] });
  assert.equal((await run("packet", "packet-input.json", "packet.json")).caseCount, 1);
  const packet = await portable.read("packet.json");
  const [view] = packet.views;
  assert.deepEqual(Object.keys(view).sort(), ["evidence", "evidence_sha256", "id", "schema"]);
  assert.doesNotMatch(JSON.stringify(view), /fixture-sdk|fixture-decisions|Private fixture grade|source_sha256/);
  const missingReservation = cohort.plan.rows.find(row => row.group === "holdout-pass");
  assert.equal(missingReservation.evidence_sha256, view.evidence_sha256);
  assert.equal(missingReservation.id, view.id);

  async function reviewed(model) {
    const item = cases[model];
    const { fingerprint, runId } = item.selection;
    const reply = await select(scenarioReview, "/calibration-review", { fingerprint, runId });
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get("Cache-Control"), "no-store");
    const { evidence_sha256 } = await reply.json();
    const passed = model.endsWith("-pass");
    return { ...item, reviews: ["first", "second"].map(reviewer => ({
      id: `${model}-${reviewer}`, reviewer, role: "primary", label: passed ? "pass" : "fail",
      score: Number(passed), critical_failure: false, evidence_sha256,
    })) };
  }
  const fitCases = [await reviewed("fit-pass"), await reviewed("fit-fail")];
  const holdout = [await reviewed("holdout-pass"), await reviewed("holdout-fail")];
  const response = await select(scenarioRow, "/calibration-row", { ...selected, reviews: fitCases[0].reviews });
  assert.equal(response.status, 200);
  const original = await response.json();
  assert.equal(original.instrument.model, fallback);
  assert.equal(original.prediction.score, 1);
  const missingRow = await select(scenarioRow, "/calibration-row", { ...holdout[0].selection, reviews: holdout[0].reviews });
  assert.equal(missingRow.status, 200);
  const { prediction, instrument, reviews, ...reserved } = await missingRow.json();
  assert.equal(prediction, null);
  assert.deepEqual(instrument, original.instrument);
  assert.deepEqual(reserved, missingReservation);
  assert.deepEqual(reviews, holdout[0].reviews);

  const failed = await reviewed("failed-pass");
  const failedSelection = failed.selection;
  const failedFallbackResponse = await select(scenarioRow, "/calibration-row", { ...failedSelection, reviews: failed.reviews });
  assert.equal(failedFallbackResponse.status, 200);
  const failedFallback = await failedFallbackResponse.json();
  assert.equal(failedFallback.prediction, null);
  assert.deepEqual(failedFallback.instrument, original.instrument);
  assert.equal(failedFallback.evidence_sha256, failed.reviews[0].evidence_sha256);
  const failedPrimaryResponse = await select(scenarioRow, "/calibration-row",
    { ...failedSelection, reviews: failed.reviews, stage: { kind: "primary" } });
  assert.equal(failedPrimaryResponse.status, 200);
  const failedPrimary = await failedPrimaryResponse.json();
  assert.equal(failedPrimary.prediction.score, null);
  assert.match(failedPrimary.prediction.request_id, /^receipt:[a-f0-9]{64}$/);
  assert.equal(failedPrimary.evidence_sha256, failedFallback.evidence_sha256);
  assert.notEqual(failedPrimary.source_sha256, failedFallback.source_sha256);
  const { stage: omitted, ...whole } = failedSelection;
  assert.equal((await select(scenarioManifest, "/calibration-manifest-row", whole)).status, 422);

  const councilSelection = { fingerprint: council.artifact.fingerprint, runId: council.artifact.results[0].runId };
  const councilSelect = (handler, suffix, payload) => select(handler, suffix, { ...councilSelection, ...payload }, council.request.executionId);
  const councilReview = await councilSelect(scenarioReview, "/calibration-review", {});
  assert.equal(councilReview.status, 200, await councilReview.clone().text());
  const councilView = await councilReview.json();
  assert.deepEqual(Object.keys(councilView).sort(), ["evidence", "evidence_sha256", "id", "schema"]);
  assert.doesNotMatch(JSON.stringify(councilView), /fixture-voter|Private fixture grade|receipt:/);
  const councilReviews = failed.reviews.map(receipt => ({ ...receipt, evidence_sha256: councilView.evidence_sha256 }));
  const councilOptions = { group: "council-failure", stage: { kind: "primary" } };
  const councilManifest = await councilSelect(scenarioManifest, "/calibration-manifest-row", councilOptions);
  assert.equal(councilManifest.status, 200, await councilManifest.clone().text());
  const councilPrimary = await councilSelect(scenarioRow, "/calibration-row", { ...councilOptions, reviews: councilReviews });
  assert.equal(councilPrimary.status, 200, await councilPrimary.clone().text());
  const councilRow = await councilPrimary.json();
  assert.equal(councilRow.prediction.score, null);
  const { receipt } = council.artifact.events.find(event => event.type === "scenario-decisions-receipt" && event.judgeRole === null);
  const alias = createHash("sha256").update(JSON.stringify(["openai-decisions", receipt.requestId])).digest("hex");
  assert.equal(councilRow.prediction.request_id, "receipt:" + alias);
  assert.equal(councilRow.evidence_sha256, (await councilManifest.json()).evidence_sha256);
  assert.equal(councilRow.evidence_sha256, councilView.evidence_sha256);

  const policy = { thresholds: [0.5], minimum_labels_per_class: 1, minimum_class_coverage: 1, minimum_reference_coverage: 1,
    maximum_false_positive_rate: 0, maximum_false_negative_rate: 0, agreement_tolerance: 0 };
  await portable.save("fit-input.json", { instrument, policy, calibration: fitCases,
    holdout: [cases["holdout-pass"], cases["holdout-fail"], cases["failed-pass"]] });
  const fit = await run("fit", "fit-input.json", "fit.json");
  assert.equal(fit.decision, "pass");
  const wrongStage = { ...holdout[0], selection: { ...holdout[0].selection, stage: { kind: "primary" } } };
  await portable.save("wrong-stage.json", { fit_fingerprint: fit.fingerprint, holdout: [wrongStage, holdout[1], failed] });
  assert.equal((await run("qualify", "wrong-stage.json", "rejected.json", ["--fit", portable.file("fit.json")], 1)).error,
    "calibration_holdout_mismatch");
  await portable.save("qualify-input.json", { fit_fingerprint: fit.fingerprint, holdout: [...holdout, failed] });
  const qualification = await run("qualify", "qualify-input.json", "qualified.json", ["--fit", portable.file("fit.json")], 3);
  assert.equal(qualification.decision, "inconclusive");
  const proof = await portable.read("qualified.json");
  assert.equal(proof.holdout_rows.find(row => row.id === view.id).prediction, null);
  assert.equal(proof.holdout_rows.find(row => row.id === failedFallback.id).prediction, null);
  assert.equal((await stat(portable.file("qualified.json"))).mode & 0o777, 0o600);
  const replay = await nativeFetch(origin + "/v1/calibration/verify", { method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(proof) });
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { verified: true, fingerprint: qualification.fingerprint, decision: "inconclusive" });
  assert.deepEqual(await snapshot(), before);

  const proofDirectory = new URL("../../docs/results/2026/11-26/decisions-stage-qualification/", import.meta.url);
  const release = JSON.parse(await readFile(new URL("release-request.json", proofDirectory), "utf8"));
  const target = Object.keys(release.comparisons)[0];
  const { sources, ...study } = release.comparisons[target].record;
  for (const arm of Object.values(sources)) {
    const saved = await claimWorkspaceScenarioCampaignRun({ ...scope, ...arm.request });
    assert.equal(saved.claimed, true);
    await settleWorkspaceScenarioCampaignRun(scope, arm.request, saved.token, JSON.stringify(arm));
  }
  const saved = await snapshot();
  const compare = await collectStudyPost(new Request("http://example.invalid/api/v1/scenario-campaign-runs/studies/collect", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      plan: study.plan, expectedPlanFingerprint: study.planFingerprint, calibration: release.comparisons[target].calibration,
    }),
  }));
  assert.equal(compare.status, 200, await compare.clone().text());
  const collected = await compare.json();
  assert.deepEqual(collected, study);
  const check = await releaseEvidencePost(new Request("http://example.invalid/api/v1/release-evidence/check", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      ...release, comparisons: { [target]: { ...release.comparisons[target], record: collected } },
    }),
  }), { params: Promise.resolve({ operation: "check" }) });
  assert.equal(check.status, 200, await check.clone().text());
  const report = await check.json();
  assert.deepEqual(report, JSON.parse(await readFile(new URL("release-report.json", proofDirectory), "utf8")));
  assert.equal(report.decision, "pass");
  assert.deepEqual(await snapshot(), saved);

  t.diagnostic(JSON.stringify({ cohortFingerprint: cohort.plan_fingerprint, fitFingerprint: fit.fingerprint,
    qualificationFingerprint: qualification.fingerprint, decision: qualification.decision, releaseFingerprint: report.fingerprint,
    releaseDecision: report.decision, storage: postgres ? "postgresql" : "fixture",
    verifiedCouncilAbstention: councilRow.prediction.request_id,
    storageUnchanged: true, unauthorizedReadsDispatched: false }));
});

test("workspace trajectory gates replay the actor's saved graph and expose only scoped metadata", { timeout: 30000 }, async t => {
  const scope = { workspaceId: "workspace-trajectory", actorId: "operator-trajectory" };
  let auth = { authKind: "session", workspaceId: scope.workspaceId, user: { id: scope.actorId } };
  fixture.auth = async (role, access) => {
    assert.ok((role === "admin" && access === "evals:write") || (role === "viewer" && access === "evals:read"));
    return auth;
  };
  const { state, transactionScope } = useCampaignStorage();
  const graph = { schema: "open-evals-system-plan-v3", id: "fixture-system", concurrency: 1,
    nodes: [{ id: "answer", kind: "agent", provider: "fixture", model: "fixture", adapter: "fixture",
      instructions: "private-instructions", receiveInput: true, dependsOn: [], reads: [], output: { type: "string" },
      toolEvidence: { argumentPaths: [{ tool: "lookup", paths: [["topics", 0]] }] } }],
    outputs: ["answer"], checks: [{ id: "reply", severity: "required", kind: "equals",
      source: { kind: "node_output", node: "answer", path: [] }, expected: "private-reply" }] };
  const campaign = buildScenarioCampaignPlan({ scenarios: [{ id: "hours", objective: "private-objective",
    simulator: { opening_intent: "Ask for hours", scripted_opening: "private-opening" },
    execution: { channel: "text", max_user_turns: 2 },
    evaluation: { severity: "S1", success_criteria: ["Find the hours"] } }], requested: [graph.id],
    judgeModel: "fixture-judge", targetInstructions: "private-target", runtimeId: "eveRuntime",
    runtimeModuleSha256: "c".repeat(64), externalTarget: { kind: "system", module: "fixture.mjs", plan: graph },
    externalTargetModuleSha256: "d".repeat(64), reservationBudgetMicrousd: 40, eveSessionReservationMicrousd: 10 });
  const reference = scenarioReference("tool-campaign", campaign.sha256, 1);
  const draft = { campaignId: reference.campaignId, bindingFingerprint: reference.bindingFingerprint, executionId: randomUUID() };
  const pending = { ...draft, executionId: randomUUID() };
  let graphCalls = 0, runtimeCalls = 0;
  const token = "local-workspace-trajectory-fixture-token";
  const worker = createSystemWorker({ token, scenarioRegistry: { get(request) {
    assert.deepEqual(request, draft);
    assert.equal(transactionScope.getStore(), undefined);
    return { reference, plan: campaign, createRuntime({ model, append }) {
      return { identity: { provider: "fixture" }, async call({ role }) {
        runtimeCalls++;
        await append({ type: "eve-reservation", model, reserveMicrousd: 10 });
        const text = role === "judge" ? JSON.stringify({ passed: true, score: 100, rationale: "private-verdict",
          evidenceTurns: [4] }) : "Continue";
        return { text, requestId: randomUUID() };
      } };
    }, targetDriver: { async runSystemNode({ node, evidence }) {
      graphCalls++;
      const { provider, model, adapter } = node;
      const complete = evidence.input.transcript.length === 1;
      return { provider, model, adapter, requestId: randomUUID(), output: "private-reply",
        toolTrace: { complete, calls: [{ id: randomUUID(), tool: "lookup",
          arguments: [{ path: ["topics", 0], value: "private-topic" }] }] } };
    } } };
  } } });
  worker.listen(0, "127.0.0.1");
  await once(worker, "listening");
  const env = { OPEN_EVALS_SYSTEM_ORIGIN: `http://127.0.0.1:${worker.address().port}`,
    OPEN_EVALS_SYSTEM_TOKEN: token, OPEN_EVALS_SCENARIO_CAMPAIGN_GRANTS: JSON.stringify([{ ...scope, ...draft }]) };
  const previousEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    if (worker.listening) await new Promise(resolve => worker.close(resolve));
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const route = "http://example.invalid/api/v1/scenario-campaign-runs";
  const started = await scenarioPost(new Request(route, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(draft) }));
  assert.equal(started.status, 201);
  const raw = await started.text();
  const artifact = JSON.parse(raw);
  assert.equal(artifact.results[0].passed, true);
  assert.equal(graphCalls, 2);
  assert.equal(runtimeCalls, 3);
  assert.equal((await claimWorkspaceScenarioCampaignRun({ ...scope, ...pending })).claimed, true);
  await new Promise(resolve => worker.close(resolve));
  delete process.env.OPEN_EVALS_SYSTEM_ORIGIN;
  delete process.env.OPEN_EVALS_SCENARIO_CAMPAIGN_GRANTS;
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("Archived trajectory replay must not make a worker call"));
  const beforeReplay = structuredClone(state);
  const listing = (executionId = draft.executionId) => trajectoryGet(new Request(`${route}/${executionId}/trajectory`),
    { params: Promise.resolve({ executionId }) });
  const action = (operation, body, executionId = draft.executionId) => trajectoryPost(
    new Request(`${route}/${executionId}/trajectory/${operation}`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body) }),
    { params: Promise.resolve({ executionId, operation }) });

  const index = await listing();
  assert.equal(index.status, 200);
  assert.equal(index.headers.get("Cache-Control"), "no-store");
  const indexRaw = await index.text();
  assert.doesNotMatch(indexRaw, /private-|provider|requestId|verdict|transcript/);
  const { schema, sourceFingerprint, cases, nodes } = JSON.parse(indexRaw);
  assert.equal(schema, "open-evals-scenario-trajectory-cases-v1");
  assert.equal(sourceFingerprint, artifact.fingerprint);
  assert.equal(cases.length, 1);
  const [{ runId, scenarioId, turns }] = cases;
  assert.equal(runId, artifact.results[0].runId);
  assert.equal(scenarioId, "hours");
  assert.deepEqual(turns.map(turn => turn.completeToolTraceNodeIds), [["answer"], []]);
  assert.deepEqual(turns.map(turn => turn.targetSequence), artifact.events.filter(event =>
    event.type === "completed" && event.stage === "target").map(event => event.sequence));
  assert.deepEqual(nodes, [{ id: "answer", dependsOn: [], toolEvidence: graph.nodes[0].toolEvidence }]);
  const plan = { schema: "open-evals-scenario-trajectory-plan-v1", sourceFingerprint, runId,
    span: { firstTurn: 1, lastTurn: 1, rootNodeId: "answer" },
    checks: [{ id: "lookup-topic", kind: "tool_argument_equals", severity: "required", nodeId: "answer",
      tool: "lookup", occurrence: 1, path: ["topics", 0], expected: "private-topic" }] };

  const pinnedResponse = await action("plan", plan);
  assert.equal(pinnedResponse.status, 200);
  const pinned = await pinnedResponse.json();
  assert.deepEqual(pinned, { plan, planFingerprint: stableHash(plan, 64) });
  const evaluated = await action("evaluate", pinned);
  assert.equal(evaluated.status, 200);
  const reportText = await evaluated.text();
  assert.doesNotMatch(reportText, /private-|transcript/);
  const report = JSON.parse(reportText);
  assert.equal(report.decision, "pass");
  const signedZeroPlan = JSON.stringify(plan).replace('"path":["topics",0]', '"path":["topics",-0]');
  const signedZeroPinned = await action("plan", signedZeroPlan);
  assert.equal(signedZeroPinned.status, 200);
  assert.deepEqual(await signedZeroPinned.json(), pinned);
  const signedZeroReport = await action("evaluate",
    `{"plan":${signedZeroPlan},"planFingerprint":"${pinned.planFingerprint}"}`);
  assert.equal(signedZeroReport.status, 200);
  assert.deepEqual(await signedZeroReport.json(), report);
  const cli = spawnSync(process.execPath, [fileURLToPath(url("apps/cli/bin/open-evals.mjs")),
    "system", "campaign-trajectory-evaluate", "-"], { env: {}, input: JSON.stringify({ ...pinned, artifact }),
    encoding: "utf8", timeout: 10000 });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), report);
  const verification = await action("verify", { ...pinned, report });
  assert.deepEqual(await verification.json(), { verified: true, fingerprint: report.fingerprint, decision: "pass" });

  const extended = await (await action("plan", { ...plan, span: { ...plan.span, lastTurn: 2 } })).json();
  const rejected = await (await action("evaluate", extended)).json();
  assert.equal(rejected.decision, "fail");
  assert.equal(rejected.checks[0].status, "unavailable");
  const { fingerprint, ...edited } = { ...rejected, decision: "pass" };
  assert.equal((await action("verify", { ...extended, report: { ...edited, fingerprint: stableHash(edited, 64) } })).status, 422);
  assert.equal((await action("evaluate", { ...pinned, artifact })).status, 422);
  assert.equal((await action("evaluate", { ...pinned, planFingerprint: "0".repeat(64) })).status, 422);
  assert.equal((await action("plan", { ...plan, span: { ...plan.span, lastTurn: 3 } })).status, 422);
  assert.equal((await action("plan", { ...plan, sourceFingerprint: "0".repeat(64) })).status, 422);
  assert.equal((await action("plan", { ...plan, runId: randomUUID() })).status, 422);
  assert.equal((await action("evaluate", '{"plan":{},"plan":{}}')).status, 400);
  assert.equal((await action("plan", " ".repeat(32 * 1024 + 1))).status, 413);
  assert.equal((await action("unknown", pinned)).status, 404);
  assert.equal((await listing(pending.executionId)).status, 409);
  assert.equal((await action("evaluate", pinned, pending.executionId)).status, 409);
  assert.equal((await listing("not-an-execution")).status, 404);
  for (const [session, status] of [[{ workspaceId: "outside" }, 404], [{ user: { id: "outside" } }, 404], [{ authKind: "api_key" }, 403]]) {
    const original = auth;
    auth = { ...auth, ...session };
    assert.equal((await listing()).status, status);
    assert.equal((await action("plan", plan)).status, status);
    assert.equal((await action("evaluate", pinned)).status, status);
    assert.equal((await action("verify", { ...pinned, report })).status, status);
    auth = original;
  }
  assert.equal(network.mock.callCount(), 0);
  assert.equal(graphCalls, 2);
  assert.equal(runtimeCalls, 3);
  assert.deepEqual(state, beforeReplay);
  assert.equal(await (await scenarioGet(new Request(`${route}/${draft.executionId}`),
    { params: Promise.resolve(draft) })).text(), raw);

  const settled = [...state.events.values()].find(event => event.type === "scenario_campaign.settled");
  const { fingerprint: originalFingerprint, ...body } = artifact;
  body.request.bindingFingerprint = "f".repeat(64);
  settled.payload.artifactJson = JSON.stringify({ ...body, fingerprint: createHash("sha256").update(JSON.stringify(body)).digest("hex") });
  settled.payload.sha256 = createHash("sha256").update(settled.payload.artifactJson).digest("hex");
  assert.equal((await listing()).status, 409);
  assert.equal((await action("evaluate", pinned)).status, 409);
});

test("workspace comparison replays two actor-owned campaigns by ID without exposing their archives", { timeout: 25000 }, async t => {
  const scope = { workspaceId: "workspace-comparison", actorId: "operator-comparison" };
  let auth = { authKind: "session", workspaceId: scope.workspaceId, user: { id: scope.actorId } };
  fixture.auth = async (role, permission) => {
    assert.deepEqual([role, permission], ["viewer", "evals:read"]);
    return auth;
  };
  const { state } = useCampaignStorage();
  let sequence = 0, runIds = 0;
  t.mock.method(crypto, "randomUUID", () => "00000000-0000-4000-8000-" + String(++runIds).padStart(12, "0"));

  async function persist(label, score, owner = scope) {
    const plan = buildScenarioCampaignPlan({ scenarios: [{ id: "example", objective: "private objective",
      simulator: { opening_intent: "Ask for an answer", scripted_opening: "private opening" },
      execution: { channel: "text", max_user_turns: 1 },
      evaluation: { severity: "S1", success_criteria: ["Provide a correct answer"] } }],
      requested: ["fixture-model"], judgeModel: "fixture-judge", targetInstructions: "private target " + label,
      runtimeId: "eveRuntime", runtimeModuleSha256: "e".repeat(64), externalTarget: null,
      reservationBudgetMicrousd: 100, eveSessionReservationMicrousd: 10 });
    const reference = scenarioReference("saved-campaign", plan.sha256, 1);
    const executionId = "00000000-0000-4000-9000-" + String(++sequence).padStart(12, "0");
    const request = { campaignId: reference.campaignId, bindingFingerprint: reference.bindingFingerprint, executionId };
    const claim = await claimWorkspaceScenarioCampaignRun({ ...owner, ...request });
    assert.equal(claim.claimed, true);
    if (score === null) return { executionId };
    const events = [];
    let callIds = 0;
    const append = async event => { events.push(event.elapsedMs === undefined ? event : { ...event, elapsedMs: 1 }); };
    const { results } = await executeScenarioCampaign(plan, {
      append, concurrency: 1, signal: AbortSignal.timeout(5000),
      createRuntime: ({ model }) => ({
        identity: { provider: "fixture" },
        async call({ role }) {
          await append({ type: "eve-reservation", model, reserveMicrousd: 10 });
          return { text: role === "judge" ? JSON.stringify({ passed: score >= 50, score,
            rationale: "private rationale", evidenceTurns: [2] }) : "private response",
            requestId: `${label}-${++callIds}` };
        },
      }),
    });
    const artifact = await buildScenarioCampaignArtifact(request, reference, plan, events, results);
    const saved = await settleWorkspaceScenarioCampaignRun(owner, request, claim.token, JSON.stringify(artifact));
    assert.equal(saved.state, "completed");
    return { executionId, artifact: JSON.parse(saved.artifactJson) };
  }

  const baseline = await persist("baseline", 100);
  const candidate = await persist("candidate", 0);
  const peer = await persist("peer", 100, { ...scope, actorId: "another-actor" });
  const pending = await persist("pending", null);
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("Comparison must only read the saved evidence"));
  const beforeReplay = structuredClone(state);
  const ids = { baselineExecutionId: baseline.executionId, candidateExecutionId: candidate.executionId };
  const endpoint = "http://example.invalid/api/v1/scenario-campaign-runs/comparisons";
  const action = (operation, body) => comparisonPost(new Request(`${endpoint}/${operation}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }), { params: Promise.resolve({ operation }) });
  const draft = {
    schema: "open-evals-scenario-campaign-comparison-plan-v1", target: "saved-campaign",
    variants: [{ id: "support", baseline: "fixture-model", candidate: "fixture-model" }],
    minimumCandidatePassRate: 0, maximumCaseScoreDrop: 100,
  };

  const approved = await action("plan", { ...ids, plan: draft });
  assert.equal(approved.status, 200);
  assert.equal(approved.headers.get("Cache-Control"), "no-store");
  const { plan, planFingerprint } = await approved.json();
  assert.deepEqual(plan, { ...draft, baselineFingerprint: baseline.artifact.fingerprint, candidateFingerprint: candidate.artifact.fingerprint });
  assert.equal(planFingerprint, stableHash(plan, 64));
  const input = { ...ids, plan, expectedPlanFingerprint: planFingerprint };
  const compared = await action("compare", input);
  assert.equal(compared.status, 200);
  const comparison = await compared.text();
  assert.doesNotMatch(comparison, /private |requestId|transcript|artifactJson/);
  const record = JSON.parse(comparison);
  assert.deepEqual(record.report.reasons, ["required_case_regression"]);
  assert.equal(record.decision, "fail");
  const verification = { ...ids, record, expectedPlanFingerprint: planFingerprint };
  const verified = await action("verify", verification);
  assert.equal(verified.status, 200);
  assert.equal((await verified.json()).fingerprint, record.fingerprint);
  const campaignCli = await portableWorkspaceCli(t, "campaign", new Map(
    ["plan", "compare", "verify"].map(operation => ["POST /api/v1/scenario-campaign-runs/comparisons/" + operation,
      request => comparisonPost(request, { params: Promise.resolve({ operation }) })]),
  ));
  await campaignCli.save("draft.json", { ...ids, plan: draft });
  const cliPlan = await campaignCli.cli(["plan", "--file", campaignCli.file("draft.json"), "--out", campaignCli.file("plan.json")]);
  assert.equal(cliPlan.planFingerprint, planFingerprint);
  assert.deepEqual(await campaignCli.read("plan.json"), { plan, planFingerprint });
  await campaignCli.save("comparison-request.json", input);
  const cliCompare = await campaignCli.cli(["compare", "--file", campaignCli.file("comparison-request.json"),
    "--out", campaignCli.file("comparison.json")], 3);
  assert.equal(cliCompare.decision, "fail");
  assert.equal(cliCompare.fingerprint, record.fingerprint);
  assert.equal(await readFile(campaignCli.file("comparison.json"), "utf8"), comparison);
  await campaignCli.save("verification-request.json", verification);
  assert.deepEqual(await campaignCli.cli(["verify", "--file", campaignCli.file("verification-request.json")]),
    { verified: true, fingerprint: record.fingerprint, decision: "fail", planFingerprint });
  await campaignCli.save("peer.json", { ...ids, candidateExecutionId: peer.executionId, plan: draft });
  assert.equal((await campaignCli.cli(["plan", "--file", campaignCli.file("peer.json"), "--out", campaignCli.file("peer-plan.json")], 1)).status, 404);
  await campaignCli.save("changed-plan.json", { ...input, plan: { ...plan, maximumCaseScoreDrop: 50 } });
  const requestCount = campaignCli.requestCount();
  assert.equal((await campaignCli.cli(["compare", "--file", campaignCli.file("changed-plan.json"),
    "--out", campaignCli.file("changed-result.json")], 1)).error, "campaign_comparison_plan_pin_mismatch");
  assert.equal(campaignCli.requestCount(), requestCount);
  const cli = spawnSync(process.execPath, [fileURLToPath(url("apps/cli/bin/open-evals.mjs")), "system", "campaign-comparison-compare", "-"], {
    env: {}, input: JSON.stringify({ plan, expectedPlanFingerprint: planFingerprint,
      sources: { baseline: baseline.artifact, candidate: candidate.artifact } }), encoding: "utf8", timeout: 7000,
  });
  assert.equal(cli.status, 3, cli.stderr);
  assert.equal(cli.stdout, comparison + "\n");
  t.diagnostic(`Workspace comparison ${record.fingerprint} from ${planFingerprint}`);
  assert.equal((await action("verify", { ...verification, record: { ...record, decision: "pass" } })).status, 422);
  assert.equal((await action("compare", { ...input, expectedPlanFingerprint: "0".repeat(64) })).status, 422);
  assert.equal((await action("compare", { ...input, baselineExecutionId: candidate.executionId, candidateExecutionId: baseline.executionId })).status, 422);
  assert.equal((await action("compare", { ...input, sources: { candidate: candidate.artifact } })).status, 422);
  assert.equal((await action("plan", { ...ids, plan })).status, 422);
  assert.equal((await action("plan", { ...ids, plan: draft, baselineExecutionId: ids.candidateExecutionId })).status, 422);
  assert.equal((await action("plan", { ...ids, plan: draft, candidateExecutionId: peer.executionId })).status, 404);
  assert.equal((await action("plan", { ...ids, plan: draft, candidateExecutionId: pending.executionId })).status, 409);
  assert.equal((await action("compare", '{"plan":{},"plan":{}}')).status, 400);
  assert.equal((await action("plan", " ".repeat(132 * 1024))).status, 413);
  const sliced = await action("plan", { ...ids, plan: { ...draft, schema: "open-evals-scenario-campaign-comparison-plan-v3",
    sliceGates: [{ id: "priority", scenarioIds: ["example"], minimumCandidatePassRate: 100, maximumPassRateDrop: 0 }] } });
  assert.equal(sliced.status, 200);
  const sealed = await sliced.json();
  const selection = { ...ids, plan: sealed.plan, expectedPlanFingerprint: sealed.planFingerprint };
  const replayFromConsole = (contents, previous = { status: "idle" }) => {
    const form = new FormData();
    if (contents !== undefined) form.set("selection", new File([contents], "selection.json", { type: "application/json" }));
    return replayScenarioComparison(previous, form);
  };
  const replayed = await replayFromConsole(JSON.stringify(selection));
  assert.equal(replayed.status, "ready");
  assert.deepEqual(replayed.comparison, await (await action("compare", selection)).json());
  assert.deepEqual(replayed.comparison.report.reasons, ["required_case_regression", "scenario_slice_gate_failed"]);
  assert.equal(replayed.comparison.report.slices[0].candidatePassRate, 0);
  assert.doesNotMatch(JSON.stringify(replayed), /private |requestId|artifactJson/);
  assert.deepEqual(await replayFromConsole(undefined), { status: "error", message: "Choose an approved comparison request JSON file." });
  assert.match((await replayFromConsole(" ".repeat(132 * 1024))).message, /size limit/);
  assert.match((await replayFromConsole(new Uint8Array([255]))).message, /UTF-8 JSON/);
  assert.match((await replayFromConsole('{"plan":{},"plan":{}}')).message, /unique keys/);
  assert.match((await replayFromConsole(JSON.stringify({ ...selection, expectedPlanFingerprint: "0".repeat(64) }), replayed)).message, /could not be verified/);
  assert.match((await replayFromConsole(JSON.stringify({ ...selection, candidateExecutionId: pending.executionId }))).message, /must have completed/);
  const trajectoryEndpoint = `http://example.invalid/api/v1/scenario-campaign-runs/${baseline.executionId}/trajectory`;
  const params = { executionId: baseline.executionId };
  const catalog = await trajectoryGet(new Request(trajectoryEndpoint), { params: Promise.resolve(params) });
  assert.equal(catalog.status, 200);
  const selected = await catalog.json();
  assert.equal(selected.schema, "open-evals-scenario-trajectory-cases-v2");
  assert.deepEqual(selected.nodes, []);
  const direct = (operation, body) => trajectoryPost(new Request(`${trajectoryEndpoint}/${operation}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), { params: Promise.resolve({ ...params, operation }) });
  const planned = await direct("plan", { schema: "open-evals-scenario-trajectory-plan-v2",
    sourceFingerprint: selected.sourceFingerprint, runId: selected.cases[0].runId, span: { firstTurn: 1, lastTurn: 1 },
    checks: [{ kind: "target_reply_count", id: "reply", severity: "required", match: "equals",
      text: "private response", minimum: 1, maximum: 1 }] });
  assert.equal(planned.status, 200);
  const pinned = await planned.json();
  const evaluated = await direct("evaluate", pinned);
  assert.equal(evaluated.status, 200);
  const replyReport = await evaluated.json();
  assert.equal(replyReport.decision, "pass");
  assert.doesNotMatch(JSON.stringify(replyReport), /private response/);
  const replyReplay = await direct("verify", { ...pinned, report: replyReport });
  assert.equal(replyReplay.status, 200);
  assert.equal((await replyReplay.json()).fingerprint, replyReport.fingerprint);
  const session = auth;
  for (const [changes, status] of [[{ workspaceId: "outside" }, 404], [{ user: { id: "outside" } }, 404], [{ authKind: "api_key" }, 403]]) {
    auth = { ...session, ...changes };
    assert.equal((await action("compare", input)).status, status);
    assert.deepEqual(await replayFromConsole(JSON.stringify(selection), replayed), { status: "error",
      message: status === 403 ? "Sign in with a workspace session that can read evaluations."
        : "A selected campaign run is unavailable in this session." });
  }
  auth = session;
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(state, beforeReplay);

  network.mock.restore();
  const python = process.env.OPEN_EVALS_PYTHON ?? "python3.12";
  const token = "local-workspace-release-evidence-fixture-token";
  const pythonEnv = { PATH: process.env.PATH, OPEN_EVALS_ENGINE_TOKEN: token,
    PYTHONPATH: ["python/open_evals_engine/src", "python/open_evals_engine/tests"]
      .map(path => fileURLToPath(url(path))).join(delimiter) };
  const projected = await projectScenarioCalibrationCase(candidate.artifact, {
    fingerprint: candidate.artifact.fingerprint, runId: candidate.artifact.results[0].runId, group: "calibration",
  });
  const fixtureInput = spawnSync(python, ["-P", "-B", "-c", `
import json
import sys
from copy import deepcopy
from test_release_evidence import add_system_evidence, mixed_fixture, replace_pair_source
from test_release_sources import calibrated_request, verify_request
from open_evals_engine.comparison.release import compare_release_sources
from open_evals_engine.comparison.release_evidence import prepare_release_evidence

value = json.load(sys.stdin)
record = value["record"]
target = record["plan"]["target"]
draft, native = mixed_fixture(case_limit=0.25, kind="gym")
engine = calibrated_request()
engine_archives = {}
for i, arm in enumerate(("baseline", "candidate")):
    run_id = f"00000000-0000-4000-a000-{i:012}"
    engine["plan"][arm]["run_id"] = run_id
    engine_archives[run_id] = json.dumps(engine["sources"][arm])
engine_result = compare_release_sources(engine)
native["comparisons"]["confirmations"] = verify_request(engine, engine_result)
draft["comparison_plans"]["confirmations"]["plan_fingerprint"] = engine_result["plan_fingerprint"]
native.update(prepare_release_evidence(draft))
passing = deepcopy(native)
add_system_evidence(draft, native, target, "scenario-campaign", record, value["pin"], value["sources"])
workspace = deepcopy(native)
scoped = workspace["comparisons"][target]
del scoped["sources"]
scoped.update(value["ids"])
scoped_engine = workspace["comparisons"]["confirmations"]
scoped_engine["expected_record_fingerprint"] = engine_result["fingerprint"]
scoped_engine["workspaceRuns"] = True
scoped_engine["calibration"] = scoped_engine.pop("sources")["calibration"]
scoped_gym = workspace["comparisons"]["another-target"]
episodes = scoped_gym.pop("sources")
gym_archives = {}
gym_runs = []
for i, case in enumerate(scoped_gym["record"]["plan"]["cases"]):
    row_id = case["row_id"]
    selection = {"caseId": row_id}
    for j, arm in enumerate(("baseline", "candidate")):
        run_id = f"00000000-0000-4000-b000-{2*i+j:012}"
        episode = next(item for item in episodes[arm] if item["plan"]["row_id"] == row_id)
        gym_archives[run_id] = {"caseId": row_id, "artifactJson": json.dumps(episode)}
        selection[arm + "RunId"] = run_id
    gym_runs.append(selection)
scoped_gym["runs"] = gym_runs[::-1]
missing = deepcopy(workspace)
del missing["comparisons"][target]
overlap = deepcopy(workspace)
overlap["calibrations"]["judge-a"] = replace_pair_source(overlap["calibrations"]["judge-a"], value["projected"])
output = {key: json.dumps(item, ensure_ascii=False) for key, item in (
    ("draft", draft), ("native", native), ("workspace", workspace), ("missing", missing), ("overlap", overlap), ("passing", passing)
)}
output.update(engineArchives=engine_archives, gymArchives=gym_archives)
print(json.dumps(output))
`], { input: JSON.stringify({ record, pin: planFingerprint, ids, projected: projected.source_sha256,
    sources: { baseline: baseline.artifact, candidate: candidate.artifact } }), env: pythonEnv, encoding: "utf8", timeout: 10000 });
  assert.equal(fixtureInput.status, 0, fixtureInput.stderr);
  const payloads = JSON.parse(fixtureInput.stdout);
  let wrongSnapshot = false, wrongEpisode = false;
  fixture.engineRun = async (workspace, runId) => {
    if (workspace !== scope.workspaceId || !Object.hasOwn(payloads.engineArchives, runId)) return undefined;
    return { artifactJson: payloads.engineArchives[runId], datasetVersionId: "engine-fixture-v1",
      datasetSnapshotFingerprint: wrongSnapshot && runId.endsWith("1") ? "different" : "engine-fixture" };
  };
  fixture.gymRuns = async (workspace, selected) => {
    assert.equal(workspace, scope.workspaceId);
    assert.equal(selected.length, 4);
    return new Map(selected.map(({ caseId, runId }) => {
      const saved = payloads.gymArchives[runId];
      assert.equal(saved?.caseId, caseId);
      return [runId, wrongEpisode ? Object.values(payloads.gymArchives).find(item => item !== saved).artifactJson : saved.artifactJson];
    }));
  };
  const verifier = fileURLToPath(url("apps/cli/bin/open-evals.mjs"));
  const args = ["-P", "-B", "-m", "open_evals_engine"];
  const engine = spawn(python, [...args, "serve", "--port", "0", "--system-verifier", verifier, "--gym-registry", "test_gym_episode"],
    { env: pythonEnv, stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(engine, "exit");
  t.after(async () => { if (engine.exitCode === null && engine.signalCode === null) engine.kill(); await exited; });
  const [ready] = await Promise.race([once(engine.stdout, "data", { signal: AbortSignal.timeout(10_000) }),
    exited.then(() => { throw new Error("release worker exited before startup"); })]);
  const address = /127\.0\.0\.1:\d+/.exec(String(ready))?.[0];
  assert.ok(address);
  const workerEnv = { OPEN_EVALS_ENGINE_ORIGIN: `http://${address}`, OPEN_EVALS_ENGINE_TOKEN: token };
  const previousEnv = Object.fromEntries(Object.keys(workerEnv).map(key => [key, process.env[key]]));
  Object.assign(process.env, workerEnv);
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  const nativeFetch = globalThis.fetch;
  let sent, forge = false;
  const transport = t.mock.method(globalThis, "fetch", async (endpoint, options) => {
    assert.equal(endpoint.origin, workerEnv.OPEN_EVALS_ENGINE_ORIGIN);
    assert.ok(["/v1/release/evidence/plan", "/v1/release/evidence/check"].includes(endpoint.pathname));
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    sent = options.body;
    const response = await nativeFetch(endpoint, options);
    if (!forge || !response.ok) return response;
    const { fingerprint, ...changed } = await response.json();
    changed.decision = "pass";
    return Response.json({ ...changed, fingerprint: stableHash(changed, 64) });
  });
  const release = (operation, body) => releaseEvidencePost(new Request(`http://example.invalid/api/v1/release-evidence/${operation}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body,
  }), { params: Promise.resolve({ operation }) });
  const prepared = await release("plan", payloads.draft);
  assert.equal(prepared.status, 200);
  const { plan_fingerprint: releasePin } = await prepared.json();
  assert.equal(releasePin, JSON.parse(payloads.workspace).plan_fingerprint);
  const released = await release("check", payloads.workspace.replace('"comparisons":', '"\\u0063omparisons":'));
  assert.equal(released.status, 200);
  assert.equal(released.headers.get("Cache-Control"), "no-store");
  const releaseText = await released.text();
  assert.doesNotMatch(releaseText, /private |ExecutionId|events|transcript/);
  const releaseReport = JSON.parse(releaseText);
  assert.equal(releaseReport.decision, "fail");
  assert.deepEqual(releaseReport.comparisons[record.plan.target], {
    kind: "scenario-campaign", source_fingerprint: record.fingerprint, decision: "fail",
  });
  assert.equal(releaseReport.comparisons["another-target"].decision, "pass");
  assert.equal(releaseReport.comparisons.confirmations.decision, "pass");
  assert.ok(Object.values(releaseReport.calibrations).every(result => result.decision === "pass"));
  assert.deepEqual(JSON.parse(sent), JSON.parse(payloads.native));
  assert.match(sent, /"total_reward": 1\.0/);
  const offlineRelease = spawnSync(python, [...args, "release-evidence-check", "-", "--system-verifier", verifier,
    "--gym-registry", "test_gym_episode"], {
    input: payloads.native, env: pythonEnv, encoding: "utf8", timeout: 10000,
  });
  assert.equal(offlineRelease.status, 3, offlineRelease.stderr);
  assert.equal(offlineRelease.stdout, releaseText);
  const missing = await release("check", payloads.missing);
  assert.deepEqual((await missing.json()).missing_comparisons, [record.plan.target]);
  assert.equal((await release("check", payloads.overlap)).status, 422);
  const passing = await release("check", payloads.passing);
  assert.equal(passing.status, 200);
  assert.equal((await passing.json()).decision, "pass");
  assert.equal(sent, payloads.passing);

  const dispatched = transport.mock.callCount();
  assert.equal((await release("check", payloads.native)).status, 422);
  wrongSnapshot = true;
  assert.equal((await release("check", payloads.workspace)).status, 409);
  wrongSnapshot = false;
  wrongEpisode = true;
  assert.equal((await release("check", payloads.workspace)).status, 422);
  wrongEpisode = false;
  auth = { ...session, user: { id: "other-release-actor" } };
  assert.equal((await release("check", payloads.workspace)).status, 404);
  auth = { ...session, authKind: "api_key" };
  assert.equal((await release("check", payloads.workspace)).status, 403);
  assert.equal(transport.mock.callCount(), dispatched);
  auth = session;
  forge = true;
  assert.equal((await release("check", payloads.workspace)).status, 502);
  assert.deepEqual(state, beforeReplay);
  t.diagnostic(`Workspace release ${releaseReport.fingerprint} from ${releasePin}`);

  const settled = [...state.events.values()].find(event => event.type === "scenario_campaign.settled" &&
    event.payload.artifactJson === JSON.stringify(candidate.artifact));
  settled.payload.artifactJson += " ";
  assert.equal((await action("compare", input)).status, 409);
});

test("workspace collects an approved scenario study and gates release from its stored arms", { timeout: 35000 }, async t => {
  const postgres = process.env.SCENARIO_STUDY_TEST_DATABASE_URL;
  const scope = postgres ? { workspaceId: randomUUID(), actorId: randomUUID() }
    : { workspaceId: "workspace-scenario-study", actorId: "study-reviewer" };
  const foreign = postgres ? { workspaceId: randomUUID(), actorId: randomUUID() }
    : { workspaceId: "another-study-workspace", actorId: "another-study-reviewer" };
  const session = { authKind: "session", workspaceId: scope.workspaceId, user: { id: scope.actorId } };
  let auth = session;
  fixture.auth = async (role, permission) => {
    assert.deepEqual([role, permission], ["viewer", "evals:read"]);
    return auth;
  };
  const snapshot = postgres ? await useScenarioStudyPostgres(t, postgres, [scope, foreign], fixture)
    : (() => { const { state } = useCampaignStorage(); return () => structuredClone(state); })();
  const evidenceDirectory = new URL("../../docs/results/2026/11-26/scenario-study-release/", import.meta.url);
  const { record, calibration, expectedPlanFingerprint, expectedRecordFingerprint } = JSON.parse(
    await readFile(new URL("../scenario-trajectory-study/verify-input.json", evidenceDirectory), "utf8"));
  const draft = await readFile(new URL("draft.json", evidenceDirectory), "utf8");
  const expected = JSON.parse(await readFile(new URL("release-report.json", evidenceDirectory), "utf8"));
  const target = record.plan.baseline.campaignId;
  const { sources, ...storedRecord } = record;
  const approved = { plan: record.plan, expectedPlanFingerprint, calibration };
  const selection = { record: storedRecord, calibration, expected_plan_fingerprint: expectedPlanFingerprint,
    expected_record_fingerprint: expectedRecordFingerprint };
  const [baseline, candidate] = [sources.baseline, sources.candidate];
  const claims = await Promise.all([0, 1].map(() => claimWorkspaceScenarioCampaignRun({ ...scope, ...baseline.request })));
  const [left] = claims.filter(receipt => receipt.claimed);
  assert.equal(claims.filter(receipt => !receipt.claimed).length, 1);
  assert.equal(claims.find(receipt => !receipt.claimed).view.state, "running");
  const right = await claimWorkspaceScenarioCampaignRun({ ...scope, ...candidate.request });
  assert.ok(left.claimed && right.claimed);
  await settleWorkspaceScenarioCampaignRun(scope, baseline.request, left.token, JSON.stringify(baseline));

  const token = "local-scenario-study-release-fixture-token";
  const env = { PATH: process.env.PATH, OPEN_EVALS_ENGINE_TOKEN: token,
    PYTHONPATH: fileURLToPath(url("python/open_evals_engine/src")) };
  const engine = spawn(process.env.OPEN_EVALS_PYTHON ?? "python3.12", ["-P", "-B", "-m", "open_evals_engine",
    "serve", "--port", "0", "--system-verifier", fileURLToPath(url("apps/cli/bin/open-evals.mjs"))],
  { env, stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(engine, "exit");
  t.after(async () => { if (engine.exitCode === null && engine.signalCode === null) engine.kill(); await exited; });
  const [ready] = await Promise.race([once(engine.stdout, "data", { signal: AbortSignal.timeout(10000) }),
    exited.then(() => { throw new Error("release worker exited before startup"); })]);
  const address = /127\.0\.0\.1:\d+/.exec(String(ready))?.[0];
  assert.ok(address);
  const systemToken = "local-scenario-study-system-fixture-token";
  const system = createSystemWorker({ token: systemToken, scenarioRegistry: {
    list: () => [], get: () => assert.fail("Collection must not dispatch a campaign"),
  } });
  system.listen(0, "127.0.0.1");
  await once(system, "listening");
  t.after(() => new Promise(resolve => { system.closeAllConnections(); system.close(resolve); }));
  const workerEnv = { OPEN_EVALS_ENGINE_ORIGIN: `http://${address}`, OPEN_EVALS_ENGINE_TOKEN: token,
    OPEN_EVALS_SYSTEM_ORIGIN: `http://127.0.0.1:${system.address().port}`, OPEN_EVALS_SYSTEM_TOKEN: systemToken,
    OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_PYTHON ?? "python3.12", PYTHONPATH: env.PYTHONPATH };
  const previous = Object.fromEntries(Object.keys(workerEnv).map(key => [key, process.env[key]]));
  Object.assign(process.env, workerEnv);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const network = globalThis.fetch;
  let forwarded, forgeSources = false, forgeCase = false;
  const transport = t.mock.method(globalThis, "fetch", async (endpoint, options) => {
    const collection = endpoint.pathname === "/v1/scenario-campaign-runs/studies/collect";
    assert.equal(endpoint.origin, collection ? workerEnv.OPEN_EVALS_SYSTEM_ORIGIN : workerEnv.OPEN_EVALS_ENGINE_ORIGIN);
    assert.equal(options.headers.Authorization, `Bearer ${collection ? systemToken : token}`);
    forwarded = JSON.parse(options.body);
    const reply = await network(endpoint, options);
    if (!collection || (!forgeSources && !forgeCase) || !reply.ok) return reply;
    const { fingerprint, ...forged } = await reply.json();
    if (forgeSources) forged.sources.candidate = forged.sources.baseline;
    if (forgeCase) {
      const { fingerprint, ...comparison } = forged.comparison;
      comparison.report.cases[0].candidate.score -= 1;
      forged.comparison = { ...comparison, fingerprint: stableHash(comparison, 64) };
    }
    return Response.json({ ...forged, fingerprint: stableHash(forged, 64) });
  });
  const collect = input => collectStudyPost(new Request("http://example.invalid/api/v1/scenario-campaign-runs/studies/collect", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  }));
  const release = (operation, body) => releaseEvidencePost(new Request(`http://example.invalid/api/v1/release-evidence/${operation}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body),
  }), { params: Promise.resolve({ operation }) });
  const prepared = await release("plan", draft);
  assert.equal(prepared.status, 200);
  const check = { ...await prepared.json(), impact: JSON.parse(draft).impact, calibrations: {}, comparisons: {} };
  const verify = input => release("check", { ...check, comparisons: { [target]: input } });
  const dispatched = transport.mock.callCount();
  const pending = await verify(selection);
  assert.equal(pending.status, 409);
  assert.deepEqual(await pending.json(), { error: "scenario_campaign_run_not_completed" });
  assert.equal((await collect(approved)).status, 409);
  assert.equal((await collect({ ...approved, sources })).status, 422);
  assert.equal((await collect({ plan: approved.plan, expectedPlanFingerprint })).status, 422);
  assert.equal(transport.mock.callCount(), dispatched);
  await settleWorkspaceScenarioCampaignRun(scope, candidate.request, right.token, JSON.stringify(candidate));
  const beforeReplay = await snapshot();
  if (postgres) {
    assert.deepEqual(beforeReplay.map(row => row.event.event_type).sort(), [
      "scenario_campaign.claimed", "scenario_campaign.claimed", "scenario_campaign.settled", "scenario_campaign.settled",
    ]);
    assert.ok(beforeReplay.every(row => row.run.status === "completed"));
  }
  const cli = await portableWorkspaceCli(t, "campaign", new Map([
    ["POST /api/v1/scenario-campaign-runs/studies/collect", collectStudyPost],
    ["POST /api/v1/scenario-campaign-runs/studies/embedding-inputs", embeddingStudyPost],
    ...["compare", "verify"].map(operation => ["POST /api/v1/scenario-campaign-runs/comparisons/" + operation,
      request => comparisonPost(request, { params: Promise.resolve({ operation }) })]),
  ]));
  const requestFile = cli.file("approved-study.json");
  const recordFile = cli.file("study-record.json");
  await cli.save("approved-study.json", approved);
  assert.deepEqual(await cli.cli(["study-collect", "--file", requestFile, "--out", recordFile], 3), {
    planFingerprint: expectedPlanFingerprint, fingerprint: expectedRecordFingerprint, decision: "fail", artifactWrite: "created",
  });
  assert.deepEqual(forwarded, { ...approved, sources });
  assert.equal((await stat(recordFile)).mode & 0o777, 0o600);
  assert.deepEqual(await cli.read("study-record.json"), storedRecord);
  assert.equal((await cli.cli(["study-collect", "--file", requestFile, "--out", recordFile], 3)).artifactWrite, "unchanged");
  await cli.save("changed-pin.json", { ...approved, expectedPlanFingerprint: "0".repeat(64) });
  const collected = cli.requestCount();
  assert.equal((await cli.cli(["study-collect", "--file", cli.file("changed-pin.json"), "--out", recordFile], 1)).error,
    "campaign_study_selection_invalid");
  assert.equal(cli.requestCount(), collected);

  const permitted = structuredClone(approved);
  permitted.plan.trajectoryGates[0].checks[0].maximum = 1;
  permitted.expectedPlanFingerprint = stableHash(permitted.plan, 64);
  await cli.save("permitted-study.json", permitted);
  const permittedRecord = await cli.cli(["study-collect", "--file", cli.file("permitted-study.json"),
    "--out", cli.file("permitted-record.json")]);
  assert.equal(permittedRecord.decision, "pass");

  const qualification = JSON.parse(Object.values(calibration)[0]);
  qualification.holdout_rows[0].prediction.score = 1 - qualification.holdout_rows[0].prediction.score;
  const negativeProof = spawnSync(workerEnv.OPEN_EVALS_PYTHON, ["-P", "-B", "-m", "open_evals_engine", "calibration-qualify", "-"], {
    env, input: JSON.stringify({ fit: qualification.fit, fit_fingerprint: qualification.fit.fingerprint,
      holdout_rows: qualification.holdout_rows }), encoding: "utf8", timeout: 12000,
  });
  assert.equal(negativeProof.status, 3, negativeProof.stderr);
  const rejected = JSON.parse(negativeProof.stdout);
  const rejectedPlan = { ...approved.plan, calibration: approved.plan.calibration.map(pin => ({
    ...pin, qualificationFingerprint: rejected.fingerprint,
  })) };
  const disqualified = await collect({ plan: rejectedPlan, expectedPlanFingerprint: stableHash(rejectedPlan, 64),
    calibration: { [rejected.fingerprint]: JSON.stringify(rejected) } });
  assert.equal(disqualified.status, 409);
  assert.deepEqual(await disqualified.json(), { error: "scenario_study_plan_rejected" });

  const comparisonSelection = { baselineExecutionId: baseline.request.executionId, candidateExecutionId: candidate.request.executionId,
    expectedPlanFingerprint: record.comparison.planFingerprint };
  await cli.save("trajectory-comparison.json", { ...comparisonSelection, plan: record.comparison.plan });
  const comparisonFile = cli.file("comparison-record.json");
  const compared = await cli.cli(["compare", "--file", cli.file("trajectory-comparison.json"), "--out", comparisonFile], 3);
  assert.equal(compared.fingerprint, record.comparison.fingerprint);
  await cli.save("comparison-verify.json", { ...comparisonSelection, record: await cli.read("comparison-record.json") });
  assert.equal((await cli.cli(["verify", "--file", cli.file("comparison-verify.json")])).verified, true);

  selection.record = await cli.read("study-record.json");
  const response = await verify(selection);
  const body = await response.text();
  assert.equal(response.status, 200, body);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(JSON.parse(body), expected);
  assert.doesNotMatch(body, /transcript|artifactJson|executionId|sourceFingerprints/);
  assert.deepEqual(forwarded.comparisons[target], { ...selection, record });

  const replayed = transport.mock.callCount();
  assert.equal((await verify({ ...selection, record })).status, 422);
  assert.equal((await verify({ ...selection, candidateExecutionId: candidate.request.executionId })).status, 422);
  const wrongSource = structuredClone(selection);
  wrongSource.record.comparison.plan.candidateFingerprint = "0".repeat(64);
  const mismatch = await verify(wrongSource);
  assert.equal(mismatch.status, 409);
  assert.deepEqual(await mismatch.json(), { error: "scenario_study_source_pin_mismatch" });
  const wrongBinding = structuredClone(selection);
  wrongBinding.record.plan.candidate.bindingFingerprint = baseline.request.bindingFingerprint;
  assert.equal((await verify(wrongBinding)).status, 409);
  for (const [changed, status] of [[{ workspaceId: foreign.workspaceId }, 404],
    [{ user: { id: foreign.actorId } }, 404], [{ authKind: "api_key" }, 403]]) {
    auth = { ...session, ...changed };
    assert.equal((await verify(selection)).status, status);
    assert.equal((await collect(approved)).status, status);
  }
  auth = session;
  assert.equal(transport.mock.callCount(), replayed);
  assert.deepEqual(await snapshot(), beforeReplay);

  const reference = "94";
  const binding = { provider: "fixture", model: "synthetic-vectors", dimensions: 2, revision_sha256: "a".repeat(64) };
  const metricPlan = { ...permitted.plan, schema: "open-evals-scenario-study-plan-v4", metricGates: [{
    id: "meaning", variantId: permitted.plan.variants[0].id, scenarioId: permitted.plan.trajectoryGates[0].scenarioId,
    span: { firstTurn: 1, lastTurn: 1 }, reference, metric: "embedding_cosine_from_vectors", binding,
    implementationVersion: 1, minimumCandidateScore: 100, maximumScoreDrop: 0,
  }] };
  const receipt = requestId => {
    const digest = createHash("sha256").update(reference).digest("hex");
    return { schema: "open-evals-embedding-pair-v1", request_id: requestId, binding, input_tokens: 0,
      reference_sha256: digest, output_sha256: digest, reference_vector: [0, 5], output_vector: [0, 5] };
  };
  const metricEvidence = { meaning: { baseline: receipt("fixture-baseline"), candidate: receipt("fixture-candidate") } };
  const metricPin = stableHash(metricPlan, 64);
  const embeddingSelection = { plan: metricPlan, expectedPlanFingerprint: metricPin,
    expectedSourceFingerprints: { baseline: baseline.fingerprint, candidate: candidate.fingerprint } };
  const prepareEmbeddings = input => embeddingStudyPost(new Request(
    "http://example.invalid/api/v1/scenario-campaign-runs/studies/embedding-inputs", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
    }));
  const beforeProjection = transport.mock.callCount();
  assert.equal((await prepareEmbeddings({ ...embeddingSelection, expectedSourceFingerprints: {
    ...embeddingSelection.expectedSourceFingerprints, candidate: "e".repeat(64),
  } })).status, 409);
  auth = { ...session, user: { id: foreign.actorId } };
  assert.equal((await prepareEmbeddings(embeddingSelection)).status, 404);
  auth = session;
  await cli.save("embedding-selection.json", embeddingSelection);
  const embeddingResult = await cli.cli(["study-embedding-inputs", "--file", cli.file("embedding-selection.json"),
    "--out", cli.file("embedding-inputs.json")]);
  const embeddingInputs = await cli.read("embedding-inputs.json");
  assert.deepEqual(embeddingResult, { fingerprint: embeddingInputs.fingerprint, planFingerprint: metricPin,
    captureCount: 2, artifactWrite: "created" });
  assert.deepEqual(embeddingInputs.gates.map(gate => [gate.baseline.capture.output, gate.candidate.capture.output]), [["94", "94"]]);
  assert.equal((await stat(cli.file("embedding-inputs.json"))).mode & 0o777, 0o600);
  assert.equal(transport.mock.callCount(), beforeProjection);
  await cli.save("metric-study.json", { plan: metricPlan, expectedPlanFingerprint: metricPin, calibration, metricEvidence });
  const metricResult = await cli.cli(["study-collect", "--file", cli.file("metric-study.json"),
    "--out", cli.file("metric-record.json")]);
  assert.equal(metricResult.decision, "pass");
  const metricRecord = await cli.read("metric-record.json");
  assert.deepEqual(metricRecord.metricReport.gates.map(gate => gate.candidate), [100]);
  assert.ok(!Object.hasOwn(metricRecord, "sources") && !Object.hasOwn(metricRecord, "metricEvidence"));
  const metricDraft = JSON.parse(draft);
  metricDraft.comparison_plans[target].plan_fingerprint = metricPin;
  const metricPrepared = await release("plan", metricDraft);
  assert.equal(metricPrepared.status, 200);
  const metricReleasePlan = await metricPrepared.json();
  const metricSelection = { record: metricRecord, calibration, expected_plan_fingerprint: metricPin,
    expected_record_fingerprint: metricResult.fingerprint };
  const releaseMetric = selection => release("check", { ...metricReleasePlan, impact: metricDraft.impact,
    calibrations: {}, comparisons: { [target]: selection } });
  assert.equal((await releaseMetric(metricSelection)).status, 422);
  const metricRelease = await releaseMetric({ ...metricSelection, metric_evidence: metricEvidence });
  assert.equal(metricRelease.status, 200);
  const metricReport = await metricRelease.json();
  assert.equal(metricReport.decision, "pass");
  assert.equal(metricReport.comparisons[target].source_fingerprint, metricResult.fingerprint);
  assert.deepEqual(forwarded.comparisons[target].metric_evidence, metricEvidence);

  const slicedPlan = { ...metricPlan, schema: "open-evals-scenario-study-plan-v5", sliceGates: [{
    id: "priority", scenarioIds: [metricPlan.metricGates[0].scenarioId], variantIds: [metricPlan.variants[0].id],
    minimumCandidatePassRate: 100, maximumPassRateDrop: 0,
  }] };
  const slicedPin = stableHash(slicedPlan, 64);
  const slicedApproval = { plan: slicedPlan, expectedPlanFingerprint: slicedPin, calibration, metricEvidence };
  await cli.save("sliced-study.json", slicedApproval);
  const slicedResult = await cli.cli(["study-collect", "--file", cli.file("sliced-study.json"),
    "--out", cli.file("sliced-record.json")]);
  assert.equal(slicedResult.decision, "pass");
  const slicedRecord = await cli.read("sliced-record.json");
  assert.equal(slicedRecord.comparison.schema, "open-evals-scenario-campaign-comparison-v3");
  assert.deepEqual(slicedRecord.comparison.report.slices, [{ id: "priority", caseCount: 1,
    baselinePassRate: 100, candidatePassRate: 100, passRateDrop: 0, decision: "pass", reasons: [] }]);
  assert.equal(slicedRecord.comparison.report.trajectories.length, 1);
  assert.deepEqual(slicedRecord.metricReport, metricRecord.metricReport);
  assert.doesNotMatch(JSON.stringify(slicedRecord.comparison.report), /transcript|requestId|artifactJson/);
  const slicedSelection = { ...comparisonSelection, expectedPlanFingerprint: slicedRecord.comparison.planFingerprint };
  await cli.save("sliced-comparison-request.json", { ...slicedSelection, plan: slicedRecord.comparison.plan });
  assert.equal((await cli.cli(["compare", "--file", cli.file("sliced-comparison-request.json"),
    "--out", cli.file("sliced-comparison.json")])).fingerprint, slicedRecord.comparison.fingerprint);
  await cli.save("sliced-comparison-verify.json", { ...slicedSelection, record: await cli.read("sliced-comparison.json") });
  assert.equal((await cli.cli(["verify", "--file", cli.file("sliced-comparison-verify.json")])).verified, true);
  const sliceDraft = JSON.parse(draft);
  sliceDraft.comparison_plans[target].plan_fingerprint = slicedPin;
  const slicePrepared = await release("plan", sliceDraft);
  assert.equal(slicePrepared.status, 200);
  const sliceRelease = await release("check", { ...await slicePrepared.json(), impact: sliceDraft.impact, calibrations: {},
    comparisons: { [target]: { record: slicedRecord, calibration, metric_evidence: metricEvidence,
      expected_plan_fingerprint: slicedPin, expected_record_fingerprint: slicedResult.fingerprint } } });
  assert.equal(sliceRelease.status, 200);
  const sliceReport = await sliceRelease.json();
  assert.equal(sliceReport.decision, "pass");
  assert.equal(sliceReport.comparisons[target].source_fingerprint, slicedResult.fingerprint);
  forgeCase = true;
  assert.equal((await collect(slicedApproval)).status, 502);
  forgeCase = false;

  const tampered = { ...selection, record: { ...storedRecord, decision: "pass" } };
  assert.equal((await verify(tampered)).status, 422);
  forgeSources = true;
  assert.equal((await collect(approved)).status, 502);
  assert.deepEqual(await snapshot(), beforeReplay);
  t.diagnostic(`Workspace study release ${expected.fingerprint} from ${expectedPlanFingerprint}`);
  t.diagnostic(`Workspace metric release ${metricReport.fingerprint} from ${metricResult.fingerprint}`);
  t.diagnostic(`Workspace embedding projection ${embeddingResult.fingerprint}`);
  t.diagnostic(`Workspace sliced study ${slicedResult.fingerprint}, release ${sliceReport.fingerprint}`);
});

test("workspace release evidence replays a qualified campaign graph through the authenticated engine", { timeout: 25000 }, async t => {
  let authKind = "session";
  fixture.auth = async (role, permission) => {
    assert.deepEqual([role, permission], ["viewer", "evals:read"]);
    return { authKind, workspaceId: "workspace-campaign-release", user: { id: "release-reviewer" } };
  };
  fixture.transaction = () => { throw new Error("Evidence checking must not write workspace state"); };
  const python = process.env.OPEN_EVALS_PYTHON ?? "python3.12";
  const token = "local-whole-graph-release-fixture-token";
  const verifier = fileURLToPath(url("apps/cli/bin/open-evals.mjs"));
  const env = { PATH: process.env.PATH, OPEN_EVALS_ENGINE_TOKEN: token,
    PYTHONPATH: ["python/open_evals_engine/src", "python/open_evals_engine/tests"].map(path => fileURLToPath(url(path))).join(delimiter) };
  const args = ["-P", "-B", "-m", "open_evals_engine"];
  const graph = await readFile(new URL("../../docs/results/2026/11-25/prompt-campaign-graph-ab/replay.json", import.meta.url), "utf8");
  const generated = spawnSync(python, ["-P", "-B", "-c", `
import json
import sys
from copy import deepcopy
from check_prompt_experiment_release import build_qualified_release
from test_campaign_experiment_release import graph_experiment_variants

experiment = json.load(sys.stdin)
target, draft, passing = build_qualified_release(experiment)
expensive, _ = graph_experiment_variants(experiment)
_, _, blocked = build_qualified_release(expensive)
altered = deepcopy(passing)
altered["comparisons"][target]["preparation"]["qualification"]["expectedRecordFingerprint"] = "0" * 64
payloads = {key: json.dumps(item, ensure_ascii=False) for key, item in (
    ("draft", draft), ("passing", passing), ("blocked", blocked), ("altered", altered)
)}
print(json.dumps(dict(target=target, **payloads)))
`], { input: graph, env, encoding: "utf8", timeout: 10000 });
  assert.equal(generated.status, 0, generated.stderr);
  const { target, draft, passing, blocked, altered } = JSON.parse(generated.stdout);
  const engine = spawn(python, [...args, "serve", "--port", "0", "--system-verifier", verifier, "--gym-registry", "test_gym_episode"],
    { env, stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(engine, "exit");
  t.after(async () => { if (engine.exitCode === null && engine.signalCode === null) engine.kill(); await exited; });
  const [ready] = await Promise.race([once(engine.stdout, "data", { signal: AbortSignal.timeout(10_000) }),
    exited.then(() => { throw new Error("release worker exited before startup"); })]);
  const address = /127\.0\.0\.1:\d+/.exec(String(ready))?.[0];
  assert.ok(address);
  const workerEnv = { OPEN_EVALS_ENGINE_ORIGIN: `http://${address}`, OPEN_EVALS_ENGINE_TOKEN: token };
  const before = Object.fromEntries(Object.keys(workerEnv).map(key => [key, process.env[key]]));
  Object.assign(process.env, workerEnv);
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const release = (operation, body) => releaseEvidencePost(new Request(`http://example.invalid/api/v1/release-evidence/${operation}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body,
  }), { params: Promise.resolve({ operation }) });

  const planResponse = await release("plan", draft);
  assert.equal(planResponse.status, 200);
  const retained = JSON.parse(passing);
  assert.deepEqual(await planResponse.json(), { plan: retained.plan, plan_fingerprint: retained.plan_fingerprint });
  for (const [body, decision] of [[passing, "pass"], [blocked, "fail"]]) {
    const response = await release("check", body);
    const raw = await response.text();
    assert.equal(response.status, 200, raw);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    const evidence = JSON.parse(body);
    const report = JSON.parse(raw);
    assert.equal(report.decision, decision);
    assert.deepEqual(report.comparisons[target], { kind: "qualified-prompt-experiment",
      source_fingerprint: evidence.comparisons[target].expected_record_fingerprint, decision });
    assert.doesNotMatch(raw, /private synthetic|fresh exposure|artifactFingerprint|promptNodeIds/);
    const replay = spawnSync(python, [...args, "release-evidence-check", "-", "--system-verifier", verifier,
      "--gym-registry", "test_gym_episode"], { input: body, env, encoding: "utf8", timeout: 10000 });
    assert.equal(replay.status, decision === "pass" ? 0 : 3, replay.stderr);
    assert.equal(replay.stdout, raw);
  }
  assert.equal((await release("check", altered)).status, 422);
  authKind = "api_key";
  assert.equal((await release("check", passing)).status, 403);
  authKind = "session";
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (endpoint, options) => {
    assert.equal(endpoint.origin, workerEnv.OPEN_EVALS_ENGINE_ORIGIN);
    const received = await nativeFetch(endpoint, options);
    assert.equal(received.status, 200);
    const { fingerprint, ...edited } = await received.json();
    edited.comparisons[target].decision = "pass";
    edited.decision = "pass";
    return Response.json({ ...edited, fingerprint: stableHash(edited, 64) });
  });
  assert.equal((await release("check", blocked)).status, 502);
});

test("workspace release checks replay pinned FAPO archives through the engine", { timeout: 25000 }, async t => {
  let authKind = "session";
  fixture.auth = async (role, permission) => {
    assert.deepEqual([role, permission], ["viewer", "evals:read"]);
    return { authKind, workspaceId: "workspace-fapo-release", user: { id: "release-reviewer" } };
  };
  fixture.transaction = () => { throw new Error("Evidence verification must not write workspace state"); };
  const python = process.env.OPEN_EVALS_PYTHON ?? "python3.12";
  const pin = process.env.OPEN_EVALS_TEST_ENGINE_PIN;
  const token = "local-fapo-release-fixture-token";
  const sourcePaths = ["python/open_evals_engine/tests", ...(pin ? [] : ["python/open_evals_engine/src"])];
  const env = { PATH: process.env.PATH, OPEN_EVALS_ENGINE_TOKEN: token,
    PYTHONPATH: sourcePaths.map(path => fileURLToPath(url(path))).join(delimiter) };
  const generated = spawnSync(python, ["-P", "-B", "-c", `
import json
from test_fapo_archive import bundle, comparison, routed_release
source = comparison()
print(json.dumps([routed_release(source), routed_release({**source,
    "candidate": bundle("candidate", (20, 91), prompt="e")})], ensure_ascii=False))
`], { env, encoding: "utf8", timeout: 10000 });
  assert.equal(generated.status, 0, generated.stderr);
  const [passing, failing] = JSON.parse(generated.stdout);
  const startup = ["-P", "-B", "-m", "open_evals_engine", "serve", "--port", "0"];
  if (pin) startup.push("--distribution-pin", pin);
  const engine = spawn(python, startup, { env, stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(engine, "exit");
  t.after(async () => { if (engine.exitCode === null && engine.signalCode === null) engine.kill(); await exited; });
  const [ready] = await Promise.race([once(engine.stdout, "data", { signal: AbortSignal.timeout(10_000) }),
    exited.then(() => { throw new Error("release worker exited before startup"); })]);
  const address = /127\.0\.0\.1:\d+/.exec(String(ready))?.[0];
  assert.ok(address);
  const workerEnv = { OPEN_EVALS_ENGINE_ORIGIN: `http://${address}`, OPEN_EVALS_ENGINE_TOKEN: token };
  const previous = Object.fromEntries(Object.keys(workerEnv).map(key => [key, process.env[key]]));
  Object.assign(process.env, workerEnv);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const check = input => releaseEvidencePost(new Request("http://example.invalid/api/v1/release-evidence/check", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  }), { params: Promise.resolve({ operation: "check" }) });
  for (const [input, decision] of [[passing, "pass"], [failing, "fail"]]) {
    const response = await check(input);
    const raw = await response.text();
    assert.equal(response.status, 200, raw);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.doesNotMatch(raw, /private-|results\.jsonl|tenant_id/);
    const report = JSON.parse(raw);
    const completion = input.comparisons.assistant;
    assert.equal(report.decision, decision);
    assert.deepEqual(report.comparisons.assistant, {
      kind: "fapo", source_fingerprint: completion.expected_record_fingerprint, decision,
    });
  }
  const tampered = structuredClone(passing);
  tampered.comparisons.assistant.sources.candidate["summary.md"] += "changed";
  assert.equal((await check(tampered)).status, 422);
  authKind = "api_key";
  assert.equal((await check(passing)).status, 403);
});
