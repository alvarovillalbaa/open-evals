import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { portableWorkspaceCli } from "./portable-workspace-cli.mjs";
import { resolveWorkspaceSource } from "./workspace-source-fixture.mjs";
import { createWorkerFetch } from "./worker-request-fixture.mjs";
import { attestSystemEngine } from "../../apps/cli/src/system/registry.mjs";
import { createSystemWorker } from "../../apps/cli/src/system/server.mjs";
import {
  collectSystemRepeatability, prepareSystemRepeatability, readSystemPlan, replaySystemArtifact,
  runSystemArtifact, systemBindingReference, systemReleasePlanFingerprint, systemRepeatabilityTrial, SYSTEM_WORKER_HTTP_TIMEOUT_MS,
} from "../../packages/core/src/system-run.ts";

const repo = new URL("../../", import.meta.url);
const url = path => new URL(path, repo).href;
const data = source => `data:text/javascript,${encodeURIComponent(source)}`;
const dbRoot = url("packages/db/src/");
const paths = {
  store: url("packages/db/src/system-runs.ts"),
  archiveStore: url("packages/db/src/system-archives.ts"),
  systemStudyStore: url("packages/db/src/system-studies.ts"),
  gymStudyStore: url("packages/db/src/gym-studies.ts"),
  harborStore: url("packages/db/src/harbor-comparisons.ts"),
  suiteReviewStore: url("packages/db/src/system-suite-reviews.ts"),
  studyStore: url("packages/db/src/system-repeatability-runs.ts"),
  scenarioStore: url("packages/db/src/scenario-campaign-runs.ts"),
  engineStore: url("packages/db/src/engine-runs.ts"),
  profile: url("packages/db/src/engine-run-profile.ts"),
  web: url("apps/web/lib/system-runs.ts"),
  releaseWeb: url("apps/web/lib/release-evidence.ts"),
  scenarioWeb: url("apps/web/lib/scenario-campaign-runs.ts"),
  suiteWeb: url("apps/web/lib/system-suites.ts"),
  repeatabilityWeb: url("apps/web/lib/system-repeatability.ts"),
  campaignWorkspace: url("apps/web/lib/workspace-campaign-run.ts"),
  gymWeb: url("apps/web/lib/gym-runs.ts"),
  core: url("packages/core/src/workspace-system-run.ts"),
  suiteCore: url("packages/core/src/system-suite-batch.ts"),
  suiteGraphs: url("packages/core/src/system-suite-graphs.mjs"),
  gymCore: url("packages/core/src/workspace-gym-run.ts"),
  gymStudy: url("packages/core/src/workspace-gym-study.ts"),
  systemStudy: url("packages/core/src/workspace-system-study.ts"),
  releaseEvidence: url("packages/core/src/workspace-release-evidence.ts"),
  harborCore: url("packages/core/src/workspace-harbor-comparison.ts"),
  scenarioCore: url("packages/core/src/workspace-scenario-campaign-run.ts"),
  scenarioArtifact: url("packages/core/src/scenario-campaign-artifact.mjs"),
  scenarioComparison: url("packages/core/src/scenario-campaign-comparison.mjs"),
  scenarioStudy: url("packages/core/src/scenario-study.mjs"),
  scenarioTrajectory: url("packages/core/src/scenario-trajectory.mjs"),
  engine: url("packages/core/src/workspace-engine-run.ts"),
  graph: url("packages/core/src/system-run.ts"),
  json: url("packages/core/src/strict-json.ts"),
  adapter: url("packages/adapters/src/system-worker.ts"),
  transport: url("packages/adapters/src/engine-worker.ts"),
  gymAdapter: url("packages/adapters/src/gym-worker.ts"),
  scenarioAdapter: url("packages/adapters/src/scenario-campaign-worker.ts"),
  hash: url("packages/core/src/hash.ts"),
  routeAuth: url("apps/web/lib/auth.ts"),
  customEvalAuth: url("apps/web/lib/custom-evals.ts"),
  customEvalAccess: url("apps/web/lib/custom-eval-access.ts"),
  coreAuth: url("packages/core/src/auth.ts"),
  sdk: url("packages/sdk/src/index.ts"),
};
const binding = globalThis.workspaceSystemTest = {};
const authSourcePaths = new Set([paths.routeAuth, paths.customEvalAuth, paths.customEvalAccess, paths.coreAuth]);
const compilerPath = process.env.OPEN_EVALS_TEST_TYPESCRIPT_PATH;
const compiler = await import(compilerPath ?? "typescript").then(
  module => module.default ?? module,
  error => { if (compilerPath || error.code !== "ERR_MODULE_NOT_FOUND") throw error; return null; },
);

function readAuthSource(file) {
  try {
    return readFileSync(new URL(file), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    // A sparse checkout can verify tracked modules directly from its index.
    const name = fileURLToPath(file).slice(fileURLToPath(repo).length);
    const options = { cwd: fileURLToPath(repo), encoding: "utf8", maxBuffer: 128 * 1024 };
    const indexed = spawnSync("git", ["ls-files", "-t", "--", name], options);
    assert.equal(indexed.status, 0, indexed.stderr);
    assert.equal(indexed.stdout.trimEnd(), "S " + name);
    const blob = spawnSync("git", ["show", ":" + name], options);
    assert.equal(blob.status, 0, blob.stderr);
    return blob.stdout;
  }
}

const unavailableAuthDependency = "const unavailable = () => { throw new Error('Unexpected operation in the workspace auth fixture'); };";
const resolution = {
  load(file, context, next) {
    if (!authSourcePaths.has(file)) return next(file, context);
    const { outputText } = compiler.transpileModule(readAuthSource(file), {
      compilerOptions: { module: compiler.ModuleKind.ESNext, target: compiler.ScriptTarget.ES2022 },
      fileName: fileURLToPath(file),
    });
    return { format: "module", shortCircuit: true, source: outputText };
  },
  resolve(specifier, context, next) {
    if (context.parentURL === paths.sdk && specifier === "./prompts") {
      return next(data(`${unavailableAuthDependency} export const PromptClient = unavailable;`), context);
    }
    if (context.parentURL === paths.sdk && specifier === "./harbor") {
      return next(data(`${unavailableAuthDependency} export const HarborClient = unavailable, HarborHttpError = unavailable;`), context);
    }
    const modules = {
      "@open-evals/core": data([...[paths.core, paths.suiteCore, paths.suiteGraphs, paths.gymCore, paths.engine, paths.graph, paths.hash, paths.json,
        paths.scenarioCore, paths.scenarioArtifact, paths.scenarioComparison, paths.scenarioTrajectory, paths.scenarioStudy,
        paths.gymStudy, paths.systemStudy, paths.releaseEvidence, paths.harborCore,
        ...(compiler ? [paths.coreAuth] : [])]
        .map(source => `export * from "${source}";`), unavailableAuthDependency,
      "export const parseCustomEvalSetContract = unavailable, prepareCustomEvalSet = unavailable, validatePromptDraftInput = unavailable, normalizeGenericTrace = unavailable;"].join("\n")),
      "@open-evals/adapters": data([paths.adapter, paths.gymAdapter, paths.scenarioAdapter, paths.transport].map(source => `export * from "${source}";`).join("\n")),
      "@open-evals/db": data(`export * from "${paths.store}"; export * from "${paths.studyStore}"; export * from "${paths.engineStore}"; export * from "${paths.scenarioStore}";
        export * from "${paths.archiveStore}"; export * from "${paths.systemStudyStore}";
        export * from "${paths.gymStudyStore}"; export * from "${paths.harborStore}"; export * from "${paths.suiteReviewStore}";
        export {EngineRunStoreError} from "${paths.profile}"; export const isDatabaseUnavailable = () => false;
        ${unavailableAuthDependency}
        export const getCustomEvalSet = unavailable, listCustomEvalSets = unavailable, saveCustomEvalSet = unavailable;
        export const ensureWorkspaceForHostedUser = user => globalThis.workspaceSystemTest.resolveMembership(user);
        export const findApiKeyByHash = hash => globalThis.workspaceSystemTest.findApiKey(hash);`),
      "@/lib/system-runs": paths.web,
      "@/lib/release-evidence": paths.releaseWeb,
      "@/lib/scenario-campaign-runs": paths.scenarioWeb,
      "@/lib/system-suites": paths.suiteWeb,
      "@/lib/system-repeatability": paths.repeatabilityWeb,
      "@/lib/gym-runs": paths.gymWeb,
      "@/lib/custom-evals": data("export const requireCustomEvalAuth = (...args) => globalThis.workspaceSystemTest.auth(...args);"),
      "next/headers": data(`export const headers = () => new Headers(globalThis.workspaceSystemTest.requestHeaders);
        export const cookies = () => ({ get: name => globalThis.workspaceSystemTest.requestCookies.get(name) });`),
      "@/lib/supabase/server": data(`export const getSupabaseServerClient = () => globalThis.workspaceSystemTest.supabase;
        export const hasSupabaseConfig = () => Boolean(globalThis.workspaceSystemTest.supabase);`),
    };
    if (modules[specifier]) return next(modules[specifier], context);
    if (authSourcePaths.has(specifier)) return { url: specifier, shortCircuit: true };
    if (context.parentURL?.startsWith(dbRoot) && specifier === "./service") {
      return next(data("export const withTransaction = callback => globalThis.workspaceSystemTest.transaction(callback);"), context);
    }
    if (context.parentURL?.startsWith(dbRoot) && specifier === "./custom-datasets") {
      return next(data("export const loadCustomAwareDatasetSnapshot = (client, ws, id) => client.dataset(ws, id);"), context);
    }
    if (context.parentURL === paths.campaignWorkspace && specifier === "./auth") {
      return next(data(`export async function requireRouteAuth(role, permission) {
        if (role !== "viewer" || permission !== "evals:read") throw new Error("unexpected authority path");
        return { ...await globalThis.workspaceSystemTest.auth("read"), authKind: "session" };
      }`), context);
    }
    const resolved = resolveWorkspaceSource(specifier, context.parentURL) ?? specifier;
    return authSourcePaths.has(resolved) ? { url: resolved, shortCircuit: true } : next(resolved, context);
  }
};
const hooks = registerHooks(resolution);
const { POST } = await import(url("apps/web/app/api/v1/system-runs/route.ts"));
const { GET } = await import(url("apps/web/app/api/v1/system-runs/[runId]/route.ts"));
const { POST: comparePost } = await import(url("apps/web/app/api/v1/system-runs/compare/route.ts"));
const { POST: releaseEvidencePost } = await import(url("apps/web/app/api/v1/release-evidence/[operation]/route.ts"));
const { POST: reviewPost } = await import(url("apps/web/app/api/v1/system-runs/[runId]/calibration-review/route.ts"));
const { POST: manifestPost } = await import(url("apps/web/app/api/v1/system-runs/[runId]/calibration-manifest-row/route.ts"));
const { POST: rowPost } = await import(url("apps/web/app/api/v1/system-runs/[runId]/calibration-row/route.ts"));
const { POST: qualifyRepeatability } = await import(url("apps/web/app/api/v1/system-runs/[runId]/repeatability-qualification/route.ts"));
const { POST: planRepeatability } = await import(url("apps/web/app/api/v1/system-repeatability/plan/route.ts"));
const { POST: executeRepeatability, GET: getRepeatability } = await import(url("apps/web/app/api/v1/system-repeatability/[executionId]/route.ts"));
const { POST: gymPost } = await import(url("apps/web/app/api/v1/gym-runs/route.ts"));
const { GET: gymGet } = await import(url("apps/web/app/api/v1/gym-runs/[runId]/route.ts"));
const { POST: gymCompare } = await import(url("apps/web/app/api/v1/gym-runs/compare/route.ts"));
const { POST: gymJudgeCase } = await import(url("apps/web/app/api/v1/gym-runs/[runId]/judge-case/route.ts"));
const { POST: gymVerifyJudgment } = await import(url("apps/web/app/api/v1/gym-runs/[runId]/judgment/verify/route.ts"));
const { POST: createSuite } = await import(url("apps/web/app/api/v1/system-suites/route.ts"));
const { GET: getSuite, POST: stepSuite } = await import(url("apps/web/app/api/v1/system-suites/[executionId]/route.ts"));
const { POST: reportSuite } = await import(url("apps/web/app/api/v1/system-suites/[executionId]/report/route.ts"));
const { POST: planSuiteComparison } = await import(url("apps/web/app/api/v1/system-suites/comparisons/plan/route.ts"));
const { POST: compareSuites } = await import(url("apps/web/app/api/v1/system-suites/comparisons/compare/route.ts"));
const { POST: inspectSuiteCase } = await import(url("apps/web/app/api/v1/system-suites/comparisons/case/route.ts"));
const { POST: reviewSuites } = await import(url("apps/web/app/api/v1/system-suites/comparisons/reviews/route.ts"));
const { GET: getSuiteReview } = await import(url("apps/web/app/api/v1/system-suites/comparisons/reviews/[reviewId]/route.ts"));
const { POST: cancelSuite } = await import(url("apps/web/app/api/v1/system-suites/[executionId]/cancellation-requests/route.ts"));
const actualAuth = compiler ? {
  ...(await import(paths.customEvalAuth)), ...(await import(paths.routeAuth)), ...(await import(paths.coreAuth)),
} : null;
const { claimWorkspaceSystemSuiteBatch, cancelWorkspaceSystemSuite, getWorkspaceSystemReleaseArtifacts,
  getWorkspaceSystemRunEvidence } = await import(paths.store);
const { stableHash, textHash } = await import(paths.hash);
const { OpenEvalsClient } = await import(paths.sdk);
hooks.deregister();

const datasetId = "confirmation-fixture-v1";
const freshSnapshot = () => ({
  dataset: { id: "fixture", kind: "golden", name: "Fixture" },
  version: { id: datasetId, datasetId: "fixture", version: 1, createdAt: "2026-11-20T00:00:00.000Z", fingerprint: "fixture" },
  rows: [{ id: "confirmation-01", rowKey: "a", reviewStatus: "golden", input: { ask: "Confirm arrival" },
    metadata: { hidden: "scoped metadata" }, expectedOutput: { present: true, value: "private reference" },
    context: { present: false, value: null }, history: { present: false, value: null }, traceFixture: { present: false, value: null } }]
});
const decision = { passProbability: 0.96, evidenceConfidence: 0.98, selectedEvidenceId: "response" };
const plan = readSystemPlan({ schema: "open-evals-system-plan-v7", id: "confirmation-graph", concurrency: 3,
  nodes: [{ id: "produce", kind: "agent", adapter: "fixture", provider: "test", model: "test-agent",
    instructions: "Confirm", dependsOn: [], reads: [], receiveInput: true, output: { type: "string" },
    toolEvidence: { argumentPaths: [] } }],
  outputs: ["produce"], checks: [
    { id: "no-tools", kind: "tool_count", severity: "required", node: "produce", minimum: 0, maximum: 0 },
    { id: "confirmed", kind: "semantic", severity: "required", rubric: "Does the response confirm arrival?", minimumScore: 80,
      judge: { adapter: "fixture-judge", provider: "test", model: "test-qualitative" },
      council: [
        { id: "first", adapter: "fixture-decisions", provider: "openai-decisions", model: "test-first", minimumConfidence: 0.9 },
        { id: "second", adapter: "fixture-judge", provider: "test", model: "test-second" },
        { id: "third", adapter: "fixture-judge", provider: "test", model: "test-third" },
      ],
      councilQuorum: 2,
      evidence: [{ id: "response", source: { kind: "node_output", node: "produce", path: [] } }] },
  ] });
const reference = systemBindingReference(plan, "a".repeat(64), "b".repeat(64));
const candidatePlan = readSystemPlan({ ...plan, nodes: [{ ...plan.nodes[0], instructions: "Candidate fixture" }] });
const candidateReference = systemBindingReference(candidatePlan, reference.driverSha256, reference.judgeSha256);
const strictPlan = readSystemPlan({ ...candidatePlan, checks: [candidatePlan.checks[0], {
  ...candidatePlan.checks[1], councilQuorum: 3,
}] });
const strictReference = systemBindingReference(strictPlan, reference.driverSha256);
const cascadePlan = readSystemPlan({ ...plan, schema: "open-evals-system-plan-v8", checks: [plan.checks[0], {
  ...plan.checks[1], judge: { adapter: "fixture-decisions", provider: "openai-decisions", model: "test-primary",
    minimumConfidence: 0.9 }, fallbackJudge: plan.checks[1].judge,
}] });
const cascadeReference = systemBindingReference(cascadePlan, reference.driverSha256);
const timedPlan = readSystemPlan({ ...plan, schema: "open-evals-system-plan-v10" });
const timedReference = systemBindingReference(timedPlan, reference.driverSha256, reference.judgeSha256);
const token = "workspace-system-test-only-token-not-a-credential";
const draft = (overrides = {}) => ({ schemaVersion: "workspace-system-run-request-v1", runId: randomUUID(),
  datasetVersionId: datasetId, rowId: "confirmation-01", systemId: reference.systemId,
  bindingFingerprint: reference.bindingFingerprint, ...overrides });
const post = value => POST(new Request("http://example.invalid/api/v1/system-runs", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value)
}));
const get = runId => GET(new Request(`http://example.invalid/api/v1/system-runs/${runId}`), { params: Promise.resolve({ runId }) });
const compare = value => comparePost(new Request("http://example.invalid/api/v1/system-runs/compare", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: typeof value === "string" ? value : JSON.stringify(value)
}));
const systemComparisonCli = (task, edit) => portableWorkspaceCli(task, "system", new Map([
  ["POST /api/v1/system-runs", POST],
  ["POST /api/v1/system-runs/compare", comparePost],
  ["GET /api/v1/system-runs/:id", GET],
  ["GET /api/v1/system-repeatability/:id", getRepeatability],
]), edit);

async function verifyPortableSystemComparison(portable, selection, record) {
  const { file, save, cli, read, executable, child } = portable;
  const python = process.env.OPEN_EVALS_TEST_PYTHON ?? "python3.12";
  await save("selection.json", selection);
  const result = await cli(["workspace-compare", "--file", file("selection.json"),
    "--plan-fingerprint", record.planFingerprint, "--out", file("comparison.json")],
    record.decision === "pass" ? 0 : 3, { OPEN_EVALS_PYTHON: python });
  const expected = { verified: true, planFingerprint: record.planFingerprint,
    fingerprint: record.fingerprint, decision: record.decision };
  assert.deepEqual(result, { ...expected, artifactWrite: "created" });
  assert.equal((await stat(file("comparison.json"))).mode & 0o777, 0o600);
  const bundle = await read("comparison.json");
  assert.deepEqual(bundle.record, record);
  assert.equal(bundle.expectedPlanFingerprint, record.planFingerprint);
  const verified = spawnSync(executable, ["system", "release-verify", file("comparison.json")],
    { ...child, env: { ...child.env, OPEN_EVALS_PYTHON: python }, encoding: "utf8", timeout: 20000 });
  assert.equal(verified.status, 0, verified.stderr);
  assert.deepEqual(JSON.parse(verified.stdout), expected);
  return bundle;
}

