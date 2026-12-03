import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { improvementBinding, runImprovementArtifact } from "../../packages/core/src/improvement-evidence.mjs";
import { collectImprovementStudy, collectQualifiedImprovementStudy, improvementStudyPlanFingerprint } from "../../packages/core/src/improvement-study.mjs";
import { prepareMultiArmExperimentAssignment, prepareMultiArmStudyExperiment, preparePromptExperiment, preparePromptExperimentAssignment,
  PROMPT_EXPERIMENT_SOURCE_REQUEST_BYTES, verifyMultiArmExperiment, verifyPromptExperiment } from "../../packages/core/src/prompt-experiment.mjs";
import { preparePromptExperimentSystemInstrument, verifyPromptExperimentSystemEvidence }
  from "../../packages/core/src/prompt-experiment-system.mjs";
import { readSystemPlan, runSystemArtifact, systemBindingReference } from "../../packages/core/src/system-run.ts";
import { executeImprovementStudy, executeImprovementStudyStep } from "../../apps/cli/src/system/improvement.mjs";
import { portableWorkspaceCli } from "./portable-workspace-cli.mjs";
import { distinctOptimizerStudy, multiArmOptimizerTemplate } from "./distinct-optimizer-study.mjs";

const repo = new URL("../../", import.meta.url);
const file = path => new URL(path, repo).href;
const moduleText = source => `data:text/javascript,${encodeURIComponent(source)}`;
const store = file("packages/db/src/prompt-experiments.ts");
const releaseStore = file("packages/db/src/prompt-release-actions.ts");
const profile = file("packages/db/src/engine-run-profile.ts");
const web = file("apps/web/lib/prompt-experiments.ts");
const releaseWeb = file("apps/web/lib/prompt-release-actions.ts");
const shared = file("apps/web/lib/workspace-registered-run.ts");
const core = file("packages/core/src/workspace-engine-run.ts");
const studyCore = file("packages/core/src/workspace-improvement-study.ts");
const campaignGrants = file("packages/core/src/workspace-campaign-grant.ts");
const cli = file("apps/cli/src/program.ts");
const cliModules = [cli, ...["workspace-experiments.ts", "workspace-eval.ts", "workspace-release.ts", "prompt-files.ts"].map(name => file("apps/cli/src/" + name))];
const source = globalThis.promptExperimentTest = {};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const modules = {
      "@open-evals/core": moduleText(`export * from "${core}"; export * from "${file("packages/core/src/prompt-experiment.mjs")}";
        export * from "${studyCore}";
        export * from "${file("packages/core/src/prompt-experiment-system.mjs")}";
        export * from "${file("packages/core/src/qualified-prompt-experiment.mjs")}";
        export * from "${file("packages/core/src/prompt-improvement-continuation.mjs")}";
        export * from "${file("packages/core/src/strict-json.ts")}"; export * from "${file("packages/core/src/hash.ts")}";
        export const resolvePromptRelease = (...args) => globalThis.promptExperimentTest.resolve(...args);
        export const validatePromptDraftInput = () => { throw Error("Unexpected prompt operation"); };
        export const promptDraftInputFromVersion = validatePromptDraftInput;`),
      "@open-evals/sdk": moduleText(`export const normalizePromptEndpoint = value => new URL(value).origin;
        export class OpenEvalsHttpError extends Error {}
        export class OpenEvalsClient { constructor() { throw Error("Unexpected prompt client"); } }
        export const parsePromptDefinitionDetail = () => { throw Error("Unexpected prompt operation"); };
        export const parsePromptDraftPreview = parsePromptDefinitionDetail;`),
      "@open-evals/db": moduleText(`export * from "${store}"; export * from "${profile}"; export * from "${releaseStore}";
        export const isDatabaseUnavailable = () => false;
        export const queryRows = (...args) => globalThis.promptExperimentTest.queryRows(...args);
        export const getWorkspaceImprovementRun = (...args) => globalThis.promptExperimentTest.improvement(...args);
        export const getWorkspaceImprovementStudy = (...args) => globalThis.promptExperimentTest.improvementStudy(...args);
        export const getWorkspaceSystemRunEvidence = (...args) => globalThis.promptExperimentTest.systemRun(...args);
        export const getPromptAuthoringDetail = (...args) => globalThis.promptExperimentTest.version(...args);`),
      "@/lib/prompt-experiments": web,
      "@/lib/prompt-release-actions": releaseWeb,
      "@/lib/instruction-authoring": moduleText("export const requireInstructionAuth = (...args) => globalThis.promptExperimentTest.instructionAuth(...args);"),
      "@/lib/instruction-request": file("apps/web/lib/instruction-request.ts"),
    };
    if (modules[specifier]) return next(modules[specifier], context);
    if (context.parentURL === cli && specifier === "./workspace-optimize") {
      return next(moduleText("export const runWorkspaceOptimizer = () => { throw Error('Unexpected optimizer operation'); };"), context);
    }
    if (context.parentURL === cli && specifier === "./workspace-calibration") {
      return next(moduleText("export const runWorkspaceCalibration = () => { throw Error('Unexpected calibration operation'); };"), context);
    }
    if ([store, releaseStore].includes(context.parentURL) && specifier === "./service") {
      return next(moduleText("export const withTransaction = fn => globalThis.promptExperimentTest.transaction(fn);"), context);
    }
    if ([web, releaseWeb].includes(context.parentURL) && specifier === "./auth") {
      return next(moduleText("export const requireRouteAuth = (...args) => globalThis.promptExperimentTest.auth(...args);"), context);
    }
    if (context.parentURL === store && specifier === "./system-runs") {
      return next(moduleText("export const readWorkspaceSystemRunEvidence = (_client, ...args) => globalThis.promptExperimentTest.systemRun(...args);"), context);
    }
    if ([store, releaseStore, web, releaseWeb, shared, core, studyCore, campaignGrants, ...cliModules].includes(context.parentURL) &&
        specifier.startsWith("./") && !specifier.endsWith(".ts") && !specifier.endsWith(".mjs")) {
      return next(new URL(`${specifier}.ts`, context.parentURL).href, context);
    }
    return next(specifier, context);
  },
});
const route = "apps/web/app/api/v1/prompt-experiments";
const { POST: enroll } = await import(file(`${route}/route.ts`));
const { POST: previewStudy } = await import(file(`${route}/prepare/route.ts`));
const { POST: operate } = await import(file(`${route}/[experimentId]/[operation]/route.ts`));
const { GET: get } = await import(file(`${route}/[experimentId]/route.ts`));
const { GET: getRelease, POST: postRelease } = await import(file(`${route}/[experimentId]/release-actions/[requestId]/route.ts`));
const { POST: resolvePrompt } = await import(file("apps/web/app/api/v1/prompts/resolve/route.ts"));
const { PromptClient } = await import(file("packages/sdk/src/prompts.ts"));
const { runCli } = await import(cli);
const { readPromptExperimentReleaseEvidence } = await import(store);
hooks.deregister();

const multiArmDatabase = process.env.OPEN_EVALS_MULTI_ARM_TEST_DATABASE_URL;
test("workspace multi-arm study and successor on PostgreSQL", { skip: !multiArmDatabase }, async t => {
  const url = new URL(multiArmDatabase);
  assert.equal(url.protocol, "postgresql:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(url.pathname, /^\/oe_multi_arm_test_[a-f0-9]{12}$/);
  assert.ok(url.port && url.username && !url.search && !url.hash);
  const { Pool } = createRequire(new URL("../../packages/db/package.json", import.meta.url))("pg");
  const pool = new Pool({ connectionString: multiArmDatabase, ssl: false, connectionTimeoutMillis: 5000,
    statement_timeout: 5000, max: 4 });
  t.after(() => pool.end());
  const { rows: [identity] } = await pool.query(`select current_database() as name, host(inet_server_addr()) as address,
    shobj_description(oid, 'pg_database') as marker, pg_get_userbyid(datdba) = current_user as owned
    from pg_database where datname = current_database()`);
  assert.deepEqual(identity, { name: url.pathname.slice(1), address: "127.0.0.1",
    marker: "open-evals-multi-arm-created-disposable-v1", owned: true });

  const workspaceId = "ws-multi";
  const projectId = "project-multi";
  const actorId = "actor-multi";
  const studyExecutionId = "00000000-0000-4000-8000-000000000029";
  const definitionId = "definition-multi";
  const experimentId = "experiment-multi";
  const admin = { workspaceId, projectId, scopes: ["admin"], authKind: "session", user: { id: actorId } };
  let auth = admin;
  let now = "2026-11-26T08:00:00.000Z";
  source.auth = () => auth;
  source.transaction = async run => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const result = await run({ query: (sql, args) => sql === "select clock_timestamp() as now"
        ? client.query("select $1::timestamptz as now", [now]) : client.query(sql, args) });
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally { client.release(); }
  };
  source.version = async ({ scope, definitionId, versionId }) => {
    const { rows: [selectedVersion] } = await pool.query(`select v.id, v.compiled_text as "compiledText"
      from prompt_versions v join prompt_definitions d on d.id = v.prompt_definition_id
      join targets t on t.id = d.target_id and t.workspace_id = d.workspace_id
      where d.workspace_id = $1 and t.project_id = $2 and d.id = $3 and v.id = $4`,
    [scope.workspaceId, scope.projectId, definitionId, versionId]);
    return selectedVersion ? { selectedVersion } : undefined;
  };
  const study = await distinctOptimizerStudy(studyExecutionId);
  const { record: { sources: studyArms } } = study;
  const studyView = { state: "completed", request: { executionId: studyExecutionId, studyFingerprint: study.expectedStudyFingerprint },
    artifactJson: JSON.stringify(study.record) };
  source.improvementStudy = (scope, executionId) => scope.workspaceId === workspaceId && scope.actorId === actorId &&
    scope.projectId === projectId && studyExecutionId === executionId ? studyView : undefined;
  await pool.query("insert into workspaces (id, name) values ($1, $1), ('ws-other', 'Other')", [workspaceId]);
  await pool.query("insert into users (id) values ($1)", [actorId]);
  await pool.query(`insert into projects (id, workspace_id, name, environment)
    values ($1, $2, $1, 'test'), ('project-other', $2, 'Other', 'test')`, [projectId, workspaceId]);
  await pool.query("insert into targets (id, workspace_id, project_id, name, kind) values ('target-multi', $1, $2, 'Fixture', 'prompt')",
    [workspaceId, projectId]);
  await pool.query(`insert into prompt_definitions (id, workspace_id, target_id, stable_key)
    values ($1, $2, 'target-multi', $1)`, [definitionId, workspaceId]);
  const controlArm = "incumbent";
  const pins = [
    { id: controlArm, versionId: "version-incumbent", weightBps: 3400, compiledText: studyArms.control.result.holdoutBaseline.prompt },
    ...["control", "beam"].map(id => ({ id, versionId: "version-" + id, weightBps: 3300,
      compiledText: studyArms[id].result.holdoutCandidate.prompt })),
  ];
  const expectedExposures = pins.length * 16;
  for (const { versionId, compiledText } of pins) {
    await pool.query(`insert into prompt_versions (id, prompt_definition_id, compiled_text, components, content_hash, status)
      values ($1, $2, $3, '{}', $4, 'draft')`, [versionId, definitionId, compiledText, createHash("sha256").update(compiledText).digest("hex")]);
  }
  const design = { id: experimentId, startsAt: "2026-11-26T09:00:00.000Z", assignmentEndsAt: "2026-11-26T11:00:00.000Z",
    outcomeEndsAt: "2026-11-26T12:00:00.000Z", evaluatorFingerprint: "e".repeat(64), minUnitsPerArm: 16,
    minQualityDeltaBps: 0, alphaBps: 500, sampleRatioAlphaBps: 100, maxCostIncreaseBps: 0, maxLatencyIncreaseBps: 0 };
  const draft = { schema: "open-evals-workspace-prompt-multi-arm-prepare-v1", studyExecutionId, definitionId, design, controlArm,
    arms: pins.map(({ id, versionId, weightBps }) => ({ id, versionId, weightBps })) };
  const endpoint = "http://127.0.0.1:3216";
  const base = "/api/v1/prompt-experiments";
  const view = base + "/" + experimentId;
  const request = (path, body) => new Request(endpoint + path, body === undefined ? undefined :
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const params = operation => ({ params: Promise.resolve({ experimentId, operation }) });
  const step = (operation, body) => operate(request(view + "/" + operation, body), params(operation));
  const status = () => get(request(view), params());
  t.mock.method(globalThis, "fetch", (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, endpoint);
    const message = new Request(url, init);
    assert.equal(message.redirect, "error");
    if (url.pathname === base + "/prepare") return previewStudy(message);
    if (url.pathname === base) return enroll(message);
    if (url.pathname === view) return get(message, params());
    assert.ok(url.pathname.startsWith(view + "/"));
    return operate(message, params(url.pathname.slice(view.length + 1)));
  });
  const folder = await mkdtemp(join(tmpdir(), "workspace-multi-arm-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const input = join(folder, "draft.json"), reviewFile = join(folder, "review.json");
  const cohortFile = join(folder, "cohort.json"), reportFile = join(folder, "report.json");
  await writeFile(input, JSON.stringify(draft));
  const invoke = async (...args) => {
    let stdout = "", stderr = "";
    const code = await runCli(["experiment", ...args, "--json"], { env: { OPEN_EVALS_URL: endpoint },
      stdout: value => { stdout += value; }, stderr: value => { stderr += value; } });
    return { code, value: JSON.parse(stdout || stderr) };
  };
  const check = async (response, expected) => {
    const value = await response.json();
    assert.equal(response.status, expected, JSON.stringify(value));
    return value;
  };
  const counts = async () => (await pool.query(`select
    (select count(*)::int from online_experiments) as experiments,
    (select count(*)::int from experiment_arms) as arms,
    (select count(*)::int from experiment_exposures) as exposures,
    (select count(*)::int from workflow_events where event_type = 'prompt_ab.outcome') as outcomes,
    (select count(*)::int from workflow_events where event_type = 'prompt_ab.cohort') as cohorts,
    (select count(*)::int from workflow_runs) as runs`)).rows[0];

  const oldGrants = process.env.OPEN_EVALS_PROMPT_AB_GRANTS;
  t.after(() => {
    if (oldGrants === undefined) delete process.env.OPEN_EVALS_PROMPT_AB_GRANTS;
    else process.env.OPEN_EVALS_PROMPT_AB_GRANTS = oldGrants;
  });
  const grant = (planFingerprint, workspace = workspaceId) => {
    process.env.OPEN_EVALS_PROMPT_AB_GRANTS = JSON.stringify([{ workspaceId: workspace, experimentId, planFingerprint }]);
  };
  const empty = await counts();
  const preview = await invoke("prepare", "--file", input, "--out", reviewFile);
  assert.equal(preview.code, 0, JSON.stringify(preview.value));
  const { schema, plan, planFingerprint, studyExecutionId: reviewedStudy } = JSON.parse(await readFile(reviewFile, "utf8"));
  assert.equal(schema, "open-evals-workspace-prompt-multi-arm-review-v1");
  assert.equal((await stat(reviewFile)).mode & 0o777, 0o600);
  assert.equal(reviewedStudy, studyExecutionId);
  assert.deepEqual(plan, await prepareMultiArmStudyExperiment({ study, definitionId, design, controlArm, arms: pins }));
  assert.deepEqual(await counts(), empty);
  process.env.OPEN_EVALS_PROMPT_AB_GRANTS = "[]";
  const reviewed = { plan, planFingerprint, studyExecutionId };
  await check(await enroll(request(base, reviewed)), 403);
  grant(planFingerprint);
  await check(await enroll(request(base, { plan, planFingerprint })), 422);
  const { versionId, compiledText } = pins.at(-1);
  const updateVersion = value => pool.query("update prompt_versions set compiled_text = $1 where id = $2", [value, versionId]);
  await updateVersion("Unexpected prompt");
  await check(await enroll(request(base, reviewed)), 409);
  assert.deepEqual(await counts(), empty);
  await updateVersion(compiledText);
  const enrolled = await invoke("enroll", "--file", reviewFile);
  assert.deepEqual(enrolled, { code: 0, value: { experimentId, planFingerprint, replayed: false } });
  assert.equal((await invoke("enroll", "--file", reviewFile)).value.replayed, true);
  auth = { ...admin, projectId: "project-other" };
  await check(await status(), 404);
  await check(await previewStudy(request(base + "/prepare", draft)), 404);
  auth = { ...admin, workspaceId: "ws-other" };
  await check(await status(), 404);
  auth = admin;
  await check(await step("assign", { planFingerprint, assignmentUnitId: "unit-one", requestId: "request-early" }), 409);

  now = "2026-11-26T10:00:00.000Z";
  const exposures = [];
  const units = new Map(pins.map(({ id }) => [id, 0]));
  for (let index = 0; index < 500 && exposures.length < expectedExposures; index++) {
    const assignmentUnitId = "unit-" + index, requestId = "request-" + index;
    const expected = prepareMultiArmExperimentAssignment({ plan, planFingerprint, assignmentUnitId, assignedAt: now });
    const count = units.get(expected.arm);
    if (count >= 16) continue;
    const body = { planFingerprint, assignmentUnitId, requestId };
    const operation = exposures.length ? "assign" : "resolve";
    const responses = await Promise.all(exposures.length ? [step(operation, body)] : [step(operation, body), step(operation, body)]);
    const written = await check(responses.find(response => response.status === 201) ?? responses[0], 201);
    assert.deepEqual(written.exposure, { requestId, ...expected });
    if (operation === "resolve") {
      assert.equal(written.prompt.compiledText, pins.find(arm => arm.id === expected.arm).compiledText);
      const replay = await check(responses.find(response => response.status === 200), 200);
      assert.deepEqual(replay, { exposure: written.exposure, replayed: true });
      await check(await step("resolve", { ...body, assignmentUnitId: "different-unit" }), 409);
    }
    exposures.push(written.exposure);
    units.set(expected.arm, count + 1);
  }
  assert.equal(exposures.length, expectedExposures);
  await check(await step("seal", { planFingerprint }), 409);
  now = design.assignmentEndsAt;
  const seal = await invoke("seal", "--file", reviewFile, "--out", cohortFile);
  assert.equal(seal.code, 0, JSON.stringify(seal.value));
  const cohort = JSON.parse(await readFile(cohortFile, "utf8"));
  assert.equal(cohort.exposures.length, expectedExposures);
  assert.deepEqual(await check(await step("seal", { planFingerprint }), 200), cohort);
  for (const exposure of exposures) {
    const { requestId, promptSha256, arm } = exposure;
    const outcome = { requestId, promptSha256, evaluatorFingerprint: design.evaluatorFingerprint,
      evidenceFingerprint: createHash("sha256").update(requestId).digest("hex"), passed: arm !== controlArm,
      criticalFailure: false, costMicrousd: arm === "control" ? 21 : 20, latencyMs: 30 };
    await check(await step("outcome", { planFingerprint, outcome }), 201);
    if (exposure === exposures[0]) {
      assert.equal((await check(await step("outcome", { planFingerprint, outcome }), 200)).replayed, true);
      await check(await step("outcome", { planFingerprint, outcome: { ...outcome, passed: !outcome.passed } }), 409);
    }
  }
  await check(await step("analyze", { planFingerprint }), 409);
  now = design.outcomeEndsAt;
  const result = await invoke("analyze", "--file", reviewFile, "--out", reportFile);
  assert.equal(result.code, 0, JSON.stringify(result.value));
  const report = JSON.parse(await readFile(reportFile, "utf8"));
  assert.equal(report.sampleRatio.decision, "pass");
  const verified = verifyMultiArmExperiment({ report, planFingerprint, reportFingerprint: result.value.reportFingerprint });
  assert.equal(verified.decision, "variant_eligible");
  assert.equal(verified.selectedArm, "beam");
  assert.equal(result.value.selectedArm, "beam");
  assert.deepEqual(await check(await step("analyze", { planFingerprint }), 200), report);
  assert.deepEqual((await invoke("status", "--experiment-id", experimentId)).value, {
    experimentId, planFingerprint, status: "prompt_ab_completed", reportFingerprint: verified.fingerprint,
    decision: "variant_eligible", selectedArm: "beam",
  });
  await assert.rejects(source.transaction(client => readPromptExperimentReleaseEvidence(client, { workspaceId, projectId, actorId },
    experimentId, verified.fingerprint)), /prompt_experiment_report_not_eligible/);
  const template = multiArmOptimizerTemplate("workspace-followup", compiledText);
  const { baseline: _baseline, ...prompts } = template.prompts;
  const round = { experimentId, planFingerprint, reportFingerprint: verified.fingerprint };
  const successor = { campaignId: "workspace-multi-arm-successor", driverSha256: "a".repeat(64),
    plan: { ...template, prompts }, history: [round] };
  await check(await step("continue", { ...successor, history: [{ ...round, planFingerprint: "0".repeat(64) }] }), 422);
  auth = { ...admin, user: { id: "other-actor" } };
  await check(await step("continue", successor), 404);
  auth = admin;
  await updateVersion("Substituted winner");
  await check(await step("continue", successor), 409);
  await updateVersion(compiledText);
  const successorFile = join(folder, "successor.json");
  await writeFile(input, JSON.stringify(successor));
  const continuation = await invoke("continue", "--file", input, "--out", successorFile, "--experiment-id", experimentId);
  assert.equal(continuation.code, 0, JSON.stringify(continuation.value));
  const proof = JSON.parse(await readFile(successorFile, "utf8"));
  const portable = spawnSync(process.execPath, [fileURLToPath(file("apps/cli/bin/open-evals.mjs")), "system", "experiment-continue", "-"],
    { input: JSON.stringify(proof), encoding: "utf8", timeout: 8000 });
  assert.equal(portable.status, 0, portable.stderr);
  const continued = JSON.parse(portable.stdout);
  assert.equal(continued.reference.bindingFingerprint, continuation.value.bindingFingerprint);
  assert.equal(continued.plan.prompts.baseline, compiledText);
  assert.equal(continued.plan.continuation.baselineVersionId, versionId);
  auth = { ...admin, workspaceId: "ws-other" };
  await check(await status(), 404);
  const rows = await counts();
  assert.deepEqual(rows, { experiments: 1, arms: 3, exposures: expectedExposures, outcomes: expectedExposures, cohorts: 1, runs: 1 });
  t.diagnostic(JSON.stringify({ planFingerprint, cohortFingerprint: cohort.fingerprint, reportFingerprint: verified.fingerprint,
    decision: verified.decision, selectedArm: verified.selectedArm, studyFingerprint: study.expectedRecordFingerprint,
    successorFingerprint: continued.reference.bindingFingerprint, rows }));

  await t.test("an imbalanced complete cohort stays replayable and cannot seed another optimizer", async sub => {
    auth = admin;
    now = "2026-11-26T08:00:00.000Z";
    const skewedId = "experiment-skewed";
    const skewedDraft = { ...draft, design: { ...design, id: skewedId } };
    const preview = await check(await previewStudy(request(base + "/prepare", skewedDraft)), 200);
    const { plan: skewed, planFingerprint: skewPin } = preview;
    process.env.OPEN_EVALS_PROMPT_AB_GRANTS = JSON.stringify([{ workspaceId, experimentId: skewedId, planFingerprint: skewPin }]);
    await check(await enroll(request(base, { ...preview, studyExecutionId })), 201);
    const path = base + "/" + skewedId;
    const binding = { planFingerprint: skewPin };
    const act = (operation, value = binding) => operate(request(path + "/" + operation, value),
      { params: Promise.resolve({ experimentId: skewedId, operation }) });
    const wanted = new Map([[controlArm, 16], ["control", 16], ["beam", 72]]);
    const recorded = [];
    now = "2026-11-26T10:00:00.000Z";
    for (let index = 0; index < 500 && recorded.length < 104; index++) {
      const assignmentUnitId = "skewed-unit-" + index, requestId = "skewed-request-" + index;
      const expected = prepareMultiArmExperimentAssignment({ plan: skewed, ...binding, assignmentUnitId, assignedAt: now });
      if (wanted.get(expected.arm) === 0) continue;
      const { exposure } = await check(await act("assign", { ...binding, assignmentUnitId, requestId }), 201);
      assert.deepEqual(exposure, { requestId, ...expected });
      recorded.push(exposure);
      wanted.set(expected.arm, wanted.get(expected.arm) - 1);
    }
    assert.deepEqual([...wanted.values()], [0, 0, 0]);
    now = design.assignmentEndsAt;
    assert.equal((await check(await act("seal"), 200)).exposures.length, 104);
    for (const { requestId, promptSha256, arm } of recorded) {
      await check(await act("outcome", { ...binding, outcome: {
        requestId, promptSha256, evaluatorFingerprint: design.evaluatorFingerprint,
        evidenceFingerprint: createHash("sha256").update(requestId).digest("hex"),
        passed: arm === "beam", criticalFailure: false, costMicrousd: 20, latencyMs: 30,
      } }), 201);
    }
    now = design.outcomeEndsAt;
    const blocked = await check(await act("analyze"), 200);
    assert.equal(blocked.sampleRatio.decision, "mismatch");
    assert.equal(blocked.decision, "inconclusive");
    assert.equal(blocked.selectedArm, null);
    assert.deepEqual(blocked.reasons, ["sample_ratio_mismatch"]);
    assert.deepEqual(await check(await act("analyze"), 200), blocked);
    const view = await check(await get(request(path), { params: Promise.resolve({ experimentId: skewedId }) }), 200);
    assert.deepEqual(view.report, blocked);
    const history = [{ experimentId: skewedId, ...binding, reportFingerprint: blocked.fingerprint }];
    await check(await act("continue", { ...successor, history }), 422);
    assert.equal((await pool.query("select count(*)::int as count from prompt_releases")).rows[0].count, 0);
    sub.diagnostic(JSON.stringify({ units: blocked.sampleRatio.totalUnits, decision: blocked.decision,
      reasons: blocked.reasons, planFingerprint: skewPin, reportFingerprint: blocked.fingerprint, continuationStatus: 422 }));
  });
});

function sqlFixture(state, now, failReleaseInsert) {
  const { experiments, workflows, arms, exposures, events, audits, versions, releases, approvals, rollbacks } = state;
  return async (sql, args = []) => {
    const [a, b, c, d, e, f, g, h, i] = args;
    const rows = value => ({ rows: value });
    const written = id => rows([{ id }]);
    if (sql === "select clock_timestamp() as now") return rows([{ now }]);
    if (sql.startsWith("select id from workspaces")) return written(a);
    if (sql.startsWith("select id from online_experiments")) return experiments.get(b)?.workspaceId === a ? written(b) : rows([]);
    if (sql.includes("from online_experiments e join prompt_definitions")) {
      const entry = experiments.get(b), workflow = workflows.get(c);
      return rows(entry?.workspaceId === a && (d === null || d === "project-a") ? [{ ...entry,
        releaseProjectId: state.releaseProjectId,
        workflowId: workflow?.id, workflowStatus: workflow?.status, workflowSubject: workflow?.subject,
        workflowFingerprint: workflow?.fingerprint }] : []);
    }
    if (sql.startsWith("insert into online_experiments")) {
      assert.equal(experiments.has(a), false);
      if (f !== null && f !== state.releaseProjectId) return rows([]);
      experiments.set(a, { workspaceId: b, definitionId: c, status: d, policy: { ...JSON.parse(e), enrolledProjectId: state.releaseProjectId } });
    } else if (sql.startsWith("insert into experiment_arms")) {
      arms.set(a, { experimentId: b, versionId: c, weight: d });
    } else if (sql.startsWith("insert into workflow_runs")) {
      workflows.set(a, { id: a, workspaceId: b, workflow: c, subject: d, status: e, fingerprint: f });
    } else if (sql.startsWith("insert into audit_events")) {
      audits.push(d);
    } else if (sql.includes("from experiment_exposures x")) {
      return rows([...exposures.values()].filter(row => row.experimentId === a && (b === null || b === row.requestId))
        .map(row => ({ ...row, armVersion: arms.get(row.armId).versionId, weight: arms.get(row.armId).weight })));
    } else if (sql.startsWith("select count(*)")) {
      return rows([{ count: [...exposures.values()].filter(row => row.experimentId === a).length }]);
    } else if (sql.startsWith("insert into experiment_exposures")) {
      assert.deepEqual(arms.get(c), { experimentId: b, versionId: d, weight: i });
      assert.equal(exposures.has(a), false);
      exposures.set(a, { experimentId: b, armId: c, versionId: d, assignmentUnitId: e, requestId: f, probability: g, createdAt: h });
    } else if (sql.startsWith("select payload from workflow_events") && sql.includes("id = $3")) {
      const event = events.get(c);
      return rows(event?.workflow === a && event?.type === b ? [event] : []);
    } else if (sql.startsWith("select 1 from workflow_events")) {
      return rows([...events.values()].filter(event => event.workflow === a && event.type === b && event.payload.evidenceFingerprint === c));
    } else if (sql.startsWith("insert into workflow_events")) {
      assert.equal(events.has(a), false);
      events.set(a, { workflow: b, type: c, payload: JSON.parse(d) });
    } else if (sql.startsWith("select payload from workflow_events")) {
      return rows([...events.values()].filter(event => event.workflow === a && event.type === b));
    } else if (sql.startsWith("select target_id")) {
      return rows(a === "definition-a" && b === "ws-a" ? [{ targetId: "target-a" }] : []);
    } else if (sql.startsWith("select t.id from targets")) {
      return a === "target-a" && b === "ws-a" && c === state.releaseProjectId ? written(a) : rows([]);
    } else if (sql.startsWith("select r.id")) {
      return rows([...releases.values()].filter(release => release.definitionId === a && release.scopeType === b &&
        release.scopeId === c && (d === null ? release.active : release.releaseId === d)).map(release => ({
        ...release, compiledText: versions.get(release.versionId).compiledText, versionStatus: versions.get(release.versionId).status,
        restorations: String([...rollbacks.values()].filter(rollback => rollback.to === release.releaseId).length),
      })));
    } else if (sql.startsWith("select compiled_text")) {
      return rows(versions.get(a)?.definitionId === b ? [versions.get(a)] : []);
    } else if (sql.startsWith("select id, action, requester_id")) {
      const approval = approvals.get(b);
      if (!approval || approval.workspaceId !== a) return rows([]);
      const { workspaceId: _workspaceId, ...selected } = approval;
      return rows([selected]);
    } else if (sql.startsWith("insert into approval_requests")) {
      assert.equal(approvals.has(a), false);
      approvals.set(a, { id: a, workspaceId: b, action: c, requesterId: d, status: "pending",
        fingerprint: f, payload: JSON.parse(g), decidedBy: null, decisionReason: null });
    } else if (sql.startsWith("update approval_requests")) {
      const approval = approvals.get(a);
      if (approval?.workspaceId !== e || approval.status !== "pending") return rows([]);
      Object.assign(approval, { status: b, decidedBy: c, decisionReason: d });
    } else if (sql.startsWith("update prompt_releases")) {
      const release = releases.get(a);
      const activate = sql.includes("set active = true");
      if (!release || release.active === activate) return rows([]);
      release.active = activate;
    } else if (sql.startsWith("update prompt_versions")) {
      if (versions.get(a)?.status !== "draft") return rows([]);
      versions.get(a).status = "offline_validated";
    } else if (sql.startsWith("insert into prompt_releases")) {
      if (failReleaseInsert) throw new Error("Simulated failure after deactivation");
      assert.equal(releases.has(a), false);
      assert.equal([...releases.values()].filter(release => release.definitionId === b &&
        release.scopeType === d && release.scopeId === e && release.active).length, 0);
      releases.set(a, { releaseId: a, definitionId: b, versionId: c, scopeType: d, scopeId: e, active: true, previousReleaseId: f });
    } else if (sql.startsWith("insert into rollback_events")) {
      assert.equal(rollbacks.has(a), false);
      rollbacks.set(a, { from: b, to: c, reason: d });
    } else if (sql.startsWith("update online_experiments")) {
      experiments.get(a).status = b;
    } else if (sql.startsWith("update workflow_runs")) {
      Object.assign(workflows.get(a), { status: b, output: JSON.parse(c) });
    } else if (sql.includes("select case when octet_length(output::text)")) {
      const worker = workflows.get(a);
      return rows(worker?.status === b ? [worker] : []);
    } else assert.fail(`Unexpected SQL: ${sql}`);
    return written(a);
  };
}

const qualifiedArchive = process.env.OPEN_EVALS_TEST_QUALIFIED_WORKSPACE_ARCHIVE;
test("a workspace exports qualified evidence and retains its lineage in the next campaign",
  { skip: !qualifiedArchive }, async t => {
    const { measured, verification, continuationDraft, successor } = JSON.parse(await readFile(qualifiedArchive, "utf8"));
    const { preparation, expectedLaunchFingerprint, report, reportFingerprint, sources } = measured;
    const { cohort } = report;
    const { plan } = cohort;
    const experimentId = plan.design.id;
    const workspaceId = "ws-a";
    const qualifiedLaunch = { preparation, expectedLaunchFingerprint };
    const study = preparation.qualification.input.optimizerStudy;
    const graphStudy = preparation.qualification.input.study.record;
    const versions = new Map(["baseline", "candidate"].map(arm => {
      const versionId = plan[arm].versionId;
      const compiledText = graphStudy.sources[arm][0].plan.nodes.find(node => node.id === plan.design.outcomeEvidence.promptNodeId).instructions;
      return [versionId, { id: versionId, versionId, definitionId: plan.definitionId, compiledText }];
    }));
    const runs = new Map();
    const outcomes = new Map();
    const graphSources = new Map(sources.map(item => [item.artifactFingerprint, item.artifact]));
    for (const [index, outcome] of report.outcomes.entries()) {
      const systemRunId = "00000000-0000-4000-8000-" + String(index).padStart(12, "0");
      runs.set(systemRunId, { state: "completed", artifactJson: JSON.stringify(graphSources.get(outcome.evidenceFingerprint)),
        claimedAt: cohort.exposures.find(exposure => exposure.requestId === outcome.requestId).assignedAt });
      outcomes.set(outcome.requestId, { outcome, systemRunId });
    }
    let state = { experiments: new Map(), workflows: new Map(), arms: new Map(), exposures: new Map(), events: new Map(),
      audits: [], versions, releases: new Map(), approvals: new Map(), rollbacks: new Map(), releaseProjectId: "project-a" };
    let now = new Date(Date.parse(plan.design.startsAt) - 1000).toISOString();
    let auth = { workspaceId, projectId: "project-a", authKind: "session", scopes: ["admin"], user: { id: "operator" } };
    let graphReads = 0;
    source.auth = () => auth;
    source.improvementStudy = () => undefined;
    let pending = Promise.resolve();
    source.transaction = fn => {
      const run = pending.then(async () => {
        const draft = structuredClone(state);
        const value = await fn({ query: sqlFixture(draft, now) });
        state = draft;
        return value;
      });
      pending = run.catch(() => undefined);
      return run;
    };
    source.systemRun = (scope, id) => {
      graphReads++;
      return scope === workspaceId ? runs.get(id) : undefined;
    };
    source.version = ({ scope, definitionId, versionId }) => scope.workspaceId === workspaceId &&
      definitionId === plan.definitionId && versions.has(versionId)
      ? { selectedVersion: versions.get(versionId) } : undefined;
    const path = "/api/v1/prompt-experiments/" + experimentId + "/qualified-evidence";
    const endpoint = "http://127.0.0.1:3216";
    const route = (request, operation = "qualified-evidence") => operate(request, { params: Promise.resolve({ experimentId, operation }) });
    const send = (body, operation) => route(new Request(endpoint + path, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), operation);
    const draft = { preparation, expectedLaunchFingerprint, reportFingerprint };
    const session = auth;
    const json = body => new Request(endpoint + "/api/v1/prompt-experiments", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const { plan: _plan, ...launch } = await (await import("../../packages/core/src/qualified-prompt-experiment.mjs"))
      .prepareQualifiedPromptExperiment(preparation);
    const binding = { planFingerprint: plan.fingerprint };
    const legacyGrant = { workspaceId, experimentId, ...binding };
    const grants = process.env.OPEN_EVALS_PROMPT_AB_GRANTS;
    t.after(() => {
      if (grants === undefined) delete process.env.OPEN_EVALS_PROMPT_AB_GRANTS;
      else process.env.OPEN_EVALS_PROMPT_AB_GRANTS = grants;
    });
    const grant = qualified => {
      process.env.OPEN_EVALS_PROMPT_AB_GRANTS = JSON.stringify([{ ...legacyGrant,
        ...(qualified ? { qualifiedLaunchFingerprint: expectedLaunchFingerprint } : {}) }]);
    };
    let expected, forged = false, forgedAnalysis = false;
    const experimentPath = path.replace(/\/qualified-evidence$/, "");
    const portable = await portableWorkspaceCli(t, "experiment", new Map([
      ["POST /api/v1/prompt-experiments/prepare", previewStudy],
      ["POST /api/v1/prompt-experiments", enroll],
      ["GET " + experimentPath, request => get(request, { params: Promise.resolve({ experimentId }) })],
      ["POST " + experimentPath + "/continue", request => route(request, "continue")],
      ["POST " + experimentPath + "/seal", request => route(request, "seal")],
      ["POST " + experimentPath + "/analyze", request => forgedAnalysis
        ? Response.json({ ...report, fingerprint: "0".repeat(64) }) : route(request, "analyze")],
      ["POST " + path, request => forged
        ? Response.json({ ...expected, verification: { ...verification, fingerprint: "0".repeat(64) } }) : route(request)],
    ]));
    const input = portable.file("prepare.json"), review = portable.file("review.json");
    await portable.save("prepare.json", { qualifiedLaunch });
    const invoke = async (args, code = 0) => ({ code, receipt: await portable.cli(args, code) });
    assert.equal((await previewStudy(json({ qualifiedLaunch, studyExecutionId: "00000000-0000-4000-8000-000000000098" }))).status, 404);
    assert.deepEqual(await invoke(["prepare", "--file", input, "--out", review]),
      { code: 0, receipt: { experimentId, ...binding, qualifiedLaunch: launch, artifactWrite: "created" } });
    assert.equal((await stat(review)).mode & 0o777, 0o600);
    assert.equal(state.experiments.size, 0);
    grant(false);
    assert.equal((await invoke(["enroll", "--file", review], 1)).receipt.status, 403);
    grant(true);
    assert.equal((await enroll(json({ plan, ...binding, study }))).status, 403);
    assert.equal((await enroll(json({ plan, ...binding, qualifiedLaunch: { ...qualifiedLaunch, preparation: {} } }))).status, 422);
    const expectedEnrollment = { experimentId, ...binding, qualifiedLaunch: launch };
    const registered = await Promise.all([invoke(["enroll", "--file", review]), invoke(["enroll", "--file", review])]);
    assert.deepEqual(registered.map(result => result.receipt).sort((a, b) => Number(a.replayed) - Number(b.replayed)),
      [{ ...expectedEnrollment, replayed: false }, { ...expectedEnrollment, replayed: true }]);
    assert.equal(state.experiments.size, 1);
    assert.equal([...state.workflows.values()][0].fingerprint, expectedLaunchFingerprint);
    const saved = [...state.experiments.values()][0];
    assert.deepEqual(saved.policy.qualifiedLaunch, launch);
    assert.equal(Object.hasOwn(saved.policy.qualifiedLaunch, "preparation"), false);
    assert.deepEqual((await invoke(["status", "--experiment-id", experimentId])).receipt, { ...expectedEnrollment, status: "prompt_ab_scheduled" });

    now = cohort.exposures[0].assignedAt;
    const expose = ({ assignmentUnitId, requestId }) => send({ ...binding, assignmentUnitId, requestId }, "assign");
    grant(false);
    assert.equal((await expose(cohort.exposures[0])).status, 403);
    assert.equal(state.exposures.size, 0);
    grant(true);
    for (const exposure of cohort.exposures) {
      const result = await expose(exposure);
      assert.equal(result.status, 201);
      assert.deepEqual((await result.json()).exposure, exposure);
    }
    const observe = ({ outcome, systemRunId }) => send({ ...binding, requestId: outcome.requestId, systemRunId,
      artifactFingerprint: outcome.evidenceFingerprint, costMicrousd: outcome.costMicrousd, latencyMs: outcome.latencyMs }, "system-outcome");
    const [first, ...rest] = outcomes.values();
    now = first.outcome.recordedAt;
    const original = runs.get(first.systemRunId);
    const wrong = JSON.parse(original.artifactJson);
    wrong.reference.bindingFingerprint = "0".repeat(64);
    runs.set(first.systemRunId, { ...original, artifactJson: JSON.stringify(wrong) });
    assert.equal((await observe(first)).status, 422);
    assert.equal(state.events.size, 0);
    runs.set(first.systemRunId, original);
    for (const receipt of [first, ...rest]) assert.equal((await observe(receipt)).status, 201);
    assert.equal((await observe(first)).status, 200);
    now = cohort.sealedAt;
    const seal = ["seal", "--file", review, "--out", portable.file("cohort.json")];
    assert.deepEqual((await invoke(seal)).receipt, { experimentId, ...binding, cohortFingerprint: cohort.fingerprint, artifactWrite: "created" });
    assert.deepEqual(await portable.read("cohort.json"), cohort);
    assert.equal((await invoke(seal)).receipt.artifactWrite, "unchanged");
    now = report.analyzedAt;
    const analyze = () => send({ ...binding, qualifiedLaunch }, "analyze");
    assert.equal((await send(binding, "analyze")).status, 422);
    runs.delete(first.systemRunId);
    assert.equal((await analyze()).status, 409);
    runs.set(first.systemRunId, original);
    assert.equal([...state.experiments.values()][0].status, "prompt_ab_scheduled");
    const analysis = ["analyze", "--file", review, "--out", portable.file("report.json")];
    const wrongEndpoint = await portable.read("review.json");
    await portable.save("wrong-endpoint.json", { ...wrongEndpoint, endpoint: "https://another.example.invalid" });
    const beforeAnalysis = portable.requestCount();
    assert.equal((await invoke(["analyze", "--file", portable.file("wrong-endpoint.json"), "--out", portable.file("report.json")], 1)).receipt.error,
      "experiment_review_endpoint_mismatch");
    assert.equal(portable.requestCount(), beforeAnalysis);
    forgedAnalysis = true;
    assert.equal((await invoke(analysis, 1)).receipt.error, "invalid_response");
    await assert.rejects(stat(portable.file("report.json")), { code: "ENOENT" });
    forgedAnalysis = false;
    assert.deepEqual((await invoke(analysis)).receipt, { experimentId, ...binding, reportFingerprint, decision: report.decision, artifactWrite: "created" });
    assert.deepEqual(await portable.read("report.json"), report);
    assert.equal((await invoke(analysis)).receipt.artifactWrite, "unchanged");
    assert.deepEqual(await (await analyze()).json(), report);
    assert.deepEqual([...state.workflows.values()][0].output.verification, verification);
    assert.deepEqual((await invoke(["status", "--experiment-id", experimentId])).receipt,
      { ...expectedEnrollment, status: "prompt_ab_completed", reportFingerprint, decision: report.decision });
    const output = [...state.workflows.values()][0].output;
    delete output.verification;
    const promotion = await postRelease(json({ command: "request", action: "promote", reason: "Fixture", reportFingerprint, promotionRequestId: null }),
      { params: Promise.resolve({ experimentId, requestId: "00000000-0000-4000-8000-000000000099" }) });
    assert.equal(promotion.status, 409);
    assert.equal((await promotion.json()).error, "prompt_experiment_storage_conflict");
    output.verification = verification;
    const before = structuredClone(state);
    graphReads = 0;
    auth = { ...session, authKind: "api_key" };
    assert.equal((await send(draft)).status, 403);
    auth = { ...session, scopes: ["experiments:write"] };
    assert.equal((await send(draft)).status, 403);
    auth = { ...session, projectId: "project-b" };
    assert.equal((await send(draft)).status, 404);
    auth = { ...session, workspaceId: "ws-b" };
    assert.equal((await send(draft)).status, 404);
    auth = session;
    assert.equal((await send({ ...draft, sources })).status, 422);
    assert.equal((await send({ ...draft, reportFingerprint: "0".repeat(64) })).status, 409);
    assert.equal(graphReads, 0);
    assert.equal((await send({ ...draft, expectedLaunchFingerprint: plan.fingerprint })).status, 422);
    const [firstRunId, firstRun] = runs.entries().next().value;
    runs.delete(firstRunId);
    assert.equal((await send(draft)).status, 404);
    runs.set(firstRunId, firstRun);
    const result = await send(draft);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("Cache-Control"), "no-store");
    expected = await result.json();
    assert.deepEqual(expected.verification, verification);
    assert.deepEqual(expected.comparison, { preparation, expected_plan_fingerprint: expectedLaunchFingerprint,
      record: report, expected_record_fingerprint: reportFingerprint,
      sources: report.outcomes.map(({ evidenceFingerprint }) => ({ artifact: graphSources.get(evidenceFingerprint), artifactFingerprint: evidenceFingerprint })) });

    const draftFile = portable.file("draft.json"), out = qualifiedArchive + ".comparison.json";
    await writeFile(draftFile, JSON.stringify(draft));
    const cliExport = (output, code) => invoke(["qualified-evidence", "--experiment-id", experimentId, "--file", draftFile, "--out", output], code);
    const cli = await cliExport(out);
    assert.deepEqual(cli, { code: 0, receipt: { experimentId, launchFingerprint: expectedLaunchFingerprint, reportFingerprint,
      verificationFingerprint: verification.fingerprint, decision: verification.decision, artifactWrite: "created" } });
    assert.equal((await stat(out)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(out, "utf8")), expected.comparison);
    assert.equal((await cliExport(out)).receipt.artifactWrite, "unchanged");
    forged = true;
    assert.equal((await cliExport(portable.file("forged.json"), 1)).receipt.error, "invalid_response");
    await assert.rejects(stat(portable.file("forged.json")), { code: "ENOENT" });

    const prompts = { ruleEdits: continuationDraft.plan.prompts.ruleEdits };
    const next = { ...continuationDraft, plan: { ...continuationDraft.plan, prompts },
      history: [{ experimentId, reportFingerprint, qualifiedLaunch }] };
    assert.equal((await send({ ...next, history: [{ experimentId, reportFingerprint }] }, "continue")).status, 422);
    const round = await send(next, "continue");
    assert.equal(round.status, 200, await round.clone().text());
    const { proof, ...continued } = await round.json();
    assert.deepEqual(continued.plan, successor.plan);
    assert.deepEqual(proof.history[0].qualifiedLaunch, qualifiedLaunch);
    assert.equal(continued.plan.continuation.history[0].qualifiedExperimentFingerprint, verification.fingerprint);
    const nextFile = portable.file("next.json"), proofFile = portable.file("continuation.json");
    await writeFile(nextFile, JSON.stringify(next));
    const continuedCli = await invoke(["continue", "--experiment-id", experimentId, "--file", nextFile, "--out", proofFile]);
    assert.equal(continuedCli.receipt.bindingFingerprint, continued.reference.bindingFingerprint);
    assert.equal((await stat(proofFile)).mode & 0o777, 0o600);
    const local = spawnSync(portable.executable, ["system", "experiment-continue", proofFile],
      { encoding: "utf8", timeout: 8000, ...portable.child });
    assert.equal(local.status, 0, local.stderr);
    assert.deepEqual(JSON.parse(local.stdout), continued);
    assert.deepEqual(state, before);
    t.diagnostic(`Portable experiment archive ${createHash("sha256").update(await readFile(portable.archive)).digest("hex")}; workspace comparison ${reportFingerprint}, qualified verification ${verification.fingerprint}, successor ${continued.reference.bindingFingerprint}`);
  });

test("an approved workspace A/B experiment persists exposures before invocation and reports stored receipts once", async t => {
  const executionId = "00000000-0000-4000-8000-000000000004";
  const split = name => [{ id: name, input: `test-${name}`, expected: { value: 1 }, critical: false }];
  const optimizer = { version: 6, model: "test-model", budgetMicrousd: 100, rounds: 1, minimumRounds: 1,
    reflection: false, selection: "strict", tokenCaps: { candidate: 64, reflection: 64 },
    prompts: { baseline: "Initial", ruleEdits: [" reviewed"] },
    datasets: { train: split("train"), validation: split("validation"), holdout: split("holdout") } };
  const reference = improvementBinding("workspace-fixture", optimizer, "c".repeat(64));
  let invocations = 0;
  const artifact = await runImprovementArtifact({ plan: optimizer, reference, openaiRuntime({ model, append }) {
    return { get liabilityMicrousd() { return invocations; }, async call({ instructions }) {
      const id = `request-${++invocations}`;
      await append({ type: "provider-reservation", id, model, amount: 1, liability: invocations });
      await append({ type: "provider-usage", id, model, responseId: id, estimatedMicrousd: 1, liability: invocations });
      return { text: JSON.stringify({ value: instructions.endsWith(" reviewed") ? 1 : 0 }), requestId: id };
    } };
  } }, { campaignId: reference.campaignId, bindingFingerprint: reference.bindingFingerprint, executionId });
  assert.equal(artifact.result.improved, true);
  const originalCalls = invocations;
  const design = { id: "trial", startsAt: "2026-11-21T00:00:00.000Z", assignmentEndsAt: "2026-11-22T00:00:00.000Z",
    outcomeEndsAt: "2026-11-23T00:00:00.000Z", candidateWeightBps: 5000, evaluatorFingerprint: "e".repeat(64),
    minUnitsPerArm: 8, minQualityDeltaBps: 1000, alphaBps: 500, maxCostIncreaseBps: 0, maxLatencyIncreaseBps: 0 };
  const baseline = { versionId: "prompt-v1", compiledText: artifact.result.holdoutBaseline.prompt };
  const candidate = { versionId: "prompt-v2", compiledText: artifact.result.holdoutCandidate.prompt };
  const plan = await preparePromptExperiment({ artifact, artifactFingerprint: artifact.fingerprint, definitionId: "definition-a", baseline, candidate, design });
  const payload = { executionId, plan, planFingerprint: plan.fingerprint };
  const binding = { planFingerprint: plan.fingerprint };
  const grants = JSON.stringify([{ workspaceId: "ws-a", experimentId: design.id, ...binding }]);
  const old = process.env.OPEN_EVALS_PROMPT_AB_GRANTS;
  t.after(() => {
    if (old === undefined) delete process.env.OPEN_EVALS_PROMPT_AB_GRANTS;
    else process.env.OPEN_EVALS_PROMPT_AB_GRANTS = old;
  });

  let now = "2026-11-20T23:00:00.000Z";
  let workspaceId = "ws-a", projectId, authKind = "session", actorId = "operator", invalidVersion = false, failReleaseInsert = false;
  let scopes = ["admin"];
  const versions = new Map([[baseline.versionId, { ...baseline, definitionId: plan.definitionId, status: "active" }],
    [candidate.versionId, { ...candidate, definitionId: plan.definitionId, status: "draft" }]]);
  const baseRelease = { releaseId: "release-baseline", definitionId: plan.definitionId, versionId: baseline.versionId,
    scopeType: "project", scopeId: "project-a", active: true, previousReleaseId: null };
  const fallback = { ...baseRelease, releaseId: "release-workspace", scopeType: "workspace", scopeId: "ws-a" };
  const registered = { experiments: new Map(), workflows: new Map(), arms: new Map(), exposures: new Map(), events: new Map(), audits: [],
    versions, releases: new Map([[baseRelease.releaseId, baseRelease], [fallback.releaseId, fallback]]),
    approvals: new Map(), rollbacks: new Map(), releaseProjectId: "project-a" };
  let state = registered, pending = Promise.resolve();
  source.transaction = fn => {
    const run = pending.then(async () => {
      const draft = structuredClone(state);
      const value = await fn({ query: sqlFixture(draft, now, failReleaseInsert) });
      state = draft;
      return value;
    });
    pending = run.catch(() => undefined);
    return run;
  };
  source.auth = (role, permission) => {
    if (permission === "prompts:write") assert.equal(role, "admin");
    else assert.equal(permission, role === "viewer" ? "prompts:read" : "experiments:write");
    return { workspaceId, projectId, authKind, scopes, user: { id: actorId } };
  };
  source.improvement = (scope, execution) => scope.workspaceId === "ws-a" && scope.actorId === "operator" && execution === executionId
    ? { state: "completed", artifactJson: JSON.stringify(artifact) } : undefined;
  source.version = ({ scope, definitionId, versionId }) => {
    if (scope.workspaceId !== "ws-a" || definitionId !== plan.definitionId) return undefined;
    const saved = [baseline, candidate].find(item => item.versionId === versionId);
    return saved && { selectedVersion: { id: saved.versionId, compiledText: invalidVersion ? "changed" : saved.compiledText } };
  };

  const post = value => new Request("http://example.invalid/api/v1/prompt-experiments", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
  });
  const act = (operation, value = binding) => operate(post(value), { params: Promise.resolve({ operation, experimentId: design.id }) });
  const view = () => get(new Request("http://example.invalid/trial"), { params: Promise.resolve({ experimentId: design.id }) });
  process.env.OPEN_EVALS_PROMPT_AB_GRANTS = "[]";
  assert.equal((await enroll(post(payload))).status, 403);
  process.env.OPEN_EVALS_PROMPT_AB_GRANTS = grants;
  authKind = "api_key";
  assert.equal((await enroll(post(payload))).status, 403);
  authKind = "session";
  invalidVersion = true;
  assert.equal((await enroll(post(payload))).status, 422);
  invalidVersion = false;
  assert.equal((await enroll(post(payload))).status, 201);
  assert.equal((await enroll(post(payload))).status, 200);
  assert.equal(state.experiments.size, 1);
  assert.equal([...state.experiments.values()][0].status, "prompt_ab_scheduled");
  assert.equal((await act("assign", { ...binding, assignmentUnitId: "early", requestId: "early" })).status, 409);

  now = design.startsAt;
  authKind = "api_key";
  projectId = "project-b";
  assert.equal((await act("assign", { ...binding, assignmentUnitId: "foreign", requestId: "foreign" })).status, 404);
  assert.equal((await act("resolve", { ...binding, assignmentUnitId: "foreign", requestId: "foreign" })).status, 404);
  projectId = "project-a";
  const probe = { ...binding, assignmentUnitId: "probe", requestId: "probe" };
  scopes = ["experiments:write"];
  assert.equal((await act("resolve", probe)).status, 403);
  scopes = ["experiments:write", "prompts:read"];
  const chosen = preparePromptExperimentAssignment({ plan, ...binding, assignmentUnitId: probe.assignmentUnitId, assignedAt: now });
  const originalVersion = state.versions.get(chosen.versionId);
  state.versions.set(chosen.versionId, { ...originalVersion, compiledText: "unexpected compiled text" });
  const invalidVersionResponse = await act("resolve", probe);
  assert.equal(invalidVersionResponse.status, 409);
  assert.deepEqual(await invalidVersionResponse.json(), { error: "prompt_experiment_version_conflict" });
  assert.equal(state.exposures.size, 0);
  state.versions.set(chosen.versionId, originalVersion);
  await t.test("a lost workload response leaves one exposure and a receipt-only retry", async lossTest => {
    const before = structuredClone(state);
    lossTest.after(() => { state = before; });
    const input = { assignmentUnitId: "lost-reply-unit", requestId: "lost-reply-request" };
    const client = new PromptClient("http://sdk.fixture.test", "scoped-test-key");
    let loseReply = true;
    lossTest.mock.method(globalThis, "fetch", async (_url, options) => {
      const response = await act("resolve", JSON.parse(options.body));
      if (loseReply) {
        loseReply = false;
        assert.equal(response.status, 201);
        assert.deepEqual(await response.json(), {
          replayed: false,
          exposure: { requestId: input.requestId, ...preparePromptExperimentAssignment({
            plan, ...binding, assignmentUnitId: input.assignmentUnitId, assignedAt: now,
          }) },
          prompt: {
            definitionId: plan.definitionId,
            compiledText: state.versions.get([...state.exposures.values()][0].versionId).compiledText,
          },
        });
        throw new Error("Fixture disconnected after the transaction committed");
      }
      return response;
    });
    await assert.rejects(client.resolveExperimentPrompt(plan, input), error => error.code === "prompt_network_error");
    const retry = await client.resolveExperimentPrompt(plan, input);
    assert.equal(retry.replayed, true);
    assert.equal(Object.hasOwn(retry, "prompt"), false);
    assert.equal(state.exposures.size, 1);
  });
  const receipts = [];
  const executedPromptHashes = new Map();
  const counts = { baseline: 0, candidate: 0 };
  for (let i = 0; i < 200 && receipts.length < 16; i++) {
    const input = { ...binding, assignmentUnitId: `unit-${i}`, requestId: `call-${i}` };
    const expected = preparePromptExperimentAssignment({ plan, ...binding, assignmentUnitId: input.assignmentUnitId, assignedAt: now });
    if (counts[expected.arm] === 8) continue;
    counts[expected.arm]++;
    const replies = await Promise.all([act("resolve", input), act("resolve", input)]);
    assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 201]);
    assert.ok(replies.every(reply => reply.headers.get("cache-control") === "no-store"));
    const observed = await Promise.all(replies.map(reply => reply.json()));
    assert.deepEqual(observed[0].exposure, { requestId: input.requestId, ...expected });
    assert.deepEqual(observed[1].exposure, observed[0].exposure);
    const [ready, replayed] = [observed.find(row => !row.replayed), observed.find(row => row.replayed)];
    assert.deepEqual(ready.prompt, { definitionId: plan.definitionId, compiledText: state.versions.get(expected.versionId).compiledText });
    assert.deepEqual(replayed, { exposure: ready.exposure, replayed: true });
    assert.equal(executedPromptHashes.has(ready.exposure.requestId), false);
    executedPromptHashes.set(ready.exposure.requestId, createHash("sha256").update(ready.prompt.compiledText).digest("hex"));
    receipts.push(observed[0].exposure);
    if (receipts.length === 1) {
      const client = new PromptClient("http://sdk.fixture.test", "scoped-test-key");
      const request = { assignmentUnitId: input.assignmentUnitId, requestId: input.requestId };
      let reply;
      const transport = t.mock.method(globalThis, "fetch", async (url, options) => {
        assert.equal(url, `http://sdk.fixture.test/api/v1/prompt-experiments/${design.id}/resolve`);
        assert.equal(options.redirect, "error");
        assert.equal(options.headers.authorization, "Bearer scoped-test-key");
        assert.deepEqual(JSON.parse(options.body), input);
        return reply ?? act("resolve", JSON.parse(options.body));
      });
      try {
        assert.deepEqual(await client.resolveExperimentPrompt(plan, request), replayed);
        reply = Response.json(ready, { status: 201 });
        const resolved = await client.resolveExperimentPrompt(plan, request);
        assert.deepEqual(resolved, ready);
        assert.ok(Object.isFrozen(resolved) && Object.isFrozen(resolved.prompt));
        for (const [body, status] of [
          [{ ...ready, prompt: { ...ready.prompt, compiledText: "changed" } }, 201],
          [{ ...ready, exposure: { ...ready.exposure, versionId: "foreign-version" } }, 201],
          [{ ...replayed, prompt: ready.prompt }, 200],
          [replayed, 201],
        ]) {
          reply = Response.json(body, { status });
          await assert.rejects(client.resolveExperimentPrompt(plan, request), error => error.code === "prompt_protocol_error");
        }
      } finally { transport.mock.restore(); }
    }
  }
  assert.deepEqual(counts, { baseline: 8, candidate: 8 });
  assert.equal(state.exposures.size, 16);
  assert.equal(executedPromptHashes.size, 16);
  const [first, second] = receipts;
  assert.equal((await act("assign", { ...binding, assignmentUnitId: "changed", requestId: first.requestId })).status, 409);
  assert.deepEqual(await (await act("assign", { ...binding, assignmentUnitId: first.assignmentUnitId, requestId: first.requestId })).json(),
    { exposure: first, replayed: true });
  process.env.OPEN_EVALS_PROMPT_AB_GRANTS = "[]";
  assert.equal((await act("assign", { ...binding, assignmentUnitId: "new", requestId: "new" })).status, 403);
  assert.equal((await act("resolve", { ...binding, assignmentUnitId: "new", requestId: "new" })).status, 403);
  const outcome = exposure => ({ requestId: exposure.requestId,
    promptSha256: executedPromptHashes.get(exposure.requestId) ?? exposure.promptSha256, evaluatorFingerprint: design.evaluatorFingerprint,
    evidenceFingerprint: createHash("sha256").update(exposure.requestId).digest("hex"), passed: exposure.arm === "candidate", criticalFailure: false,
    costMicrousd: 100, latencyMs: 150 });
  const record = value => act("outcome", { ...binding, outcome: value });
  assert.equal((await record({ ...outcome(first), requestId: "unknown" })).status, 404);
  assert.equal((await record({ ...outcome(first), promptSha256: "a".repeat(64) })).status, 422);
  assert.equal((await record(outcome(first))).status, 201);
  assert.equal((await record(outcome(first))).status, 200);
  assert.equal((await record({ ...outcome(first), latencyMs: 151 })).status, 409);
  assert.equal((await record({ ...outcome(second), evidenceFingerprint: outcome(first).evidenceFingerprint })).status, 409);
  for (const exposure of receipts.slice(1)) assert.equal((await record(outcome(exposure))).status, 201);

  authKind = "session";
  projectId = undefined;
  scopes = ["admin"];
  assert.equal((await act("seal")).status, 409);
  now = design.assignmentEndsAt;
  const cohort = await (await act("seal")).json();
  assert.equal(cohort.exposures.length, 16);
  assert.equal((await act("analyze")).status, 409);
  now = design.outcomeEndsAt;
  const reported = await act("analyze");
  assert.equal(reported.status, 200);
  const bytes = await reported.text();
  const report = JSON.parse(bytes);
  assert.equal(verifyPromptExperiment(report).decision, "candidate_eligible");
  assert.equal(report.cohort.fingerprint, cohort.fingerprint);
  assert.equal(await (await act("analyze")).text(), bytes);
  assert.equal((await (await view()).json()).report.fingerprint, report.fingerprint);
  workspaceId = "ws-b";
  assert.equal((await view()).status, 404);
  assert.equal((await act("analyze")).status, 404);
  assert.deepEqual(state.audits, ["prompt_experiment.enrolled", "prompt_experiment.sealed", "prompt_experiment.analyzed"]);

  await t.test("release CLI pins the project change and the separately approved rollback restores it", async sub => {
    workspaceId = "ws-a";
    const promotion = "00000000-0000-4000-8000-000000000020";
    const competing = "00000000-0000-4000-8000-000000000021";
    const rollback = "00000000-0000-4000-8000-000000000022";
    const rejected = "00000000-0000-4000-8000-000000000023";
    const binding = { reportFingerprint: report.fingerprint };
    const params = id => ({ params: Promise.resolve({ experimentId: design.id, requestId: id }) });
    const operateRelease = (id, fields) => postRelease(post({ ...binding, ...fields }), params(id));
    const readRelease = id => getRelease(new Request(`http://example.invalid/release?reportFingerprint=${report.fingerprint}`), params(id));
    const request = { command: "request", action: "promote", reason: "Reviewed A/B eligibility", promotionRequestId: null };
    const rollbackRequest = { command: "request", action: "rollback", reason: "Restore previous behavior", promotionRequestId: promotion };
    const releaseActive = id => state.releases.get(id)?.active;
    const review = (command, fingerprint) => ({ command, approvalFingerprint: fingerprint, reason: "Review completed" });
    const apply = fingerprint => ({ command: "apply", approvalFingerprint: fingerprint });
    const folder = await mkdtemp(join(tmpdir(), "open-evals-release-cli-"));
    sub.after(() => rm(folder, { recursive: true, force: true }));
    const sessionFile = join(folder, "session.cookie"), endpoint = "http://127.0.0.1:3216";
    const cookie = "session=release-cli-fixture";
    await writeFile(sessionFile, cookie + "\n", { mode: 0o600 });
    const authored = async (id, { command: _command, ...draft }) => {
      const path = join(folder, id + ".json");
      await writeFile(path, JSON.stringify({ experimentId: design.id, requestId: id, ...binding, ...draft }));
      return path;
    };
    const normalFetch = globalThis.fetch;
    const methods = [];
    let dropAppliedReply = false;
    sub.mock.method(globalThis, "fetch", async (input, init) => {
      const url = new URL(input);
      if (url.origin !== endpoint) return normalFetch(input, init);
      const request = new Request(url, init);
      const parts = url.pathname.split("/");
      assert.equal(parts[4], design.id);
      assert.equal(parts[5], "release-actions");
      assert.equal(request.headers.get("cookie"), cookie);
      assert.equal(request.redirect, "error");
      assert.equal(request.cache, "no-store");
      methods.push(request.method);
      const response = await (request.method === "GET" ? getRelease : postRelease)(request, params(parts[6]));
      if (dropAppliedReply && request.method === "POST" && response.status === 200) {
        dropAppliedReply = false;
        throw Error("Lost the fixture response after commit");
      }
      return response;
    });
    const cli = async (command, path, out, reason) => {
      let stdout = "", stderr = "";
      const code = await runCli(["release", command, "--file", path, ...(out ? ["--out", out] : []),
        ...(reason ? ["--reason", reason] : []), "--json"], {
        env: { OPEN_EVALS_URL: endpoint, OPEN_EVALS_SESSION_FILE: sessionFile },
        stdout: value => { stdout += value; }, stderr: value => { stderr += value; },
      });
      return { code, value: JSON.parse(stdout || stderr) };
    };
    const draftFile = await authored(promotion, request), reviewFile = join(folder, "review.json");
    const approvedFile = join(folder, "approved.json"), receiptFile = join(folder, "receipt.json");
    const approvalReason = "Review completed";

    authKind = "api_key";
    assert.equal((await operateRelease(promotion, request)).status, 403);
    authKind = "local";
    assert.equal((await operateRelease(promotion, request)).status, 403);
    authKind = "session";
    assert.equal((await operateRelease(promotion, { ...request, reportFingerprint: "0".repeat(64) })).status, 409);
    assert.equal((await operateRelease(promotion, { ...request, scopeId: "project-b" })).status, 422);
    assert.equal((await operateRelease(rollback, rollbackRequest)).status, 409);
    state.releaseProjectId = "project-b";
    assert.equal((await operateRelease(promotion, request)).status, 409);
    state.releaseProjectId = "project-a";
    const policy = [...state.experiments.values()][0].policy;
    delete policy.enrolledProjectId;
    assert.equal((await view()).status, 200);
    assert.equal((await operateRelease(promotion, request)).status, 409);
    [...state.experiments.values()][0].policy.enrolledProjectId = "project-a";
    assert.equal(state.approvals.size, 0);

    const opened = await cli("request", draftFile, reviewFile);
    assert.equal(opened.code, 0, JSON.stringify(opened.value));
    const initial = JSON.parse(await readFile(reviewFile));
    const { approval } = initial;
    const { fingerprint, payload } = approval;
    assert.equal(approval.status, "pending");
    assert.equal(approval.requesterId, "operator");
    assert.equal(payload.scopeType, "project");
    assert.equal(payload.scopeId, "project-a");
    assert.deepEqual(payload.from, { releaseId: baseRelease.releaseId, ...plan.baseline });
    assert.deepEqual(payload.to, { releaseId: payload.to.releaseId, ...plan.candidate });
    assert.equal(opened.value.approvalFingerprint, fingerprint);
    assert.equal((await stat(reviewFile)).mode & 0o777, 0o600);
    const pendingView = await cli("status", draftFile);
    assert.equal(pendingView.code, 0, JSON.stringify(pendingView.value));
    assert.equal(pendingView.value.receiptFingerprint, null);
    const beforePending = methods.length;
    assert.equal((await cli("apply", reviewFile, receiptFile)).value.error, "release_approved_review_required");
    assert.equal(methods.length, beforePending);
    const forged = join(folder, "forged.json");
    await writeFile(forged, JSON.stringify({ ...initial,
      approval: { ...approval, status: "approved", decidedBy: "reviewer", decisionReason: "Edited locally" } }));
    assert.equal((await cli("apply", forged, receiptFile)).value.error, "release_approved_review_required");
    assert.deepEqual(methods.slice(beforePending), ["GET"]);
    assert.equal((await (await readRelease(promotion)).json()).receipt, null);
    assert.deepEqual(await cli("request", draftFile, reviewFile),
      { code: 0, value: { ...opened.value, replayed: true, artifactWrite: "unchanged" } });
    assert.equal((await operateRelease(promotion, { ...request, reason: "Changed reason" })).status, 409);
    assert.equal((await operateRelease(promotion, apply(fingerprint))).status, 409);
    assert.equal(releaseActive(baseRelease.releaseId), true);
    assert.equal(state.versions.get(candidate.versionId).status, "draft");

    const other = (await (await operateRelease(competing, request)).json()).approval;
    const denied = (await (await operateRelease(rejected, request)).json()).approval;
    actorId = "reviewer";
    assert.equal((await operateRelease(promotion, review("approve", "0".repeat(64)))).status, 409);
    const tampered = join(folder, "tampered.json");
    await writeFile(tampered, JSON.stringify({ ...initial, endpoint: "https://different-workspace.invalid" }));
    const beforeTamper = methods.length;
    assert.equal((await cli("approve", tampered, approvedFile, approvalReason)).value.error, "release_review_endpoint_mismatch");
    await writeFile(tampered, JSON.stringify({ ...initial, approval: { ...approval, payload: { ...payload, reason: "Edited" } } }));
    assert.equal((await cli("approve", tampered, approvedFile, approvalReason)).value.error, "release_input_file_invalid");
    assert.equal(methods.length, beforeTamper);
    await writeFile(tampered, JSON.stringify({ ...initial, locator: { ...initial.locator, requestId: competing } }));
    assert.equal((await cli("approve", tampered, approvedFile, approvalReason)).value.error, "release_review_conflict");
    assert.deepEqual(methods.slice(beforeTamper), ["GET"]);
    const decided = await cli("approve", reviewFile, approvedFile, approvalReason);
    assert.equal(decided.code, 0, JSON.stringify(decided.value));
    const { approval: reviewed } = JSON.parse(await readFile(approvedFile));
    assert.equal(reviewed.decidedBy, "reviewer");
    assert.equal(reviewed.status, "approved");
    assert.equal((await operateRelease(promotion, review("approve", fingerprint))).status, 200);
    assert.equal((await operateRelease(competing, review("approve", other.fingerprint))).status, 200);
    const rejectedDraft = await authored(rejected, request), rejectedReview = join(folder, "reject-review.json");
    const rejectedFile = join(folder, "rejected.json");
    assert.equal((await cli("status", rejectedDraft, rejectedReview)).value.approvalFingerprint, denied.fingerprint);
    assert.equal((await cli("reject", rejectedReview, rejectedFile, approvalReason)).value.status, "rejected");
    assert.equal((await operateRelease(rejected, apply(denied.fingerprint))).status, 409);
    assert.equal((await operateRelease(rejected, review("approve", denied.fingerprint))).status, 409);
    assert.equal(releaseActive(baseRelease.releaseId), true);

    failReleaseInsert = true;
    assert.equal((await cli("apply", approvedFile, receiptFile)).value.status, 500);
    assert.equal(releaseActive(baseRelease.releaseId), true);
    assert.equal(state.versions.get(candidate.versionId).status, "draft");
    assert.equal((await (await readRelease(promotion)).json()).receipt, null);
    failReleaseInsert = false;
    source.instructionAuth = mode => {
      assert.equal(mode, "read");
      return { auth: { workspaceId, user: { id: actorId } }, scope: { workspaceId, projectId } };
    };
    source.resolve = ({ releases, baselineVersionId, scopes }) => {
      const selected = releases.find(release => release.scopeType === "project" && release.scopeId === scopes.project && release.active);
      return { versionId: selected?.versionId ?? baselineVersionId };
    };
    let applied;
    source.queryRows = async (sql, [definitionId]) => {
      if (sql.includes("from prompt_definitions")) return [{ id: plan.definitionId }];
      assert.equal(definitionId, plan.definitionId);
      const result = sql.includes("from prompt_releases")
        ? [...state.releases.values()].map(release => ({ ...release, id: release.releaseId, stage: "active" }))
        : [...state.versions.values()].map(version => ({ ...version, id: version.versionId }));
      // Commit the promotion between the two reads to reproduce an interleaved resolver.
      if (!applied) applied = await cli("apply", approvedFile, receiptFile);
      return result;
    };
    const resolveRequest = () => resolvePrompt(post({ definitionId: plan.definitionId, projectId: "project-a" }));
    const duringPromotion = await resolveRequest();
    assert.equal(duringPromotion.status, 200);
    assert.equal((await duringPromotion.json()).versionId, baseline.versionId);
    assert.equal(applied.code, 0, JSON.stringify(applied.value));
    const { receipt } = JSON.parse(await readFile(receiptFile));
    assert.equal((await (await resolveRequest()).json()).versionId, candidate.versionId);
    assert.deepEqual(await cli("apply", approvedFile, receiptFile),
      { code: 0, value: { ...applied.value, replayed: true, artifactWrite: "unchanged" } });
    assert.equal((await cli("status", draftFile)).value.receiptFingerprint, receipt.fingerprint);
    assert.deepEqual((await (await readRelease(promotion)).json()).receipt, receipt);
    assert.equal(releaseActive(baseRelease.releaseId), false);
    assert.equal(releaseActive(payload.to.releaseId), true);
    assert.equal(releaseActive(fallback.releaseId), true);
    assert.equal(state.versions.get(candidate.versionId).status, "offline_validated");
    const stale = await operateRelease(competing, apply(other.fingerprint));
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error, "prompt_release_active_changed");
    workspaceId = "ws-b";
    assert.equal((await readRelease(promotion)).status, 404);
    workspaceId = "ws-a";

    actorId = "operator";
    const rollbackDraft = await authored(rollback, rollbackRequest), rollbackReview = join(folder, "rollback-review.json");
    const rollbackApproved = join(folder, "rollback-approved.json"), rollbackReceipt = join(folder, "rollback-receipt.json");
    const promisedRollback = await cli("request", rollbackDraft, rollbackReview);
    assert.equal(promisedRollback.code, 0, JSON.stringify(promisedRollback.value));
    const { approval: restore } = JSON.parse(await readFile(rollbackReview));
    assert.deepEqual(restore.payload.from, payload.to);
    assert.deepEqual(restore.payload.to, payload.from);
    assert.equal((await operateRelease(rollback, apply(restore.fingerprint))).status, 409);
    assert.equal(releaseActive(payload.to.releaseId), true);
    actorId = "reviewer";
    assert.equal((await cli("approve", rollbackReview, rollbackApproved, approvalReason)).value.status, "approved");
    dropAppliedReply = true;
    assert.equal((await cli("apply", rollbackApproved, rollbackReceipt)).value.error, "request_failed");
    await assert.rejects(stat(rollbackReceipt), { code: "ENOENT" });
    const recoveredRollback = await cli("status", rollbackDraft);
    assert.equal(recoveredRollback.code, 0, JSON.stringify(recoveredRollback.value));
    assert.match(recoveredRollback.value.receiptFingerprint, /^[a-f0-9]{64}$/);
    const rolledBack = await cli("apply", rollbackApproved, rollbackReceipt);
    assert.equal(rolledBack.code, 0, JSON.stringify(rolledBack.value));
    assert.equal(rolledBack.value.replayed, true);
    assert.equal(rolledBack.value.receiptFingerprint, recoveredRollback.value.receiptFingerprint);
    assert.deepEqual(await cli("apply", rollbackApproved, rollbackReceipt),
      { code: 0, value: { ...rolledBack.value, replayed: true, artifactWrite: "unchanged" } });
    assert.deepEqual([...state.rollbacks.values()], [{ from: payload.to.releaseId, to: baseRelease.releaseId, reason: rollbackRequest.reason }]);
    assert.equal(releaseActive(baseRelease.releaseId), true);
    assert.equal(releaseActive(payload.to.releaseId), false);
    assert.equal(releaseActive(fallback.releaseId), true);
    assert.equal((await (await resolveRequest()).json()).versionId, baseline.versionId);
    const restoredButStale = await operateRelease(competing, apply(other.fingerprint));
    assert.equal(restoredButStale.status, 409);
    assert.equal((await restoredButStale.json()).error, "prompt_release_active_changed");
    assert.equal(state.audits.filter(action => action === "prompt_release.applied").length, 2);
    sub.diagnostic(`CLI promotion ${applied.value.receiptFingerprint}; rollback ${rolledBack.value.receiptFingerprint}`);
    await sub.test("the extracted release CLI replays the approved rollback receipt", async task => {
      const root = "/api/v1/prompt-experiments/" + design.id + "/release-actions/:id";
      const portable = await portableWorkspaceCli(task, "release", new Map([
        ["GET " + root + "?reportFingerprint=" + report.fingerprint,
          (request, { params: supplied }) => getRelease(request, { params: supplied.then(({ executionId }) => ({ experimentId: design.id, requestId: executionId })) })],
        ["POST " + root,
          (request, { params: supplied }) => postRelease(request, { params: supplied.then(({ executionId }) => ({ experimentId: design.id, requestId: executionId })) })],
      ]));
      const exactReceipt = portable.file("rollback-receipt.json");
      const beforePortable = structuredClone(state);
      assert.equal((await portable.cli(["apply", "--file", rollbackApproved, "--out", exactReceipt], 1)).error, "release_review_endpoint_mismatch");
      assert.equal(portable.requestCount(), 0);
      const current = await portable.cli(["status", "--file", rollbackDraft, "--out", exactReceipt]);
      assert.equal(current.receiptFingerprint, rolledBack.value.receiptFingerprint);
      const replayed = await portable.cli(["apply", "--file", exactReceipt, "--out", exactReceipt]);
      assert.deepEqual(replayed, { ...rolledBack.value, artifactWrite: "unchanged" });
      assert.equal((await stat(exactReceipt)).mode & 0o777, 0o600);
      assert.deepEqual(state, beforePortable);
      task.diagnostic(`Portable release archive ${createHash("sha256").update(await readFile(portable.archive)).digest("hex")}; rollback ${replayed.receiptFingerprint}`);
    });
  });
  assert.equal(invocations, originalCalls);
  const successorDraft = { ...optimizer, prompts: { ruleEdits: [" again"] },
    datasets: { train: split("new-train"), validation: split("new-validation"), holdout: split("new-holdout") } };
  const successorDriver = `export function openaiRuntime({ model, append }) {
    let liability = 0;
    return { get liabilityMicrousd() { return liability; }, async call({ instructions }) {
      const id = "successor-" + (++liability);
      await append({ type: "provider-reservation", id, model, amount: 1, liability });
      await append({ type: "provider-usage", id, model, responseId: id, estimatedMicrousd: 1, liability });
      return { text: JSON.stringify({ value: instructions.endsWith(" again") ? 1 : 0 }), requestId: id };
    } };
  }`;
  const successorDriverSha256 = createHash("sha256").update(successorDriver).digest("hex");
  async function runSuccessor(sub, successor) {
    const directory = await mkdtemp(join(tmpdir(), "open-evals-workspace-successor-"));
    sub.after(() => rm(directory, { recursive: true, force: true }));
    const proofJson = JSON.stringify(successor.proof);
    const registry = join(directory, "registry.json");
    const { campaignId, bindingFingerprint } = successor.reference;
    await Promise.all([
      writeFile(join(directory, "continuation.json"), proofJson),
      writeFile(join(directory, "driver.mjs"), successorDriver),
      writeFile(registry, JSON.stringify({ schema: "open-evals-improvement-registry-v1", campaigns: [{
        campaignId, plan: successor.plan, driver: { module: "driver.mjs", sha256: successorDriverSha256 },
        continuation: { file: "continuation.json", sha256: createHash("sha256").update(proofJson).digest("hex") },
      }] })),
    ]);
    const ran = spawnSync(process.execPath, [fileURLToPath(file("apps/cli/bin/open-evals.mjs")), "system", "improve", "-",
      "--improvement-registry", registry], { input: JSON.stringify({ campaignId, bindingFingerprint }), encoding: "utf8", timeout: 8000 });
    assert.equal(ran.status, 0, ran.stderr);
    return JSON.parse(ran.stdout);
  }
  await t.test("continuation uses the original actor's saved legacy execution and keeps GET output private", async () => {
    const body = { campaignId: "legacy-successor", driverSha256: reference.driverSha256, plan: successorDraft,
      history: [{ experimentId: design.id, reportFingerprint: report.fingerprint }] };
    workspaceId = "ws-a";
    actorId = "reviewer";
    assert.equal((await act("continue", body)).status, 404);
    actorId = "operator";
    const receipt = await act("continue", body);
    assert.equal(receipt.status, 200, await receipt.clone().text());
    const prepared = await receipt.json();
    assert.equal(prepared.plan.prompts.baseline, candidate.compiledText);
    assert.equal(prepared.proof.history[0].artifact.request.executionId, executionId);
    assert.deepEqual(Object.keys(await (await view()).json()), ["status", "plan", "report"]);
  });

  await t.test("a study-backed workspace experiment replays the winner and retains its pins through analysis", async sub => {
    const alternative = { ...optimizer, selection: "field-guided" };
    const controlRef = improvementBinding("workspace-control", alternative, reference.driverSha256);
    let controlCalls = 0;
    const control = await runImprovementArtifact({ plan: alternative, reference: controlRef, openaiRuntime({ model, append }) {
      return { get liabilityMicrousd() { return controlCalls; }, async call() {
        const id = `control-${++controlCalls}`;
        await append({ type: "provider-reservation", id, model, amount: 1, liability: controlCalls });
        await append({ type: "provider-usage", id, model, responseId: id, estimatedMicrousd: 1, liability: controlCalls });
        return { text: '{"value":0}', requestId: id };
      } };
    } }, { campaignId: controlRef.campaignId, bindingFingerprint: controlRef.bindingFingerprint });
    const sourcePin = ({ campaignId, bindingFingerprint }) => ({ campaignId, bindingFingerprint });
    const studyPlan = { schema: "open-evals-improvement-study-plan-v2", arms: { control: sourcePin(controlRef), strict: sourcePin(reference) },
      maximumInvocations: controlRef.maxCalls + reference.maxCalls, maximumBudgetMicrousd: 200 };
    const archive = await collectImprovementStudy(studyPlan, { control, strict: artifact });
    assert.equal(archive.report.winner, "strict");
    const study = { record: archive, expectedStudyFingerprint: improvementStudyPlanFingerprint(studyPlan),
      expectedRecordFingerprint: archive.fingerprint };
    const studyDesign = { ...design, id: "study-trial", startsAt: "2026-11-25T00:00:00.000Z",
      assignmentEndsAt: "2026-11-26T00:00:00.000Z", outcomeEndsAt: "2026-11-27T00:00:00.000Z" };
    const studyPlanAb = await preparePromptExperiment({ study, definitionId: plan.definitionId, baseline, candidate, design: studyDesign });
    const request = { study, plan: studyPlanAb, planFingerprint: studyPlanAb.fingerprint };
    const approval = [{ workspaceId: "ws-a", experimentId: studyDesign.id, planFingerprint: studyPlanAb.fingerprint }];
    const storedCount = state.experiments.size;
    const releaseCount = state.releases.size;
    const controlCount = controlCalls;
    const workspaceImprovement = source.improvement;
    source.improvement = () => assert.fail("Study enrollment must use its sealed archive");
    sub.after(() => { source.improvement = workspaceImprovement; });
    now = "2026-11-24T23:00:00.000Z";
    authKind = "session";
    projectId = undefined;
    actorId = "operator";
    process.env.OPEN_EVALS_PROMPT_AB_GRANTS = "[]";
    assert.equal((await enroll(post(request))).status, 403);
    process.env.OPEN_EVALS_PROMPT_AB_GRANTS = JSON.stringify(approval);

    authKind = "api_key";
    assert.equal((await enroll(post(request))).status, 403);
    authKind = "session";
    workspaceId = "ws-b";
    assert.equal((await enroll(post(request))).status, 403);
    workspaceId = "ws-a";
    projectId = "project-b";
    assert.equal((await enroll(post(request))).status, 404);
    projectId = undefined;
    invalidVersion = true;
    assert.equal((await enroll(post(request))).status, 422);
    invalidVersion = false;
    assert.equal((await enroll(post({ ...request, executionId }))).status, 422);
    assert.equal((await enroll(post({ ...payload, study, executionId: undefined }))).status, 422);
    assert.equal((await enroll(post({ executionId, plan: studyPlanAb, planFingerprint: studyPlanAb.fingerprint }))).status, 422);
    assert.equal((await enroll(post({ ...request, study: { ...study, expectedRecordFingerprint: "0".repeat(64) } }))).status, 422);
    const swappedWinner = structuredClone(request);
    swappedWinner.study.record.report.winner = "control";
    assert.equal((await enroll(post(swappedWinner))).status, 422);
    const oversized = new Request("http://example.invalid/api/v1/prompt-experiments", { method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": String(PROMPT_EXPERIMENT_SOURCE_REQUEST_BYTES + 1) },
      body: JSON.stringify(request) });
    assert.equal((await enroll(oversized)).status, 413);
    const duplicate = new Request("http://example.invalid/api/v1/prompt-experiments", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: `{"planFingerprint":null,${JSON.stringify(request).slice(1)}` });
    assert.equal((await enroll(duplicate)).status, 400);
    assert.equal(state.experiments.size, storedCount);

    const registered = await Promise.all([enroll(post(request)), enroll(post(request))]);
    assert.deepEqual(registered.map(response => response.status).sort(), [200, 201]);
    for (const response of registered) assert.deepEqual((await response.json()).plan, studyPlanAb);
    assert.equal(state.experiments.size, storedCount + 1);
    const saved = [...state.experiments.values()].find(row => row.policy.plan.design.id === studyDesign.id);
    assert.deepEqual(saved.policy, { plan: studyPlanAb, enrolledProjectId: "project-a" });
    const binding = { planFingerprint: studyPlanAb.fingerprint };
    const step = (operation, value = binding) => operate(post(value),
      { params: Promise.resolve({ operation, experimentId: studyDesign.id }) });
    const readStudyExperiment = () => get(new Request("http://example.invalid/study-trial"),
      { params: Promise.resolve({ experimentId: studyDesign.id }) });
    const continuation = {
      campaignId: "study-successor", driverSha256: successorDriverSha256, plan: successorDraft,
      history: [{ experimentId: studyDesign.id, reportFingerprint: "0".repeat(64), study }],
    };
    assert.equal((await step("continue", continuation)).status, 409);
    assert.deepEqual((await (await readStudyExperiment()).json()).plan.source.study, studyPlanAb.source.study);
    workspaceId = "ws-b";
    assert.equal((await readStudyExperiment()).status, 404);
    workspaceId = "ws-a";
    now = studyDesign.startsAt;
    assert.equal((await enroll(post(request))).status, 200);
    const counts = { baseline: 0, candidate: 0 };
    for (let i = 0; i < 200 && counts.baseline + counts.candidate < 16; i++) {
      const assignmentUnitId = `study-unit-${i}`, requestId = `study-request-${i}`;
      const expected = preparePromptExperimentAssignment({ plan: studyPlanAb, ...binding, assignmentUnitId, assignedAt: now });
      if (counts[expected.arm] === 8) continue;
      counts[expected.arm]++;
      const assigned = await step("assign", { ...binding, assignmentUnitId, requestId });
      assert.equal(assigned.status, 201);
      const { exposure } = await assigned.json();
      assert.deepEqual(exposure, { requestId, ...expected });
      assert.equal((await step("outcome", { ...binding, outcome: outcome(exposure) })).status, 201);
    }
    assert.deepEqual(counts, { baseline: 8, candidate: 8 });
    now = studyDesign.assignmentEndsAt;
    const sealed = await step("seal");
    assert.equal(sealed.status, 200);
    assert.equal((await sealed.json()).exposures.length, 16);
    now = studyDesign.outcomeEndsAt;
    const analyzed = await step("analyze");
    assert.equal(analyzed.status, 200);
    const storedReport = await analyzed.json();
    assert.equal(verifyPromptExperiment(storedReport).decision, "candidate_eligible");
    assert.deepEqual(storedReport.cohort.plan.source.study, studyPlanAb.source.study);
    assert.deepEqual((await (await readStudyExperiment()).json()).report, storedReport);

    const beforeContinuation = structuredClone(state);
    const predecessor = { ...continuation.history[0], reportFingerprint: storedReport.fingerprint };
    const next = { ...continuation, history: [predecessor] };
    process.env.OPEN_EVALS_PROMPT_AB_GRANTS = "[]";
    authKind = "api_key";
    assert.equal((await step("continue", next)).status, 403);
    authKind = "session";
    workspaceId = "ws-b";
    assert.equal((await step("continue", next)).status, 404);
    workspaceId = "ws-a";
    projectId = "project-b";
    assert.equal((await step("continue", next)).status, 404);
    projectId = undefined;
    assert.equal((await step("continue", continuation)).status, 409);
    assert.equal((await step("continue", { ...next, history: [predecessor, predecessor] })).status, 422);
    assert.equal((await step("continue", { ...next, history: [{ ...predecessor, experimentId: design.id }] })).status, 422);
    assert.equal((await step("continue", { ...next, history: [{ ...predecessor, report: storedReport }] })).status, 422);
    assert.equal((await step("continue", { ...next, history: [{ ...predecessor, study: undefined }] })).status, 422);
    const changedStudy = structuredClone(next);
    changedStudy.history[0].study.record.report.winner = "control";
    assert.equal((await step("continue", changedStudy)).status, 422);
    invalidVersion = true;
    assert.equal((await step("continue", next)).status, 409);
    invalidVersion = false;
    const reusedHoldout = { ...next, plan: { ...next.plan,
      datasets: { ...next.plan.datasets, train: optimizer.datasets.holdout } } };
    assert.equal((await step("continue", reusedHoldout)).status, 422);
    const prepared = await step("continue", next);
    assert.equal(prepared.status, 200, await prepared.clone().text());
    const successor = await prepared.json();
    assert.equal(successor.plan.prompts.baseline, candidate.compiledText);
    assert.equal(successor.plan.continuation.baselineVersionId, candidate.versionId);
    assert.deepEqual(successor.plan.continuation.history, [
      { artifactFingerprint: artifact.fingerprint, reportFingerprint: storedReport.fingerprint },
    ]);
    assert.deepEqual(successor.proof.history, [{ study, report: storedReport, reportFingerprint: storedReport.fingerprint }]);
    const local = spawnSync(process.execPath, [fileURLToPath(file("apps/cli/bin/open-evals.mjs")), "system", "experiment-continue", "-"], {
      input: JSON.stringify(successor.proof), encoding: "utf8", timeout: 8000,
    });
    assert.equal(local.status, 0, local.stderr);
    assert.deepEqual(JSON.parse(local.stdout), { plan: successor.plan, reference: successor.reference });
    const successorRun = await runSuccessor(sub, successor);
    assert.equal(successorRun.result.holdoutBaseline.prompt, candidate.compiledText);
    assert.equal(successorRun.result.holdoutCandidate.prompt, candidate.compiledText + " again");
    assert.equal(successorRun.result.improved, true);
    assert.equal(successorRun.reference.bindingFingerprint, successor.reference.bindingFingerprint);
    assert.deepEqual(state, beforeContinuation);
    assert.equal(state.releases.size, releaseCount);
    assert.equal(invocations, originalCalls);
    assert.equal(controlCalls, controlCount);
    sub.diagnostic(`Workspace study ${study.expectedStudyFingerprint}; study archive ${archive.fingerprint}; plan ${studyPlanAb.fingerprint}; report ${storedReport.fingerprint}`);
    sub.diagnostic(`Workspace continuation ${successor.reference.bindingFingerprint}; report ${storedReport.fingerprint}; next run ${successorRun.fingerprint}`);
  });

  await t.test("a stored study seeds a graph-bound experiment and its successor without reuploading evidence", async sub => {
    const systemRuns = new Map();
    let archiveReads = 0;
    source.systemRun = (scope, id) => {
      archiveReads++;
      return systemRuns.get(id)?.workspaceId === scope ? systemRuns.get(id).view : undefined;
    };
    const graphDriver = "d".repeat(64);
    const selection = { promptNodeId: "answer", criticalCheckIds: ["policy"] };
    const makeGraph = (instructions, expected = true) => readSystemPlan({
      schema: "open-evals-system-plan-v2", id: "workspace-ab-fixture", concurrency: 1,
      nodes: [{ id: "answer", kind: "llm", adapter: "fixture", provider: "local", model: "fixture-model",
        instructions, dependsOn: [], reads: [], receiveInput: true, output: { type: "object" } }],
      outputs: ["answer"], checks: [["quality", expected], ["policy", true]].map(([id, expected]) => ({
        id, kind: "equals", severity: "required", source: { kind: "node_output", node: "answer", path: [id] }, expected,
      })),
    });
    const { evaluatorFingerprint } = preparePromptExperimentSystemInstrument({
      systemPlan: makeGraph(baseline.compiledText), driverSha256: graphDriver, ...selection,
    });
    const graphDesign = { ...design, id: "graph-bound-trial", evaluatorFingerprint,
      outcomeEvidence: { kind: "system", ...selection } };
    const studyExecutionId = "00000000-0000-4000-8000-000000000020";
    const control = { ...optimizer, version: 9, search: { algorithm: "beam", width: 2 } };
    const campaigns = new Map([["control", control], ["strict", optimizer]].map(([arm, plan]) => [
      arm, { plan, reference: improvementBinding(arm, plan, reference.driverSha256) },
    ]));
    const studyPlan = { schema: "open-evals-improvement-study-plan-v2",
      arms: Object.fromEntries([...campaigns].map(([arm, { reference: pin }]) =>
        [arm, { campaignId: pin.campaignId, bindingFingerprint: pin.bindingFingerprint }])),
      maximumInvocations: [...campaigns.values()].reduce((total, campaign) => total + campaign.reference.maxCalls, 0),
      maximumBudgetMicrousd: 200 };
    const studyFingerprint = improvementStudyPlanFingerprint(studyPlan);
    let studyCalls = 0;
    const registry = { get(arm, fingerprint) {
      const binding = campaigns.get(arm);
      assert.equal(binding.reference.bindingFingerprint, fingerprint);
      return { ...binding, openaiRuntime({ model, append }) {
        let liability = 0;
        return { get liabilityMicrousd() { return liability; }, async call({ instructions }) {
          const id = `study-${arm}-${++studyCalls}`;
          liability++;
          await append({ type: "provider-reservation", id, model, amount: 1, liability });
          await append({ type: "provider-usage", id, model, responseId: id, estimatedMicrousd: 1, liability });
          return { text: JSON.stringify({ value: arm === "strict" && instructions.endsWith(" reviewed") ? 1 : 0 }), requestId: id };
        } };
      } };
    } };
    const execution = { expectedStudyFingerprint: studyFingerprint, executionId: studyExecutionId };
    const checkpoint = await executeImprovementStudy(registry, { ...execution, plan: studyPlan }, { phase: "select" });
    const pins = { checkpoint, expectedStudyFingerprint: studyFingerprint, expectedCheckpointFingerprint: checkpoint.fingerprint };
    const arms = {};
    for (const arm of campaigns.keys()) {
      let progress = null;
      for (let index = 0; index < campaigns.get(arm).reference.maxCalls; index++) {
        const result = await executeImprovementStudyStep(registry, { ...pins, arm, progress,
          expectedProgressFingerprint: progress?.fingerprint ?? null });
        if (result.status === "complete") {
          arms[arm] = { artifact: result.artifact, expectedFingerprint: result.artifact.fingerprint };
          break;
        }
        progress = result.progress;
      }
      assert.ok(arms[arm]);
    }
    const record = await collectQualifiedImprovementStudy({ ...pins, arms });
    assert.equal(record.report.winner, "strict");
    const study = { record, expectedStudyFingerprint: studyFingerprint, expectedRecordFingerprint: record.fingerprint };
    const initialStudyCalls = studyCalls;
    const studyView = { state: "completed", request: { executionId: studyExecutionId, studyFingerprint, mode: "stepped",
      checkpointFingerprint: checkpoint.fingerprint }, artifactJson: JSON.stringify(record) };
    source.improvementStudy = (scope, id) => scope.workspaceId === "ws-a" && scope.actorId === "operator" && id === studyExecutionId
      ? studyView : undefined;
    const previewInput = { studyExecutionId, definitionId: plan.definitionId, baselineVersionId: baseline.versionId,
      candidateVersionId: candidate.versionId, design: graphDesign };
    const beforePreview = structuredClone(state);
    actorId = "foreign-operator";
    assert.equal((await previewStudy(post(previewInput))).status, 404);
    actorId = "operator";
    assert.equal((await previewStudy(post({ ...previewInput, candidateVersionId: baseline.versionId }))).status, 422);
    const folder = await mkdtemp(join(tmpdir(), "open-evals-experiment-cli-"));
    sub.after(() => rm(folder, { recursive: true, force: true }));
    const inputFile = join(folder, "draft.json"), reviewFile = join(folder, "review.json");
    const sessionFile = join(folder, "session.cookie"), continuationFile = join(folder, "continuation.json");
    const cookie = "session=experiment-cli-fixture", endpoint = "http://127.0.0.1:3216";
    await writeFile(sessionFile, cookie + "\n", { mode: 0o600 });
    await writeFile(inputFile, JSON.stringify(previewInput));
    const basePath = "/api/v1/prompt-experiments";
    const originalFetch = globalThis.fetch;
    const transport = sub.mock.method(globalThis, "fetch", (input, init) => {
      const url = new URL(input);
      if (url.origin !== endpoint) return originalFetch(input, init);
      const request = new Request(url, init);
      assert.equal(request.headers.get("cookie"), cookie);
      assert.equal(request.redirect, "error");
      if (request.method === "POST" && url.pathname === basePath + "/prepare") return previewStudy(request);
      if (request.method === "POST" && url.pathname === basePath) return enroll(request);
      const experimentId = graphDesign.id;
      if (request.method === "GET" && url.pathname === basePath + "/" + experimentId) {
        return get(request, { params: Promise.resolve({ experimentId }) });
      }
      assert.equal(request.method, "POST");
      const operation = url.pathname.split("/").at(-1);
      assert.ok(["seal", "analyze", "continue"].includes(operation));
      assert.equal(url.pathname, basePath + "/" + experimentId + "/" + operation);
      return operate(request, { params: Promise.resolve({ experimentId, operation }) });
    });
    const invoke = async args => {
      let stdout = "", stderr = "";
      const code = await runCli(["experiment", ...args, "--json"], {
        env: { OPEN_EVALS_URL: endpoint, OPEN_EVALS_SESSION_FILE: sessionFile },
        stdout: value => { stdout += value; }, stderr: value => { stderr += value; },
      });
      return { code, value: JSON.parse(stdout || stderr) };
    };
    const preview = await invoke(["prepare", "--file", inputFile, "--out", reviewFile]);
    assert.equal(preview.code, 0, JSON.stringify(preview.value));
    const review = JSON.parse(await readFile(reviewFile));
    const { plan: graphPlan, planFingerprint } = review;
    assert.deepEqual(preview.value, { experimentId: graphDesign.id, studyExecutionId, planFingerprint, artifactWrite: "created" });
    assert.equal((await stat(reviewFile)).mode & 0o777, 0o600);
    assert.equal(graphPlan.fingerprint, planFingerprint);
    assert.equal(graphPlan.schema, "open-evals-prompt-ab-plan-v3");
    assert.deepEqual(graphPlan.source.study, { studyFingerprint, recordFingerprint: record.fingerprint, winner: "strict" });
    assert.deepEqual(state, beforePreview);
    const binding = { planFingerprint };
    const step = (operation, value = binding) => operate(post(value),
      { params: Promise.resolve({ operation, experimentId: graphDesign.id }) });
    const view = () => get(new Request("http://example.invalid/graph-trial"),
      { params: Promise.resolve({ experimentId: graphDesign.id }) });
    now = "2026-11-20T23:00:00.000Z";
    const register = ["enroll", "--file", reviewFile];
    assert.deepEqual(await invoke(register), { code: 1, value: { ok: false, error: "http_request_failed", status: 403 } });
    process.env.OPEN_EVALS_PROMPT_AB_GRANTS = JSON.stringify([{ workspaceId: "ws-a", experimentId: graphDesign.id, ...binding }]);
    const observedRequests = transport.mock.callCount();
    const tamperedFile = join(folder, "tampered-review.json");
    await writeFile(tamperedFile, JSON.stringify({ ...review, endpoint: "https://another-workspace.invalid" }));
    assert.equal((await invoke(["enroll", "--file", tamperedFile])).value.error, "experiment_review_endpoint_mismatch");
    await writeFile(tamperedFile, JSON.stringify({ ...review, plan: { ...graphPlan, definitionId: "another-definition" } }));
    assert.equal((await invoke(["enroll", "--file", tamperedFile])).value.error, "experiment_review_file_invalid");
    assert.equal(transport.mock.callCount(), observedRequests);
    const receipt = { experimentId: graphDesign.id, planFingerprint };
    assert.deepEqual(await invoke(register), { code: 0, value: { ...receipt, replayed: false } });
    assert.deepEqual(await invoke(register), { code: 0, value: { ...receipt, replayed: true } });
    const cliStatus = ["status", "--experiment-id", graphDesign.id];
    assert.deepEqual(await invoke(cliStatus), { code: 0, value: { ...receipt, status: "prompt_ab_scheduled" } });
    assert.equal((await enroll(post({ study, plan: graphPlan, ...binding }))).status, 409);
    const enrolled = [...state.experiments.values()].find(value => value.policy.plan.design.id === graphDesign.id);
    assert.deepEqual(enrolled.policy, { plan: graphPlan, studyExecutionId, enrolledProjectId: "project-a" });
    now = graphDesign.startsAt;

    let sequence = 0;
    async function saveGraph(exposure, { pin = exposure.arm, caseId = exposure.requestId, expected = true,
      policy = exposure.arm === "candidate", abort = false, owner = "ws-a", claimedAt = now } = {}) {
      const graph = makeGraph({ baseline, candidate }[pin].compiledText, expected);
      const { bindingFingerprint } = systemBindingReference(graph, graphDriver);
      const archived = await runSystemArtifact(graph, graphDriver, { systemId: graph.id, bindingFingerprint, caseId, input: { fixture: true } },
        { async invoke({ node }) {
          if (abort) throw new Error("fixture unavailable");
          return { adapter: node.adapter, provider: node.provider, model: node.model, requestId: exposure.requestId,
            output: { quality: exposure.arm === "candidate", policy } };
        } });
      const systemRunId = "00000000-0000-4000-8000-" + String(++sequence).padStart(12, "0");
      systemRuns.set(systemRunId, { workspaceId: owner, view: { state: "completed", artifactJson: JSON.stringify(archived), claimedAt } });
      return { ...binding, systemRunId, requestId: exposure.requestId, artifactFingerprint: archived.fingerprint, costMicrousd: 100, latencyMs: 50 };
    }

    const counts = { baseline: 0, candidate: 0 };
    const accepted = [];
    for (let i = 0; i < 200 && accepted.length < 16; i++) {
      const assignmentUnitId = `graph-unit-${i}`, requestId = `graph-request-${i}`;
      const expected = preparePromptExperimentAssignment({ plan: graphPlan, ...binding, assignmentUnitId, assignedAt: now });
      if (counts[expected.arm] === 8) continue;
      counts[expected.arm]++;
      const assigned = await step("assign", { ...binding, assignmentUnitId, requestId });
      assert.equal(assigned.status, 201);
      const { exposure } = await assigned.json();
      const graph = await saveGraph(exposure);
      if (!accepted.length) {
        const readCount = archiveReads;
        authKind = "api_key";
        assert.equal((await step("system-outcome", graph)).status, 403);
        authKind = "session";
        scopes = ["experiments:write"];
        assert.equal((await step("system-outcome", graph)).status, 403);
        scopes = ["admin"];
        assert.equal(archiveReads, readCount);
        assert.equal((await step("outcome", { ...binding, outcome: {
          ...outcome(exposure), evaluatorFingerprint,
        } })).status, 422);
        assert.equal((await step("system-outcome", { ...graph, passed: true })).status, 422);
        assert.equal((await step("system-outcome", { ...graph, artifactFingerprint: "0".repeat(64) })).status, 409);
        const pending = "00000000-0000-4000-8000-000000000000";
        systemRuns.set(pending, { workspaceId: "ws-a", view: { state: "running" } });
        assert.equal((await step("system-outcome", { ...graph, systemRunId: pending })).status, 409);
        assert.equal((await step("system-outcome", await saveGraph(exposure, { owner: "ws-b" }))).status, 404);
        for (const invalid of [{ pin: exposure.arm === "baseline" ? "candidate" : "baseline" }, { caseId: "wrong-case" },
          { expected: false }, { abort: true }, { claimedAt: "2026-11-20T23:59:59.000Z" }]) {
          assert.equal((await step("system-outcome", await saveGraph(exposure, invalid))).status, 422);
        }
      }
      const responses = !accepted.length
        ? await Promise.all([step("system-outcome", graph), step("system-outcome", graph)])
        : [await step("system-outcome", graph)];
      assert.deepEqual(responses.map(response => response.status).sort(), !accepted.length ? [200, 201] : [201]);
      const first = await responses.find(response => response.status === 201).json();
      assert.deepEqual(first.outcome, { requestId, recordedAt: now, promptSha256: exposure.promptSha256, evaluatorFingerprint,
        evidenceFingerprint: graph.artifactFingerprint, passed: exposure.arm === "candidate", criticalFailure: exposure.arm === "baseline",
        costMicrousd: 100, latencyMs: 50 });
      assert.equal(first.systemRunId, graph.systemRunId);
      if (!accepted.length) {
        const wouldReplace = await saveGraph(exposure);
        assert.equal((await step("system-outcome", wouldReplace)).status, 409);
      }
      accepted.push(graph);
    }
    assert.deepEqual(counts, { baseline: 8, candidate: 8 });
    now = graphDesign.assignmentEndsAt;
    assert.equal((await step("seal")).status, 200);
    now = graphDesign.outcomeEndsAt;
    const analyzed = await step("analyze");
    assert.equal(analyzed.status, 200);
    const graphReport = await analyzed.json();
    assert.equal(verifyPromptExperiment(graphReport).decision, "candidate_eligible");
    assert.equal(graphReport.outcomes.length, 16);
    assert.equal((await step("system-outcome", accepted[0])).status, 200);
    assert.deepEqual((await (await view()).json()).report, graphReport);
    assert.deepEqual(await invoke(cliStatus), { code: 0, value: { ...receipt, status: "prompt_ab_completed",
      reportFingerprint: graphReport.fingerprint, decision: "candidate_eligible" } });
    const cohortFile = join(folder, "cohort.json"), reportFile = join(folder, "report.json");
    assert.deepEqual(await invoke(["seal", "--file", reviewFile, "--out", cohortFile]), { code: 0, value: {
      ...receipt, cohortFingerprint: graphReport.cohort.fingerprint, artifactWrite: "created",
    } });
    assert.deepEqual(await invoke(["analyze", "--file", reviewFile, "--out", reportFile]), { code: 0, value: {
      ...receipt, reportFingerprint: graphReport.fingerprint, decision: graphReport.decision, artifactWrite: "created",
    } });
    assert.deepEqual(JSON.parse(await readFile(cohortFile)), graphReport.cohort);
    assert.deepEqual(JSON.parse(await readFile(reportFile)), graphReport);

    const round = { experimentId: graphDesign.id, reportFingerprint: graphReport.fingerprint };
    const next = { campaignId: "graph-successor", driverSha256: successorDriverSha256, plan: successorDraft, history: [round] };
    const beforeContinuation = structuredClone(state);
    assert.equal((await step("continue", { ...next, history: [{ ...round, systemEvidence: {} }] })).status, 422);
    assert.equal((await step("continue", { ...next, history: [{ ...round, study }] })).status, 422);
    studyView.state = "selected";
    assert.equal((await step("continue", next)).status, 409);
    studyView.state = "completed";
    const removed = accepted[0].systemRunId;
    const savedArchive = systemRuns.get(removed);
    systemRuns.delete(removed);
    assert.equal((await step("continue", next)).status, 404);
    systemRuns.set(removed, savedArchive);
    await writeFile(inputFile, JSON.stringify(next));
    const nextRound = ["continue", "--experiment-id", graphDesign.id, "--file", inputFile, "--out", continuationFile];
    const prepared = await invoke(nextRound);
    assert.equal(prepared.code, 0, JSON.stringify(prepared.value));
    assert.equal(prepared.value.artifactWrite, "created");
    assert.equal((await stat(continuationFile)).mode & 0o777, 0o600);
    const proof = JSON.parse(await readFile(continuationFile));
    const { systemEvidence, ...rest } = proof.history[0];
    assert.equal(rest.reportFingerprint, graphReport.fingerprint);
    assert.deepEqual(rest.study, study);
    assert.deepEqual(verifyPromptExperimentSystemEvidence({
      report: graphReport, reportFingerprint: graphReport.fingerprint, ...systemEvidence,
    }), { verified: true, fingerprint: graphReport.fingerprint, decision: "candidate_eligible", verifiedGraphOutcomes: 16 });
    const replay = proof => spawnSync(process.execPath, [fileURLToPath(file("apps/cli/bin/open-evals.mjs")), "system", "experiment-continue", "-"],
      { input: JSON.stringify(proof), encoding: "utf8", timeout: 8000 });
    assert.notEqual(replay({ ...proof, history: [rest] }).status, 0);
    const local = replay(proof);
    assert.equal(local.status, 0, local.stderr);
    const successor = { ...JSON.parse(local.stdout), proof };
    assert.equal(successor.plan.prompts.baseline, candidate.compiledText);
    assert.deepEqual(prepared.value, { experimentId: graphDesign.id, campaignId: next.campaignId,
      bindingFingerprint: successor.reference.bindingFingerprint, artifactWrite: "created" });
    assert.deepEqual(await invoke(nextRound), { code: 0, value: { ...prepared.value, artifactWrite: "unchanged" } });
    const successorRun = await runSuccessor(sub, successor);
    assert.equal(successorRun.result.holdoutBaseline.prompt, candidate.compiledText);
    assert.equal(successorRun.result.holdoutCandidate.prompt, candidate.compiledText + " again");
    assert.equal(successorRun.result.improved, true);
    assert.equal(successorRun.reference.bindingFingerprint, successor.reference.bindingFingerprint);
    assert.deepEqual(state, beforeContinuation);
    assert.equal(invocations, originalCalls);
    assert.equal(studyCalls, initialStudyCalls);
    sub.diagnostic(`CLI plan ${planFingerprint}; stored study ${record.fingerprint}; 16 graph outcomes report ${graphReport.fingerprint}; successor ${successor.reference.bindingFingerprint}; run ${successorRun.fingerprint}`);
  });
});