const calibrate = (runId, operation, value) => {
  const { handler, suffix } = {
    review: { handler: reviewPost, suffix: "calibration-review" },
    manifest: { handler: manifestPost, suffix: "calibration-manifest-row" },
    row: { handler: rowPost, suffix: "calibration-row" },
  }[operation];
  return handler(new Request(`http://example.invalid/api/v1/system-runs/${runId}/${suffix}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: typeof value === "string" ? value : JSON.stringify(value)
  }), { params: Promise.resolve({ runId }) });
};

async function checkWorkspaceDispatch(t, { inProcess }) {
  let state = { plans: new Map(), runs: new Map(), samples: new Map(), results: new Map(),
    suites: new Map(), suiteReviews: new Map(), qualifications: new Map(), studyRuns: new Map(), studyEvents: new Map(), audits: [] };
  let currentWorkspace = "workspace-a";
  let currentActor = "editor";
  let snapshot = freshSnapshot();
  const additionalDatasets = new Map();
  const foreignDatasets = new Map();
  let authDenied = false;
  let dbNow = new Date("2026-11-20T08:00:00.000Z");
  let failSuiteSample;
  let sequence = Promise.resolve();
  let authMode;
  const transactionScope = new AsyncLocalStorage();
  binding.auth = async mode => {
    assert.ok(["read", "write"].includes(mode));
    authMode = mode;
    if (authDenied) throw Object.assign(new Error("Auth required"), { status: 403 });
    return { workspaceId: currentWorkspace, user: { id: currentActor } };
  };
  binding.transaction = callback => {
    const work = sequence.then(() => transactionScope.run(true, async () => {
      const next = structuredClone(state);
      const reply = await callback({
        dataset(ws, id) {
          if (ws === "workspace-b") return structuredClone(foreignDatasets.get(id));
          if (ws !== "workspace-a") return undefined;
          return structuredClone(id === datasetId ? snapshot : additionalDatasets.get(id));
        },
        async query(sql, args) {
          if (sql.includes("from workspaces")) return { rows: [{ id: args[0] }] };
          if (sql.includes("left join workflow_events c")) {
            const [workspaceId, id, profile, claimed, settled, , claimType, settleType] = args;
            const run = next.studyRuns.get(id);
            if (!run || run.workspaceId !== workspaceId || run.profile !== profile) return { rows: [] };
            const event = (key, type) => {
              const saved = next.studyEvents.get(key);
              return saved?.run === id && saved.type === type ? saved : undefined;
            };
            const settlement = event(settled, settleType);
            return { rows: [{ ...run, claim: event(claimed, claimType)?.payload, settlementId: settlement?.id,
              result: settlement?.payload, readAt: dbNow }] };
          }
          if (sql.includes("from workflow_runs") && args[2] === "workspace-system-repeatability-v1") {
            const [workspaceId, id, type, subject, key] = args;
            const stored = next.qualifications.get(id);
            return { rows: stored?.workspaceId === workspaceId && stored.type === type &&
              stored.subject === subject && stored.key === key && stored.status === "completed" ? [stored] : [] };
          }
          if (sql.includes("from workflow_runs") && args[2] === "workspace-system-suite-review-v1") {
            const [workspaceId, id, type, subject, key] = args;
            const stored = next.suiteReviews.get(id);
            return { rows: stored?.workspaceId === workspaceId && stored.type === type && stored.subject === subject &&
              stored.key === key && stored.status === "completed" ? [stored] : [] };
          }
          if (sql.includes("from workflow_runs where workspace_id")) {
            const stored = next.suites.get(args[1]);
            return { rows: stored?.workspaceId === args[0] && stored.type === args[2] ? [stored] : [] };
          }
          if (sql === "select clock_timestamp() as now") return { rows: [{ now: dbNow }] };
          if (sql.includes("from run_plans p left join eval_runs")) {
            const stored = next.plans.get(args[1]);
            if (!stored || stored.workspaceId !== args[0]) return { rows: [] };
            const run = [...next.runs.values()].find(run => run.plan === args[1]);
            const sample = [...next.samples.values()].find(sample => sample.runId === run?.id);
            const record = next.results.get(args[2]);
            return { rows: [{ ...stored, runId: run?.id, scope: run?.workspaceId, key: run?.key, status: run?.status,
              sampleId: sample?.id, sampleStatus: sample?.status, sampleRowId: sample?.rowId, sampleHash: sample?.hash,
              sampleSource: sample?.source, workflowId: record?.id, workflowStatus: record?.status, workflowScope: record?.workspaceId,
              workflowSubject: record?.subject, workflowKey: record?.key, workflowType: record?.type, result: record?.result, readAt: dbNow }] };
          }
          if (sql.startsWith("insert into run_plans")) {
            const [id, workspaceId, raw, fingerprint] = args;
            assert.equal(next.plans.has(id), false);
            next.plans.set(id, { workspaceId, claim: JSON.parse(raw), fingerprint });
          } else if (sql.startsWith("insert into eval_runs")) {
            const [id, workspaceId, plan, key] = args;
            next.runs.set(id, { id, workspaceId, plan, key, status: "running" });
          } else if (sql.startsWith("insert into run_samples")) {
            const [id, runId, rowId, source, hash] = args;
            if (rowId === failSuiteSample) throw new Error("Fixture batch transaction interrupted");
            next.samples.set(id, { id, runId, rowId, source, hash, status: "running" });
          } else if (sql.startsWith("update eval_runs") || sql.startsWith("update run_samples")) {
            const record = (sql.startsWith("update eval_runs") ? next.runs : next.samples).get(args[0]);
            if (record?.status !== "running") return { rows: [] };
            record.status = args[1];
            return { rows: [{ id: record.id }] };
          } else if (sql.startsWith("insert into workflow_runs") && args[2] === "workspace-system-repeatability-run-v1") {
            const [id, workspaceId, profile, subject, key] = args;
            if (next.studyRuns.has(id)) return { rows: [] };
            next.studyRuns.set(id, { id, workspaceId, profile, subject, key, status: "running" });
            return { rows: [{ id }] };
          } else if (sql.startsWith("insert into workflow_events")) {
            const [id, run, raw, type] = args;
            assert.ok(next.studyRuns.has(run) && !next.studyEvents.has(id));
            next.studyEvents.set(id, { id, run, type, payload: JSON.parse(raw) });
          } else if (sql.startsWith("update workflow_runs") && sql.includes("status = 'cancelled'")) {
            const [workspaceId, id] = args;
            const suite = next.suites.get(id);
            if (suite?.workspaceId !== workspaceId || suite.status !== "planned") return { rows: [] };
            suite.status = "cancelled";
            return { rows: [{ id }] };
          } else if (sql.startsWith("update workflow_runs")) {
            const [id, status] = args;
            const run = next.studyRuns.get(id);
            if (run?.status !== "running") return { rows: [] };
            run.status = status;
            return { rows: [{ id }] };
          } else if (sql.startsWith("insert into workflow_runs") && sql.includes("'planned'")) {
            const [id, workspaceId, type, subject, raw] = args;
            if (next.suites.has(id)) return { rows: [] };
            next.suites.set(id, { workspaceId, type, subject, key: subject, status: "planned", record: JSON.parse(raw) });
            return { rows: [{ id }] };
          } else if (sql.startsWith("insert into workflow_runs") && args[2] === "workspace-system-repeatability-v1") {
            const [id, workspaceId, type, subject, key, raw] = args;
            if (!next.qualifications.has(id)) {
              next.qualifications.set(id, { workspaceId, type, subject, key, status: "completed", record: JSON.parse(raw) });
            }
          } else if (sql.startsWith("insert into workflow_runs") && args[2] === "workspace-system-suite-review-v1") {
            const [id, workspaceId, type, subject, key, raw] = args;
            assert.equal(next.suiteReviews.has(id), false);
            next.suiteReviews.set(id, { workspaceId, type, subject, key, status: "completed", record: JSON.parse(raw) });
          } else if (sql.startsWith("insert into workflow_runs")) {
            const [id, workspaceId, type, subject, status, key, raw] = args;
            assert.equal(next.results.has(id), false);
            next.results.set(id, { id, workspaceId, type, subject, status, key, result: JSON.parse(raw) });
          } else if (sql.startsWith("insert into audit_events")) next.audits.push(args);
          else assert.fail("Unexpected SQL: " + sql);
          return { rows: [] };
        }
      });
      state = next;
      return reply;
    }));
    sequence = work.catch(() => undefined);
    return work;
  };

  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let driverCalls = 0;
  let pauseSuiteDriver;
  let studyJudge;
  let suiteReceiptUsage;
  const judgeCalls = [];
  const bindings = [reference, candidateReference, strictReference, cascadeReference, timedReference];
  const sourcePin = process.env.OPEN_EVALS_TEST_ENGINE_SOURCE_PIN;
  const enginePin = sourcePin ?? process.env.OPEN_EVALS_TEST_ENGINE_PIN;
  const attestedEngine = enginePin && await attestSystemEngine(enginePin, { source: Boolean(sourcePin) });
  const engineCommands = [];
  const registry = {
    list: () => bindings,
    get(systemId, fingerprint) {
      assert.equal(systemId, reference.systemId);
      const binding = bindings.findIndex(item => item.bindingFingerprint === fingerprint);
      assert.ok(binding >= 0);
      const selected = bindings[binding];
      const candidate = selected !== reference && selected !== timedReference;
      const answer = candidate ? "Arrival unconfirmed" : "Arrival confirmed";
      const vote = candidate ? { ...decision, passProbability: 0.54 } : decision;
      return { plan: [plan, candidatePlan, strictPlan, cascadePlan, timedPlan][binding], reference: selected, async driver({ node, evidence }) {
        driverCalls++;
        if (driverCalls === 1) { started.resolve(); await release.promise; }
        if (pauseSuiteDriver) await pauseSuiteDriver(driverCalls);
        const input = evidence.input.reference === true ? { ask: "Confirm arrival", reference: true } : { ask: "Confirm arrival" };
        assert.deepEqual(evidence, { input, dependencies: [] });
        return { adapter: node.adapter, provider: node.provider, model: node.model, requestId: "fixture-response",
          output: answer, toolTrace: { complete: true, calls: [] },
          ...(suiteReceiptUsage?.targets ? { usage: suiteReceiptUsage.targets } : {}) };
      }, async judge({ judge, evidence, council }) {
        assert.deepEqual(evidence, [{ id: "response", value: answer }]);
        judgeCalls.push(judge.model);
        if (judge.provider === "openai-decisions") {
          const { adapter, provider, model } = judge;
          return { adapter, provider, model, requestId: "fixture-" + model, decision: vote, usage: { inputTokens: 30, outputTokens: 3 } };
        }
        if (council.phase === "adjudicator") {
          const members = [["second", 60], ["third", 85]];
          assert.deepEqual(council.votes.map(vote => [vote.memberId, vote.score]), candidate ? members : [["first", 100], ...members]);
          assert.deepEqual(council.quorum, { minimumScored: 2, abstainedMemberIds: candidate ? ["first"] : [] });
        }
        const score = judge.model === "test-second" ? 60 : judge.model === "test-third" ? 85 : candidate ? 20 : 92;
        const requestId = studyJudge && council.phase === "adjudicator" ? await studyJudge() : "fixture-" + judge.model;
        return { ...judge, requestId, score,
          rationale: "Checked whether arrival was confirmed.",
          citations: [{ evidenceId: "response", quote: answer }],
          ...(suiteReceiptUsage?.judges ? { usage: suiteReceiptUsage.judges } : {}) };
      } };
    }
  };
  const worker = createSystemWorker({ token, harbor: true, engine: attestedEngine ? {
    ...attestedEngine,
    runEngine(args, input, limits) {
      engineCommands.push(args[0]);
      return attestedEngine.runEngine(args, input, limits);
    },
  } : undefined, registry });
  t.after(() => release.resolve());
  let systemOrigin = "http://127.0.0.1:4170";
  if (!inProcess) {
    worker.listen(0, "127.0.0.1");
    await once(worker, "listening");
    systemOrigin = `http://127.0.0.1:${worker.address().port}`;
    t.after(async () => { worker.closeAllConnections(); await new Promise(resolve => worker.close(resolve)); });
  }
  const configuration = {
    OPEN_EVALS_SYSTEM_ORIGIN: systemOrigin,
    OPEN_EVALS_SYSTEM_TOKEN: token,
    OPEN_EVALS_SYSTEM_GRANTS: JSON.stringify(["workspace-a", "workspace-b"].flatMap(workspaceId =>
      bindings.map(({ systemId, bindingFingerprint }) => ({ workspaceId, systemId, bindingFingerprint }))))
  };
  const nativeFetch = globalThis.fetch;
  const workerFetch = inProcess ? createWorkerFetch(worker, systemOrigin) : nativeFetch;
  const previous = Object.fromEntries(Object.keys(configuration).map(key => [key, process.env[key]]));
  Object.assign(process.env, configuration);
  t.after(() => {
    globalThis.fetch = nativeFetch;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  let fetchCount = 0;
  let disconnect = false;
  globalThis.fetch = (url, options) => {
    assert.equal(transactionScope.getStore(), undefined);
    const submitted = JSON.parse(options.body);
    assert.ok(bindings.some(item => item.bindingFingerprint === submitted.bindingFingerprint));
    assert.deepEqual(submitted, { systemId: reference.systemId, bindingFingerprint: submitted.bindingFingerprint,
      caseId: "confirmation-01", input: { ask: "Confirm arrival" } });
    fetchCount++;
    if (disconnect) throw new Error("Connection lost after claim");
    return workerFetch(url, options);
  };

  authDenied = true;
  assert.equal((await post(draft())).status, 403);
  authDenied = false;
  assert.equal((await post(draft({ bindingFingerprint: "b".repeat(64) }))).status, 403);
  assert.equal((await post(draft({ rowId: "unknown" }))).status, 404);
  snapshot.rows[0].reviewStatus = "reviewed";
  assert.equal((await post(draft())).status, 422);
  snapshot = freshSnapshot();
  assert.equal(fetchCount, 0);
  assert.equal(state.plans.size, 0);

  const request = draft({ runId: "00000000-0000-4000-8000-000000000001" });
  const pending = post(request);
  await Promise.race([started.promise, pending.then(() => assert.fail("Claim did not reach adapter"))]);
  assert.equal((await post(request)).status, 202);
  assert.equal((await post({ ...request, rowId: "different" })).status, 409);
  assert.deepEqual(await (await get(request.runId)).json(), { runId: request.runId, state: "running" });
  assert.deepEqual(await getWorkspaceSystemRunEvidence("workspace-a", request.runId), { state: "running" });
  assert.equal((await calibrate(request.runId, "review", {})).status, 409);
  currentWorkspace = "workspace-b";
  assert.equal((await get(request.runId)).status, 404);
  assert.equal(await getWorkspaceSystemRunEvidence("workspace-b", request.runId), undefined);
  assert.equal((await post(request)).status, 404);
  currentWorkspace = "workspace-a";
  dbNow = new Date("2026-11-20T08:03:00.000Z");
  assert.deepEqual(await (await get(request.runId)).json(), { runId: request.runId, state: "outcome_unknown" });
  assert.equal((await post(request)).status, 409);
  snapshot.rows[0].input.ask = "Changed after reservation";
  release.resolve();
  const response = await pending;
  assert.equal(response.status, 201);
  const artifact = await response.text();
  assert.deepEqual(await getWorkspaceSystemRunEvidence("workspace-a", request.runId),
    { state: "completed", artifactJson: artifact, claimedAt: "2026-11-20T08:00:00.000Z" });
  const replayed = replaySystemArtifact(JSON.parse(artifact));
  assert.equal(replayed.request.input.ask, "Confirm arrival");
  assert.equal(replayed.decision, "pass");
  assert.equal(replayed.run.schema, "open-evals-system-run-v7");
  assert.equal(replayed.run.judgments[0].receipt.score, 92);
  assert.deepEqual(replayed.run.judgments[0].council.votes.map(vote => vote.receipt.score), [100, 60, 85]);
  assert.deepEqual(replayed.run.judgments[0].council.votes[0].receipt.decision, decision);
  assert.equal(await (await get(request.runId)).text(), artifact);
  const retried = await post(request);
  assert.equal(retried.headers.get("x-open-evals-replayed"), "true");
  assert.equal(await retried.text(), artifact);
  assert.equal(driverCalls, 1);
  assert.deepEqual(judgeCalls, ["test-first", "test-second", "test-third", "test-qualitative"]);
  assert.equal(fetchCount, 1);
  assert.equal(state.audits.length, 2);

  snapshot = freshSnapshot();
  disconnect = true;
  const uncertain = draft();
  const error = await post(uncertain);
  assert.equal(error.status, 502);
  assert.deepEqual(await error.json(), { runId: uncertain.runId, state: "outcome_unknown" });
  assert.equal((await post(uncertain)).status, 409);
  assert.equal(fetchCount, 2);
  assert.equal(driverCalls, 1);
  if (inProcess) return;

  await t.test("portable CLI dispatches, reads, exports and replays a pinned workspace graph", async cliTest => {
    disconnect = false;
    snapshot = freshSnapshot();
    let corrupt = false;
    const { file, save, cli, requestCount, archive, executable, child } = await portableWorkspaceCli(cliTest, "system", new Map([
      ["POST /api/v1/system-runs", POST],
      ["GET /api/v1/system-runs/:id", GET],
    ]), raw => {
      if (!corrupt) return raw;
      const edited = JSON.parse(raw);
      edited.decision = "fail";
      return JSON.stringify(edited);
    });
    const candidate = draft();
    const source = {
      schemaVersion: "open-evals-reference-eval-inputs-v1",
      datasetVersionId: candidate.datasetVersionId,
      referenceFingerprint: "a".repeat(64),
      recordFingerprint: "b".repeat(64),
      rows: [{ rowId: candidate.rowId, input: snapshot.rows[0].input }],
    };
    await save("draft.json", candidate);
    await save("inputs.json", { ...source, datasetVersionId: "unrelated" });
    const command = ["workspace-run", "--file", file("draft.json"), "--source-file", file("inputs.json"),
      "--out", file("system.json")];
    assert.equal((await cli(command, 1)).error, "system_workspace_reference_input_invalid");
    assert.equal(requestCount(), 0);
    await save("inputs.json", source);

    const begun = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const before = driverCalls;
    pauseSuiteDriver = async () => { begun.resolve(); await resume.promise; };
    let finished;
    try {
      finished = cli(command);
      await Promise.race([begun.promise, finished.then(() => assert.fail("CLI dispatch did not reach the worker"))]);
      const inFlight = { runId: candidate.runId, state: "running" };
      assert.deepEqual(await cli(["workspace-status", "--run-id", candidate.runId]), inFlight);
      assert.deepEqual(await cli(command), inFlight);
      await assert.rejects(readFile(file("system.json")), { code: "ENOENT" });
    } finally {
      pauseSuiteDriver = undefined;
      resume.resolve();
    }
    const sealed = await finished;
    assert.equal(sealed.decision, "pass");
    assert.equal(sealed.referenceInputMatched, true);
    assert.equal(sealed.artifactWrite, "created");
    assert.equal(sealed.replayed, false);
    assert.equal(sealed.bindingFingerprint, candidate.bindingFingerprint);
    const disk = await readFile(file("system.json"), "utf8");
    assert.equal(disk, await (await get(candidate.runId)).text());
    assert.equal((await stat(file("system.json"))).mode & 0o777, 0o600);
    assert.doesNotMatch(disk, /private reference|scoped metadata/);
    const replay = await cli(command);
    assert.equal(replay.artifactWrite, "unchanged");
    assert.equal(replay.replayed, true);
    assert.equal(driverCalls, before + 1);

    const exportRun = pin => ["workspace-export", "--run-id", candidate.runId, "--artifact-fingerprint", pin,
      "--out", file("recovered.json")];
    assert.equal((await cli(exportRun("0".repeat(64)), 1)).error, "system_workspace_artifact_pin_mismatch");
    corrupt = true;
    try {
      assert.equal((await cli(exportRun(sealed.fingerprint), 1)).error, "system_workspace_response_invalid");
    } finally { corrupt = false; }
    await assert.rejects(readFile(file("recovered.json")), { code: "ENOENT" });
    assert.equal((await cli(exportRun(sealed.fingerprint))).artifactWrite, "created");
    assert.equal(await readFile(file("recovered.json"), "utf8"), disk);
    const verified = spawnSync(executable, ["system", "verify", file("recovered.json")], { ...child, encoding: "utf8" });
    assert.equal(verified.status, 0, verified.stderr);
    assert.deepEqual(JSON.parse(verified.stdout), {
      verified: true, bindingFingerprint: candidate.bindingFingerprint,
      decision: "pass", fingerprint: sealed.fingerprint,
    });

    const wrong = { ...source, rows: [{ rowId: candidate.rowId, input: { ask: "Wrong row contents" } }] };
    await save("inputs.json", wrong);
    assert.equal((await cli(command, 1)).error, "system_workspace_reference_input_mismatch");
    assert.equal(driverCalls, before + 1);

    await save("uncertain.json", uncertain);
    const unsettled = { runId: uncertain.runId, state: "outcome_unknown" };
    assert.deepEqual(await cli(["workspace-status", "--run-id", uncertain.runId]), unsettled);
    assert.deepEqual(await cli(["workspace-run", "--file", file("uncertain.json"), "--out", file("unknown.json")], 1),
      { ...unsettled, status: 409 });
    assert.equal(driverCalls, before + 1);
    await assert.rejects(readFile(file("unknown.json")), { code: "ENOENT" });

    const failed = draft({ bindingFingerprint: candidateReference.bindingFingerprint });
    await save("failed.json", failed);
    const rejected = await cli(["workspace-run", "--file", file("failed.json"), "--out", file("failed-artifact.json")], 3);
    assert.equal(rejected.decision, "fail");
    assert.equal(await readFile(file("failed-artifact.json"), "utf8"), await (await get(failed.runId)).text());
    assert.equal(driverCalls, before + 2);

    const importedCase = { ...candidate, schemaVersion: "workspace-system-run-request-v3", runId: randomUUID(),
      caseId: "imported-case", expectedInputFingerprint: stableHash(source.rows[0].input, 64) };
    const importedCandidate = { ...importedCase, runId: randomUUID(), bindingFingerprint: candidateReference.bindingFingerprint };
    await save("inputs.json", source);
    const priorFetch = globalThis.fetch;
    globalThis.fetch = async (address, options) => {
      const { caseId, input } = JSON.parse(options.body);
      assert.deepEqual({ caseId, input }, { caseId: importedCase.caseId, input: source.rows[0].input });
      return nativeFetch(address, options);
    };
    try {
      const picked = [];
      for (const [draft, exitCode] of [[importedCase, 0], [importedCandidate, 3]]) {
        const name = draft.runId;
        await save(name + ".json", draft);
        const result = await cli(["workspace-run", "--file", file(name + ".json"), "--pin-source-file", file("inputs.json"),
          "--out", file(name + "-artifact.json")], exitCode);
        assert.equal(result.caseId, draft.caseId);
        picked.push([draft.runId, await readFile(file(name + "-artifact.json"), "utf8")]);
      }
      const rows = picked.map(([runId]) => ({ runId, caseId: importedCase.caseId }));
      assert.deepEqual(await getWorkspaceSystemReleaseArtifacts("workspace-a", rows), new Map(picked));
      await assert.rejects(getWorkspaceSystemReleaseArtifacts("workspace-a", rows.map(row => ({ ...row, caseId: candidate.rowId }))),
        { message: "system_release_case_mismatch" });
    } finally {
      globalThis.fetch = priorFetch;
    }
    cliTest.diagnostic(`Portable CLI archive ${createHash("sha256").update(await readFile(archive)).digest("hex")}, graph artifact ${sealed.fingerprint}`);
  });

  await t.test("pins the worker before dispatch and keeps workspace suite checkpoints on the approved package", async sub => {
    const pinKey = "OPEN_EVALS_SYSTEM_WORKER_SOURCE_SHA256";
    let wrongCheckpointSource = false;
    const portable = await portableWorkspaceCli(sub, "suite", new Map([
      ["GET /api/v1/system-suites/:id", getSuite],
      ["POST /api/v1/system-suites/:id", stepSuite],
    ]), raw => wrongCheckpointSource ? JSON.stringify({ ...JSON.parse(raw), workerSourceSha256: otherPin }) : raw);
    const manifest = await readFile(portable.file("open-evals-workers/SHA256SUMS"));
    const sourcePin = createHash("sha256").update(manifest).digest("hex");
    const otherPin = (sourcePin[0] === "0" ? "1" : "0") + sourcePin.slice(1);
    const loadPackaged = name => import(pathToFileURL(portable.file("open-evals-workers/apps/cli/src/system/" + name + ".mjs")));
    const { attestSystemWorkerSource } = await loadPackaged("runtime-identity");
    const packaged = await loadPackaged("server");
    const runtimeIntegrity = await attestSystemWorkerSource(sourcePin);
    const { identity } = runtimeIntegrity;
    const attested = packaged.createSystemWorker({ token, registry, runtimeIntegrity });
    attested.listen(0, "127.0.0.1");
    await once(attested, "listening");
    const priorFetch = globalThis.fetch;
    const priorPin = process.env[pinKey];
    const priorOrigin = process.env.OPEN_EVALS_SYSTEM_ORIGIN;
    const priorSnapshot = snapshot;
    sub.after(async () => {
      globalThis.fetch = priorFetch;
      if (priorPin === undefined) delete process.env[pinKey];
      else process.env[pinKey] = priorPin;
      process.env.OPEN_EVALS_SYSTEM_ORIGIN = priorOrigin;
      snapshot = priorSnapshot;
      attested.closeAllConnections();
      await new Promise(resolve => attested.close(resolve));
    });
    snapshot = freshSnapshot();
    process.env.OPEN_EVALS_SYSTEM_ORIGIN = `http://127.0.0.1:${attested.address().port}`;
    const calls = [];
    let substituteArtifact, lastWorkerStatus;
    globalThis.fetch = async (url, options) => {
      assert.equal(transactionScope.getStore(), undefined);
      const path = new URL(url).pathname;
      const body = JSON.parse(options.body);
      calls.push({ path, body });
      if (substituteArtifact !== undefined) {
        return new Response(substituteArtifact, { headers: { "Content-Type": "application/json" } });
      }
      const response = await nativeFetch(url, options);
      lastWorkerStatus = response.status;
      return response;
    };

    process.env[pinKey] = "invalid";
    const untouched = structuredClone(state);
    const invalid = await post(draft());
    assert.equal(invalid.status, 503);
    assert.deepEqual(await invalid.json(), { error: "system_worker_source_pin_invalid" });
    assert.deepEqual(state, untouched);
    assert.equal(calls.length, 0);
    const before = driverCalls;
    process.env[pinKey] = otherPin;
    const mismatch = draft();
    assert.equal((await post(mismatch)).status, 502);
    assert.equal(lastWorkerStatus, 409);
    assert.equal(driverCalls, before);
    assert.equal((await getWorkspaceSystemRunEvidence("workspace-a", mismatch.runId)).state, "outcome_unknown");

    process.env[pinKey] = sourcePin;
    process.env.OPEN_EVALS_SYSTEM_ORIGIN = priorOrigin;
    assert.equal((await post(draft())).status, 502);
    assert.equal(lastWorkerStatus, 409);
    assert.equal(driverCalls, before);
    process.env.OPEN_EVALS_SYSTEM_ORIGIN = `http://127.0.0.1:${attested.address().port}`;
    substituteArtifact = artifact;
    const unbound = draft();
    assert.equal((await post(unbound)).status, 502);
    assert.equal((await getWorkspaceSystemRunEvidence("workspace-a", unbound.runId)).state, "outcome_unknown");
    substituteArtifact = undefined;

    const approval = draft();
    const accepted = await post(approval);
    assert.equal(accepted.status, 201);
    const raw = await accepted.text();
    assert.deepEqual(replaySystemArtifact(JSON.parse(raw)).runtime, identity);
    assert.equal(driverCalls, before + 1);
    assert.deepEqual(calls.at(-1), { path: "/v1/system-runs", body: {
      schema: "open-evals-system-pinned-request-v1", expectedSourceManifestSha256: sourcePin,
      payload: { systemId: reference.systemId, bindingFingerprint: approval.bindingFingerprint,
        caseId: approval.rowId, input: { ask: "Confirm arrival" } },
    } });
    assert.equal(await (await get(approval.runId)).text(), raw);
    assert.equal(await (await post(approval)).text(), raw);
    const foreignResult = JSON.parse(raw);
    delete foreignResult.fingerprint;
    foreignResult.runtime.sourceManifestSha256 = otherPin;
    const resealed = { ...foreignResult, fingerprint: createHash("sha256").update(JSON.stringify(foreignResult)).digest("hex") };
    assert.equal(replaySystemArtifact(resealed).runtime.sourceManifestSha256, otherPin);
    const foreign = draft();
    substituteArtifact = JSON.stringify(resealed);
    assert.equal((await post(foreign)).status, 502);
    assert.equal((await getWorkspaceSystemRunEvidence("workspace-a", foreign.runId)).state, "outcome_unknown");
    substituteArtifact = undefined;
    process.env[pinKey] = otherPin;
    const conflict = await post(approval);
    assert.equal(conflict.status, 409);
    assert.equal(driverCalls, before + 1);
    assert.equal(await (await get(approval.runId)).text(), raw);
    process.env[pinKey] = sourcePin;

    snapshot.rows.push({ ...structuredClone(snapshot.rows[0]), id: "confirmation-02", rowKey: "b" });
    const executionId = randomUUID();
    const suite = { schemaVersion: "workspace-system-suite-draft-v2", executionId, maximumInvocations: 10,
      policy: { overallThreshold: 100, ciThreshold: 100, criticalityThresholds: { critical: 100 } },
      stopPolicy: { batchSize: 1, stopOnUnreachableDataset: true },
      agents: [{ systemId: reference.systemId, bindingFingerprint: reference.bindingFingerprint, riskProfile: "critical_risk",
        evalSetThreshold: 100, datasetPassRateThreshold: 100,
        datasets: [{ id: "fixture", datasetVersionId: datasetId, rowIds: snapshot.rows.map(row => row.id), threshold: 100 }] }],
    };
    const suiteUrl = "http://example.invalid/api/v1/system-suites";
    const jsonRequest = (path, body) => new Request(path, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const context = { params: Promise.resolve({ executionId }) };
    const step = view => stepSuite(jsonRequest(suiteUrl + "/" + executionId, {
      expectedApprovalFingerprint: view.approvalFingerprint, expectedCheckpointFingerprint: view.checkpointFingerprint,
    }), context);
    const planned = await createSuite(jsonRequest(suiteUrl, suite));
    assert.equal(planned.status, 200);
    const initial = await planned.json();
    assert.equal(initial.workerSourceSha256, sourcePin);
    const first = await (await step(initial)).json();
    assert.equal(first.observedCases, 1);
    assert.equal(calls.at(-1).path, "/v1/system-runs/batch");
    assert.equal(calls.at(-1).body.expectedSourceManifestSha256, sourcePin);
    const checkpointState = structuredClone(state);
    const checkpointCalls = calls.length;
    process.env[pinKey] = otherPin;
    const refused = await step(first);
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), { error: "system_suite_worker_source_approval_changed" });
    assert.deepEqual(state, checkpointState);
    assert.equal(calls.length, checkpointCalls);
    const historical = await (await getSuite(new Request(suiteUrl + "/" + executionId), context)).json();
    assert.equal(historical.checkpointFingerprint, first.checkpointFingerprint);
    process.env[pinKey] = sourcePin;
    const complete = await (await step(first)).json();
    assert.equal(complete.status, "ready");
    assert.equal(complete.observedCases, 2);
    assert.equal(complete.workerSourceSha256, sourcePin);
    for (const sample of complete.cases) {
      const saved = await (await get(sample.runId)).json();
      assert.deepEqual(replaySystemArtifact(saved).runtime, identity);
    }
    assert.equal((await portable.cli(["status", "--run-id", executionId])).workerSourceSha256, sourcePin);
    await portable.save("checkpoint.json", first);
    wrongCheckpointSource = true;
    const edited = await portable.cli(["step", "--file", portable.file("checkpoint.json"), "--out", portable.file("edited.json")], 1);
    assert.equal(edited.error, "suite_response_invalid");
    await assert.rejects(readFile(portable.file("edited.json")), { code: "ENOENT" });
    sub.diagnostic(`Worker-pinned workspace graph ${JSON.parse(raw).fingerprint}, suite ${complete.approvalFingerprint}, checkpoint ${complete.checkpointFingerprint}`);
  });

  let releaseFixture, releaseSources, savedGraphRelease;
  await t.test("compares stored bindings under read access and replays the same report offline", async sub => {
    disconnect = false;
    const candidate = draft({ bindingFingerprint: candidateReference.bindingFingerprint });
    const created = await post(candidate);
    assert.equal(created.status, 201);
    const after = JSON.parse(await created.text());
    assert.equal(after.decision, "fail");
    assert.equal(after.run.inputHash, replayed.run.inputHash);
    const releasePlan = {
      schema: "open-evals-system-release-plan-v1",
      systemId: reference.systemId,
      baselineBindingFingerprint: reference.bindingFingerprint,
      candidateBindingFingerprint: candidateReference.bindingFingerprint,
      absoluteThreshold: 0,
      maximumRegression: 100,
      cases: [{
        caseId: request.rowId, inputHash: replayed.run.inputHash,
        baselineFingerprint: replayed.fingerprint, candidateFingerprint: after.fingerprint,
      }],
    };
    const runPair = { caseId: request.rowId, baselineRunId: request.runId, candidateRunId: candidate.runId };
    const selection = { schemaVersion: "workspace-system-release-request-v1", plan: releasePlan, runs: [runPair] };
    releaseFixture = selection;
    releaseSources = { baseline: [replayed], candidate: [after] };
    const expectedPlanFingerprint = systemReleasePlanFingerprint(releasePlan);
    const expectedReplay = archive => spawnSync(process.execPath, [
      fileURLToPath(url("apps/cli/bin/open-evals.mjs")), "system", "release-verify", "-",
    ], { input: JSON.stringify(archive), encoding: "utf8", timeout: 8000 });

    snapshot.rows[0].metadata.hidden = "changed dataset snapshot";
    const different = draft({ bindingFingerprint: candidateReference.bindingFingerprint });
    const changed = await post(different);
    assert.equal(changed.status, 201);
    assert.equal((await changed.json()).fingerprint, after.fingerprint);
    const initialState = structuredClone(state);
    const calls = fetchCount;
    const priorOrigin = process.env.OPEN_EVALS_SYSTEM_ORIGIN;
    delete process.env.OPEN_EVALS_SYSTEM_ORIGIN;
    sub.after(() => { process.env.OPEN_EVALS_SYSTEM_ORIGIN = priorOrigin; });
    authDenied = true;
    assert.equal((await compare(selection)).status, 403);
    authDenied = false;
    currentWorkspace = "workspace-b";
    assert.equal((await compare(selection)).status, 404);
    currentWorkspace = "workspace-a";
    const reply = await compare(selection);
    assert.equal(authMode, "read");
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get("cache-control"), "no-store");
    const raw = await reply.text();
    const record = JSON.parse(raw);
    savedGraphRelease = record;
    assert.equal(record.decision, "fail");
    assert.deepEqual(record.report.reasons, ["required_check_regression"]);
    assert.deepEqual(record.report.requiredRegressions, [{ caseId: request.rowId, checkId: "confirmed" }]);
    assert.doesNotMatch(raw, /Arrival unconfirmed|changed dataset snapshot|private reference|test-first/);
    assert.equal(await (await compare(selection)).text(), raw);
    const verification = expectedReplay({
      record, expectedPlanFingerprint,
      sources: releaseSources,
    });
    assert.equal(verification.status, 0, verification.stderr);
    assert.equal(JSON.parse(verification.stdout).fingerprint, record.fingerprint);
    sub.diagnostic(`workspace system release ${record.fingerprint}`);

    const timingPlan = { ...releasePlan, schema: "open-evals-system-release-plan-v4",
      latencyLimits: [{ systemId: reference.systemId, scope: "full_case", maximumP95IncreaseMicros: 0 }] };
    const timingReply = await compare({ ...selection, plan: timingPlan });
    assert.equal(timingReply.status, 200);
    const timingRecord = await timingReply.json();
    assert.equal(timingRecord.schema, "open-evals-system-release-comparison-v4");
    assert.equal(timingRecord.decision, "fail");
    assert.deepEqual(timingRecord.report.reasons, ["required_check_regression", "graph_latency_evidence_incomplete"]);
    assert.equal(timingRecord.latency[0].decision, "incomplete");
    assert.deepEqual(timingRecord.latency[0].incompleteCases, [request.rowId]);
    const timingVerification = expectedReplay({
      record: timingRecord, expectedPlanFingerprint: systemReleasePlanFingerprint(timingPlan), sources: releaseSources,
    });
    assert.equal(timingVerification.status, 0, timingVerification.stderr);
    assert.equal(JSON.parse(timingVerification.stdout).fingerprint, timingRecord.fingerprint);

    await sub.test("archives the workspace comparison and replays it with the worker offline", async cliTest => {
      let alteration;
      const portable = await systemComparisonCli(cliTest, raw => {
        const value = JSON.parse(raw);
        if (alteration === "report" && value.schema === record.schema) {
          const { fingerprint, ...edited } = value;
          edited.report.reasons = [];
          return JSON.stringify({ ...edited, fingerprint: createHash("sha256").update(JSON.stringify(edited)).digest("hex") });
        }
        if (alteration === "source" && value.fingerprint === after.fingerprint) {
          return JSON.stringify({ ...value, decision: "pass" });
        }
        return raw;
      });
      const { file, save, cli, requestCount } = portable;
      await save("selection.json", selection);
      const base = ["workspace-compare", "--file", file("selection.json"), "--out", file("rejected.json")];
      const args = [...base, "--plan-fingerprint", record.planFingerprint];
      assert.equal((await cli([...base, "--plan-fingerprint", "0".repeat(64)], 1)).error,
        "system_workspace_comparison_plan_pin_mismatch");
      assert.equal(requestCount(), 0);
      currentWorkspace = "workspace-b";
      try { assert.equal((await cli(args, 1)).status, 404); }
      finally { currentWorkspace = "workspace-a"; }
      for (const edit of ["report", "source"]) {
        alteration = edit;
        assert.equal((await cli(args, 1)).error, "system_workspace_comparison_replay_failed");
        await assert.rejects(readFile(file("rejected.json")), { code: "ENOENT" });
      }
      alteration = undefined;
      const bundle = await verifyPortableSystemComparison(portable, selection, record);
      assert.deepEqual(bundle.sources, releaseSources);
      const retry = await cli(["workspace-compare", "--file", file("selection.json"),
        "--plan-fingerprint", record.planFingerprint, "--out", file("comparison.json")], 3);
      assert.equal(retry.artifactWrite, "unchanged");

      await cliTest.test("both SDKs use the same saved runs and report through workspace routes", async sdkTest => {
        const client = new OpenEvalsClient({ endpoint: portable.endpoint, apiKey: "unrelated-project-key" });
        const options = { sessionCookie: (await readFile(portable.sessionFile, "utf8")).trimEnd() };
        const originalFetch = globalThis.fetch;
        process.env.OPEN_EVALS_SYSTEM_ORIGIN = "http://127.0.0.1:1";
        globalThis.fetch = (address, init) => {
          assert.equal(new URL(address).origin, portable.endpoint, "Saved execution must not contact a worker");
          return nativeFetch(address, init);
        };
        sdkTest.after(() => {
          currentWorkspace = "workspace-a";
          delete process.env.OPEN_EVALS_SYSTEM_ORIGIN;
          globalThis.fetch = originalFetch;
        });
        const repeated = await client.startSystemRun(request, options);
        assert.equal(repeated.status, 200);
        assert.equal(repeated.headers.get("x-open-evals-replayed"), "true");
        assert.equal(await repeated.text(), artifact);
        const retrieved = await client.getSystemRun(candidate.runId, options);
        assert.equal(retrieved.status, 200);
        assert.deepEqual(await retrieved.json(), after);
        const compared = await client.compareSystemRuns(selection, options);
        assert.equal(compared.status, 200);
        assert.equal(await compared.text(), raw);
        currentWorkspace = "workspace-b";
        const denied = await client.getSystemRun(request.runId, options);
        assert.equal(denied.status, 404);
        await denied.body.cancel();
        currentWorkspace = "workspace-a";

        await save("system-run.json", request);
        const program = `
import hashlib
import json
import sys
from pathlib import Path
from open_evals_sdk import OpenEvalsPythonClient

client = OpenEvalsPythonClient(sys.argv[1], "unrelated-project-key")
cookie = Path(sys.argv[2]).read_text().strip()
draft = json.loads(Path(sys.argv[3]).read_text())
selection = json.loads(Path(sys.argv[4]).read_text())
started = client.start_system_run(draft, session_cookie=cookie)
read = client.get_system_run(draft["runId"], session_cookie=cookie)
compared = client.compare_system_runs(selection, session_cookie=cookie)
assert started.body == read.body
print(json.dumps({
    "status": [started.status, read.status, compared.status],
    "replayed": started.replayed,
    "runHash": hashlib.sha256(started.body).hexdigest(),
    "reportHash": hashlib.sha256(compared.body).hexdigest(),
}))
`;
        const captured = await promisify(execFile)(process.env.OPEN_EVALS_TEST_PYTHON ?? "python3.12", [
          "-B", "-P", "-c", program, portable.endpoint, portable.sessionFile, file("system-run.json"), file("selection.json"),
        ], { env: { PATH: process.env.PATH, PYTHONPATH: fileURLToPath(url("python/open_evals_sdk/src")) }, timeout: 20000 });
        assert.deepEqual(JSON.parse(captured.stdout), {
          status: [200, 200, 200], replayed: true,
          runHash: createHash("sha256").update(artifact).digest("hex"),
          reportHash: createHash("sha256").update(raw).digest("hex"),
        });
      });
    });

    const wrongRow = { ...runPair, caseId: "confirmation-99" };
    const wrongRowPlan = { ...releasePlan, cases: [{ ...releasePlan.cases[0], caseId: wrongRow.caseId }] };
    const editedPin = { ...releasePlan, cases: [{ ...releasePlan.cases[0], candidateFingerprint: "0".repeat(64) }] };
    for (const [body, status, error] of [
      [{ ...selection, runs: [] }, 422, "system_release_request_invalid"],
      [{ ...selection, runs: [{ ...runPair, candidateRunId: request.runId }] }, 422, "system_release_request_invalid"],
      [{ ...selection, sources: {} }, 422, "system_release_request_invalid"],
      [{ ...selection, runs: [{ ...runPair, candidateRunId: uncertain.runId }] }, 409, "system_release_run_incomplete"],
      [{ ...selection, runs: [{ ...runPair, candidateRunId: different.runId }] }, 409, "system_release_dataset_snapshot_mismatch"],
      [{ ...selection, plan: wrongRowPlan, runs: [wrongRow] }, 409, "system_release_case_mismatch"],
      [{ ...selection, plan: editedPin }, 422, "invalid_system_release_evidence"],
      ['{"runs":[],"runs":[]}', 400, "invalid_json_body"],
    ]) {
      const rejected = await compare(body);
      assert.equal(rejected.status, status);
      assert.deepEqual(await rejected.json(), { error });
    }
    assert.equal(fetchCount, calls);
    assert.deepEqual(state, initialState);
  });

  let qualifySuiteFixture;
  await t.test("prepares and joins council, fallback, and cascade calibration evidence from saved graphs", async sub => {
    snapshot = freshSnapshot();
    const unscored = draft({ bindingFingerprint: strictReference.bindingFingerprint });
    const source = await post(unscored);
    assert.equal(source.status, 201);
    const unscoredArtifact = await source.json();
    assert.equal(unscoredArtifact.run.judgments[0].reason, "council_unavailable");
    assert.equal(unscoredArtifact.run.judgments[0].council.votes[0].reason, "decision_abstained");

    const escalated = draft({ bindingFingerprint: cascadeReference.bindingFingerprint });
    const cascadeResponse = await post(escalated);
    assert.equal(cascadeResponse.status, 201);
    const cascadeArtifact = await cascadeResponse.json();
    assert.equal(cascadeArtifact.run.schema, "open-evals-system-run-v8");
    assert.equal(cascadeArtifact.run.judgments[0].fallback.primaryReceipt.model, "test-primary");

    const python = process.env.OPEN_EVALS_TEST_PYTHON ?? "python3";
    const env = { PATH: process.env.PATH, PYTHONPATH: fileURLToPath(url("python/open_evals_engine/src")),
      OPEN_EVALS_ENGINE_TOKEN: token };
    const engine = spawn(python, ["-P", "-B", "-m", "open_evals_engine", "serve", "--port", "0"],
      { env, stdio: ["ignore", "pipe", "inherit"] });
    const closed = once(engine, "close");
    sub.after(async () => { if (engine.exitCode === null && engine.signalCode === null) engine.kill(); await closed; });
    const [line] = await Promise.race([once(engine.stdout, "data", { signal: AbortSignal.timeout(10000) }),
      closed.then(() => { throw new Error("Calibration engine exited before startup"); })]);
    const address = /127\.0\.0\.1:\d+/.exec(String(line))?.[0];
    assert.ok(address);
    const origin = `http://${address}`;
    const configuration = { OPEN_EVALS_ENGINE_ORIGIN: origin, OPEN_EVALS_ENGINE_TOKEN: token, OPEN_EVALS_SYSTEM_ORIGIN: "" };
    const previous = Object.fromEntries(Object.keys(configuration).map(key => [key, process.env[key]]));
    Object.assign(process.env, configuration);
    const previousFetch = globalThis.fetch;
    sub.after(() => {
      globalThis.fetch = previousFetch;
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
    let sent;
    let forge = false;
    let calls = 0;
    const calibrationVerifications = [];
    globalThis.fetch = async (endpoint, options) => {
      assert.equal(transactionScope.getStore(), undefined);
      assert.equal(endpoint.origin, origin);
      assert.ok(["/v1/calibration/review-view", "/v1/calibration/manifest-row", "/v1/calibration/row",
        "/v1/calibration/verify"].includes(endpoint.pathname));
      calls++;
      sent = JSON.parse(options.body);
      if (endpoint.pathname === "/v1/calibration/verify") calibrationVerifications.push(sent);
      const response = await nativeFetch(endpoint, options);
      if (!forge) return response;
      const changed = await response.json();
      changed.prediction.score = 0;
      return Response.json(changed);
    };
    const originalState = structuredClone(state);
    const originalDriverCalls = driverCalls;
    const originalJudgeCalls = [...judgeCalls];
    const selection = { fingerprint: replayed.fingerprint, checkId: "confirmed" };
    const options = { ...selection, group: "holdout-fixture" };
    authDenied = true;
    assert.equal((await calibrate(request.runId, "review", selection)).status, 403);
    authDenied = false;
    currentWorkspace = "workspace-b";
    assert.equal((await calibrate(request.runId, "review", selection)).status, 404);
    assert.equal((await calibrate(request.runId, "manifest", options)).status, 404);
    assert.equal((await calibrate(request.runId, "row", { ...options, reviews: [] })).status, 404);
    currentWorkspace = "workspace-a";
    assert.equal((await calibrate(uncertain.runId, "review", selection)).status, 409);
    assert.equal((await calibrate(request.runId, "review", { ...selection, fingerprint: "0".repeat(64) })).status, 422);
    assert.equal((await calibrate(request.runId, "review", { ...selection, checkId: "no-tools" })).status, 422);
    assert.equal((await calibrate(request.runId, "review", '{"checkId":"confirmed","checkId":"no-tools"}')).status, 400);
    assert.equal((await calibrate(request.runId, "manifest", { ...options, memberId: "outside-council" })).status, 422);
    assert.equal(calls, 0);

    const blind = await calibrate(request.runId, "review", selection);
    assert.equal(authMode, "read");
    assert.equal(blind.status, 200);
    assert.equal(blind.headers.get("cache-control"), "no-store");
    const view = await blind.json();
    assert.deepEqual(Object.keys(view).sort(), ["evidence", "evidence_sha256", "id", "schema"]);
    assert.deepEqual(view.evidence, { input: null, output: [{ id: "response", value: "Arrival confirmed" }],
      rubric: "Does the response confirm arrival?" });
    assert.deepEqual(sent, { id: view.id, evidence: view.evidence });
    assert.doesNotMatch(JSON.stringify(view), /Confirm arrival|Checked whether|private reference|test-first/);
    assert.equal(view.id, request.rowId);

    const reservation = await calibrate(request.runId, "manifest", options);
    assert.equal(reservation.status, 200);
    const reserved = await reservation.json();
    assert.deepEqual(reserved, { id: view.id, group: options.group, source_sha256: replayed.fingerprint,
      evidence_sha256: view.evidence_sha256 });
    assert.equal(sent.observation, null);
    const reviews = ["reviewer-a", "reviewer-b"].map(reviewer => ({ id: `receipt-${reviewer}`, reviewer,
      role: "primary", label: "pass", score: 0.9, critical_failure: false, evidence_sha256: view.evidence_sha256 }));
    const invalid = await calibrate(request.runId, "row", { ...options,
      reviews: [{ ...reviews[0], evidence_sha256: "0".repeat(64) }] });
    assert.equal(invalid.status, 422);
    const labeled = await calibrate(request.runId, "row", { ...options, reviews });
    assert.equal(labeled.status, 200);
    const row = await labeled.json();
    assert.deepEqual(row, { ...reserved, instrument: sent.case.instrument,
      prediction: { ...sent.case.instrument, request_id: sent.case.observation.request_id, score: 0.92,
        evidence_sha256: view.evidence_sha256 }, reviews });
    const offline = spawnSync(python, ["-P", "-B", "-m", "open_evals_engine", "calibration-row", "-"],
      { env, input: JSON.stringify(sent), encoding: "utf8", timeout: 10000 });
    assert.equal(offline.status, 0, offline.stderr ?? String(offline.error));
    assert.deepEqual(JSON.parse(offline.stdout), row);

    const memberResponse = await calibrate(request.runId, "row", { ...options, memberId: "first", reviews });
    assert.equal(memberResponse.status, 200);
    const member = await memberResponse.json();
    assert.equal(member.prediction.score, 0.96);
    assert.notEqual(member.instrument.prompt_sha256, row.instrument.prompt_sha256);
    assert.equal(member.evidence_sha256, row.evidence_sha256);
    const memberStage = { kind: "member", memberId: "first" };
    const stagedMemberResponse = await calibrate(request.runId, "row", { ...options, stage: memberStage, reviews });
    assert.equal(stagedMemberResponse.status, 200);
    const stagedMember = await stagedMemberResponse.json();
    assert.equal(stagedMember.prediction.score, 1);
    assert.equal(stagedMember.evidence_sha256, member.evidence_sha256);
    assert.notEqual(stagedMember.instrument.prompt_sha256, member.instrument.prompt_sha256);
    assert.equal((await calibrate(request.runId, "row", { ...options, stage: memberStage, memberId: "first", reviews })).status, 422);
    assert.equal((await calibrate(request.runId, "row", { ...options, stage: { kind: "fallback" }, reviews })).status, 422);
    const cascadeSelection = { fingerprint: cascadeArtifact.fingerprint, checkId: "confirmed" };
    const cascadeBlind = await (await calibrate(escalated.runId, "review", cascadeSelection)).json();
    const cascadeReviews = reviews.map(review => ({ ...review, evidence_sha256: cascadeBlind.evidence_sha256 }));
    const cascadeOptions = { ...cascadeSelection, group: "cascade-holdout", reviews: cascadeReviews };
    const primaryProjection = await calibrate(escalated.runId, "row", cascadeOptions);
    assert.equal(primaryProjection.status, 200);
    const primaryRow = await primaryProjection.json();
    assert.equal(primaryRow.prediction.score, 0.54);
    assert.equal(primaryRow.instrument.provider, "openai-decisions");
    const stagedAdjudicator = await calibrate(escalated.runId, "row", { ...cascadeOptions, stage: { kind: "adjudicator" } });
    assert.equal(stagedAdjudicator.status, 200);
    assert.equal((await stagedAdjudicator.json()).prediction.score, null);
    const fallbackProjection = await calibrate(escalated.runId, "row", { ...cascadeOptions, fallback: true });
    assert.equal(fallbackProjection.status, 200);
    const fallbackRow = await fallbackProjection.json();
    assert.equal(fallbackRow.prediction.score, 0.2);
    assert.equal(fallbackRow.instrument.provider, "test");
    assert.notEqual(fallbackRow.instrument.prompt_sha256, primaryRow.instrument.prompt_sha256);
    assert.equal(fallbackRow.evidence_sha256, primaryRow.evidence_sha256);
    assert.equal((await calibrate(escalated.runId, "row", { ...cascadeOptions, fallback: true, memberId: "first" })).status, 422);
    const cascadeProjection = await calibrate(escalated.runId, "row", { ...cascadeOptions, cascade: true });
    assert.equal(cascadeProjection.status, 200);
    const cascadeRow = await cascadeProjection.json();
    assert.equal(cascadeRow.prediction.score, 0);
    assert.equal(cascadeRow.instrument.provider, "open-evals");
    assert.equal(cascadeRow.instrument.model, "decisions-fallback");
    assert.notEqual(cascadeRow.instrument.prompt_sha256, fallbackRow.instrument.prompt_sha256);
    assert.equal(cascadeRow.prediction.request_id, fallbackRow.prediction.request_id);
    assert.equal(cascadeRow.evidence_sha256, cascadeBlind.evidence_sha256);
    const { reviews: _reviews, ...cascadeManifestSelection } = cascadeOptions;
    const cascadeManifest = await calibrate(escalated.runId, "manifest", { ...cascadeManifestSelection, cascade: true });
    assert.equal(cascadeManifest.status, 200);
    assert.deepEqual(await cascadeManifest.json(), { id: cascadeRow.id, group: cascadeRow.group,
      source_sha256: cascadeRow.source_sha256, evidence_sha256: cascadeRow.evidence_sha256 });
    assert.equal((await calibrate(escalated.runId, "review", { ...cascadeSelection, cascade: true })).status, 422);
    assert.equal((await calibrate(escalated.runId, "row", { ...cascadeOptions, cascade: true, fallback: true })).status, 422);
    assert.equal((await calibrate(request.runId, "row", { ...options, reviews, cascade: true })).status, 422);
    const missing = await calibrate(unscored.runId, "row",
      { ...options, fingerprint: unscoredArtifact.fingerprint, reviews: [] });
    assert.equal(missing.status, 200);
    assert.equal((await missing.json()).prediction, null);
    assert.equal(sent.case.observation, null);

    const verdict = await calibrate(request.runId, "row", { ...options, policy: true, reviews });
    assert.equal(verdict.status, 200);
    const policyRow = await verdict.json();
    assert.equal(policyRow.prediction.score, 1);
    assert.equal(policyRow.instrument.model, "system-check");
    assert.equal(policyRow.evidence_sha256, view.evidence_sha256);
    function reviewedFixture(index, pass) {
      const evidence_sha256 = stableHash(`evidence-${index}`, 64);
      return { ...policyRow, id: `judge-cohort-case-${index}`, group: `judge-cohort-group-${index}`,
        source_sha256: stableHash(`source-${index}`, 64), evidence_sha256,
        prediction: { ...policyRow.prediction, evidence_sha256, request_id: `judge-cohort-verdict-${index}`, score: Number(pass) },
        reviews: reviews.map(review => ({ ...review, evidence_sha256, id: `${review.id}-${index}`, label: pass ? "pass" : "fail",
          score: Number(pass), critical_failure: false })) };
    }
    function replayEngine(operation, input) {
      const output = spawnSync(python, ["-P", "-B", "-m", "open_evals_engine", `calibration-${operation}`, "-"],
        { env, input: JSON.stringify(input), encoding: "utf8", timeout: 10000 });
      assert.ok(output.status === 0 || output.status === 3, output.stderr || String(output.error));
      const artifact = JSON.parse(output.stdout);
      assert.equal(output.status, artifact.decision === "pass" ? 0 : 3);
      return artifact;
    }
    qualifySuiteFixture = (editHoldout = row => row, { instrument = policyRow.instrument, pinSources = true } = {}) => {
      const row = (index, pass) => {
        const observed = reviewedFixture(index, pass);
        const result = { ...observed, instrument, prediction: { ...observed.prediction, ...instrument } };
        if (!pinSources) {
          delete result.source_sha256;
          delete result.instrument;
        }
        return result;
      };
      const holdout = [editHoldout(row(3, true)), row(4, false)];
      const fit = replayEngine("fit", { schema: pinSources ? "open-evals-judge-calibration-plan-v2" : "open-evals-judge-calibration-plan-v1", instrument,
        calibration_rows: [row(1, true), row(2, false)],
        holdout_manifest: holdout.map(({ id, group, evidence_sha256, source_sha256 }) => ({ id, group, evidence_sha256, source_sha256 })),
        policy: { thresholds: [0.5], minimum_labels_per_class: 1, minimum_class_coverage: 1, minimum_reference_coverage: 1,
          agreement_tolerance: 0, maximum_false_positive_rate: 0, maximum_false_negative_rate: 0 },
      });
      return replayEngine("qualify", { fit, fit_fingerprint: fit.fingerprint, holdout_rows: holdout });
    };
    const qualification = qualifySuiteFixture();
    const gate = { checkId: selection.checkId, qualificationFingerprint: qualification.fingerprint };
    const calibrated = { ...releaseFixture, plan: { ...releaseFixture.plan, schema: "open-evals-system-release-plan-v2", calibration: [gate] },
      calibration: { [gate.checkId]: JSON.stringify(qualification) } };
    const beforeComparison = calls;
    const beforeVerifications = calibrationVerifications.length;
    currentWorkspace = "workspace-b";
    assert.equal((await compare(calibrated)).status, 404);
    currentWorkspace = "workspace-a";
    assert.equal(calls, beforeComparison);
    const release = await compare(calibrated);
    assert.equal(release.status, 200);
    assert.equal(calls, beforeComparison + 2);
    const [replayInput, disjointnessInput] = calibrationVerifications.slice(beforeVerifications);
    assert.deepEqual(replayInput, qualification);
    assert.equal(disjointnessInput.schema, "open-evals-calibration-evidence-disjointness-v1");
    assert.ok(disjointnessInput.release_evidence.length > 0);
    const report = await release.json();
    assert.deepEqual(report.calibration, [{ ...gate, decision: "pass" }]);
    assert.deepEqual(report.report.reasons, ["required_check_regression"]);
    await sub.test("exports and verifies the retained held-out calibration with the graph comparison", async cliTest => {
      const bundle = await verifyPortableSystemComparison(await systemComparisonCli(cliTest), calibrated, report);
      assert.deepEqual(bundle.calibration, calibrated.calibration);
      assert.deepEqual(bundle.sources, releaseSources);
    });
    if (attestedEngine) {
      const beforeEngine = engineCommands.length;
      const verify = await nativeFetch(new URL("/v1/system-runs/release/verify", systemOrigin), {
        method: "POST", body: JSON.stringify({ record: report, sources: releaseSources,
          calibration: calibrated.calibration, expectedPlanFingerprint: report.planFingerprint }),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      });
      assert.equal(verify.status, 200);
      assert.equal((await verify.json()).fingerprint, report.fingerprint);
      assert.deepEqual(engineCommands.slice(beforeEngine), ["calibration-verify", "calibration-verify"]);
    }
    sub.diagnostic(`workspace calibrated graph release ${report.fingerprint}`);

    const stageProof = qualifySuiteFixture(undefined, { instrument: stagedMember.instrument });
    const stageGate = { checkId: selection.checkId, stage: memberStage, qualificationFingerprint: stageProof.fingerprint };
    const stageRequest = { ...calibrated, plan: { ...calibrated.plan, calibration: [gate, stageGate] },
      calibration: { ...calibrated.calibration, [stageProof.fingerprint]: JSON.stringify(stageProof) } };
    const stageRelease = await compare(stageRequest);
    assert.equal(stageRelease.status, 200);
    const stageReport = await stageRelease.json();
    assert.deepEqual(stageReport.calibration, [gate, stageGate].map(pin => ({ ...pin, decision: "pass" })));
    sub.diagnostic(`workspace stage-qualified graph release ${stageReport.fingerprint}`);

    forge = true;
    const edited = await calibrate(request.runId, "row", { ...options, reviews });
    assert.equal(edited.status, 502);
    assert.deepEqual(await edited.json(), { error: "calibration_row_response_invalid" });
    assert.equal(driverCalls, originalDriverCalls);
    assert.deepEqual(judgeCalls, originalJudgeCalls);
    assert.deepEqual(state, originalState);
    assert.equal(await (await get(request.runId)).text(), artifact);
  });

  const [resultId, result] = [...state.results.entries()].find(([, row]) => row.result.artifactJson === artifact);
  state.results.set(resultId, { ...result, result: { ...result.result, artifactJson: result.result.artifactJson + " " } });
  try {
    assert.equal((await get(request.runId)).status, 409);
    assert.equal((await calibrate(request.runId, "review", { fingerprint: replayed.fingerprint, checkId: "confirmed" })).status, 409);
  } finally {
    state.results.set(resultId, result);
  }

  await t.test("gym claims pin the dataset row and retain the original Python episode bytes", async sub => {
    const template = { schema: "open-evals-gym-plan-v2", fixture: { id: "fixture/move-counter", fingerprint: "b".repeat(64) },
      agent: { id: "fixture/counter-policy", fingerprint: "c".repeat(64), provider: "fixture", model: "counter" },
      task: { goal: 9 }, seed: 7, max_steps: 3,
      gate: { expected_end: "terminated", min_reward: 0.75, state_equals: [{ path: ["private_reached"], value: true }], max_agent_tokens: 10 } };
    const accepted = { schemaVersion: "workspace-gym-run-request-v1", runId: request.runId,
      datasetVersionId: datasetId, rowId: "confirmation-01" };
    const base = "http://example.invalid/api/v1/gym-runs";
    const send = value => gymPost(new Request(base, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) }));
    const load = id => gymGet(new Request(`${base}/${id}`), { params: Promise.resolve({ runId: id }) });
    const python = spawn(process.env.OPEN_EVALS_TEST_PYTHON ?? "python3", ["-P", "-B", "-m", "open_evals_engine", "serve", "--port", "0",
      "--gym-registry", "test_gym_episode", "--gym-agent-registry", "test_gym_episode",
      "--system-verifier", fileURLToPath(url("apps/cli/bin/open-evals.mjs"))], {
      env: { PATH: process.env.PATH, OPEN_EVALS_ENGINE_TOKEN: token,
        PYTHONPATH: ["python/open_evals_engine/src", "python/open_evals_engine/tests"].map(path => fileURLToPath(url(path))).join(delimiter) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    sub.after(async () => {
      if (python.exitCode === null && python.signalCode === null) {
        const done = once(python, "exit");
        python.kill();
        await done;
      }
    });
    const lines = createInterface({ input: python.stdout });
    const [startup] = await once(lines, "line", { signal: AbortSignal.timeout(5000) });
    lines.close();
    const origin = startup.match(/127\.0\.0\.1:\d+$/)?.[0];
    assert.ok(origin, startup);
    const grant = { workspaceId: "workspace-a", datasetVersionId: datasetId, rowId: accepted.rowId, planSha256: stableHash(template, 64) };
    const gymConfig = { OPEN_EVALS_GYM_ORIGIN: `http://${origin}`, OPEN_EVALS_GYM_TOKEN: token,
      OPEN_EVALS_GYM_GRANTS: JSON.stringify([grant, { ...grant, workspaceId: "workspace-b" }]) };
    const oldConfig = Object.fromEntries(Object.keys(gymConfig).map(key => [key, process.env[key]]));
    Object.assign(process.env, gymConfig);
    sub.after(() => {
      globalThis.fetch = nativeFetch;
      for (const [key, value] of Object.entries(oldConfig)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
    dbNow = new Date("2026-11-20T08:00:00.000Z");
    snapshot = freshSnapshot();
    snapshot.rows[0].input = structuredClone(template);
    const dispatched = Promise.withResolvers(), allow = Promise.withResolvers();
    sub.after(() => allow.resolve());
    const requests = [];
    let oldArtifact;
    let corruptNext = false;
    let staleNext = false;
    globalThis.fetch = async (address, options) => {
      assert.equal(transactionScope.getStore(), undefined);
      const path = new URL(address).pathname;
      requests.push(path);
      if (path === "/v1/gym/agent-episodes") {
        const submitted = JSON.parse(options.body);
        assert.equal(submitted.row_id, accepted.rowId);
        assert.equal(submitted.seed, 7);
        assert.doesNotMatch(options.body, /private reference|scoped metadata|workspace-a/);
        if (requests.length === 1) { dispatched.resolve(submitted); await allow.promise; }
        if (staleNext) return new Response(oldArtifact, { headers: { "Content-Type": "application/json" } });
        const response = await nativeFetch(address, options);
        const original = await response.text();
        oldArtifact ??= original;
        return new Response(corruptNext ? original.replace('"reward":1.0', '"reward":2.0') : original,
          { status: response.status, headers: response.headers });
      }
      assert.equal(path, "/v1/gym/episodes/verify");
      assert.match(options.body, corruptNext ? /"reward":2\.0/ : /"reward":1\.0/);
      return nativeFetch(address, options);
    };

    authDenied = true;
    assert.equal((await send(accepted)).status, 403);
    authDenied = false;
    assert.equal((await send({ ...accepted, plan: template })).status, 422);
    assert.equal((await send({ ...accepted, rowId: "ungranted" })).status, 403);
    snapshot.rows[0].reviewStatus = "reviewed";
    assert.equal((await send(accepted)).status, 422);
    snapshot.rows[0].reviewStatus = "golden";
    snapshot.rows[0].input.seed = 8;
    assert.equal((await send(accepted)).status, 403);
    snapshot.rows[0].input.seed = 7;
    assert.deepEqual(requests, []);
    assert.equal((await load(accepted.runId)).status, 404);

    const pending = send(accepted);
    const submitted = await Promise.race([dispatched.promise, pending.then(() => assert.fail("Episode was not dispatched"))]);
    assert.match(submitted.episode_id, /^gym:[a-f0-9]{64}$/);
    assert.equal((await send(accepted)).status, 202);
    assert.equal((await load(accepted.runId)).status, 200);
    snapshot.rows[0].input.seed = 8;
    currentWorkspace = "workspace-b";
    assert.equal((await load(accepted.runId)).status, 404);
    assert.equal((await send(accepted)).status, 404);
    currentWorkspace = "workspace-a";
    allow.resolve();
    const created = await pending;
    assert.equal(created.status, 201);
    const raw = await created.text();
    const parsed = JSON.parse(raw);
    assert.equal(parsed.plan.seed, 7);
    assert.equal(parsed.decision, "pass");
    assert.equal(parsed.total_agent_tokens, 10);
    assert.ok(state.plans.has("workspace_gym_plan_" + stableHash(["workspace-a", accepted.runId], 64)));
    assert.equal(await (await load(accepted.runId)).text(), raw);
    const retried = await send(accepted);
    assert.equal(retried.headers.get("x-open-evals-replayed"), "true");
    assert.equal(await retried.text(), raw);
    assert.deepEqual(requests, ["/v1/gym/agent-episodes", "/v1/gym/episodes/verify"]);
    assert.deepEqual(state.audits.slice(-2).map(args => args.slice(3, 5)), [["gym.run.claimed", "gym_run"], ["gym.run.completed", "gym_run"]]);
    process.env.OPEN_EVALS_GYM_GRANTS = JSON.stringify([{ ...grant, planSha256: stableHash(snapshot.rows[0].input, 64) }]);
    assert.equal((await send(accepted)).status, 409);
    assert.equal(requests.length, 2);
    process.env.OPEN_EVALS_GYM_GRANTS = gymConfig.OPEN_EVALS_GYM_GRANTS;

    snapshot.rows[0].input.seed = 7;
    corruptNext = true;
    const corrupt = { ...accepted, runId: randomUUID() };
    const rejected = await send(corrupt);
    assert.equal(rejected.status, 502);
    assert.deepEqual(await rejected.json(), { runId: corrupt.runId, state: "outcome_unknown" });
    assert.equal((await send(corrupt)).status, 409);
    assert.equal(requests.length, 4);
    corruptNext = false;
    staleNext = true;
    const stale = { ...accepted, runId: randomUUID() };
    assert.equal((await send(stale)).status, 502);
    assert.equal(requests.length, 5);

    await sub.test("prepares and verifies a judge case against the saved workspace episode", async judgmentTest => {
      const call = (endpoint, value, runId = accepted.runId) => {
        const path = endpoint === gymJudgeCase ? "judge-case" : "judgment/verify";
        return endpoint(new Request(`${base}/${runId}/${path}`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: typeof value === "string" ? value : JSON.stringify(value),
        }), { params: Promise.resolve({ runId }) });
      };
      const view = { schema: "open-evals-gym-evidence-view-v1", start: 1, end: 2, selectors: [
        { id: "after", source: "after", path: ["value"] },
        { id: "reward", source: "reward", path: [] },
      ] };
      const selection = { view, episodeFingerprint: parsed.fingerprint };
      const before = structuredClone(state);
      const dispatched = [];
      let forgeResponse = false;
      const previousFetch = globalThis.fetch;
      judgmentTest.after(() => { globalThis.fetch = previousFetch; });
      globalThis.fetch = async (address, options) => {
        assert.equal(transactionScope.getStore(), undefined);
        const path = new URL(address).pathname;
        assert.ok(["/v1/gym/episodes/judge-case", "/v1/gym/episodes/judgment/verify"].includes(path), path);
        assert.ok(options.body.includes(raw));
        assert.match(options.body, /"reward":1\.0/);
        dispatched.push(path);
        const response = await nativeFetch(address, options);
        if (!forgeResponse) return response;
        const changed = await response.json();
        changed.case.input.turns[0].evidence.private_reached = true;
        return Response.json(changed);
      };
      authDenied = true;
      assert.equal((await call(gymJudgeCase, selection)).status, 403);
      authDenied = false;
      currentWorkspace = "workspace-b";
      assert.equal((await call(gymJudgeCase, selection)).status, 404);
      currentWorkspace = "workspace-a";
      assert.equal((await call(gymJudgeCase, selection, stale.runId)).status, 409);
      assert.equal((await call(gymJudgeCase, { ...selection, episodeFingerprint: "0".repeat(64) })).status, 422);
      assert.equal((await call(gymJudgeCase, { ...selection, record: parsed })).status, 422);
      assert.equal((await call(gymJudgeCase, JSON.stringify(selection).replace('"view":', '"view":null,"view":'))).status, 400);
      assert.deepEqual(dispatched, []);
      assert.equal((await call(gymJudgeCase, JSON.stringify(selection).replace('"start":1', '"start":1.0'))).status, 422);
      const projected = await call(gymJudgeCase, selection);
      assert.equal(projected.status, 200);
      assert.equal(authMode, "read");
      assert.equal(projected.headers.get("cache-control"), "no-store");
      const projectedRaw = await projected.text();
      const projection = JSON.parse(projectedRaw);
      assert.deepEqual(projection.case.input, { turns: [{ step: 1, evidence: { after: 9, reward: 1 } }] });
      assert.doesNotMatch(projectedRaw, /private_reached|agent_receipt|final_state|caseId.*workspace-a/);

      const graph = readSystemPlan({
        schema: "open-evals-system-plan-v9", id: "gym-trajectory", concurrency: 1, nodes: [], outputs: [], checks: [{
          id: "counter-goal", kind: "semantic", severity: "required",
          judge: { adapter: "fixture", provider: "fixture", model: "counter" }, rubric: "Reached nine", minimumScore: 80,
          evidence: [{ id: "after", source: { kind: "case_input", path: ["turns", 0, "evidence", "after"] } }],
        }],
      });
      const driver = "a".repeat(64);
      const { bindingFingerprint } = systemBindingReference(graph, driver);
      const grade = score => runSystemArtifact(graph, driver, {
        ...projection.case, systemId: graph.id, bindingFingerprint,
      }, { async judge({ judge, evidence }) {
        assert.deepEqual(evidence, [{ id: "after", value: 9 }]);
        if (score === null) throw new Error("Fixture judge unavailable");
        return { ...judge, requestId: "workspace-gym-judgment-fixture", score, rationale: "Reached the target.",
          citations: [{ evidenceId: "after", quote: "9" }] };
      }
      });
      const proofFor = artifact => ({ ...selection, bindingFingerprint, artifactFingerprint: artifact.fingerprint,
        caseFingerprint: projection.fingerprint, artifact });
      const proof = proofFor(await grade(90));
      const beforeUnauthorizedProofs = dispatched.length;
      authDenied = true;
      assert.equal((await call(gymVerifyJudgment, proof)).status, 403);
      authDenied = false;
      currentWorkspace = "workspace-b";
      assert.equal((await call(gymVerifyJudgment, proof)).status, 404);
      currentWorkspace = "workspace-a";
      assert.equal(dispatched.length, beforeUnauthorizedProofs);
      const verified = await call(gymVerifyJudgment, proof);
      assert.equal(verified.status, 200, await verified.clone().text());
      assert.equal(authMode, "read");
      const receiptRaw = await verified.text();
      const result = JSON.parse(receiptRaw);
      assert.equal(result.verified, true);
      assert.equal(result.decision, "pass");
      assert.equal(result.view_fingerprint, projection.view_fingerprint);
      assert.deepEqual(result.checks, [{ id: "counter-goal", status: "passed" }]);
      assert.equal((await call(gymVerifyJudgment, { ...proof, view: { ...view, start: 0 } })).status, 422);
      assert.equal((await call(gymVerifyJudgment, { ...proof, bindingFingerprint: "0".repeat(64) })).status, 422);
      const edited = JSON.stringify(proof).replace('"score":90', '"score":99');
      assert.notEqual(edited, JSON.stringify(proof));
      assert.equal((await call(gymVerifyJudgment, edited)).status, 422);

      forgeResponse = true;
      const forged = await call(gymJudgeCase, selection);
      assert.equal(forged.status, 502);
      assert.deepEqual(await forged.json(), { error: "gym_judgment_response_invalid" });
      forgeResponse = false;

      await judgmentTest.test("archives scoped judgments through the extracted CLI", async cliTest => {
        let editReceipt = false;
        const fixture = await portableWorkspaceCli(cliTest, "gym", new Map([
          ["POST /api/v1/gym-runs/:id/judge-case", gymJudgeCase],
          ["POST /api/v1/gym-runs/:id/judgment/verify", gymVerifyJudgment],
        ]), bytes => editReceipt ? bytes.replace('"verified":true', '"verified":false') : bytes);
        const { file, save, cli, child, executable } = fixture;
        const args = (command, inputFile, outputFile) => [
          command, "--run-id", accepted.runId, "--file", file(inputFile), "--out", file(outputFile),
        ];
        await writeFile(file("duplicate.json"), JSON.stringify(selection).replace('"view":', '"view":null,"view":'));
        assert.equal((await cli(args("judge-case", "duplicate.json", "invalid.json"), 1)).error, "gym_input_invalid");
        assert.equal(fixture.requestCount(), 0);
        await save("selection.json", selection);
        const projected = args("judge-case", "selection.json", "judge-case.json");
        const prepared = await cli(projected);
        assert.deepEqual(prepared, {
          runId: accepted.runId, episodeFingerprint: parsed.fingerprint,
          fingerprint: projection.fingerprint, viewFingerprint: projection.view_fingerprint,
          caseId: projection.case.caseId, artifactWrite: "created",
        });
        assert.equal(await readFile(file("judge-case.json"), "utf8"), projectedRaw);
        assert.equal((await stat(file("judge-case.json"))).mode & 0o777, 0o600);
        assert.equal((await cli(projected)).artifactWrite, "unchanged");

        await save("proof.json", proof);
        const verify = args("judgment-verify", "proof.json", "receipt.json");
        assert.deepEqual(await cli(verify), {
          runId: accepted.runId, episodeFingerprint: parsed.fingerprint,
          fingerprint: result.fingerprint, viewFingerprint: result.view_fingerprint,
          verified: true, decision: "pass", artifactWrite: "created",
        });
        assert.equal(await readFile(file("receipt.json"), "utf8"), receiptRaw);
        assert.equal((await stat(file("receipt.json"))).mode & 0o777, 0o600);
        editReceipt = true;
        assert.equal((await cli(args("judgment-verify", "proof.json", "invalid.json"), 1)).error, "gym_judgment_response_invalid");
        await assert.rejects(stat(file("invalid.json")), { code: "ENOENT" });
        editReceipt = false;

        for (const [decision, score] of [["fail", 20], ["incomplete", null]]) {
          await save("blocked-proof.json", proofFor(await grade(score)));
          const blocked = args("judgment-verify", "blocked-proof.json", decision + ".json");
          assert.equal((await cli(blocked, 3)).decision, decision);
          assert.equal(JSON.parse(await readFile(file(decision + ".json"), "utf8")).decision, decision);
          const conflict = args("judgment-verify", "blocked-proof.json", "receipt.json");
          assert.equal((await cli(conflict, 1)).error, "prompt_file_exists");
          assert.equal(await readFile(file("receipt.json"), "utf8"), receiptRaw);
        }

        const offlineInput = `{"projection":{"record":${raw},"view":${JSON.stringify(view)},"expected_fingerprint":${JSON.stringify(parsed.fingerprint)}}` +
          `,"expected_case_fingerprint":${JSON.stringify(proof.caseFingerprint)},"expected_binding_fingerprint":${JSON.stringify(bindingFingerprint)}` +
          `,"expected_artifact_fingerprint":${JSON.stringify(proof.artifactFingerprint)},"artifact":${JSON.stringify(proof.artifact)}}`;
        const offline = spawnSync(executable, ["engine", "gym-judgment-verify", "-", "--system-verifier", executable], {
          ...child, input: offlineInput, encoding: "utf8", timeout: 20000,
        });
        assert.equal(offline.status, 0, offline.stderr || offline.error?.message);
        assert.deepEqual(JSON.parse(offline.stdout), result);
        cliTest.diagnostic(`workspace receipt ${result.fingerprint} matched offline replay from the source archive`);
      });
      assert.deepEqual(state, before);
      judgmentTest.diagnostic(`saved gym judgment replay ${result.fingerprint}`);
    });

    await sub.test("compares saved gym policies across dataset versions with original numeric tokens", async pairTest => {
      const candidateTemplate = {
        ...template,
        agent: { ...template.agent, id: "fixture/candidate", fingerprint: "d".repeat(64) },
      };
      const changedTemplate = { ...candidateTemplate, gate: { ...candidateTemplate.gate, min_reward: 0 } };
      const granted = JSON.parse(gymConfig.OPEN_EVALS_GYM_GRANTS);
      const candidateRuns = [];
      for (const [version, input, runId] of [
        ["gym-candidate-fixture-v1", candidateTemplate, "00000000-0000-4000-8000-000000000002"],
        ["gym-candidate-fixture-v2", changedTemplate, "00000000-0000-4000-8000-000000000003"],
      ]) {
        const frozen = freshSnapshot();
        frozen.version.id = version;
        frozen.rows[0].input = input;
        additionalDatasets.set(version, frozen);
        granted.push({ ...grant, datasetVersionId: version, planSha256: stableHash(input, 64) });
        candidateRuns.push({ ...accepted, runId, datasetVersionId: version });
      }
      process.env.OPEN_EVALS_GYM_GRANTS = JSON.stringify(granted);
      globalThis.fetch = nativeFetch;
      const after = await send(candidateRuns[0]);
      assert.equal(after.status, 201);
      const candidateRaw = await after.text();
      const candidate = JSON.parse(candidateRaw);
      assert.equal(candidate.decision, "fail");
      assert.equal(candidate.end, "environment_truncated");
      const changed = await send(candidateRuns[1]);
      assert.equal(changed.status, 201);
      const changedRaw = await changed.text();
      assert.notEqual(candidate.fingerprint, JSON.parse(changedRaw).fingerprint);

      const casePin = {
        row_id: accepted.rowId, baseline_fingerprint: parsed.fingerprint, candidate_fingerprint: candidate.fingerprint,
      };
      const plan = {
        schema: "open-evals-gym-release-plan-v1", baseline_agent: template.agent, candidate_agent: candidateTemplate.agent,
        absolute_threshold: 0, maximum_regression: 100, cases: [casePin],
      };
      const runPair = { caseId: accepted.rowId, baselineRunId: accepted.runId, candidateRunId: candidateRuns[0].runId };
      const selection = { schemaVersion: "workspace-gym-release-request-v1", plan, runs: [runPair] };
      const sendCompare = value => gymCompare(new Request(base + "/compare", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: typeof value === "string" ? value : JSON.stringify(value),
      }));
      const compareCalls = [];
      let returnedReport = "";
      let alterResponse = false;
      globalThis.fetch = async (address, options) => {
        assert.equal(transactionScope.getStore(), undefined);
        const path = new URL(address).pathname;
        assert.ok(["/v1/gym/releases/compare", "/v1/gym/releases/verify"].includes(path), path);
        assert.ok(options.body.includes(raw.trim()));
        assert.ok(options.body.includes(candidateRaw.trim()) || options.body.includes(changedRaw.trim()));
        assert.match(options.body, /"reward":1\.0/);
        assert.doesNotMatch(options.body, /private reference|scoped metadata/);
        compareCalls.push(path);
        const reply = await nativeFetch(address, options);
        if (path.endsWith("/verify")) return reply;
        returnedReport = await reply.text();
        const body = alterResponse ? returnedReport.replace('"decision":"fail"', '"decision":"pass"') : returnedReport;
        return new Response(body, { status: reply.status, headers: reply.headers });
      };
      delete process.env.OPEN_EVALS_GYM_GRANTS;
      const beforeCompare = structuredClone(state);
      authDenied = true;
      assert.equal((await sendCompare(selection)).status, 403);
      authDenied = false;
      currentWorkspace = "workspace-b";
      assert.equal((await sendCompare(selection)).status, 404);
      currentWorkspace = "workspace-a";
      const wrongRow = { ...runPair, caseId: "other-case" };
      for (const [body, status, error] of [
        [{ ...selection, sources: {} }, 422, "gym_release_request_invalid"],
        [{ ...selection, runs: [] }, 422, "gym_release_request_invalid"],
        [{ ...selection, runs: [{ ...runPair, candidateRunId: runPair.baselineRunId }] }, 422, "gym_release_request_invalid"],
        [{ ...selection, runs: [{ ...runPair, candidateRunId: stale.runId }] }, 409, "gym_release_run_incomplete"],
        [{ ...selection, plan: { ...plan, cases: [{ ...casePin, row_id: wrongRow.caseId }] }, runs: [wrongRow] },
          409, "gym_release_case_mismatch"],
        [{ ...selection, plan: { ...plan, cases: [{ ...casePin, candidate_fingerprint: "0".repeat(64) }] } },
          422, "gym_release_episode_pin_mismatch"],
        ['{"runs":[],"runs":[]}', 400, "invalid_json_body"],
      ]) {
        const declined = await sendCompare(body);
        assert.equal(declined.status, status);
        assert.deepEqual(await declined.json(), { error });
      }
      assert.deepEqual(compareCalls, []);

      const result = await sendCompare(selection);
      assert.equal(authMode, "read");
      assert.equal(result.status, 200);
      assert.equal(result.headers.get("cache-control"), "no-store");
      const report = await result.text();
      assert.equal(report, returnedReport);
      const parsedReport = JSON.parse(report);
      assert.equal(parsedReport.decision, "fail");
      assert.deepEqual(parsedReport.report.reasons, ["required_check_regression"]);
      assert.deepEqual(parsedReport.report.cases[0].required_regressions,
        [{ check: "end" }, { check: "reward" }, { assertion_index: 0, check: "state_equals" }]);
      assert.deepEqual(compareCalls, ["/v1/gym/releases/compare", "/v1/gym/releases/verify"]);
      assert.doesNotMatch(report, /private_reached|decision-0|confirmation-fixture-v1/);
      assert.equal(await (await sendCompare(selection)).text(), report);
      const pythonExecutable = process.env.OPEN_EVALS_TEST_PYTHON ?? "python3";
      const cliEnv = { PATH: process.env.PATH, OPEN_EVALS_PYTHON: pythonExecutable,
        PYTHONPATH: ["python/open_evals_engine/src", "python/open_evals_engine/tests"].map(path => fileURLToPath(url(path))).join(delimiter) };
      const cli = (operation, input, extra = []) => spawnSync(process.execPath, [
        fileURLToPath(url("apps/cli/bin/open-evals.mjs")), "engine", operation, "-", ...extra,
      ], { input, encoding: "utf8", timeout: 8000, env: cliEnv });
      const pin = cli("gym-release-plan", JSON.stringify(plan));
      assert.equal(pin.status, 0, pin.stderr);
      const offline = cli("gym-release-verify", `{"record":${report},"sources":{"baseline":[${raw}],"candidate":[${candidateRaw}]},`
        + `"expected_plan_fingerprint":${JSON.stringify(JSON.parse(pin.stdout).plan_fingerprint)}}`, ["--gym-registry", "test_gym_episode"]);
      assert.equal(offline.status, 0, offline.stderr);
      assert.equal(JSON.parse(offline.stdout).fingerprint, parsedReport.fingerprint);
      pairTest.diagnostic(`workspace gym release ${parsedReport.fingerprint}`);

      const view = { schema: "open-evals-gym-evidence-view-v1", start: 0, end: 1,
        selectors: [{ id: "move", source: "action", path: [] }] };
      const graph = readSystemPlan({
        schema: "open-evals-system-plan-v9", id: "gym-single-steps", concurrency: 1, nodes: [], outputs: [], checks: [{
          id: "single-step", kind: "semantic", severity: "required",
          judge: { adapter: "fixture", provider: "fixture", model: "counter" },
          rubric: "Use a single increment", minimumScore: 80,
          evidence: [{ id: "move", source: { kind: "case_input", path: ["turns", 0, "evidence", "move"] } }],
        }],
      });
      const driver = "a".repeat(64);
      const judgeBinding = systemBindingReference(graph, driver);
      const { bindingFingerprint } = judgeBinding;
      assert.deepEqual(state, beforeCompare);
      let gradeCalls = 0;
      const judgeWorker = createSystemWorker({ token, registry: {
        list: () => [judgeBinding],
        get(systemId, pin) {
          assert.equal(systemId, graph.id);
          assert.equal(pin, bindingFingerprint);
          return { plan: graph, reference: judgeBinding, driver: () => assert.fail("Judge-only graph dispatched a node"),
            async judge({ judge, evidence }) {
              gradeCalls++;
              const move = evidence[0].value;
              return { ...judge, requestId: "fixture-policy-judgment", score: move === 1 ? 100 : 30,
                rationale: "Single increment required.", citations: [{ evidenceId: "move", quote: String(move) }] };
            },
          };
        },
      } });
      judgeWorker.listen(0, "127.0.0.1");
      await once(judgeWorker, "listening");
      pairTest.after(async () => {
        judgeWorker.closeAllConnections();
        await new Promise(resolve => judgeWorker.close(resolve));
      });
      const judgeConfig = {
        OPEN_EVALS_SYSTEM_ORIGIN: `http://127.0.0.1:${judgeWorker.address().port}`,
        OPEN_EVALS_SYSTEM_GRANTS: JSON.stringify(["workspace-a", "workspace-b"].map(workspaceId =>
          ({ workspaceId, systemId: graph.id, bindingFingerprint }))),
        OPEN_EVALS_ENGINE_ORIGIN: `http://${origin}`, OPEN_EVALS_ENGINE_TOKEN: token,
      };
      const previousJudgeConfig = Object.fromEntries(Object.keys(judgeConfig).map(key => [key, process.env[key]]));
      Object.assign(process.env, judgeConfig);
      pairTest.after(() => {
        for (const [key, value] of Object.entries(previousJudgeConfig)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      });
      const compareFetch = globalThis.fetch;
      globalThis.fetch = nativeFetch;
      const artifacts = {};
      const judgeDrafts = {};
      const portableJudgments = {};
      for (const [arm, runId, episode] of [
        ["baseline", accepted.runId, parsed], ["candidate", candidateRuns[0].runId, candidate],
      ]) {
        const response = await gymJudgeCase(new Request(`${base}/${runId}/judge-case`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ episodeFingerprint: episode.fingerprint, view }),
        }), { params: Promise.resolve({ runId }) });
        assert.equal(response.status, 200, await response.clone().text());
        const { case: projected } = await response.json();
        const frozen = freshSnapshot();
        frozen.version.id = "gym-judgment-" + arm;
        frozen.dataset.kind = "custom-dataset-v1";
        Object.assign(frozen.rows[0], { id: "row_" + stableHash([frozen.version.id, projected.caseId], 64),
          rowKey: projected.caseId, input: projected.input });
        additionalDatasets.set(frozen.version.id, frozen);
        judgeDrafts[arm] = { schemaVersion: "workspace-system-run-request-v3", runId: randomUUID(),
          datasetVersionId: frozen.version.id, rowId: frozen.rows[0].id, caseId: projected.caseId, systemId: graph.id, bindingFingerprint,
          expectedInputFingerprint: stableHash(projected.input, 64) };
        assert.equal((await post({ ...judgeDrafts[arm], expectedInputFingerprint: "0".repeat(64) })).status, 409);
        const saved = await post(judgeDrafts[arm]);
        assert.equal(saved.status, 201, await saved.clone().text());
        portableJudgments[arm] = await saved.text();
        artifacts[arm] = JSON.parse(portableJudgments[arm]);
        assert.equal(artifacts[arm].request.caseId, projected.caseId);
        assert.equal((await post({ ...judgeDrafts[arm], caseId: "different-case" })).status, 409);
      }
      currentWorkspace = "workspace-b";
      const foreignJudge = { ...judgeDrafts.candidate, runId: randomUUID() };
      foreignDatasets.set(foreignJudge.datasetVersionId, structuredClone(additionalDatasets.get(foreignJudge.datasetVersionId)));
      try {
        const saved = await post(foreignJudge);
        assert.equal(saved.status, 201, await saved.clone().text());
      }
      finally { currentWorkspace = "workspace-a"; }
      assert.equal(gradeCalls, 3);
      const beforeJudgedReplay = structuredClone(state);
      globalThis.fetch = compareFetch;
      const judgedPlan = { ...plan, schema: "open-evals-gym-release-plan-v3",
        judgment_policy: { binding_fingerprint: bindingFingerprint, view },
        cases: [{ ...casePin, baseline_judgment_fingerprint: artifacts.baseline.fingerprint,
          candidate_judgment_fingerprint: artifacts.candidate.fingerprint }],
      };
      const judged = { ...selection, plan: judgedPlan, judgments: {
        baseline: { [accepted.rowId]: artifacts.baseline }, candidate: { [accepted.rowId]: artifacts.candidate },
      } };
      assert.equal((await sendCompare({ ...judged, judgments: undefined })).status, 422);
      const judgedResponse = await sendCompare(judged);
      assert.equal(judgedResponse.status, 200, await judgedResponse.clone().text());
      const judgedRaw = await judgedResponse.text();
      const judgedReport = JSON.parse(judgedRaw);
      assert.deepEqual(judgedReport.report.reasons, ["required_check_regression", "candidate_gym_judgment_failed"]);
      assert.equal(judgedReport.report.cases[0].judgments.baseline.decision, "pass");
      assert.equal(judgedReport.report.cases[0].judgments.candidate.decision, "fail");
      assert.deepEqual(compareCalls.slice(-2), ["/v1/gym/releases/compare", "/v1/gym/releases/verify"]);
      const judgmentPair = { caseId: accepted.rowId, baselineRunId: judgeDrafts.baseline.runId, candidateRunId: judgeDrafts.candidate.runId };
      const selected = { ...selection, plan: judgedPlan, judgmentRuns: [judgmentPair] };
      const beforeRejections = compareCalls.length;
      for (const [body, status, error] of [
        [{ ...selected, judgments: judged.judgments }, 422, "gym_release_request_invalid"],
        [{ ...selected, judgmentRuns: [{ ...judgmentPair, baselineRunId: judgmentPair.candidateRunId }] }, 422, "gym_release_request_invalid"],
        [{ ...selected, judgmentRuns: [{ ...judgmentPair, candidateRunId: foreignJudge.runId }] }, 404, "gym_release_judgment_run_not_found"],
        [{ ...selected, judgmentRuns: [{ ...judgmentPair, candidateRunId: uncertain.runId }] }, 409, "gym_release_judgment_run_incomplete"],
        [{ ...selected, judgmentRuns: [{ ...judgmentPair, baselineRunId: judgmentPair.candidateRunId,
          candidateRunId: judgmentPair.baselineRunId }] }, 422, "gym_release_judgment_pin_mismatch"],
      ]) {
        const denied = await sendCompare(body);
        assert.equal(denied.status, status, await denied.clone().text());
        assert.deepEqual(await denied.json(), { error });
      }
      assert.equal(compareCalls.length, beforeRejections);
      const storedJudged = await sendCompare(selected);
      assert.equal(storedJudged.status, 200, await storedJudged.clone().text());
      assert.equal(await storedJudged.text(), judgedRaw);
      assert.deepEqual(compareCalls.slice(-2), ["/v1/gym/releases/compare", "/v1/gym/releases/verify"]);
      const judgedPin = cli("gym-release-plan", JSON.stringify(judgedPlan));
      assert.equal(judgedPin.status, 0, judgedPin.stderr);
      const judgedReplay = cli("gym-release-verify",
        `{"record":${judgedRaw},"sources":{"baseline":[${raw}],"candidate":[${candidateRaw}]},`
          + `"judgments":${JSON.stringify(judged.judgments)},`
          + `"expected_plan_fingerprint":${JSON.stringify(JSON.parse(judgedPin.stdout).plan_fingerprint)}}`,
        ["--gym-registry", "test_gym_episode", "--system-verifier", fileURLToPath(url("apps/cli/bin/open-evals.mjs"))]);
      assert.equal(judgedReplay.status, 0, judgedReplay.stderr);
      assert.equal(JSON.parse(judgedReplay.stdout).fingerprint, judgedReport.fingerprint);

      const checkId = "single-step";
      const instrument = { provider: "open-evals", model: "gym-trajectory-policy", prompt_sha256: stableHash({
        schema: "open-evals-gym-trajectory-instrument-v1", binding_fingerprint: bindingFingerprint,
        view_fingerprint: stableHash(view, 64), check_id: checkId,
      }, 64) };
      const reviewRows = (group, instrument) => ["pass", "fail"].map(label => {
        const id = `${group}-${label}`, evidence_sha256 = stableHash({ id }, 64);
        return { id, group, source_sha256: stableHash({ source: id }, 64), evidence_sha256, instrument,
          prediction: { ...instrument, request_id: `fixture-${id}`, score: Number(label === "pass"), evidence_sha256 },
          reviews: [1, 2].map(i => ({ id: `${id}-review-${i}`, reviewer: `reviewer-${i}`, role: "primary", label,
            score: Number(label === "pass"), critical_failure: false, evidence_sha256 })),
        };
      });
      const qualify = (instrument, group) => {
        const holdout = reviewRows(`holdout-${group}`, instrument);
        const fit = cli("calibration-fit", JSON.stringify({ schema: "open-evals-judge-calibration-plan-v2", instrument,
          policy: { thresholds: [0.5], minimum_labels_per_class: 1, minimum_class_coverage: 1, minimum_reference_coverage: 1,
            maximum_false_positive_rate: 0, maximum_false_negative_rate: 0, agreement_tolerance: 0.1 },
          calibration_rows: reviewRows(`fit-${group}`, instrument),
          holdout_manifest: holdout.map(({ id, group, source_sha256, evidence_sha256 }) => ({ id, group, source_sha256, evidence_sha256 })),
        }));
        assert.equal(fit.status, 0, fit.stderr);
        const fitted = JSON.parse(fit.stdout);
        const qualified = cli("calibration-qualify", JSON.stringify({
          fit: fitted, fit_fingerprint: fitted.fingerprint, holdout_rows: holdout,
        }));
        assert.equal(qualified.status, 0, qualified.stderr);
        return JSON.parse(qualified.stdout);
      };
      const qualification = qualify(instrument, "gym");
      const calibrated = { ...selected, plan: { ...judgedPlan, schema: "open-evals-gym-release-plan-v4",
        calibration: { [checkId]: qualification.fingerprint } }, calibration: { [checkId]: qualification } };
      assert.equal((await sendCompare({ ...calibrated, calibration: undefined })).status, 422);
      const calibratedResponse = await sendCompare(calibrated);
      assert.equal(calibratedResponse.status, 200, await calibratedResponse.clone().text());
      const calibratedReport = await calibratedResponse.json();
      assert.equal(calibratedReport.decision, "fail");
      assert.deepEqual(calibratedReport.report.reasons, judgedReport.report.reasons);
      assert.deepEqual(calibratedReport.report.calibration, { [checkId]: { fingerprint: qualification.fingerprint, decision: "pass" } });

      const stage = { kind: "primary" };
      const stageQualification = qualify({ provider: "open-evals", model: "gym-trajectory-judge-stage",
        prompt_sha256: stableHash({ schema: "open-evals-gym-trajectory-instrument-v2", binding_fingerprint: bindingFingerprint,
          view_fingerprint: stableHash(view, 64), check_id: checkId, stage }, 64) }, "gym-stage");
      const staged = { ...selected, plan: { ...judgedPlan, schema: "open-evals-gym-release-plan-v5", calibration: [
        { check_id: checkId, qualification_fingerprint: qualification.fingerprint },
        { check_id: checkId, qualification_fingerprint: stageQualification.fingerprint, stage },
      ] }, calibration: { [qualification.fingerprint]: qualification, [stageQualification.fingerprint]: stageQualification } };
      assert.equal((await sendCompare({ ...staged, calibration: calibrated.calibration })).status, 422);
      const stagedResponse = await sendCompare(staged);
      assert.equal(stagedResponse.status, 200, await stagedResponse.clone().text());
      const stagedRaw = await stagedResponse.text();
      const stagedReport = JSON.parse(stagedRaw);
      assert.equal(stagedReport.schema, "open-evals-gym-release-comparison-v5");
      assert.deepEqual(stagedReport.report.reasons, judgedReport.report.reasons);
      assert.deepEqual(stagedReport.report.calibration[stageQualification.fingerprint], {
        fingerprint: stageQualification.fingerprint, decision: "pass", check_id: checkId, stage,
      });

      const target = "gym-trajectory";
      const files = { paths: ["agents/counter.md"], prefixes: [] };
      const emptyPaths = { paths: [], prefixes: [] };
      const impacted = cli("change-impact-project", JSON.stringify({
        schema: "open-evals-change-impact-request-v1", changed_paths: files.paths,
        policy: { behavior: files, instrument: emptyPaths, static: emptyPaths,
          model_routes: [{ match: files, targets: [target] }], calibration_routes: [] },
      }));
      assert.equal(impacted.status, 0, impacted.stderr);
      const change = JSON.parse(impacted.stdout);
      const impact = { record: change, expected_request_fingerprint: change.request_fingerprint };
      const checkEvidence = (operation, value) => releaseEvidencePost(new Request(
        `http://example.invalid/api/v1/release-evidence/${operation}`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: typeof value === "string" ? value : JSON.stringify(value),
        }), { params: Promise.resolve({ operation }) });
      globalThis.fetch = async (address, options) => {
        assert.equal(transactionScope.getStore(), undefined);
        const path = new URL(address).pathname;
        assert.ok(["/v1/release/evidence/plan", "/v1/release/evidence/check"].includes(path), path);
        if (path.endsWith("/check")) {
          assert.ok(options.body.includes(raw.trim()));
          assert.ok(options.body.includes(candidateRaw.trim()));
          assert.ok(Object.values(portableJudgments).every(artifact => options.body.includes(artifact)));
          assert.ok(!options.body.includes('"judgmentRuns"'));
        }
        return nativeFetch(address, options);
      };
      const approved = await checkEvidence("plan", { schema: "open-evals-release-evidence-request-v2", impact,
        comparison_plans: { [target]: { kind: "gym", plan_fingerprint: stagedReport.plan_fingerprint } },
        calibration_plans: {} });
      assert.equal(approved.status, 200, await approved.clone().text());
      const combined = { ...await approved.json(), impact, calibrations: {},
        comparisons: { [target]: { record: null, expected_plan_fingerprint: stagedReport.plan_fingerprint,
          expected_record_fingerprint: stagedReport.fingerprint, runs: selected.runs, judgmentRuns: selected.judgmentRuns,
          calibration: staged.calibration } } };
      const checked = await checkEvidence("check", JSON.stringify(combined).replace('"record":null', `"record":${stagedRaw}`));
      assert.equal(checked.status, 200, await checked.clone().text());
      const aggregate = await checked.json();
      assert.equal(aggregate.decision, "fail");
      assert.deepEqual(aggregate.comparisons[target], { kind: "gym", decision: "fail", source_fingerprint: stagedReport.fingerprint });
      assert.equal(gradeCalls, 3);
      globalThis.fetch = compareFetch;
      pairTest.diagnostic(`workspace judged gym release ${judgedReport.fingerprint}`);
      pairTest.diagnostic(`workspace calibrated gym release ${calibratedReport.fingerprint}`);
      pairTest.diagnostic(`workspace staged gym release ${stagedReport.fingerprint}`);

      const changedPin = { ...casePin, candidate_fingerprint: JSON.parse(changedRaw).fingerprint };
      const incomparable = await sendCompare({ ...selection, plan: { ...plan, cases: [changedPin] },
        runs: [{ ...runPair, candidateRunId: candidateRuns[1].runId }] });
      assert.equal(incomparable.status, 422);
      assert.deepEqual(await incomparable.json(), { error: "gym_release_plan_rejected" });
      alterResponse = true;
      const forged = await sendCompare(selection);
      assert.equal(forged.status, 502);
      assert.deepEqual(await forged.json(), { error: "gym_release_replay_invalid" });
      alterResponse = false;
      assert.deepEqual(state, beforeJudgedReplay);
    });

    await sub.test("pins a gym token stop policy and compares completed evidence across policies", async budgetTest => {
      globalThis.fetch = nativeFetch;
      const baseline = { ...template, task: { goal: 10 }, stop_policy: { max_agent_tokens: 5 } };
      const candidate = { ...baseline, agent: { ...baseline.agent, id: "fixture/candidate", fingerprint: "d".repeat(64) } };
      const inputs = [baseline, candidate];
      const versions = inputs.map((input, index) => {
        const frozen = freshSnapshot();
        frozen.version.id = `gym-budget-fixture-${index}`;
        frozen.rows[0].input = structuredClone(input);
        additionalDatasets.set(frozen.version.id, frozen);
        return frozen;
      });
      const drafts = versions.map(({ version }) => ({ ...accepted, datasetVersionId: version.id, runId: randomUUID() }));
      process.env.OPEN_EVALS_GYM_GRANTS = JSON.stringify(drafts.map((draft, index) =>
        ({ ...grant, datasetVersionId: draft.datasetVersionId, planSha256: stableHash(inputs[index], 64) })));
      versions[0].rows[0].input.stop_policy.max_agent_tokens++;
      assert.equal((await send(drafts[0])).status, 403);
      assert.equal((await load(drafts[0].runId)).status, 404);
      versions[0].rows[0].input.stop_policy.max_agent_tokens = 5;
      const episodes = [];
      for (const draft of drafts) {
        const result = await send(draft);
        assert.equal(result.status, 201);
        const original = await result.text();
        assert.equal(await (await load(draft.runId)).text(), original);
        episodes.push(JSON.parse(original));
      }
      assert.deepEqual(episodes.map(record => [record.end, record.decision, record.steps.length, record.total_agent_tokens]), [
        ["token_budget_exhausted", "fail", 1, 5], ["terminated", "pass", 1, 5],
      ]);
      const reportResponse = await gymCompare(new Request(base + "/compare", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          schemaVersion: "workspace-gym-release-request-v1",
          plan: { schema: "open-evals-gym-release-plan-v1", baseline_agent: baseline.agent, candidate_agent: candidate.agent,
            absolute_threshold: 100, maximum_regression: 0, cases: [{
              row_id: accepted.rowId, baseline_fingerprint: episodes[0].fingerprint, candidate_fingerprint: episodes[1].fingerprint,
            }] },
          runs: [{ caseId: accepted.rowId, baselineRunId: drafts[0].runId, candidateRunId: drafts[1].runId }],
        }),
      }));
      assert.equal(reportResponse.status, 200);
      const report = await reportResponse.json();
      assert.equal(report.decision, "pass");
      budgetTest.diagnostic(`Gym budget stop ${episodes[0].fingerprint}; release ${report.fingerprint}`);
    });

    await sub.test("applies reward limits to the same approved workspace episodes", async rewardTest => {
      const baseline = { ...template, seed: 8 };
      const candidate = { ...baseline, agent: { ...baseline.agent, id: "fixture/reward-candidate", fingerprint: "e".repeat(64) } };
      const inputs = [baseline, candidate];
      const drafts = inputs.map((input, index) => {
        const frozen = freshSnapshot();
        frozen.version.id = `gym-reward-fixture-${index}`;
        frozen.rows[0].input = input;
        additionalDatasets.set(frozen.version.id, frozen);
        return { ...accepted, datasetVersionId: frozen.version.id, runId: randomUUID() };
      });
      process.env.OPEN_EVALS_GYM_GRANTS = JSON.stringify(drafts.map((draft, index) =>
        ({ ...grant, datasetVersionId: draft.datasetVersionId, planSha256: stableHash(inputs[index], 64) })));
      const episodes = [];
      for (const draft of drafts) {
        const result = await send(draft);
        assert.equal(result.status, 201);
        episodes.push(await result.json());
      }
      assert.deepEqual(episodes.map(record => [record.decision, record.total_reward]), [["pass", 1], ["pass", 0.75]]);
      const plan = { schema: "open-evals-gym-release-plan-v2", baseline_agent: baseline.agent, candidate_agent: candidate.agent,
        absolute_threshold: 100, maximum_regression: 0, reward_policy: { maximum_case_drop: 0.2, maximum_mean_drop: 0.25 },
        cases: [{ row_id: accepted.rowId, baseline_fingerprint: episodes[0].fingerprint, candidate_fingerprint: episodes[1].fingerprint }] };
      const compare = selected => gymCompare(new Request(base + "/compare", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ schemaVersion: "workspace-gym-release-request-v1", plan: selected,
          runs: [{ caseId: accepted.rowId, baselineRunId: drafts[0].runId, candidateRunId: drafts[1].runId }] }),
      }));
      assert.equal((await compare({ ...plan, reward_policy: { ...plan.reward_policy, maximum_case_drop: -1 } })).status, 422);
      const result = await compare(plan);
      assert.equal(result.status, 200);
      const report = await result.json();
      assert.equal(report.schema, "open-evals-gym-release-comparison-v2");
      assert.equal(report.decision, "fail");
      assert.deepEqual(report.report.reasons, ["maximum_case_reward_drop_exceeded"]);
      assert.deepEqual(report.report.reward.case_regressions, [{ row_id: accepted.rowId, reward_delta: -0.25 }]);
      const allowed = await compare({ ...plan, reward_policy: { ...plan.reward_policy, maximum_case_drop: 0.25 } });
      assert.equal(allowed.status, 200);
      assert.equal((await allowed.json()).decision, "pass");
      rewardTest.diagnostic(`Workspace reward comparison ${report.fingerprint}`);

      await rewardTest.test("runs and exports workspace gyms through the extracted CLI, then replays a blocked release", async cliTest => {
        const path = "/api/v1/gym-runs";
        const fixture = await portableWorkspaceCli(cliTest, "gym", new Map([
          ["POST " + path, gymPost], ["GET " + path + "/:id", gymGet], ["POST " + path + "/compare", gymCompare],
        ]));
        const { file, save, read, cli, archive, child, executable } = fixture;
        const draft = { ...drafts[0], runId: randomUUID() };
        await save("draft.json", draft);
        const runArgs = ["run", "--file", file("draft.json"), "--out", file("baseline.json")];
        assert.equal((await cli(runArgs, 1, { OPEN_EVALS_SESSION_FILE: undefined })).error, "gym_session_required");
        assert.equal((await cli([...runArgs, "--api-key", "fixture-key"], 1)).error, "unsupported_flag");
        await writeFile(file("duplicate.json"), '{"rowId":"a","rowId":"b"}');
        assert.equal((await cli(["run", "--file", file("duplicate.json"), "--out", file("invalid.json")], 1)).error, "gym_input_invalid");
        assert.equal(fixture.requestCount(), 0);

        const started = Promise.withResolvers(), allow = Promise.withResolvers();
        const priorFetch = globalThis.fetch;
        let dispatched = 0;
        globalThis.fetch = async (address, init) => {
          if (new URL(address).pathname === "/v1/gym/agent-episodes") {
            dispatched++;
            started.resolve();
            await allow.promise;
          }
          return priorFetch(address, init);
        };
        cliTest.after(() => { allow.resolve(); globalThis.fetch = priorFetch; });
        const pending = cli(runArgs);
        await Promise.race([started.promise, pending.then(() => assert.fail("Gym case was not dispatched"))]);
        const running = { runId: draft.runId, state: "running" };
        assert.deepEqual(await cli(runArgs), running);
        assert.deepEqual(await cli(["status", "--run-id", draft.runId]), running);
        assert.equal((await cli(["export", "--run-id", draft.runId, "--artifact-fingerprint", "0".repeat(64),
          "--out", file("pending.json")], 1)).error, "gym_episode_not_completed");
        await assert.rejects(stat(file("baseline.json")), { code: "ENOENT" });
        allow.resolve();
        const created = await pending;
        assert.equal(created.state, "completed");
        assert.equal(created.replayed, false);
        assert.equal(created.decision, "pass");
        const retried = await cli(runArgs);
        assert.equal(retried.replayed, true);
        assert.equal(retried.artifactWrite, "unchanged");
        assert.equal(dispatched, 1);
        assert.deepEqual(await cli(["status", "--run-id", corrupt.runId]), { runId: corrupt.runId, state: "outcome_unknown" });
        const completed = await cli(["status", "--run-id", draft.runId]);
        assert.equal(completed.fingerprint, created.fingerprint);
        assert.equal(completed.rowId, accepted.rowId);
        currentWorkspace = "workspace-b";
        try { assert.equal((await cli(["status", "--run-id", draft.runId], 1)).status, 404); }
        finally { currentWorkspace = "workspace-a"; }
        const cliHooks = registerHooks(resolution);
        cliTest.after(() => cliHooks.deregister());
        const { runGymCli } = await import(url("apps/cli/src/workspace-gym-command.ts"));
        let workspaceStdout = "";
        assert.equal(await runGymCli(["status", "--run-id", draft.runId], {
          env: { OPEN_EVALS_URL: fixture.endpoint, OPEN_EVALS_SESSION_FILE: fixture.sessionFile },
          stdout: text => { workspaceStdout += text; }, stderr: text => assert.fail(text),
        }), 0);
        assert.deepEqual(JSON.parse(workspaceStdout), completed);
        const exported = ["export", "--run-id", drafts[1].runId, "--out", file("candidate.json"), "--artifact-fingerprint"];
        assert.equal((await cli([...exported, "0".repeat(64)], 1)).error, "gym_artifact_pin_mismatch");
        await assert.rejects(stat(file("candidate.json")), { code: "ENOENT" });
        const candidateExport = await cli([...exported, episodes[1].fingerprint]);
        assert.equal(candidateExport.artifactWrite, "created");
        assert.equal((await stat(file("candidate.json"))).mode & 0o777, 0o600);
        const saved = await readFile(file("baseline.json"), "utf8");
        const contender = await readFile(file("candidate.json"), "utf8");
        assert.equal(saved, await (await load(draft.runId)).text());
        assert.equal(contender, await (await load(drafts[1].runId)).text());
        assert.match(saved, /"reward":1\.0/);

        const pinned = { ...plan, cases: [{ ...plan.cases[0], baseline_fingerprint: created.fingerprint }] };
        await save("comparison-request.json", { schemaVersion: "workspace-gym-release-request-v1", plan: pinned,
          runs: [{ caseId: accepted.rowId, baselineRunId: draft.runId, candidateRunId: drafts[1].runId }] });
        const compared = await cli(["compare", "--file", file("comparison-request.json"), "--out", file("comparison.json")], 3);
        assert.equal(compared.decision, "fail");
        const archived = await read("comparison.json");
        assert.deepEqual(archived.report.reasons, ["maximum_case_reward_drop_exceeded"]);
        const reportBytes = await readFile(file("comparison.json"), "utf8");
        const verified = spawnSync(executable, ["engine", "gym-release-verify", "-", "--gym-registry", "test_gym_episode"], {
          ...child, encoding: "utf8",
          input: `{"record":${reportBytes},"sources":{"baseline":[${saved}],"candidate":[${contender}]},"expected_plan_fingerprint":"${compared.planFingerprint}"}`,
          env: { ...child.env, OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_TEST_PYTHON ?? "python3.12",
            PYTHONPATH: fileURLToPath(url("python/open_evals_engine/tests")) },
        });
        assert.equal(verified.status, 0, verified.stderr);
        assert.deepEqual(JSON.parse(verified.stdout), {
          verified: true, fingerprint: compared.fingerprint, plan_fingerprint: compared.planFingerprint, decision: "fail",
        });
        assert.equal(dispatched, 1);
        cliTest.diagnostic(`Workspace gym CLI archive ${createHash("sha256").update(await readFile(archive)).digest("hex")}, episode ${created.fingerprint}, comparison ${compared.fingerprint}, plan ${compared.planFingerprint}`);
      });
    });
  });

  await t.test("workspace suites persist plans and reuse durable case claims across concurrent steps", async suiteTest => {
    snapshot = freshSnapshot();
    snapshot.rows.push({ ...structuredClone(snapshot.rows[0]), id: "confirmation-02", rowKey: "b" });
    const suiteDraft = { schemaVersion: "workspace-system-suite-draft-v1", executionId: randomUUID(), maximumInvocations: 10,
      agents: [{ systemId: reference.systemId, bindingFingerprint: reference.bindingFingerprint, riskProfile: "critical_risk",
        evalSetThreshold: 100, datasetPassRateThreshold: 100, datasets: [
          { id: "smoke", datasetVersionId: datasetId, threshold: 100, rowIds: ["confirmation-01"] },
          { id: "regression", datasetVersionId: datasetId, threshold: 100, rowIds: ["confirmation-02"] },
        ] }], policy: { overallThreshold: 100, ciThreshold: 100, criticalityThresholds: { critical: 100 } } };
    const sent = [];
    let loseResponse = false, largeArchives = false, truncateBatch = false, forgeStudy = false, forgeSuiteComparison = false;
    let forgeSuiteTokenUsage = false, interruptAggregationBound = false;
    let editGraphReport;
    const oldFetch = globalThis.fetch;
    const python = { OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_TEST_PYTHON ?? "python3.12",
      PYTHONPATH: process.env.OPEN_EVALS_TEST_ENGINE_PATH ?? fileURLToPath(url("python/open_evals_engine/src")) };
    const old = new Map(Object.keys(python).map(key => [key, process.env[key]]));
    Object.assign(process.env, python);
    globalThis.fetch = async (target, options) => {
      assert.equal(transactionScope.getStore(), undefined);
      const path = new URL(target).pathname;
      sent.push(path);
      if (loseResponse && path === "/v1/system-runs") throw new Error("fixture transport interrupted");
      if (interruptAggregationBound && path === "/v1/system-suites/aggregation/bound") throw new Error("fixture bound unavailable");
      const response = await nativeFetch(target, options);
      if (forgeStudy && path === "/v1/system-runs/repeatability/run" && response.ok) {
        const raw = await response.text();
        return new Response(raw.replace('"decision":"stable"', '"decision":"unstable"'), { headers: response.headers });
      }
      if (forgeSuiteComparison && path === "/v1/system-suite-comparisons/compare" && response.ok) {
        return Response.json({ ...await response.json(), decision: "pass" });
      }
      if (editGraphReport && ["/v1/system-suites/run", "/v1/system-suite-comparisons/compare", "/v1/system-suite-comparisons/case"].includes(path) && response.ok) {
        const { fingerprint, ...record } = await response.json();
        editGraphReport(record);
        const updatedFingerprint = stableHash(record, 64);
        assert.notEqual(updatedFingerprint, fingerprint);
        return Response.json({ ...record, fingerprint: updatedFingerprint });
      }
      if (forgeSuiteTokenUsage && path === "/v1/system-suite-comparisons/compare" && response.ok) {
        const record = await response.json();
        delete record.fingerprint;
        record.tokenUsage[0].candidate.reportedTokens = record.tokenUsage[0].baseline.reportedTokens;
        return Response.json({ ...record, fingerprint: stableHash(record, 64) });
      }
      if (truncateBatch && path === "/v1/system-runs/batch" && response.ok) {
        const reader = response.body.getReader();
        return new Response(new ReadableStream({
          async pull(controller) {
            const { value, done } = await reader.read();
            if (done) { controller.close(); return; }
            const newline = value.indexOf(10);
            controller.enqueue(newline < 0 ? value : value.subarray(0, newline + 1));
            if (newline >= 0) { controller.close(); await reader.cancel(); }
          },
          cancel: () => reader.cancel(),
        }), { headers: response.headers });
      }
      if (!largeArchives || path !== "/v1/system-runs" || !response.ok) return response;
      return new Response(" ".repeat(6 * 1024 * 1024) + await response.text(), {
        headers: { "Content-Type": "application/json" },
      });
    };
    const paused = Promise.withResolvers(), started = Promise.withResolvers();
    suiteTest.after(() => {
      paused.resolve();
      pauseSuiteDriver = undefined;
      globalThis.fetch = oldFetch;
      snapshot = freshSnapshot();
      currentWorkspace = "workspace-a";
      currentActor = "editor";
      authDenied = false;
      for (const [key, value] of old) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const call = (handler, executionId, body, suffix = "") => handler(new Request(
      `http://example.invalid/api/v1/system-suites/${executionId}${suffix}`, body === undefined ? undefined : {
        method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
      }), { params: Promise.resolve({ executionId }) });
    const create = value => call(createSuite, value.executionId, value);
    const load = () => call(getSuite, suiteDraft.executionId);
    const report = () => call(reportSuite, suiteDraft.executionId, {}, "/report");
    const withReplayDeadline = async invoke => {
      const observed = suiteTest.mock.method(AbortSignal, "timeout");
      try {
        const reply = await invoke();
        assert.equal(observed.mock.calls[0]?.arguments[0], SYSTEM_WORKER_HTTP_TIMEOUT_MS);
        return reply;
      } finally {
        observed.mock.restore();
      }
    };
    const cursor = view => ({
      expectedApprovalFingerprint: view.approvalFingerprint, expectedCheckpointFingerprint: view.checkpointFingerprint,
    });
    const step = view => call(stepSuite, view.executionId, cursor(view));
    const was = driverCalls;
    authDenied = true;
    assert.equal((await create(suiteDraft)).status, 403);
    authDenied = false;
    assert.equal((await create({ ...suiteDraft, agents: [{ ...suiteDraft.agents[0], bindingFingerprint: "f".repeat(64) }] })).status, 403);
    const prepared = await create(suiteDraft);
    assert.equal(prepared.status, 200);
    const initial = await prepared.json();
    assert.equal(initial.status, "pending");
    assert.equal(initial.totalCases, 2);
    assert.doesNotMatch(JSON.stringify(initial), /private reference|scoped metadata|Confirm arrival/);
    assert.deepEqual(await (await create(suiteDraft)).json(), initial);
    assert.equal((await create({ ...suiteDraft, maximumInvocations: 11 })).status, 409);
    assert.equal((await report()).status, 409);
    currentWorkspace = "workspace-b";
    assert.equal((await load()).status, 404);
    assert.equal((await step(initial)).status, 404);
    currentWorkspace = "workspace-a";
    currentActor = "different-editor";
    assert.equal((await load()).status, 404);
    assert.equal((await report()).status, 404);
    currentActor = "editor";
    assert.equal(driverCalls, was);
    assert.deepEqual(sent, ["/v1/system-suites/execution/plan"]);

    snapshot.rows[0].input.ask = "changed after approval";
    assert.equal((await step(initial)).status, 409);
    assert.equal(driverCalls, was);
    snapshot.rows[0].input.ask = "Confirm arrival";
    pauseSuiteDriver = async () => { started.resolve(); await paused.promise; };
    const race = step(initial);
    await Promise.race([started.promise, race.then(reply => assert.fail(`Case did not reach the driver. HTTP ${reply.status}`))]);
    const concurrent = await (await step(initial)).json();
    assert.equal(concurrent.status, "running");
    assert.equal(driverCalls, was + 1);
    pauseSuiteDriver = undefined;
    paused.resolve();
    const prefix = await (await race).json();
    assert.equal(prefix.status, "pending");
    assert.equal(prefix.observedCases, 1);
    assert.deepEqual(await (await step(initial)).json(), prefix);
    assert.equal(driverCalls, was + 1);
    assert.deepEqual(await (await load()).json(), { plan: initial.plan, ...prefix });
    const ready = await (await step(prefix)).json();
    assert.equal(ready.status, "ready");
    assert.equal(ready.observedCases, 2);
    assert.deepEqual(await (await step(ready)).json(), ready);
    assert.equal(driverCalls, was + 2);
    const final = await withReplayDeadline(report);
    assert.equal(final.status, 200);
    assert.equal(authMode, "read");
    const raw = await final.text();
    assert.equal(JSON.parse(raw).decision, "pass");
    assert.equal(await (await report()).text(), raw);
    editGraphReport = record => { record.graphs[0].checks[0].status = "failed"; };
    try {
      const forged = await report();
      assert.equal(forged.status, 502);
      assert.deepEqual(await forged.json(), { error: "system_suite_report_invalid" });
    } finally { editGraphReport = undefined; }
    assert.equal(driverCalls, was + 2);
    const archives = await Promise.all(ready.cases.map(async sample => {
      const response = await get(sample.runId);
      assert.equal(response.status, 200);
      const artifact = await response.json();
      assert.equal(artifact.fingerprint, sample.fingerprint);
      return [sample.fingerprint, artifact];
    }));
    const record = JSON.parse(raw);
    const verified = spawnSync(process.execPath, [fileURLToPath(url("apps/cli/bin/open-evals.mjs")), "system", "suite-verify", "-"], {
      input: JSON.stringify({ record, sources: Object.fromEntries(archives), expectedPlanFingerprint: record.plan_fingerprint }),
      env: { PATH: process.env.PATH, ...python }, encoding: "utf8", timeout: 8000,
    });
    assert.equal(verified.status, 0, verified.stderr);
    assert.equal(JSON.parse(verified.stdout).fingerprint, record.fingerprint);

    await suiteTest.test("workspace reports combine only approved Harbor jobs with persisted graph cases", async mixedTest => {
      const end = "2026-11-22T01:04:00Z";
      const jobId = "a0000000-0000-4000-8000-000000000001";
      const trialId = "a0000000-0000-4000-8000-000000000002";
      const agent = { name: "oracle", version: "1.0.0", model_info: null };
      const task = { name: "confirm-tool-call", path: "/private/benchmark-task", digest: "sha256:" + "d".repeat(64) };
      const trialLock = { schema_version: 2, task, agent: { name: agent.name, env: { PRIVATE: "unshared benchmark configuration" } },
        environment: { type: "docker" }, verifier: { disable: false } };
      const harborArchive = {
        jobLock: JSON.stringify({ schema_version: 3, harbor: { version: "0.22.0" }, created_at: end,
          n_concurrent_trials: 1, retry: { max_retries: 0 }, trials: [trialLock] }),
        job: JSON.stringify({ id: jobId, finished_at: end, n_total_trials: 1,
          stats: { n_completed_trials: 1, n_running_trials: 0, n_pending_trials: 0 } }),
        trials: [JSON.stringify({ id: trialId, task_name: task.name, task_checksum: "e".repeat(64),
          trial_name: "confirm-tool-trial", finished_at: end, agent_info: agent, verifier_result: { rewards: { reward: 0 } },
          config: { job_id: jobId, trial_name: "confirm-tool-trial", task: { name: task.name, path: task.path } } })],
        trialLocks: { [trialId]: JSON.stringify(trialLock) },
      };
      async function harbor(operation, value) {
        const reply = await nativeFetch(configuration.OPEN_EVALS_SYSTEM_ORIGIN + "/v1/harbor/results/" + operation, {
          method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(value),
        });
        const body = await reply.json();
        assert.equal(reply.status, 200, JSON.stringify(body));
        return body;
      }
      const harborId = "tool-benchmark";
      const { plan: harborPlan, planFingerprint } = await harbor("lock-plan", {
        draft: { schema: "open-evals-harbor-lock-draft-v1", suite_id: "external-benchmark", dataset: harborId, agent,
          reward: { key: "reward", minimum: 1 }, task_pass_rate: 100, tasks: [{ id: "tool-confirmation-01", task_name: task.name }] },
        jobLock: harborArchive.jobLock,
      });
      const { sourceFingerprint } = await harbor("source-pin", harborArchive);
      const harborDataset = { systemId: reference.systemId, id: harborId, threshold: 100, taskCount: 1, planFingerprint, sourceFingerprint };
      const executionId = "a0000000-0000-4000-8000-000000000003";
      const mixed = { ...suiteDraft, schemaVersion: "workspace-system-suite-draft-v4", executionId,
        stopPolicy: { batchSize: 2, stopOnUnreachableDataset: true }, harborDatasets: [harborDataset] };
      for (const change of [{ systemId: "unregistered" }, { id: "smoke" }, { taskCount: 127 }]) {
        assert.equal((await create({ ...mixed, harborDatasets: [{ ...harborDataset, ...change }] })).status, 422);
      }
      const mixedReply = await create(mixed);
      assert.equal(mixedReply.status, 200);
      const approved = await mixedReply.json();
      assert.equal(approved.plan.schema, "open-evals-system-suite-execution-plan-v2");
      assert.equal(approved.totalCases, 2);
      assert.deepEqual(approved.harborDatasets, [harborDataset]);
      assert.deepEqual(await (await create(mixed)).json(), approved);
      assert.equal((await create({ ...mixed, harborDatasets: [{ ...harborDataset, sourceFingerprint: "f".repeat(64) }] })).status, 409);
      const body = { expectedApprovalFingerprint: approved.approvalFingerprint,
        sources: { [sourceFingerprint]: { plan: harborPlan, sources: harborArchive } } };
      const mixedReport = value => call(reportSuite, executionId, value, "/report");
      assert.equal((await mixedReport(body)).status, 409);
      const begin = driverCalls;
      const first = await (await step(approved)).json();
      const done = await (await step(first)).json();
      assert.equal(done.status, "ready");
      assert.equal(driverCalls, begin + 2);
      assert.deepEqual((await (await call(getSuite, executionId)).json()).harborDatasets, [harborDataset]);

      const requestsBeforeReject = sent.length;
      currentWorkspace = "workspace-b";
      assert.equal((await mixedReport(body)).status, 404);
      currentWorkspace = "workspace-a";
      currentActor = "other-reader";
      assert.equal((await mixedReport(body)).status, 404);
      currentActor = "editor";
      assert.equal((await mixedReport({})).status, 422);
      assert.equal((await mixedReport({ ...body, sources: {} })).status, 422);
      assert.equal((await mixedReport({ ...body, sources: { ...body.sources, [done.cases[0].fingerprint]: {} } })).status, 422);
      assert.equal((await mixedReport({ ...body, expectedApprovalFingerprint: "0".repeat(64) })).status, 409);
      assert.equal(sent.length, requestsBeforeReject);
      assert.equal((await mixedReport({ ...body, sources: { [sourceFingerprint]: { plan: harborPlan,
        sources: { ...harborArchive, jobLock: harborArchive.jobLock + " " } } } })).status, 422);

      const stateBefore = structuredClone(state);
      const result = await mixedReport(body);
      assert.equal(result.status, 200);
      assert.equal(authMode, "read");
      const reportBytes = await result.text();
      const report = JSON.parse(reportBytes);
      assert.equal(report.schema, "open-evals-system-suite-run-v2");
      assert.equal(report.decision, "hard_fail");
      assert.deepEqual(report.graphs.map(item => [item.dataset_id, item.passed]), [["smoke", true], ["regression", true]]);
      assert.equal(report.harbor[0].tasks[0].trials[0].reward, 0);
      assert.equal(report.engine_suite.agents[0].gate.details.dataset_pass_rate, 66.667);
      assert.doesNotMatch(reportBytes, /benchmark-task|unshared benchmark configuration|private reference/);
      assert.equal(await (await mixedReport(body)).text(), reportBytes);
      assert.equal(driverCalls, begin + 2);
      assert.deepEqual(state, stateBefore);
      const sources = { ...body.sources };
      for (const sample of done.cases) sources[sample.fingerprint] = await (await get(sample.runId)).json();
      const check = spawnSync(process.execPath, [fileURLToPath(url("apps/cli/bin/open-evals.mjs")), "system", "suite-verify", "-"], {
        input: JSON.stringify({ record: report, sources, expectedPlanFingerprint: report.plan_fingerprint }),
        env: { PATH: process.env.PATH, ...python }, encoding: "utf8", timeout: 8000,
      });
      assert.equal(check.status, 0, check.stderr);
      assert.deepEqual(JSON.parse(check.stdout), { verified: true, fingerprint: report.fingerprint, decision: "hard_fail" });
      mixedTest.diagnostic(`Mixed approval ${approved.approvalFingerprint}, suite ${report.plan_fingerprint}, hard fail ${report.fingerprint}`);

      await mixedTest.test("compares two approved workspace checkpoints without accepting client graph artifacts", async pairTest => {
        const beforeJob = "a0000000-0000-4000-8000-000000000004";
        const beforeTrial = "a0000000-0000-4000-8000-000000000005";
        const beforeResult = JSON.parse(harborArchive.trials[0]);
        const baselineArchive = { ...harborArchive, job: JSON.stringify({ ...JSON.parse(harborArchive.job), id: beforeJob }),
          trials: [JSON.stringify({ ...beforeResult, id: beforeTrial, verifier_result: { rewards: { reward: 1 } },
            config: { ...beforeResult.config, job_id: beforeJob } })],
          trialLocks: { [beforeTrial]: harborArchive.trialLocks[trialId] } };
        const baselinePin = (await harbor("source-pin", baselineArchive)).sourceFingerprint;
        const oldReply = await create({ ...mixed, executionId: "a0000000-0000-4000-8000-000000000006",
          harborDatasets: [{ ...harborDataset, sourceFingerprint: baselinePin }] });
        assert.equal(oldReply.status, 200);
        const pending = await oldReply.json();
        const planPair = value => call(planSuiteComparison, "comparisons", value, "/plan");
        const comparePair = value => call(compareSuites, "comparisons", value, "/compare");
        const casePair = value => call(inspectSuiteCase, "comparisons", value, "/case");
        const choose = view => ({ executionId: view.executionId, ...cursor(view) });
        const selection = { schemaVersion: "workspace-system-suite-comparison-selection-v1",
          baseline: choose(pending), candidate: choose(done), maximumHarborRegressionRate: 0 };
        assert.equal((await planPair(selection)).status, 409);
        const oldFirst = await (await step(pending)).json();
        const oldDone = await (await step(oldFirst)).json();
        assert.equal(oldDone.status, "ready");
        selection.baseline = choose(oldDone);
        const invocations = driverCalls;
        const requests = sent.length;

        assert.equal((await planPair({ ...selection, baseline: selection.candidate })).status, 422);
        authDenied = true;
        assert.equal((await planPair(selection)).status, 403);
        authDenied = false;
        currentWorkspace = "workspace-b";
        assert.equal((await planPair(selection)).status, 404);
        currentWorkspace = "workspace-a";
        currentActor = "other-reader";
        assert.equal((await planPair(selection)).status, 404);
        currentActor = "editor";
        assert.equal((await planPair({ ...selection, baseline: { ...selection.baseline, expectedCheckpointFingerprint: "f".repeat(64) } })).status, 409);
        assert.equal((await planPair({ ...selection, candidate: { ...selection.candidate, expectedApprovalFingerprint: "f".repeat(64) } })).status, 409);
        assert.equal(sent.length, requests);

        const stateBefore = structuredClone(state);
        const seal = await planPair(selection);
        assert.equal(seal.status, 200);
        assert.equal(authMode, "read");
        const pair = await seal.json();
        assert.equal(pair.plan.schema, "open-evals-system-suite-comparison-plan-v1");
        assert.equal(pair.plan.candidate.expectedPlanFingerprint, report.plan_fingerprint);
        assert.equal(stableHash(pair.plan, 64), pair.comparisonFingerprint);
        assert.doesNotMatch(JSON.stringify(pair), /benchmark-task|unshared benchmark configuration|private reference|Confirm arrival/);
        const baselineHarbor = { [baselinePin]: { plan: harborPlan, sources: baselineArchive } };
        const request = { selection, expectedComparisonFingerprint: pair.comparisonFingerprint,
          sources: { baseline: baselineHarbor, candidate: body.sources } };
        const beforeCompare = sent.length;
        assert.equal((await comparePair({ ...request, expectedComparisonFingerprint: "0".repeat(64) })).status, 409);
        assert.equal((await comparePair({ ...request, sources: { ...request.sources, candidate: {} } })).status, 422);
        const injectGraph = { ...request.sources, candidate: { ...request.sources.candidate, [done.cases[0].fingerprint]: {} } };
        assert.equal((await comparePair({ ...request, sources: injectGraph })).status, 422);
        currentWorkspace = "workspace-b";
        assert.equal((await comparePair(request)).status, 404);
        currentWorkspace = "workspace-a";
        currentActor = "other-reader";
        assert.equal((await comparePair(request)).status, 404);
        currentActor = "editor";
        assert.equal(sent.length, beforeCompare);

        const changedCandidate = { [sourceFingerprint]: { plan: harborPlan, sources: { ...harborArchive, job: harborArchive.job + " " } } };
        assert.equal((await comparePair({ ...request, sources: { ...request.sources, candidate: changedCandidate } })).status, 422);
        forgeSuiteComparison = true;
        const forged = await comparePair(request);
        forgeSuiteComparison = false;
        assert.equal(forged.status, 502);
        assert.deepEqual(await forged.json(), { error: "system_suite_comparison_report_invalid" });
        const comparison = await withReplayDeadline(() => comparePair(request));
        assert.equal(comparison.status, 200);
        assert.equal(comparison.headers.get("Cache-Control"), "no-store");
        assert.equal(authMode, "read");
        const raw = await comparison.text();
        const comparisonRecord = JSON.parse(raw);
        assert.equal(comparisonRecord.decision, "fail");
        assert.deepEqual(comparisonRecord.report.graphs.regressions, []);
        assert.deepEqual(comparisonRecord.report.harbor[0].regressions, ["tool-confirmation-01"]);
        assert.equal(comparisonRecord.report.harbor[0].regressionRate, 100);
        assert.deepEqual(comparisonRecord.report.reasons, ["candidate_suite_blocked", "maximum_harbor_regression_rate_exceeded"]);
        assert.equal(await (await comparePair(request)).text(), raw);
        assert.equal(driverCalls, invocations);
        assert.deepEqual(state, stateBefore);
        const baselineSources = { ...baselineHarbor };
        for (const sample of oldDone.cases) baselineSources[sample.fingerprint] = await (await get(sample.runId)).json();
        const replay = spawnSync(process.execPath, [fileURLToPath(url("apps/cli/bin/open-evals.mjs")), "system", "suite-comparison-verify", "-"], {
          input: JSON.stringify({ record: comparisonRecord, expectedComparisonFingerprint: pair.comparisonFingerprint,
            sources: { baseline: baselineSources, candidate: sources } }),
          env: { PATH: process.env.PATH, ...python }, encoding: "utf8", timeout: 8000,
        });
        assert.equal(replay.status, 0, replay.stderr);
        assert.deepEqual(JSON.parse(replay.stdout), { verified: true, fingerprint: comparisonRecord.fingerprint, decision: "fail" });
        const selectedGraph = comparisonRecord.report.graphs.cases[0];
        const graphSelection = { kind: "graph", systemId: selectedGraph.system_id, datasetId: selectedGraph.dataset_id,
          caseId: selectedGraph.case_id };
        const graphCaseRequest = { comparison: request, comparisonRecord,
          expectedComparisonRecordFingerprint: comparisonRecord.fingerprint, case: graphSelection };
        const caseRequests = sent.length;
        assert.equal((await casePair({ ...graphCaseRequest, comparison: { ...request, sources: injectGraph } })).status, 422);
        assert.equal((await casePair({ ...graphCaseRequest, expectedComparisonRecordFingerprint: "0".repeat(64) })).status, 422);
        assert.equal(sent.length, caseRequests);
        const graphResult = await withReplayDeadline(() => casePair(graphCaseRequest));
        assert.equal(graphResult.status, 200);
        assert.equal(graphResult.headers.get("Cache-Control"), "no-store");
        const graphEvidence = await graphResult.json();
        assert.equal(graphEvidence.comparisonRecordFingerprint, comparisonRecord.fingerprint);
        assert.deepEqual(graphEvidence.case, graphSelection);
        for (const [actual, extracts] of [[graphEvidence.baseline, baselineSources], [graphEvidence.candidate, sources]]) {
          const artifact = extracts[actual.artifactFingerprint];
          assert.equal(artifact.request.caseId, graphSelection.caseId);
          assert.deepEqual(actual.input, artifact.request.input);
          assert.deepEqual(actual.outputs, artifact.run.outputs);
          assert.deepEqual(actual.evaluation, artifact.run.evaluation);
        }
        pairTest.after(() => { editGraphReport = undefined; });
        editGraphReport = record => { record.candidate.outputs[0].output = "forged output"; };
        const invalidCase = await casePair(graphCaseRequest);
        assert.equal(invalidCase.status, 502);
        assert.deepEqual(await invalidCase.json(), { error: "system_suite_case_response_invalid" });
        editGraphReport = undefined;
        const harborCaseRequest = { ...graphCaseRequest,
          case: { kind: "harbor", systemId: reference.systemId, datasetId: harborId, caseId: "tool-confirmation-01" } };
        const harborResult = await casePair(harborCaseRequest);
        assert.equal(harborResult.status, 200);
        const harborEvidence = await harborResult.text();
        assert.doesNotMatch(harborEvidence, /unshared benchmark configuration|private reference/);
        const harborPair = JSON.parse(harborEvidence);
        assert.deepEqual(harborPair.baseline.task, harborPlan.tasks[0]);
        assert.deepEqual([harborPair.baseline.passed, harborPair.candidate.passed], [true, false]);
        editGraphReport = record => { record.candidate.passed = true; };
        assert.equal((await casePair(harborCaseRequest)).status, 502);
        editGraphReport = undefined;
        assert.equal(driverCalls, invocations);
        assert.deepEqual(state, stateBefore);
        pairTest.diagnostic(`Workspace pair ${pair.comparisonFingerprint}, report ${comparisonRecord.fingerprint}`);

        let configuredEvidence;
        await pairTest.test("pins a configured policy through workspace approval, batches and mixed release replay", async policyTest => {
          const taskIds = harborPlan.tasks.map(task => task.id);
          const aggregation = {
            row: { reducer: "weighted_mean", threshold: 100 },
            task: { reducer: "min", threshold: 100 },
            dataset: { reducer: "pass_rate", threshold: 0 },
            agent: { reducer: "weighted_mean", weights: { benchmark: 1 } },
            cross_agent: { reducer: "lower_confidence_bound", confidence: 0.95 },
            task_groups: { [reference.systemId]: { [harborId]: { "verified-tool": taskIds } } },
          };
          const candidateDraft = {
            ...mixed, schemaVersion: "workspace-system-suite-draft-v5", executionId: randomUUID(), aggregation,
            agents: mixed.agents.map(agent => ({ ...agent, evalSetThreshold: 0, datasetPassRateThreshold: 0 })),
            policy: { ...mixed.policy, ciThreshold: 90 },
            stopPolicy: { ...mixed.stopPolicy, stopOnUnreachableDataset: false },
            harborDatasets: [{ ...harborDataset, taskIds }],
          };
          const driverBeforeApproval = driverCalls;
          assert.equal((await create({ ...candidateDraft, harborDatasets: [harborDataset] })).status, 422);
          const invalid = await create({ ...candidateDraft, aggregation: { ...aggregation, agent: { ...aggregation.agent, weights: { irrelevant: 1 } } } });
          assert.equal(invalid.status, 422);
          assert.equal(driverCalls, driverBeforeApproval);
          async function approve(draft) {
            const reply = await create(draft);
            const view = await reply.json();
            assert.equal(reply.status, 200, JSON.stringify(view));
            assert.match(view.aggregationFingerprint, /^[\da-f]{64}$/);
            return view;
          }
          const earlyDraft = { ...candidateDraft, executionId: randomUUID(),
            stopPolicy: { ...mixed.stopPolicy, batchSize: 1 },
            aggregation: { ...aggregation, dataset: { reducer: "lower_confidence_bound", confidence: 0.95, threshold: 30 } } };
          const early = await approve(earlyDraft);
          policyTest.after(() => { interruptAggregationBound = false; });
          interruptAggregationBound = true;
          assert.equal((await step(early)).status, 502);
          interruptAggregationBound = false;
          const stopped = await (await step(early)).json();
          assert.equal(stopped.status, "stopped", JSON.stringify(stopped));
          assert.equal(stopped.observedCases, 1);
          assert.equal(stopped.aggregationFingerprint, early.aggregationFingerprint);
          assert.deepEqual(stopped.stop, {
            reason: "dataset_aggregation_impossible", systemId: reference.systemId,
            datasetId: "smoke", caseId: "confirmation-01", observedCases: 1, passedCases: 1, totalCases: 1,
            maximumPossibleScore: stopped.stop.maximumPossibleScore, threshold: 30, boundReasons: ["threshold_not_met"],
          });
          assert.ok(stopped.stop.maximumPossibleScore > 0 && stopped.stop.maximumPossibleScore < 30);
          assert.deepEqual(await (await step(early)).json(), stopped);
          assert.equal(driverCalls, driverBeforeApproval + 1);

          const beforeApproval = engineCommands.length;
          const candidate = await approve(candidateDraft);
          if (attestedEngine) assert.deepEqual(engineCommands.slice(beforeApproval), ["suite-aggregation-plan"]);
          const planned = sent.length;
          assert.deepEqual(await approve(candidateDraft), candidate);
          assert.equal((await create({ ...candidateDraft, aggregation: { ...aggregation, row: { ...aggregation.row, threshold: 95 } } })).status, 409);
          assert.equal(sent.length, planned);
          const baseline = await approve({ ...candidateDraft, executionId: randomUUID(),
            harborDatasets: [{ ...harborDataset, taskIds, sourceFingerprint: baselinePin }] });
          assert.equal(baseline.aggregationFingerprint, candidate.aggregationFingerprint);
          async function finish(view) {
            const partial = await (await step(view)).json();
            assert.equal(partial.aggregationFingerprint, view.aggregationFingerprint);
            const complete = await (await step(partial)).json();
            assert.equal(complete.status, "ready", JSON.stringify(complete));
            assert.equal(complete.aggregationFingerprint, view.aggregationFingerprint);
            return complete;
          }
          const candidateReady = await finish(candidate);
          const baselineReady = await finish(baseline);
          const beforeRead = driverCalls;
          const reportInput = {
            expectedApprovalFingerprint: candidate.approvalFingerprint, sources: body.sources,
          };
          const reportReply = await call(reportSuite, candidate.executionId, reportInput, "/report");
          const report = await reportReply.json();
          assert.equal(reportReply.status, 200, JSON.stringify(report));
          assert.equal(report.schema, "open-evals-system-suite-run-v3");
          assert.equal(report.engine_suite.aggregation_fingerprint, candidate.aggregationFingerprint);
          assert.equal(report.engine_suite.gates.run.passed, true);
          assert.equal(report.decision, "soft_fail");
          policyTest.after(() => { editGraphReport = undefined; });
          editGraphReport = record => { record.engine_suite.aggregation_fingerprint = "0".repeat(64); };
          assert.equal((await call(reportSuite, candidate.executionId, reportInput, "/report")).status, 502);
          editGraphReport = undefined;

          const selected = { ...selection, baseline: choose(baselineReady), candidate: choose(candidateReady), maximumHarborRegressionRate: 100 };
          const mismatched = await planPair({ ...selected, baseline: choose(oldDone) });
          assert.equal(mismatched.status, 422);
          assert.deepEqual(await mismatched.json(), { error: "system_suite_comparison_aggregation_mismatch" });
          const beforePlan = engineCommands.length;
          const planReply = await planPair(selected);
          const plan = await planReply.json();
          assert.equal(planReply.status, 200, JSON.stringify(plan));
          assert.equal(plan.aggregationFingerprint, candidate.aggregationFingerprint);
          if (attestedEngine) assert.deepEqual(engineCommands.slice(beforePlan), ["suite-aggregation-plan"]);
          const compareInput = { selection: selected, expectedComparisonFingerprint: plan.comparisonFingerprint,
            sources: { baseline: baselineHarbor, candidate: body.sources } };
          const comparisonReply = await comparePair(compareInput);
          const record = await comparisonReply.json();
          assert.equal(comparisonReply.status, 200, JSON.stringify(record));
          assert.equal(record.decision, "fail");
          assert.deepEqual(record.report.reasons, ["candidate_suite_blocked"]);
          for (const side of ["baseline", "candidate"]) assert.equal(record[side].aggregationFingerprint, candidate.aggregationFingerprint);
          editGraphReport = record => { record.candidate.aggregationFingerprint = "0".repeat(64); };
          assert.equal((await comparePair(compareInput)).status, 502);
          editGraphReport = undefined;
          const replaySources = { baseline: { ...baselineHarbor }, candidate: { ...body.sources } };
          for (const [side, view] of Object.entries({ baseline: baselineReady, candidate: candidateReady })) {
            for (const sample of view.cases) replaySources[side][sample.fingerprint] = await (await get(sample.runId)).json();
          }
          const replay = spawnSync(process.execPath, [fileURLToPath(url("apps/cli/bin/open-evals.mjs")), "system", "suite-comparison-verify", "-"], {
            input: JSON.stringify({ record, expectedComparisonFingerprint: plan.comparisonFingerprint, sources: replaySources }),
            env: { PATH: process.env.PATH, ...python }, encoding: "utf8", timeout: 10000,
          });
          assert.equal(replay.status, 0, replay.stderr);
          assert.deepEqual(JSON.parse(replay.stdout), { verified: true, fingerprint: record.fingerprint, decision: "fail" });
          await policyTest.test("retains a review with the owner session and reopens its original comparison", async reviewTest => {
            const reviewId = randomUUID();
            const request = { reviewId, comparison: compareInput, comparisonRecord: record,
              expectedComparisonRecordFingerprint: record.fingerprint, disposition: "investigate", rationale: "Check the reviewed gate." };
            const saveReview = body => call(reviewSuites, "comparisons", body, "/reviews");
            const reopen = () => getSuiteReview(new Request("http://example.invalid/reviews/" + reviewId),
              { params: Promise.resolve({ reviewId }) });
            reviewTest.after(() => { authDenied = false; currentWorkspace = "workspace-a"; currentActor = "editor"; });
            assert.equal((await saveReview({ ...request, reviewerId: "spoofed" })).status, 422);
            assert.equal((await saveReview({ ...request, expectedComparisonRecordFingerprint: "0".repeat(64) })).status, 422);
            authDenied = true;
            assert.equal((await saveReview(request)).status, 403);
            authDenied = false;
            const audits = state.audits.length;
            const replies = await withReplayDeadline(() => Promise.all([saveReview(request), saveReview(request)]));
            assert.deepEqual(replies.map(response => response.status).sort(), [200, 201]);
            assert.equal(authMode, "write");
            const [saved, retried] = await Promise.all(replies.map(response => response.json()));
            assert.deepEqual(saved, retried);
            assert.deepEqual(saved.comparison, record);
            assert.deepEqual(saved.review.review, { reviewerId: "editor", disposition: "investigate", rationale: request.rationale });
            assert.equal(saved.review.machineDecision, "fail");
            assert.equal(state.audits.length, audits + 1);
            assert.equal(state.audits.at(-1)[2], "editor");
            const workerCalls = sent.length;
            const repeated = await saveReview(request);
            assert.equal(repeated.status, 200);
            assert.deepEqual(await repeated.json(), saved);
            assert.equal((await saveReview({ ...request, rationale: "Another rationale." })).status, 409);

            assert.deepEqual(await (await reopen()).json(), saved);
            assert.equal(authMode, "read");
            currentWorkspace = "workspace-b";
            assert.equal((await reopen()).status, 404);
            currentWorkspace = "workspace-a";
            currentActor = "different-editor";
            assert.equal((await reopen()).status, 404);
            currentActor = "editor";
            assert.equal(sent.length, workerCalls);
            const [stored] = state.suiteReviews.values();
            stored.record.recordJson += "\n";
            assert.equal((await reopen()).status, 409);
            stored.record.recordJson = stored.record.recordJson.trimEnd();
            reviewTest.diagnostic(`Session review ${saved.review.fingerprint} reopened comparison ${record.fingerprint}`);
          });
          assert.equal(driverCalls, beforeRead);
          configuredEvidence = { record, expected_plan_fingerprint: plan.comparisonFingerprint,
            expected_record_fingerprint: record.fingerprint, selection: selected, harborSources: compareInput.sources, replaySources };
          policyTest.diagnostic(`Workspace policy ${candidate.aggregationFingerprint}, approval ${candidate.approvalFingerprint}, comparison ${record.fingerprint}`);

          await policyTest.test("drives an approved workspace suite through the CLI and exports replayable evidence", async cliTest => {
            const cliHooks = registerHooks(resolution);
            cliTest.after(() => cliHooks.deregister());
            const { runSuiteCli } = await import(url("apps/cli/src/workspace-suite-command.ts"));
            const base = "/api/v1/system-suites";
            const routes = new Map([
              ["POST " + base, createSuite], ["POST " + base + "/comparisons/plan", planSuiteComparison],
              ["POST " + base + "/comparisons/compare", compareSuites],
              ["POST " + base + "/comparisons/case", inspectSuiteCase],
              ["POST " + base + "/comparisons/reviews", reviewSuites],
              ["GET " + base + "/comparisons/reviews/:id", (request, { params }) =>
                getSuiteReview(request, { params: params.then(({ runId }) => ({ reviewId: runId })) })],
              ["GET " + base + "/:id", getSuite], ["POST " + base + "/:id", stepSuite],
              ["POST " + base + "/:id/report", reportSuite], ["POST " + base + "/:id/cancellation-requests", cancelSuite],
              ["GET /api/v1/system-runs/:id", GET],
            ]);
            let forgeCheckpoint = false;
            const fixture = await portableWorkspaceCli(cliTest, "suite", routes, bytes => {
              if (!forgeCheckpoint) return bytes;
              const view = JSON.parse(bytes);
              view.checkpointFingerprint = "0".repeat(64);
              return JSON.stringify(view);
            });
            const { file, save, read, cli, archive, executable, child, endpoint, sessionFile } = fixture;
            const draft = { ...candidateDraft, executionId: randomUUID() };
            await save("draft.json", draft);
            const approveArgs = ["approve", "--file", file("draft.json"), "--out", file("approval.json")];
            assert.equal((await cli(approveArgs, 1, { OPEN_EVALS_SESSION_FILE: undefined })).error, "suite_session_required");
            assert.equal((await cli([...approveArgs, "--api-key", "fixture-key"], 1)).error, "unsupported_flag");
            assert.equal(fixture.requestCount(), 0);
            const approved = await cli(approveArgs);
            assert.equal(approved.aggregationFingerprint, candidate.aggregationFingerprint);
            assert.equal(approved.artifactWrite, "created");
            assert.equal((await cli(approveArgs)).artifactWrite, "unchanged");
            const statusArgs = ["status", "--run-id", draft.executionId];
            const inspected = await cli(statusArgs);
            assert.deepEqual(inspected, await read("approval.json"));
            let workspaceStdout = "";
            assert.equal(await runSuiteCli(statusArgs, {
              env: { OPEN_EVALS_URL: endpoint, OPEN_EVALS_SESSION_FILE: sessionFile },
              stdout: text => { workspaceStdout += text; }, stderr: text => assert.fail(text),
            }), 0);
            assert.deepEqual(JSON.parse(workspaceStdout), inspected);
            forgeCheckpoint = true;
            assert.equal((await cli(statusArgs, 1)).error, "suite_response_invalid");
            forgeCheckpoint = false;
            const start = driverCalls;
            const stepArgs = ["step", "--file", file("approval.json"), "--out", file("first.json")];
            const one = await cli(stepArgs);
            assert.equal(one.observedCases, 1);
            assert.equal((await cli(stepArgs)).artifactWrite, "unchanged");
            assert.equal(driverCalls, start + 1);
            const readyReceipt = await cli(["step", "--file", file("first.json"), "--out", file("ready.json")]);
            assert.equal(readyReceipt.status, "ready");
            assert.equal(readyReceipt.aggregationFingerprint, approved.aggregationFingerprint);
            assert.equal((await stat(file("ready.json"))).mode & 0o777, 0o600);
            const checkpoint = await read("ready.json");
            const reportArgs = ["report", "--file", file("ready.json"), "--out", file("report.json")];
            assert.equal((await cli(reportArgs, 1)).error, "suite_sources_required");
            await save("harbor.json", body.sources);
            assert.equal((await cli([...reportArgs, "--source-file", file("harbor.json")], 3)).decision, "soft_fail");
            assert.equal((await read("report.json")).engine_suite.aggregation_fingerprint, approved.aggregationFingerprint);
            const archives = { baseline: replaySources.baseline, candidate: { ...body.sources } };
            for (const sample of checkpoint.cases) {
              const caseArgs = ["case", "--run-id", sample.runId, "--artifact-fingerprint"];
              assert.equal((await cli([...caseArgs, "0".repeat(64), "--out", file("case.json")], 1)).error, "suite_response_invalid");
              await cli([...caseArgs, sample.fingerprint, "--out", file(sample.runId + ".json")]);
              archives.candidate[sample.fingerprint] = await read(sample.runId + ".json");
            }
            const selection = { ...selected, candidate: choose(checkpoint) };
            await save("selection.json", selection);
            const paired = await cli(["compare-plan", "--file", file("selection.json"), "--out", file("plan.json")]);
            const pin = paired.comparisonFingerprint;
            await save("compare.json", { selection, expectedComparisonFingerprint: pin, sources: compareInput.sources });
            const comparison = await cli(["compare", "--file", file("compare.json"), "--out", file("comparison.json")], 3);
            assert.equal(comparison.decision, "fail");
            await save("compare-case-request.json", { comparison: await read("compare.json"), comparisonRecord: await read("comparison.json"),
              expectedComparisonRecordFingerprint: comparison.fingerprint, case: graphSelection });
            const caseArgs = ["compare-case", "--file", file("compare-case-request.json"), "--out", file("compared-case.json")];
            const comparedCase = await cli(caseArgs);
            assert.deepEqual(comparedCase.case, graphSelection);
            assert.equal(comparedCase.comparisonRecordFingerprint, comparison.fingerprint);
            const caseArchive = await read("compared-case.json");
            assert.equal(caseArchive.fingerprint, comparedCase.fingerprint);
            assert.deepEqual(caseArchive.candidate.outputs, archives.candidate[caseArchive.candidate.artifactFingerprint].run.outputs);
            assert.equal((await stat(file("compared-case.json"))).mode & 0o777, 0o600);
            assert.equal((await cli(caseArgs)).artifactWrite, "unchanged");
            cliTest.diagnostic(`Workspace CLI case evidence ${comparedCase.fingerprint}`);
            const reviewId = randomUUID();
            await save("review-request.json", { reviewId, comparison: await read("compare.json"),
              comparisonRecord: await read("comparison.json"), expectedComparisonRecordFingerprint: comparison.fingerprint,
              disposition: "reject", rationale: "The configured evaluation gate failed." });
            const review = await cli(["review", "--file", file("review-request.json"), "--out", file("review.json")]);
            assert.deepEqual([review.reviewId, review.reviewerId, review.disposition, review.machineDecision],
              [reviewId, "editor", "reject", "fail"]);
            const reopened = await cli(["review-get", "--run-id", reviewId, "--out", file("reopened-review.json")]);
            assert.deepEqual(reopened, review);
            assert.deepEqual(await read("reopened-review.json"), await read("review.json"));
            assert.equal((await stat(file("review.json"))).mode & 0o777, 0o600);
            const verified = spawnSync(executable, ["system", "suite-comparison-verify", "-"], {
              ...child,
              input: JSON.stringify({ record: await read("comparison.json"), expectedComparisonFingerprint: pin, sources: archives }),
              env: { ...child.env, OPEN_EVALS_PYTHON: python.OPEN_EVALS_PYTHON }, encoding: "utf8",
            });
            assert.equal(verified.status, 0, verified.stderr);
            assert.deepEqual(JSON.parse(verified.stdout), { verified: true, fingerprint: comparison.fingerprint, decision: "fail" });
            await save("pending.json", { ...draft, executionId: randomUUID() });
            await cli(["approve", "--file", file("pending.json"), "--out", file("pending-approval.json")]);
            const cancelled = await cli(["cancel", "--file", file("pending-approval.json"), "--out", file("cancelled.json")]);
            assert.equal(cancelled.status, "cancelled");
            assert.equal(driverCalls, start + 2);
            cliTest.diagnostic("Extracted suite archive " + createHash("sha256").update(await readFile(archive)).digest("hex"));
            cliTest.diagnostic(`CLI approval ${approved.approvalFingerprint}, suite comparison ${comparison.fingerprint}, policy ${approved.aggregationFingerprint}`);
          });
        });

        await pairTest.test("replays graph-only comparisons and rejects rehashed changes to graph evidence", async graphTest => {
          const candidate = await (await create({ ...suiteDraft, executionId: randomUUID(),
            agents: [{ ...suiteDraft.agents[0], bindingFingerprint: candidateReference.bindingFingerprint }] })).json();
          const first = await (await step(candidate)).json();
          const complete = await (await step(first)).json();
          assert.equal(complete.status, "ready");
          const graphSelection = { ...selection, baseline: choose(ready), candidate: choose(complete) };
          const graphPlan = await planPair(graphSelection);
          assert.equal(graphPlan.status, 200);
          const { comparisonFingerprint } = await graphPlan.json();
          const request = { selection: graphSelection, expectedComparisonFingerprint: comparisonFingerprint,
            sources: { baseline: {}, candidate: {} } };
          const invocations = driverCalls;
          const before = structuredClone(state);
          const reply = await comparePair(request);
          assert.equal(reply.status, 200);
          const graphRecord = await reply.json();
          assert.equal(graphRecord.decision, "fail");
          assert.equal(graphRecord.report.graphs.regressions.length, 2);
          assert.ok(graphRecord.report.reasons.includes("required_graph_check_regression"));
          assert.deepEqual(graphRecord.report.harbor, []);
          graphTest.after(() => { editGraphReport = undefined; });
          const edits = [
            record => { record.report.graphs.instruments[0].instrument_fingerprint = "0".repeat(64); },
            record => { record.report.graphs.cases[0].checks.find(check => check.candidate === "failed").candidate = "passed"; },
            record => { record.report.graphs.regressions = []; },
            record => { record.report.reasons = record.report.reasons.filter(reason => reason !== "required_graph_check_regression"); },
            record => { record.decision = "pass"; },
          ];
          for (editGraphReport of edits) {
            const invalid = await comparePair(request);
            assert.equal(invalid.status, 502);
            assert.deepEqual(await invalid.json(), { error: "system_suite_comparison_report_invalid" });
          }
          editGraphReport = undefined;
          assert.deepEqual(await (await comparePair(request)).json(), graphRecord);
          assert.equal(driverCalls, invocations);
          assert.deepEqual(state, before);
          graphTest.diagnostic(`Workspace graph release ${graphRecord.fingerprint}, ${edits.length} rehashed edits rejected`);
        });

        await pairTest.test("requires replayed held-out judge calibration in a mixed suite release", async calibratedTest => {
          const qualification = qualifySuiteFixture();
          const calibrationPin = artifact => ({ systemId: reference.systemId, checkId: "confirmed", qualificationFingerprint: artifact.fingerprint });
          const improvement = { ...selection, baseline: selection.candidate, candidate: selection.baseline,
            schemaVersion: "workspace-system-suite-comparison-selection-v2" };
          const archiveSources = { baseline: body.sources, candidate: baselineHarbor };
          async function seal(artifact, pin = calibrationPin(artifact)) {
            const selected = { ...improvement, calibration: [pin] };
            const approved = await planPair(selected);
            const approvedPlan = await approved.json();
            assert.equal(approved.status, 200, JSON.stringify(approvedPlan));
            assert.equal(approvedPlan.plan.schema, "open-evals-system-suite-comparison-plan-v2");
            return { selection: selected, expectedComparisonFingerprint: approvedPlan.comparisonFingerprint,
              sources: archiveSources, calibration: { [pin.qualificationFingerprint]: JSON.stringify(artifact) } };
          }
          const calibrated = await seal(qualification);
          const { calibration, ...withoutCalibration } = calibrated;
          const denied = await comparePair(withoutCalibration);
          assert.equal(denied.status, 200);
          const missing = await denied.json();
          assert.equal(missing.decision, "fail");
          assert.equal(missing.candidate.decision, "pass");
          assert.deepEqual(missing.calibration, [{ ...calibrationPin(qualification), decision: "missing" }]);
          assert.deepEqual(missing.report.reasons, ["required_calibration_not_passed"]);

          const beforeEngine = engineCommands.length;
          const accepted = await comparePair(calibrated);
          assert.equal(accepted.status, 200);
          const checked = await accepted.json();
          assert.equal(checked.schema, "open-evals-system-suite-comparison-v2");
          assert.equal(checked.decision, "pass");
          assert.deepEqual(checked.calibration, [{ ...calibrationPin(qualification), decision: "pass" }]);
          if (attestedEngine) assert.deepEqual(engineCommands.slice(beforeEngine), ["calibration-verify", "calibration-verify", "suite-run", "suite-run"]);
          const meteredSelection = { ...calibrated.selection, schemaVersion: "workspace-system-suite-comparison-selection-v3",
            tokenLimits: [{ systemId: reference.systemId, scope: "targets", maximumIncreaseTokens: 0 }] };
          const meteredPlan = await (await planPair(meteredSelection)).json();
          assert.equal(meteredPlan.plan.schema, "open-evals-system-suite-comparison-plan-v3");
          const metered = await comparePair({ ...calibrated, selection: meteredSelection,
            expectedComparisonFingerprint: meteredPlan.comparisonFingerprint });
          assert.equal(metered.status, 200);
          const meteredReport = await metered.json();
          assert.equal(meteredReport.calibration[0].decision, "pass");
          assert.deepEqual(meteredReport.report.reasons, ["graph_token_usage_incomplete"]);
          const verification = { record: checked, expectedComparisonFingerprint: calibrated.expectedComparisonFingerprint,
            sources: { baseline: sources, candidate: baselineSources }, calibration };
          const offline = (operation, value) => spawnSync(process.execPath, [fileURLToPath(url("apps/cli/bin/open-evals.mjs")), "system",
            `suite-comparison-${operation}`, "-"], { input: JSON.stringify(value), env: { PATH: process.env.PATH, ...python },
            encoding: "utf8", timeout: 10000 });
          const compared = offline("compare", { plan: checked.plan, expectedComparisonFingerprint: verification.expectedComparisonFingerprint,
            sources: verification.sources, calibration });
          assert.equal(compared.status, 0, compared.stderr);
          assert.deepEqual(JSON.parse(compared.stdout), checked);
          const result = offline("verify", verification);
          assert.equal(result.status, 0, result.stderr);
          assert.deepEqual(JSON.parse(result.stdout), { verified: true, fingerprint: checked.fingerprint, decision: "pass" });

          await calibratedTest.test("checks saved graph, Harbor suite and archived engine suite evidence together", async releaseTest => {
            assert.ok(configuredEvidence);
            const { selection, harborSources, replaySources, ...configuredEntry } = configuredEvidence;
            const engineToken = "workspace-aggregate-release-fixture-token";
            const engineEnvironment = { PATH: process.env.PATH, PYTHONPATH: fileURLToPath(url("python/open_evals_engine/src")),
              OPEN_EVALS_ENGINE_TOKEN: engineToken };
            const verifier = fileURLToPath(url("apps/cli/bin/open-evals.mjs"));
            const cliPrefix = ["-P", "-B", "-m", "open_evals_engine"];
            const engine = spawn(python.OPEN_EVALS_PYTHON, [...cliPrefix, "serve", "--port", "0", "--system-verifier", verifier],
              { env: engineEnvironment, stdio: ["ignore", "pipe", "inherit"] });
            const exited = once(engine, "exit");
            releaseTest.after(async () => { if (engine.exitCode === null && engine.signalCode === null) engine.kill(); await exited; });
            const [ready] = await Promise.race([once(engine.stdout, "data", { signal: AbortSignal.timeout(10000) }),
              exited.then(() => { throw new Error("release worker exited before startup"); })]);
            const address = /127\.0\.0\.1:\d+/.exec(String(ready))?.[0];
            assert.ok(address);
            const engineConfig = { OPEN_EVALS_ENGINE_ORIGIN: "http://" + address, OPEN_EVALS_ENGINE_TOKEN: engineToken };
            const previous = Object.fromEntries(Object.keys(engineConfig).map(key => [key, process.env[key]]));
            Object.assign(process.env, engineConfig);
            releaseTest.after(() => {
              for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) delete process.env[key]; else process.env[key] = value;
              }
            });
            const cli = (operation, input, extra = []) => spawnSync(python.OPEN_EVALS_PYTHON, [...cliPrefix, operation, "-", ...extra],
              { env: engineEnvironment, input: JSON.stringify(input), encoding: "utf8", timeout: 10000 });
            const graphTarget = savedGraphRelease.plan.systemId;
            const suiteTarget = "confirmation-suite";
            const configuredTarget = "configured-confirmation-suite";
            const nativeSuitePlan = JSON.parse(readFileSync(new URL(
              "docs/results/2026/11-21/multi-dataset-suites/plan.json", repo), "utf8"));
            const nativeTarget = nativeSuitePlan.suite_id;
            const nativeRun = cli("suite-run", nativeSuitePlan);
            assert.equal(nativeRun.status, 3, nativeRun.stderr);
            const nativeRecord = JSON.parse(nativeRun.stdout);
            assert.equal(nativeRecord.decision, "hard_fail");
            const files = { paths: ["agents/confirmation.md"], prefixes: [] };
            const projected = cli("change-impact-project", {
              schema: "open-evals-change-impact-request-v1", changed_paths: files.paths,
              policy: { behavior: files, instrument: { paths: [], prefixes: [] }, static: { paths: [], prefixes: [] },
                model_routes: [{ match: files, targets: [graphTarget, suiteTarget, configuredTarget, nativeTarget] }], calibration_routes: [] },
            });
            assert.equal(projected.status, 0, projected.stderr);
            const route = JSON.parse(projected.stdout);
            const impact = { record: route, expected_request_fingerprint: route.request_fingerprint };
            const evidence = (operation, value) => releaseEvidencePost(new Request(`http://example.invalid/api/v1/release-evidence/${operation}`, {
              method: "POST", body: JSON.stringify(value), headers: { "Content-Type": "application/json" },
            }), { params: Promise.resolve({ operation }) });
            const pins = {
              [graphTarget]: { kind: "system", plan_fingerprint: savedGraphRelease.planFingerprint },
              [suiteTarget]: { kind: "system-suite", plan_fingerprint: calibrated.expectedComparisonFingerprint },
              [configuredTarget]: { kind: "system-suite", plan_fingerprint: configuredEntry.expected_plan_fingerprint },
              [nativeTarget]: { kind: "engine-suite", plan_fingerprint: nativeRecord.plan_fingerprint },
            };
            const selectedPlan = await evidence("plan", { schema: "open-evals-release-evidence-request-v2", impact,
              comparison_plans: pins, calibration_plans: {} });
            assert.equal(selectedPlan.status, 200);
            const approved = await selectedPlan.json();
            const graphEntry = { record: savedGraphRelease, expected_plan_fingerprint: pins[graphTarget].plan_fingerprint,
              expected_record_fingerprint: savedGraphRelease.fingerprint };
            const suiteEntry = { record: checked, expected_plan_fingerprint: pins[suiteTarget].plan_fingerprint,
              expected_record_fingerprint: checked.fingerprint, calibration };
            const nativeEntry = { record: nativeRecord, expected_plan_fingerprint: nativeRecord.plan_fingerprint,
              expected_record_fingerprint: nativeRecord.fingerprint };
            const envelope = { ...approved, impact, calibrations: {} };
            const request = { ...envelope, comparisons: { [graphTarget]: { ...graphEntry, runs: releaseFixture.runs },
              [suiteTarget]: { ...suiteEntry, selection: calibrated.selection, harborSources: calibrated.sources },
              [configuredTarget]: { ...configuredEntry, selection, harborSources },
              [nativeTarget]: nativeEntry } };
            const before = structuredClone(state);
            const calls = driverCalls;
            const response = await evidence("check", request);
            const raw = await response.text();
            assert.equal(response.status, 200, raw);
            const report = JSON.parse(raw);
            assert.equal(report.decision, "fail");
            assert.deepEqual(report.comparisons[graphTarget], {
              kind: "system", decision: "fail", source_fingerprint: savedGraphRelease.fingerprint,
            });
            assert.deepEqual(report.comparisons[suiteTarget], {
              kind: "system-suite", decision: "pass", source_fingerprint: checked.fingerprint,
            });
            assert.deepEqual(report.comparisons[configuredTarget], {
              kind: "system-suite", decision: "fail", source_fingerprint: configuredEntry.expected_record_fingerprint,
            });
            assert.deepEqual(report.comparisons[nativeTarget], {
              kind: "engine-suite", decision: "fail", source_fingerprint: nativeRecord.fingerprint,
            });
            assert.doesNotMatch(raw, /artifactJson|private reference|tool-confirmation-01|Arrival unconfirmed/);
            const replayed = cli("release-evidence-check", { ...envelope, comparisons: {
              [graphTarget]: { ...graphEntry, sources: releaseSources },
              [suiteTarget]: { ...suiteEntry, sources: verification.sources },
              [configuredTarget]: { ...configuredEntry, sources: replaySources },
              [nativeTarget]: nativeEntry,
            } }, ["--system-verifier", verifier]);
            assert.equal(replayed.status, 3, replayed.stderr);
            assert.equal(replayed.stdout, raw);
            const sentBefore = sent.length;
            currentActor = "other-reader";
            assert.equal((await evidence("check", request)).status, 404);
            currentActor = "editor";
            currentWorkspace = "workspace-b";
            assert.equal((await evidence("check", request)).status, 404);
            currentWorkspace = "workspace-a";
            const invalid = structuredClone(request);
            invalid.comparisons[suiteTarget].selection.baseline.expectedCheckpointFingerprint = "0".repeat(64);
            assert.equal((await evidence("check", invalid)).status, 409);
            const injected = structuredClone(request);
            injected.comparisons[suiteTarget].harborSources.candidate[oldDone.cases[0].fingerprint] = { plan: {}, sources: {} };
            assert.equal((await evidence("check", injected)).status, 422);
            assert.equal(sent.length, sentBefore);
            assert.equal(driverCalls, calls);
            assert.deepEqual(state, before);
            releaseTest.diagnostic(`Workspace mixed suite release ${report.fingerprint} from ${approved.plan_fingerprint}`);
          });

          for (const [decision, edit] of [
            ["fail", row => ({ ...row, prediction: { ...row.prediction, score: 0 } })],
            ["inconclusive", row => ({ ...row, prediction: null })],
          ]) {
            const changed = qualifySuiteFixture(edit);
            assert.equal(changed.decision, decision);
            const reply = await comparePair(await seal(changed));
            assert.equal(reply.status, 200);
            const report = await reply.json();
            assert.equal(report.decision, "fail");
            assert.equal(report.candidate.decision, "pass");
            assert.deepEqual(report.calibration, [{ ...calibrationPin(changed), decision }]);
            assert.deepEqual(report.report.reasons, ["required_calibration_not_passed"]);
          }
          for (const overlapping of [
            row => ({ ...row, id: "confirmation-01" }),
            row => ({ ...row, source_sha256: done.cases[0].fingerprint }),
            row => ({ ...row, id: "tool-confirmation-01" }),
          ]) {
            const contaminated = qualifySuiteFixture(overlapping);
            assert.equal(contaminated.decision, "pass");
            assert.equal((await comparePair(await seal(contaminated))).status, 422);
          }
          const provenanceMissing = qualifySuiteFixture(undefined, { pinSources: false });
          assert.equal(provenanceMissing.decision, "pass");
          assert.equal((await comparePair(await seal(provenanceMissing))).status, 422);
          const wrongInstrument = qualifySuiteFixture(undefined, {
            instrument: { ...qualification.fit.plan.instrument, prompt_sha256: "1".repeat(64) },
          });
          assert.equal(wrongInstrument.decision, "pass");
          assert.equal((await comparePair(await seal(wrongInstrument))).status, 422);
          assert.equal((await comparePair(await seal(qualification, { ...calibrationPin(qualification), checkId: "no-tools" }))).status, 422);
          assert.equal((await planPair({ ...improvement, calibration: [{ ...calibrationPin(qualification), systemId: "unknown" }] })).status, 422);
          assert.equal((await planPair({ ...improvement, calibration: [calibrationPin(qualification), calibrationPin(qualification)] })).status, 422);
          assert.equal((await comparePair({ ...request, calibration })).status, 422);
          assert.equal((await comparePair({ ...calibrated, calibration: { ["0".repeat(64)]: JSON.stringify(qualification) } })).status, 422);
          assert.equal((await comparePair({ ...calibrated, calibration: { [qualification.fingerprint]: "not a report" } })).status, 422);
          calibratedTest.diagnostic(`Calibrated suite ${calibrated.expectedComparisonFingerprint}, pass ${checked.fingerprint}, missing ${missing.fingerprint}`);
        });

        await pairTest.test("applies the actual workspace policy to signed sessions and Supabase membership",
          { skip: !actualAuth && "TypeScript is required to load the real session modules" }, async authTest => {
          const { requireCustomEvalAuth, createSessionCookie, sessionCookieName, hashApiKey } = actualAuth;
          const sessionEnvironment = { AUTH_MODE: "hosted", NODE_ENV: "production",
            AUTH_SECRET: randomUUID(), API_KEY_PEPPER: randomUUID() };
          const previousEnvironment = new Map(Object.keys(sessionEnvironment).map(key => [key, process.env[key]]));
          const previousAuth = binding.auth;
          Object.assign(process.env, sessionEnvironment);
          binding.auth = requireCustomEvalAuth;
          binding.requestHeaders = {};
          binding.requestCookies = new Map();
          authTest.after(() => {
            binding.auth = previousAuth;
            delete binding.requestHeaders;
            delete binding.requestCookies;
            delete binding.findApiKey;
            delete binding.supabase;
            delete binding.resolveMembership;
            for (const [key, value] of previousEnvironment) {
              if (value === undefined) delete process.env[key];
              else process.env[key] = value;
            }
          });

          const before = sent.length;
          const beforeDriver = driverCalls;
          const beforeStorage = structuredClone(state);
          const viewerSession = { workspaceId: "workspace-a", userId: "editor", role: "viewer" };
          const cookie = sessionCookieName();
          const installSession = overrides =>
            binding.requestCookies.set(cookie, { value: createSessionCookie({ ...viewerSession, ...overrides }) });
          assert.equal((await planPair(selection)).status, 401);
          assert.equal((await casePair(graphCaseRequest)).status, 401);
          installSession({ maxAgeSeconds: -30 });
          assert.equal((await comparePair(request)).status, 401);
          const signed = createSessionCookie(viewerSession);
          const [payload, signature] = signed.split(".");
          binding.requestCookies.set(cookie, { value: payload + "." + (signature[0] === "A" ? "B" : "A") + signature.slice(1) });
          assert.equal((await planPair(selection)).status, 401);
          installSession({ workspaceId: "workspace-b" });
          assert.equal((await comparePair(request)).status, 404);
          assert.equal((await casePair(graphCaseRequest)).status, 404);
          installSession({ userId: "another-viewer" });
          assert.equal((await planPair(selection)).status, 404);
          assert.equal((await comparePair(request)).status, 404);
          assert.equal((await casePair(graphCaseRequest)).status, 404);

          installSession();
          const key = "project-key-fixture-" + randomUUID();
          let keyLookups = 0;
          binding.findApiKey = async hash => {
            keyLookups++;
            assert.equal(hash, hashApiKey(key, sessionEnvironment.API_KEY_PEPPER));
            return { id: "fixture-project-key", name: "Test project", workspaceId: "workspace-a", projectId: "fixture-project",
              scopes: ["evals:read", "evals:write"] };
          };
          binding.requestHeaders = { authorization: "Bearer " + key };
          assert.equal((await planPair(selection)).status, 403);
          assert.equal((await comparePair(request)).status, 403);
          assert.equal((await casePair(graphCaseRequest)).status, 403);
          assert.equal(keyLookups, 3);
          binding.requestHeaders = {};
          process.env.AUTH_MODE = "local";
          assert.equal((await planPair(selection)).status, 403);
          process.env.AUTH_MODE = "hosted";
          assert.equal((await step(done)).status, 403);
          assert.equal(sent.length, before);
          assert.deepEqual(await (await planPair(selection)).json(), pair);
          assert.equal(await (await comparePair(request)).text(), raw);
          assert.deepEqual(await (await casePair(graphCaseRequest)).json(), graphEvidence);
          assert.deepEqual(sent.slice(before), ["/v1/system-suite-comparisons/plan", "/v1/system-suite-comparisons/compare",
            "/v1/system-suite-comparisons/case"]);

          binding.requestCookies.clear();
          binding.supabase = { auth: {
            getClaims: async () => ({ data: {} }),
            getUser: async () => ({ data: { user: { email: "fixture@example.invalid" } } }),
          } };
          assert.equal((await comparePair(request)).status, 401);
          binding.supabase.auth.getClaims = async () => ({ data: { claims: { sub: "editor" } } });
          let membershipWorkspace = "workspace-b";
          binding.resolveMembership = async user => {
            assert.equal(user.id, "editor");
            return { workspaceId: membershipWorkspace, role: "viewer" };
          };
          assert.equal((await comparePair(request)).status, 404);
          assert.equal((await casePair(graphCaseRequest)).status, 404);
          assert.equal(sent.length, before + 3);
          membershipWorkspace = "workspace-a";
          assert.equal(await (await comparePair(request)).text(), raw);
          assert.equal(await (await casePair(harborCaseRequest)).text(), harborEvidence);
          assert.equal(sent.at(-1), "/v1/system-suite-comparisons/case");
          assert.equal(driverCalls, beforeDriver);
          assert.deepEqual(state, beforeStorage);
        });
      });
    });

    const separate = await (await create({ ...suiteDraft, executionId: randomUUID() })).json();
    loseResponse = true;
    const unknown = await (await step(separate)).json();
    assert.equal(unknown.status, "outcome_unknown");
    const previousCalls = sent.length;
    loseResponse = false;
    assert.deepEqual(await (await step(separate)).json(), unknown);
    assert.equal(sent.length, previousCalls);

    const unscored = await (await create({ ...suiteDraft, executionId: randomUUID(),
      agents: [{ ...suiteDraft.agents[0], bindingFingerprint: strictReference.bindingFingerprint }] })).json();
    const stopped = await (await step(unscored)).json();
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.observedCases, 1);
    const afterStop = driverCalls;
    assert.deepEqual(await (await step(stopped)).json(), stopped);
    assert.equal(driverCalls, afterStop);

    const reservedId = await (await create({ ...suiteDraft, executionId: randomUUID() })).json();
    const vacant = stableHash(["workspace-system-suite-case-v1", reservedId.executionId, reservedId.approvalFingerprint,
      reference.systemId, "confirmation-01"], 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
    assert.equal((await post(draft({ runId: vacant }))).status, 201);
    const beforeMismatch = driverCalls;
    const conflict = await step(reservedId);
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), { error: "system_suite_storage_conflict" });
    assert.equal(driverCalls, beforeMismatch);
    suiteTest.diagnostic(`Workspace suite ${initial.approvalFingerprint}, checkpoint ${ready.checkpointFingerprint}, report ${record.fingerprint}`);

    await suiteTest.test("large archives retain progress and case downloads even when aggregation is over budget", async largeTest => {
      const large = await (await create({ ...suiteDraft, executionId: randomUUID() })).json();
      largeArchives = true;
      largeTest.after(() => { largeArchives = false; });
      const prefix = await (await step(large)).json();
      assert.equal(prefix.observedCases, 1);
      const finished = await (await step(prefix)).json();
      assert.equal(finished.status, "ready");
      assert.equal(finished.observedCases, 2);
      assert.deepEqual(await (await call(getSuite, large.executionId)).json(), { plan: large.plan, ...finished });
      const beforeReport = sent.length;
      const tooLarge = await call(reportSuite, large.executionId, {}, "/report");
      assert.equal(tooLarge.status, 413);
      assert.deepEqual(await tooLarge.json(), { error: "system_suite_evidence_too_large" });
      assert.equal(sent.length, beforeReport);
      for (const sample of finished.cases) {
        const archived = await (await get(sample.runId)).text();
        assert.ok(Buffer.byteLength(archived) > 6 * 1024 * 1024);
        assert.equal(replaySystemArtifact(JSON.parse(archived)).fingerprint, sample.fingerprint);
      }
    });

    await suiteTest.test("workspace reserves a complete batch, streams case evidence and reconciles interruptions", async batchTest => {
      snapshot.rows.push({ ...structuredClone(snapshot.rows[0]), id: "confirmation-03", rowKey: "c" });
      const batched = { ...suiteDraft, schemaVersion: "workspace-system-suite-draft-v2", executionId: randomUUID(),
        maximumInvocations: 15, stopPolicy: { batchSize: 2, stopOnUnreachableDataset: true },
        agents: [{ ...suiteDraft.agents[0], datasets: [{ ...suiteDraft.agents[0].datasets[0], rowIds: snapshot.rows.map(row => row.id) }] }] };
      const createBatch = async value => {
        const response = await create(value);
        const result = await response.json();
        assert.equal(response.status, 200, JSON.stringify(result));
        return result;
      };
      const initial = await createBatch(batched);
      assert.equal(initial.plan.schema, "open-evals-system-suite-execution-plan-v2");
      assert.deepEqual(initial.plan.stop_policy, { batch_size: 2, stop_on_unreachable_dataset: true });
      assert.equal((await create({ ...batched, stopPolicy: { ...batched.stopPolicy, batchSize: 9 } })).status, 422);
      assert.equal((await create({ ...batched, stopPolicy: { ...batched.stopPolicy, batchSize: 1 } })).status, 409);
      const dispatches = () => sent.filter(path => path === "/v1/system-runs/batch").length;
      const was = dispatches();
      const plans = state.plans.size, samples = state.samples.size, audits = state.audits.length;
      failSuiteSample = "confirmation-02";
      assert.equal((await step(initial)).status, 500);
      failSuiteSample = undefined;
      assert.equal(state.plans.size, plans);
      assert.equal(state.samples.size, samples);
      assert.equal(state.audits.length, audits);
      assert.equal(dispatches(), was);

      const held = Promise.withResolvers();
      const firstCall = driverCalls + 1;
      pauseSuiteDriver = async call => { if (call === firstCall) await held.promise; };
      batchTest.after(() => { held.resolve(); pauseSuiteDriver = undefined; failSuiteSample = undefined; truncateBatch = false; });
      const inflight = step(initial);
      const readBatch = () => call(getSuite, initial.executionId).then(response => response.json());
      let partial;
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          partial = await readBatch();
          if (partial.observedCases === 1) break;
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        assert.equal(partial.status, "running");
        assert.equal(partial.observedCases, 1);
        assert.equal(partial.cases[0].caseId, "confirmation-02");
        assert.equal((await get(partial.cases[0].runId)).status, 200);
        assert.equal(state.plans.size, plans + 2);
        assert.equal(state.samples.size, samples + 2);
        assert.equal(driverCalls, firstCall + 1);
        assert.equal((await step(initial)).status, 200);
        assert.equal(dispatches(), was + 1);
      } finally { held.resolve(); pauseSuiteDriver = undefined; }
      const prefix = await (await inflight).json();
      assert.equal(prefix.status, "pending");
      assert.deepEqual(prefix.cases.map(item => item.caseId), ["confirmation-01", "confirmation-02"]);
      assert.deepEqual(await (await step(initial)).json(), prefix);
      const ready = await (await step(prefix)).json();
      assert.equal(ready.status, "ready");
      assert.equal(ready.observedCases, 3);
      const response = await call(reportSuite, ready.executionId, {}, "/report");
      assert.equal(response.status, 200);
      assert.equal((await response.json()).decision, "pass");
      assert.equal(dispatches(), was + 2);

      const failing = await createBatch({ ...batched, executionId: randomUUID(),
        agents: [{ ...batched.agents[0], bindingFingerprint: candidateReference.bindingFingerprint }] });
      const stopped = await (await step(failing)).json();
      assert.equal(stopped.status, "stopped");
      assert.equal(stopped.observedCases, 2);
      assert.deepEqual(stopped.stop, { reason: "dataset_pass_impossible", systemId: reference.systemId, datasetId: "smoke",
        caseId: "confirmation-02", observedCases: 2, passedCases: 0, totalCases: 3, maximumPossiblePassRate: 33.334, threshold: 100 });
      assert.deepEqual(await (await step(failing)).json(), stopped);
      assert.equal(dispatches(), was + 3);

      const interrupted = await createBatch({ ...batched, executionId: randomUUID() });
      const lose = Promise.withResolvers();
      const interruptedCall = driverCalls + 1;
      pauseSuiteDriver = async call => { if (call === interruptedCall) await lose.promise; };
      truncateBatch = true;
      let unknown;
      try { unknown = await (await step(interrupted)).json(); }
      finally { lose.resolve(); pauseSuiteDriver = undefined; truncateBatch = false; }
      assert.equal(unknown.status, "outcome_unknown");
      assert.equal(unknown.observedCases, 1);
      assert.equal(unknown.cases[0].caseId, "confirmation-02");
      assert.equal((await get(unknown.cases[0].runId)).status, 200);
      assert.deepEqual(await (await step(interrupted)).json(), unknown);
      assert.equal(dispatches(), was + 4);
      batchTest.diagnostic(`Workspace batches approval ${initial.approvalFingerprint}, prefix ${prefix.checkpointFingerprint}, ready ${ready.checkpointFingerprint}, stopped ${stopped.checkpointFingerprint}, unknown ${unknown.checkpointFingerprint}`);
    });

    await suiteTest.test("workspace graph token budgets stop without another reservation and replay durable usage", async budgetTest => {
      const targets = { inputTokens: 5, outputTokens: 2 };
      const judges = { inputTokens: 3, outputTokens: 1 };
      suiteReceiptUsage = { targets, judges };
      budgetTest.after(() => { suiteReceiptUsage = undefined; });
      const draftForBudget = maximumTokens => ({ ...suiteDraft, schemaVersion: "workspace-system-suite-draft-v2",
        executionId: randomUUID(), stopPolicy: { batchSize: 1, stopOnUnreachableDataset: false, maximumTokens } });
      const planForBudget = async maximumTokens => {
        const response = await create(draftForBudget(maximumTokens));
        const value = await response.json();
        assert.equal(response.status, 200, JSON.stringify(value));
        assert.equal(value.plan.stop_policy.max_tokens, maximumTokens);
        return value;
      };
      const before = driverCalls;
      assert.equal((await create(draftForBudget(-1))).status, 422);
      const zero = await planForBudget(0);
      assert.equal(zero.status, "stopped");
      assert.deepEqual(zero.stop, { reason: "zero_budget" });
      assert.equal(zero.usage.reportedTokens, "0");
      assert.deepEqual({ plan: zero.plan, ...await (await step(zero)).json() }, zero);
      assert.equal(driverCalls, before);

      const capped = await planForBudget(52);
      const stopped = await (await step(capped)).json();
      assert.equal(stopped.status, "stopped");
      assert.equal(stopped.stop.reason, "token_limit_exceeded");
      assert.equal(stopped.stop.caseId, "confirmation-01");
      assert.equal(stopped.observedCases, 1);
      assert.deepEqual(stopped.usage, { maximumTokens: 52, reportedTokens: "52",
        targets: { inputTokens: "5", outputTokens: "2", missingReceipts: 0 },
        judges: { inputTokens: "39", outputTokens: "6", missingReceipts: 0 } });
      assert.deepEqual(await (await call(getSuite, capped.executionId)).json(), { plan: capped.plan, ...stopped });
      assert.deepEqual(await (await step(stopped)).json(), stopped);
      assert.equal((await call(reportSuite, capped.executionId, {}, "/report")).status, 409);
      assert.equal(driverCalls, before + 1);
      assert.equal((await get(stopped.cases[0].runId)).status, 200);

      suiteReceiptUsage = { judges };
      const missingPlan = await planForBudget(500);
      const missing = await (await step(missingPlan)).json();
      assert.equal(missing.status, "stopped");
      assert.equal(missing.stop.reason, "usage_missing_for_budget_enforcement");
      assert.equal(missing.usage.targets.missingReceipts, 1);
      assert.equal(missing.usage.judges.missingReceipts, 0);
      assert.equal(missing.usage.reportedTokens, "45");
      assert.deepEqual(await (await step(missing)).json(), missing);
      assert.equal(driverCalls, before + 2);

      suiteReceiptUsage = { targets, judges };
      const exact = await planForBudget(104);
      const prefix = await (await step(exact)).json();
      assert.equal(prefix.status, "pending");
      assert.equal(prefix.usage.reportedTokens, "52");
      const complete = await (await step(prefix)).json();
      assert.equal(complete.status, "ready");
      assert.equal(complete.usage.reportedTokens, "104");
      assert.equal(driverCalls, before + 4);
      const report = await call(reportSuite, exact.executionId, {}, "/report");
      assert.equal(report.status, 200);
      assert.equal((await report.json()).decision, "pass");
      budgetTest.diagnostic(`Workspace token budget used ${stopped.usage.reportedTokens} before stopping, ${complete.usage.reportedTokens} at completion`);
    });

    await suiteTest.test("workspace comparisons independently check token, cost and latency regressions in saved suites", async usageTest => {
      usageTest.after(() => {
        suiteReceiptUsage = undefined; forgeSuiteTokenUsage = false; editGraphReport = undefined; pauseSuiteDriver = undefined;
      });
      const finish = async (inputTokens, selected = reference) => {
        suiteReceiptUsage = { targets: { inputTokens, outputTokens: 2 } };
        const planned = await create({ ...suiteDraft, executionId: randomUUID(),
          agents: [{ ...suiteDraft.agents[0], bindingFingerprint: selected.bindingFingerprint }] });
        assert.equal(planned.status, 200);
        const first = await (await step(await planned.json())).json();
        const result = await (await step(first)).json();
        assert.equal(result.status, "ready");
        return { executionId: result.executionId, ...cursor(result) };
      };
      const baseline = await finish(5);
      const candidate = await finish(9);
      suiteReceiptUsage = undefined;
      const limit = { systemId: reference.systemId, scope: "targets", maximumIncreaseTokens: 0 };
      const selection = { schemaVersion: "workspace-system-suite-comparison-selection-v3",
        baseline, candidate, maximumHarborRegressionRate: 0, tokenLimits: [limit] };
      const plan = value => call(planSuiteComparison, "comparisons", value, "/plan");
      const compare = value => call(compareSuites, "comparisons", value, "/compare");
      const approved = await plan(selection);
      assert.equal(approved.status, 200);
      const { comparisonFingerprint } = await approved.json();
      const request = { selection, expectedComparisonFingerprint: comparisonFingerprint, sources: { baseline: {}, candidate: {} } };
      const before = driverCalls;
      const saved = structuredClone(state);
      const result = await compare(request);
      assert.equal(result.status, 200);
      const checked = await result.json();
      assert.equal(checked.schema, "open-evals-system-suite-comparison-v3");
      assert.equal(checked.candidate.decision, "pass");
      assert.equal(checked.decision, "fail");
      assert.deepEqual(checked.report.reasons, ["graph_token_regression_exceeded"]);
      assert.deepEqual(checked.tokenUsage[0], { systemId: reference.systemId, scope: "targets",
        baseline: { reportedTokens: "14", missingReceipts: 0 }, candidate: { reportedTokens: "22", missingReceipts: 0 },
        increaseTokens: "8", incompleteCases: [], regressedCases: [], decision: "fail" });
      assert.equal((await compare({ ...request, selection: { ...selection, tokenLimits: [{ ...limit, maximumIncreaseTokens: 8 }] } })).status, 409);
      forgeSuiteTokenUsage = true;
      assert.equal((await compare(request)).status, 502);
      forgeSuiteTokenUsage = false;
      assert.equal((await plan({ ...selection, tokenLimits: [{ ...limit, maximumCaseIncreaseTokens: -1 }] })).status, 422);

      const costLimit = { systemId: reference.systemId, scope: "targets", maximumIncreaseMicrousd: 0 };
      const costPolicy = { rates: [{ provider: "test", model: "test-agent",
        inputMicrousdPerMillion: 250_000, outputMicrousdPerMillion: 500_000 }], limits: [costLimit] };
      const costSelection = { schemaVersion: "workspace-system-suite-comparison-selection-v4",
        baseline, candidate, maximumHarborRegressionRate: 0, costPolicy };
      const pricedPlan = await plan(costSelection);
      assert.equal(pricedPlan.status, 200);
      const pricedApproval = await pricedPlan.json();
      assert.deepEqual(pricedApproval.plan.costPolicy, costPolicy);
      const pricedRequest = { ...request, selection: costSelection, expectedComparisonFingerprint: pricedApproval.comparisonFingerprint };
      const pricedReply = await compare(pricedRequest);
      assert.equal(pricedReply.status, 200);
      const priced = await pricedReply.json();
      assert.equal(priced.schema, "open-evals-system-suite-comparison-v4");
      assert.deepEqual(priced.report.reasons, ["graph_cost_regression_exceeded"]);
      assert.deepEqual(priced.estimatedCost[0], { systemId: reference.systemId, scope: "targets",
        baseline: { knownMicrousd: "4.5", missingUsage: 0, missingRates: 0 },
        candidate: { knownMicrousd: "6.5", missingUsage: 0, missingRates: 0 },
        increaseMicrousd: "2", incompleteCases: [], regressedCases: [], decision: "fail" });
      editGraphReport = record => { record.estimatedCost[0].increaseMicrousd = "0"; };
      assert.equal((await compare(pricedRequest)).status, 502);
      editGraphReport = undefined;
      assert.equal((await plan({ ...costSelection, costPolicy: { ...costPolicy,
        limits: [{ ...costLimit, maximumIncreaseMicrousd: -1 }] } })).status, 422);
      const latencyLimit = { systemId: reference.systemId, scope: "targets", maximumP95IncreaseMicros: 0 };
      const untimedSelection = { schemaVersion: "workspace-system-suite-comparison-selection-v5",
        baseline, candidate, maximumHarborRegressionRate: 0, latencyLimits: [latencyLimit] };
      const untimedApproval = await plan(untimedSelection);
      assert.equal(untimedApproval.status, 200);
      const untimed = await compare({ ...request, selection: untimedSelection,
        expectedComparisonFingerprint: (await untimedApproval.json()).comparisonFingerprint });
      assert.equal(untimed.status, 200);
      const missingLatency = await untimed.json();
      assert.deepEqual(missingLatency.report.reasons, ["graph_latency_evidence_incomplete"]);
      assert.equal(missingLatency.latency[0].pairedSamples, 0);
      assert.equal(driverCalls, before);
      assert.deepEqual(state, saved);

      const timedBaseline = await finish(5, timedReference);
      pauseSuiteDriver = () => delay(200);
      const timedCandidate = await finish(5, timedReference);
      pauseSuiteDriver = undefined;
      suiteReceiptUsage = undefined;
      const timedSelection = { ...untimedSelection, baseline: timedBaseline, candidate: timedCandidate };
      const timedApproval = await plan(timedSelection);
      assert.equal(timedApproval.status, 200);
      const timedRequest = { ...request, selection: timedSelection,
        expectedComparisonFingerprint: (await timedApproval.json()).comparisonFingerprint };
      const finalCalls = driverCalls;
      const timedReply = await compare(timedRequest);
      assert.equal(timedReply.status, 200);
      const timing = await timedReply.json();
      assert.equal(timing.schema, "open-evals-system-suite-comparison-v5");
      assert.equal(timing.candidate.decision, "pass");
      assert.deepEqual(timing.report.reasons, ["graph_latency_regression_exceeded"]);
      assert.equal(timing.latency[0].pairedSamples, 2);
      assert.ok(timing.latency[0].increaseP95Micros > 0);
      editGraphReport = record => { record.latency[0].increaseP95Micros = 0; };
      assert.equal((await compare(timedRequest)).status, 502);
      editGraphReport = undefined;
      assert.equal(driverCalls, finalCalls);
      usageTest.diagnostic(`Workspace paired usage compared ${checked.tokenUsage[0].baseline.reportedTokens} with ${checked.tokenUsage[0].candidate.reportedTokens} tokens and detected a captured latency regression`);
    });

    await suiteTest.test("cancellation closes suite reservations and retains any committed results", async cancellationTest => {
      const owner = { workspaceId: "workspace-a", actorId: "editor" };
      const approval = view => ({ executionId: view.executionId, approvalFingerprint: view.approvalFingerprint });
      const cancel = (view, expectedApprovalFingerprint = view.approvalFingerprint) =>
        call(cancelSuite, view.executionId, { expectedApprovalFingerprint }, "/cancellation-requests");
      const body = async (response, status) => {
        const reply = await response;
        const value = await reply.json();
        assert.equal(reply.status, status, JSON.stringify(value));
        return value;
      };
      const boundary = (view, rowIds) => ({
        snapshotPin: textHash(JSON.stringify(snapshot), 64),
        selections: rowIds.map(rowId => {
          const systemId = reference.systemId;
          const raw = stableHash(["workspace-system-suite-case-v1", view.executionId, view.approvalFingerprint, systemId, rowId], 32);
          const runId = raw.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
          return { runId, datasetVersionId: datasetId, rowId,
            requestFingerprint: stableHash([view.approvalFingerprint, runId, datasetId, rowId], 64) };
        }),
      });
      const pending = await body(create({ ...suiteDraft, executionId: randomUUID() }), 200);
      const noDispatch = driverCalls;
      const audited = () => state.audits.filter(event => event[3] === "system_suite.run.cancellation_requested").length;
      const priorAudits = audited();
      currentActor = "other-editor";
      await body(cancel(pending), 404);
      currentActor = "editor";
      assert.deepEqual(await body(cancel(pending, "4".repeat(64)), 409), { error: "system_suite_approval_pin_mismatch" });
      assert.equal(audited(), priorAudits);
      const cancelled = await body(cancel(pending), 200);
      assert.equal(authMode, "write");
      assert.equal(cancelled.status, "cancelled");
      assert.equal(cancelled.cancellationRequested, true);
      assert.equal(cancelled.observedCases, 0);
      assert.deepEqual(await body(cancel(pending), 200), cancelled);
      assert.deepEqual(await body(step(pending), 200), cancelled);
      // A step that already read the previous cursor still cannot claim under the workspace lock.
      assert.deepEqual(await claimWorkspaceSystemSuiteBatch(owner, approval(pending), boundary(pending, ["confirmation-01"]),
        () => assert.fail("cancelled suite attempted to build a request")), []);
      assert.equal(driverCalls, noDispatch);
      assert.equal(audited(), priorAudits + 1);

      const batched = { ...suiteDraft, schemaVersion: "workspace-system-suite-draft-v2", executionId: randomUUID(),
        maximumInvocations: 15, stopPolicy: { batchSize: 2, stopOnUnreachableDataset: true },
        agents: [{ ...suiteDraft.agents[0], datasets: [{ ...suiteDraft.agents[0].datasets[0],
          rowIds: ["confirmation-01", "confirmation-02", "confirmation-03"] }] }] };
      const approved = await body(create(batched), 200);
      const hold = Promise.withResolvers();
      const entered = Promise.withResolvers();
      const first = driverCalls + 1;
      pauseSuiteDriver = async call => {
        if (call !== first) return;
        entered.resolve();
        await hold.promise;
      };
      cancellationTest.after(() => { hold.resolve(); pauseSuiteDriver = undefined; });
      const active = step(approved);
      try {
        const premature = await Promise.race([entered.promise, active]);
        if (premature) assert.fail(await premature.text());
        const cancelling = await body(cancel(approved), 200);
        assert.equal(cancelling.status, "cancelling");
        assert.equal(cancelling.cancellationRequested, true);
        assert.equal((await body(step(approved), 200)).status, "cancelling");
        assert.equal(audited(), priorAudits + 2);
      } finally { hold.resolve(); pauseSuiteDriver = undefined; }
      const finished = await body(active, 200);
      assert.equal(finished.status, "cancelled");
      assert.equal(finished.observedCases, 2);
      for (const sample of finished.cases) assert.equal((await get(sample.runId)).status, 200);
      assert.deepEqual(await body(step(finished), 200), finished);
      assert.deepEqual(await body(call(reportSuite, approved.executionId, {}, "/report"), 409), { error: "system_suite_not_ready" });
      assert.equal(driverCalls, noDispatch + 2);

      const lastBatch = await body(create({ ...batched, executionId: randomUUID(),
        agents: [{ ...batched.agents[0], datasets: [{ ...batched.agents[0].datasets[0],
          rowIds: ["confirmation-01", "confirmation-02"] }] }] }), 200);
      const ready = await body(step(lastBatch), 200);
      assert.equal(ready.status, "ready");
      assert.deepEqual(await body(cancel(ready), 409), { error: "system_suite_not_cancellable" });
      // This is the other lock ordering. The known active batch finished before cancellation acquired the lock.
      await assert.rejects(cancelWorkspaceSystemSuite(owner, approval(lastBatch), boundary(lastBatch, ["confirmation-01", "confirmation-02"])),
        { status: 409, message: "system_suite_cancellation_boundary_changed" });
      assert.equal(audited(), priorAudits + 2);
      cancellationTest.diagnostic(`Cancelled suite retained ${finished.observedCases} of ${finished.totalCases} case artifacts`);
    });

    await suiteTest.test("requires stable repeatability from an independent workspace archive before dispatch", async gateTest => {
      largeArchives = false;
      const referenceDataset = "confirmation-reference-v1";
      const referenceCase = "confirmation-ref";
      const calibration = freshSnapshot();
      calibration.version.id = referenceDataset;
      calibration.rows[0].id = referenceCase;
      calibration.rows[0].input.reference = true;
      const overlapDataset = "confirmation-reference-overlap-v1";
      const overlapCase = "confirmation-overlap";
      const overlap = structuredClone(calibration);
      overlap.version.id = overlapDataset;
      overlap.rows[0].id = overlapCase;
      additionalDatasets.set(referenceDataset, calibration);
      additionalDatasets.set(overlapDataset, overlap);
      gateTest.after(() => {
        additionalDatasets.delete(referenceDataset);
        additionalDatasets.delete(overlapDataset);
        authDenied = false;
        currentWorkspace = "workspace-a";
        currentActor = "editor";
      });

      const source = draft({ datasetVersionId: referenceDataset, rowId: referenceCase });
      const executed = await post(source);
      assert.equal(executed.status, 201);
      const original = await (await get(source.runId)).json();
      const study = prepareSystemRepeatability({
        schema: "open-evals-system-repeatability-plan-v1", sourceFingerprint: original.fingerprint,
        selection: { kind: "judge_score", checkId: "confirmed" }, trials: 5,
        valueRange: { minimum: 0, maximum: 100 }, maximumDeviationPercent: 5,
      }, original);
      const receipt = original.run.judgments.find(item => item.checkId === "confirmed").receipt;
      const trials = Array.from({ length: 5 }, (_, index) =>
        systemRepeatabilityTrial(study, { ...receipt, requestId: `workspace-cal-${index}` }));
      const record = collectSystemRepeatability(study, trials);
      const pending = collectSystemRepeatability(study, trials.slice(0, 2));
      const input = { planFingerprint: study.planFingerprint, recordFingerprint: record.fingerprint, record };
      const pins = { systemId: reference.systemId, sourceRunId: source.runId,
        planFingerprint: study.planFingerprint, recordFingerprint: record.fingerprint };
      const qualified = { ...suiteDraft, schemaVersion: "workspace-system-suite-draft-v3", executionId: randomUUID(),
        stopPolicy: { batchSize: 2, stopOnUnreachableDataset: true }, repeatability: [pins],
        agents: [{ ...suiteDraft.agents[0], datasets: [{ ...suiteDraft.agents[0].datasets[0],
          rowIds: ["confirmation-01", "confirmation-02"] }] }] };
      const qualify = (runId, value) => qualifyRepeatability(new Request(
        `http://example.invalid/api/v1/system-runs/${runId}/repeatability-qualification`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
        }), { params: Promise.resolve({ runId }) });
      const declined = async (response, status, error) => {
        const result = await response;
        const contents = await result.json();
        assert.equal(result.status, status, JSON.stringify(contents));
        if (error) assert.deepEqual(contents, { error });
      };
      const dispatches = () => sent.filter(path => path === "/v1/system-runs/batch").length;
      const before = dispatches();
      const beforeConfirm = driverCalls;
      const approvedSuites = state.suites.size;
      await declined(create(qualified), 409, "system_suite_repeatability_missing");
      await declined(qualify(source.runId, { ...input, recordFingerprint: "bad" }), 422, "system_repeatability_request_invalid");
      await declined(qualify(source.runId, { ...input, planFingerprint: "f".repeat(64) }), 422, "system_repeatability_evidence_invalid");
      await declined(qualify(source.runId, { ...input, record: { ...record, measuredTrials: 3 } }), 422, "system_repeatability_evidence_invalid");
      await declined(qualify(source.runId, { ...input, recordFingerprint: pending.fingerprint, record: pending }), 409, "system_repeatability_not_stable");
      authDenied = true;
      await declined(qualify(source.runId, input), 403);
      authDenied = false;
      currentWorkspace = "workspace-b";
      await declined(qualify(source.runId, input), 404, "system_repeatability_source_not_found");
      currentWorkspace = "workspace-a";
      assert.equal(state.qualifications.size, 0);

      const expected = { ...pins, bindingFingerprint: reference.bindingFingerprint, sourceFingerprint: original.fingerprint,
        sourceCaseId: referenceCase, sourceInputHash: original.run.inputHash };
      for (const result of await Promise.all([qualify(source.runId, input), qualify(source.runId, input)])) {
        assert.equal(result.status, 200);
        assert.equal(result.headers.get("cache-control"), "no-store");
        assert.deepEqual(await result.json(), expected);
      }
      assert.equal(authMode, "write");
      assert.equal(state.qualifications.size, 1);
      assert.doesNotMatch(JSON.stringify([...state.qualifications.values()]), /workspace-cal-|private reference|Arrival confirmed/);
      currentActor = "another-editor";
      await declined(create(qualified), 409, "system_suite_repeatability_missing");
      currentActor = "editor";
      await declined(create({ ...qualified, agents: [{ ...qualified.agents[0],
        bindingFingerprint: candidateReference.bindingFingerprint }] }), 422, "system_suite_repeatability_evidence_invalid");
      for (const [datasetVersionId, rowId] of [[referenceDataset, referenceCase], [overlapDataset, overlapCase]]) {
        await declined(create({ ...qualified, agents: [{ ...qualified.agents[0], datasets: [{
          ...qualified.agents[0].datasets[0], datasetVersionId, rowIds: [rowId],
        }] }] }), 422, "system_suite_repeatability_evidence_invalid");
      }
      assert.equal(state.suites.size, approvedSuites);
      assert.equal(dispatches(), before);
      assert.equal(driverCalls, beforeConfirm);

      const prepared = await create(qualified);
      const approved = await prepared.json();
      assert.equal(prepared.status, 200, JSON.stringify(approved));
      assert.equal(approved.plan.schema, "open-evals-system-suite-execution-plan-v3");
      assert.deepEqual(approved.repeatability, [pins]);
      assert.deepEqual(approved.plan.repeatability, [{
        system_id: pins.systemId, plan_fingerprint: pins.planFingerprint, record_fingerprint: pins.recordFingerprint,
      }]);
      assert.doesNotMatch(JSON.stringify([...state.suites.values()]), /workspace-cal-|private reference|Arrival confirmed/);
      const [qualificationId, storedQualification] = [...state.qualifications.entries()][0];
      state.qualifications.delete(qualificationId);
      await declined(step(approved), 409, "system_suite_repeatability_missing");
      state.qualifications.set(qualificationId, storedQualification);

      const [resultId, sourceRecord] = [...state.results.entries()].find(([, item]) =>
        item.result?.artifactJson && JSON.parse(item.result.artifactJson).fingerprint === original.fingerprint);
      state.results.set(resultId, { ...sourceRecord, result: { ...sourceRecord.result, artifactJson: sourceRecord.result.artifactJson + " " } });
      await declined(step(approved), 409);
      assert.equal(dispatches(), before);
      assert.equal(driverCalls, beforeConfirm);
      state.results.set(resultId, sourceRecord);

      const advanced = await step(approved);
      const ready = await advanced.json();
      assert.equal(advanced.status, 200, JSON.stringify(ready));
      assert.equal(ready.status, "ready");
      assert.deepEqual(ready.repeatability, [pins]);
      assert.equal(ready.observedCases, 2);
      assert.equal(dispatches(), before + 1);
      assert.deepEqual(await (await step(approved)).json(), ready);
      assert.deepEqual(await (await call(getSuite, ready.executionId)).json(), { ...ready, plan: approved.plan });
      const requestReport = () => call(reportSuite, ready.executionId, {}, "/report");
      state.qualifications.delete(qualificationId);
      await declined(requestReport(), 409, "system_suite_repeatability_missing");
      state.qualifications.set(qualificationId, storedQualification);
      const report = await requestReport();
      const raw = await report.text();
      assert.equal(report.status, 200, raw);
      assert.equal(JSON.parse(raw).decision, "pass");
      assert.doesNotMatch(raw, /workspace-cal-|confirmation-ref"|repeatability/);
      gateTest.diagnostic(`Workspace repeatability study ${pins.recordFingerprint}, report ${JSON.parse(raw).fingerprint}`);

      await gateTest.test("plans, executes and qualifies a study from the saved workspace run", async nativeTest => {
        const endpoint = "http://example.invalid/api/v1/system-repeatability";
        const submission = (url, value) => new Request(url, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
        });
        const planDraft = { sourceRunId: source.runId, plan: study.plan };
        const planFor = value => planRepeatability(submission(endpoint + "/plan", value));
        const runStudy = (executionId, value) => executeRepeatability(submission(endpoint + "/" + executionId, value),
          { params: Promise.resolve({ executionId }) });
        const loadStudy = executionId => getRepeatability(new Request(endpoint + "/" + executionId),
          { params: Promise.resolve({ executionId }) });
        const workerRuns = () => sent.filter(path => path === "/v1/system-runs/repeatability/run").length;
        const before = workerRuns();
        const executionId = randomUUID();
        const input = { ...planDraft, expectedPlanFingerprint: study.planFingerprint };
        const pinReply = await planFor(planDraft);
        assert.equal(pinReply.status, 200);
        assert.equal(authMode, "read");
        assert.deepEqual(await pinReply.json(), { planFingerprint: study.planFingerprint, evidenceFingerprint: study.evidenceFingerprint });
        await declined(runStudy(executionId, { ...input, expectedPlanFingerprint: "e".repeat(64) }), 422, "system_repeatability_plan_pin_mismatch");
        const grants = process.env.OPEN_EVALS_SYSTEM_GRANTS;
        process.env.OPEN_EVALS_SYSTEM_GRANTS = "[]";
        try { await declined(runStudy(executionId, input), 403, "system_binding_not_granted"); }
        finally { process.env.OPEN_EVALS_SYSTEM_GRANTS = grants; }
        currentWorkspace = "workspace-b";
        await declined(planFor(planDraft), 404, "system_repeatability_source_not_found");
        currentWorkspace = "workspace-a";
        assert.equal(workerRuns(), before);
        assert.equal(state.studyRuns.size, 0);

        const entered = Promise.withResolvers();
        const releaseJudge = Promise.withResolvers();
        let trials = 0;
        nativeTest.after(() => { releaseJudge.resolve(); studyJudge = undefined; forgeStudy = false; });
        const invokeTrial = async () => {
          const index = ++trials;
          if (index === 1) {
            entered.resolve();
            await releaseJudge.promise;
          }
          return "workspace-native-study-" + index;
        };
        studyJudge = invokeTrial;
        const active = runStudy(executionId, input);
        let result;
        try {
          const premature = await Promise.race([entered.promise, active]);
          if (premature) assert.fail(await premature.text());
          assert.equal(state.studyRuns.size, 1);
          assert.equal(authMode, "write");
          assert.deepEqual(await (await loadStudy(executionId)).json(), { executionId, state: "running" });
          await declined(runStudy(executionId, input), 202);
          await declined(qualify(source.runId, { executionId }), 409, "system_repeatability_run_incomplete");
          assert.equal(workerRuns(), before + 1);
        } finally { releaseJudge.resolve(); }
        result = await active;
        const raw = await result.text();
        assert.equal(result.status, 201, raw);
        const studyRecord = JSON.parse(raw);
        assert.equal(studyRecord.decision, "stable");
        assert.equal(studyRecord.measuredTrials, 5);
        assert.equal(trials, 5);
        assert.equal(await (await loadStudy(executionId)).text(), raw);
        assert.equal(await (await runStudy(executionId, input)).text(), raw);
        assert.equal(workerRuns(), before + 1);
        const replay = spawnSync(process.execPath, [
          fileURLToPath(url("apps/cli/bin/open-evals.mjs")), "system", "repeatability-verify", "-",
        ], { input: JSON.stringify({ record: studyRecord, source: original, expectedPlanFingerprint: study.planFingerprint }),
          encoding: "utf8", timeout: 8_000 });
        assert.equal(replay.status, 0, replay.stderr);
        assert.deepEqual(JSON.parse(replay.stdout), { verified: true, planFingerprint: study.planFingerprint,
          fingerprint: studyRecord.fingerprint, decision: "stable", status: "completed" });

        const changed = { ...planDraft, plan: { ...study.plan, trials: 6 } };
        const replacement = await (await planFor(changed)).json();
        await declined(runStudy(executionId, { ...changed, expectedPlanFingerprint: replacement.planFingerprint }), 409,
          "system_repeatability_run_storage_conflict");
        currentActor = "another-editor";
        await declined(loadStudy(executionId), 404, "system_repeatability_run_not_found");
        await declined(qualify(source.runId, { executionId }), 404, "system_repeatability_run_not_found");
        currentActor = "editor";
        await declined(qualify(randomUUID(), { executionId }), 404, "system_repeatability_run_not_found");
        const fromRun = await qualify(source.runId, { executionId });
        assert.equal(fromRun.status, 200);
        assert.deepEqual(await fromRun.json(), { ...expected, recordFingerprint: studyRecord.fingerprint });
        const nativeSuite = { ...qualified, executionId: randomUUID(),
          repeatability: [{ ...pins, recordFingerprint: studyRecord.fingerprint }] };
        const prepared = await create(nativeSuite);
        assert.equal(prepared.status, 200);
        studyJudge = undefined;
        assert.equal((await (await step(await prepared.json())).json()).status, "ready");

        const failedId = randomUUID();
        studyJudge = invokeTrial;
        forgeStudy = true;
        try { await declined(runStudy(failedId, input), 502); }
        finally { forgeStudy = false; studyJudge = undefined; }
        assert.deepEqual(await (await loadStudy(failedId)).json(), { executionId: failedId, state: "outcome_unknown" });
        await declined(runStudy(failedId, input), 409);
        assert.equal(trials, 10);
        assert.equal(workerRuns(), before + 2);
        nativeTest.diagnostic(`Workspace-native repeatability ${studyRecord.fingerprint}`);

        const baseline = draft({ datasetVersionId: referenceDataset, rowId: referenceCase,
          bindingFingerprint: candidateReference.bindingFingerprint });
        const baselineRun = await post(baseline);
        assert.equal(baselineRun.status, 201);
        const baselineArtifact = await baselineRun.json();
        const repeatabilityPin = { caseId: referenceCase, planFingerprint: study.planFingerprint,
          recordFingerprint: studyRecord.fingerprint };
        const release = {
          schemaVersion: "workspace-system-release-request-v1",
          plan: {
            schema: "open-evals-system-release-plan-v3", systemId: reference.systemId,
            baselineBindingFingerprint: candidateReference.bindingFingerprint, candidateBindingFingerprint: reference.bindingFingerprint,
            absoluteThreshold: 50, maximumRegression: 0, repeatability: [repeatabilityPin],
            cases: [{ caseId: referenceCase, inputHash: original.run.inputHash, baselineFingerprint: baselineArtifact.fingerprint,
              candidateFingerprint: original.fingerprint }],
          },
          runs: [{ caseId: referenceCase, baselineRunId: baseline.runId, candidateRunId: source.runId }],
        };
        const savedStudy = { ...release, repeatabilityRuns: { [study.planFingerprint]: executionId } };
        const missingStudy = await compare(release);
        assert.equal(missingStudy.status, 200);
        assert.deepEqual((await missingStudy.json()).report.reasons, ["required_repeatability_not_passed"]);
        currentActor = "another-editor";
        await declined(compare(savedStudy), 404, "system_release_repeatability_not_found");
        currentActor = "editor";
        const qualifiedRelease = await compare(savedStudy);
        assert.equal(qualifiedRelease.status, 200);
        const qualifiedRaw = await qualifiedRelease.text();
        const qualifiedReport = JSON.parse(qualifiedRaw);
        assert.equal(qualifiedReport.decision, "pass");
        assert.doesNotMatch(qualifiedRaw, /workspace-native-study-|private reference/);
        await nativeTest.test("exports the saved repeatability study with the verified graph comparison", async cliTest => {
          const bundle = await verifyPortableSystemComparison(await systemComparisonCli(cliTest), savedStudy, qualifiedReport);
          assert.deepEqual(bundle.sources.repeatability, { [study.planFingerprint]: studyRecord });
          assert.deepEqual(bundle.sources.baseline, [baselineArtifact]);
          assert.deepEqual(bundle.sources.candidate, [original]);
        });
        await declined(compare({ ...savedStudy, plan: { ...release.plan,
          repeatability: [{ ...repeatabilityPin, recordFingerprint: "0".repeat(64) }],
        } }), 422, "invalid_system_release_evidence");
        const resourceStudy = { ...savedStudy, plan: { ...release.plan,
          schema: "open-evals-system-release-plan-v4",
          latencyLimits: [{ systemId: reference.systemId, scope: "full_case", maximumP95IncreaseMicros: 0 }],
        } };
        const resourceReply = await compare(resourceStudy);
        assert.equal(resourceReply.status, 200);
        const resourceReport = await resourceReply.json();
        assert.deepEqual(resourceReport.repeatability, qualifiedReport.repeatability);
        assert.deepEqual(resourceReport.report.reasons, ["graph_latency_evidence_incomplete"]);
        nativeTest.diagnostic(`Workspace release with pinned repeatability ${JSON.parse(qualifiedRaw).fingerprint}`);
      });
    });
  });

  await t.test("pins a saved captured RAG case before dispatch and keeps the original retry identity", async capturedTest => {
    const example = async name => JSON.parse(await readFile(new URL(`apps/cli/examples/retrieval-generation/${name}`, repo), "utf8"));
    const ragPlan = readSystemPlan(await example("plan.json"));
    const ragInput = await example("case.json");
    const ragReference = systemBindingReference(ragPlan, "d".repeat(64));
    const ragDatasetId = "captured-rag-fixture-v1";
    const ragRowId = "travel-claim";
    const saved = freshSnapshot();
    saved.version.id = ragDatasetId;
    saved.rows[0].id = ragRowId;
    saved.rows[0].input = { ...ragInput, documents: [{ ...ragInput.documents[0], text: "Unapproved changed passage" }] };
    additionalDatasets.set(ragDatasetId, saved);
    const views = {
      "context-faithfulness": ["answer", "documents"],
      "context-relevance": ["question", "documents"],
      "context-recall": ["reference", "documents"],
      "answer-relevance": ["question", "answer"],
      "citation-correctness": ["answer", "citations", "documents"],
      "answer-completeness": ["answer", "reference"],
    };
    const judgments = [];
    const ragWorker = createSystemWorker({ token, registry: {
      list: () => [ragReference],
      get(id, fingerprint) {
        assert.equal(id, ragReference.systemId);
        assert.equal(fingerprint, ragReference.bindingFingerprint);
        return { plan: ragPlan, reference: ragReference, async judge({ checkId, judge, evidence }) {
          judgments.push(checkId);
          assert.deepEqual(evidence.map(item => item.id), views[checkId]);
          assert.doesNotMatch(JSON.stringify(evidence), /private reference|scoped metadata|Unapproved changed passage/);
          const { id, value } = evidence[0];
          return { ...judge, requestId: `workspace-rag-${checkId}`, score: checkId === "context-faithfulness" ? 67 : 95,
            rationale: "Scripted workspace judgment",
            citations: [{ evidenceId: id, quote: typeof value === "string" ? value : JSON.stringify(value) }] };
        } };
      },
    } });
    ragWorker.listen(0, "127.0.0.1");
    await once(ragWorker, "listening");
    const workspaceConfig = {
      OPEN_EVALS_SYSTEM_ORIGIN: `http://127.0.0.1:${ragWorker.address().port}`,
      OPEN_EVALS_SYSTEM_TOKEN: token,
      OPEN_EVALS_SYSTEM_GRANTS: JSON.stringify([{ workspaceId: "workspace-a", systemId: ragReference.systemId,
        bindingFingerprint: ragReference.bindingFingerprint }]),
    };
    const previousConfig = Object.fromEntries(Object.keys(workspaceConfig).map(key => [key, process.env[key]]));
    const previousFetch = globalThis.fetch;
    Object.assign(process.env, workspaceConfig);
    let workerRequests = 0;
    globalThis.fetch = (target, options) => {
      assert.equal(transactionScope.getStore(), undefined);
      workerRequests++;
      assert.deepEqual(JSON.parse(options.body).input, ragInput);
      return nativeFetch(target, options);
    };
    capturedTest.after(() => {
      for (const [key, value] of Object.entries(previousConfig)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      globalThis.fetch = previousFetch;
      currentWorkspace = "workspace-a";
      additionalDatasets.delete(ragDatasetId);
      return new Promise(resolve => { ragWorker.closeAllConnections(); ragWorker.close(resolve); });
    });

    const { file, save, cli, requestCount, archive } = await portableWorkspaceCli(capturedTest, "system", new Map([
      ["POST /api/v1/system-runs", POST],
      ["GET /api/v1/system-runs/:id", GET],
    ]));
    const caseDraft = draft({ datasetVersionId: ragDatasetId, rowId: ragRowId,
      systemId: ragReference.systemId, bindingFingerprint: ragReference.bindingFingerprint });
    const inputFingerprint = stableHash(ragInput, 64);
    const pinned = { ...caseDraft, schemaVersion: "workspace-system-run-request-v2", expectedInputFingerprint: inputFingerprint };
    const source = {
      schemaVersion: "open-evals-reference-eval-inputs-v1", datasetVersionId: ragDatasetId,
      referenceFingerprint: "a".repeat(64), recordFingerprint: "b".repeat(64),
      rows: [{ rowId: ragRowId, input: ragInput }],
    };
    await save("draft.json", caseDraft);
    await save("inputs.json", source);
    const run = ["workspace-run", "--file", file("draft.json"), "--pin-source-file", file("inputs.json"),
      "--out", file("artifact.json")];
    const originalPlans = state.plans.size;
    const malformed = JSON.stringify({ ...source, rows: [{ rowId: ragRowId, input: "invalid-number-placeholder" }] });
    await writeFile(file("inputs.json"), malformed.replace('"invalid-number-placeholder"', "1e400"));
    assert.equal((await cli(run, 1)).error, "system_workspace_reference_input_invalid");
    assert.equal(requestCount(), 0);
    await save("inputs.json", source);
    const rejected = await cli(run, 1);
    assert.equal(rejected.status, 409);
    assert.equal(rejected.error, "system_dataset_input_pin_mismatch");
    assert.equal(workerRequests, 0);
    assert.equal(state.plans.size, originalPlans);
    await assert.rejects(readFile(file("artifact.json")), { code: "ENOENT" });
    await save("draft.json", { ...pinned, expectedInputFingerprint: "0".repeat(64) });
    const requestsBefore = requestCount();
    assert.equal((await cli(run, 1)).error, "system_workspace_reference_input_mismatch");
    assert.equal(requestCount(), requestsBefore);
    await save("draft.json", caseDraft);

    saved.rows[0].input = Object.fromEntries(Object.entries(ragInput).reverse());
    const completed = await cli(run, 3);
    assert.equal(completed.decision, "fail");
    assert.equal(completed.referenceInputMatched, true);
    const bytes = await readFile(file("artifact.json"), "utf8");
    const artifact = replaySystemArtifact(JSON.parse(bytes));
    assert.equal(artifact.fingerprint, completed.fingerprint);
    assert.deepEqual(artifact.run.events, []);
    assert.deepEqual(judgments, Object.keys(views));
    assert.equal(workerRequests, 1);
    assert.equal(state.plans.size, originalPlans + 1);
    assert.equal((await stat(file("artifact.json"))).mode & 0o777, 0o600);
    assert.equal(await (await get(caseDraft.runId)).text(), bytes);
    assert.equal((await getWorkspaceSystemRunEvidence("workspace-a", caseDraft.runId)).artifactJson, bytes);

    saved.rows[0].input = { ...ragInput, answer: "Edited after the claim." };
    const replayed = await cli(run, 3);
    assert.equal(replayed.fingerprint, completed.fingerprint);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.artifactWrite, "unchanged");
    for (const [kind, sourcePin] of [["fixture", "preparationFingerprint"], ["revision", "revisionFingerprint"]]) {
      const { referenceFingerprint, ...fields } = source;
      const other = { ...fields, schemaVersion: `open-evals-${kind}-eval-inputs-v1`,
        rows: source.rows.map(row => ({ ...row, rowKey: 'captured-rag' })) };
      const requests = requestCount();
      await save("inputs.json", { ...other, referenceFingerprint });
      assert.equal((await cli(run, 1)).error, "system_workspace_reference_input_invalid");
      assert.equal(requestCount(), requests);
      await save("inputs.json", { ...other, [sourcePin]: referenceFingerprint });
      const retry = await cli(run, 3);
      assert.equal(retry.fingerprint, completed.fingerprint);
      assert.equal(retry.replayed, true);
      assert.equal(retry.referenceInputMatched, true);
      assert.equal(retry.artifactWrite, "unchanged");
    }
    assert.equal((await post({ ...pinned, expectedInputFingerprint: "1".repeat(64) })).status, 409);
    assert.equal((await post(caseDraft)).status, 409);
    assert.equal(workerRequests, 1);
    currentWorkspace = "workspace-b";
    assert.equal((await get(caseDraft.runId)).status, 404);
    assert.equal(await getWorkspaceSystemRunEvidence("workspace-b", caseDraft.runId), undefined);
    capturedTest.diagnostic(`Captured RAG artifact ${artifact.fingerprint}; input pin ${inputFingerprint}; archive ${createHash("sha256").update(await readFile(archive)).digest("hex")}`);
  });
}

test("workspace dispatch freezes authorized inputs and commits one claim before one real worker call",
  t => checkWorkspaceDispatch(t, { inProcess: false }));
test("workspace claims once and replays the saved artifact through the in-process worker", { timeout: 30_000 },
  t => checkWorkspaceDispatch(t, { inProcess: true }));
