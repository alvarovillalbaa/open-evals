import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { delimiter } from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import { extractPortableCli } from "./portable-workspace-cli.mjs";

// Authored, UNRUN T3 owner-SQL checks; no HTTP/Auth/RLS/browser/provider claim.
// Deliberate invocation: node --import tsx --test tests/integration/provided-output-runs.node.mjs
// External setup owns migrations 0001/0002, the database and the exact database COMMENT.
// This file never creates, migrates or drops a database. It has no application URL fallback.
const testCohort = process.env.PROVIDED_OUTPUT_TEST_COHORT;
const customDatasetCohort = testCohort === "open-evals-custom-datasets-20261109";
const httpTargetCohort = testCohort === "open-evals-http-target-runs-20261109";
const DATABASE_MARKER = httpTargetCohort
  ? "open-evals-http-target-runs-20261109-created-disposable-v1"
  : customDatasetCohort
  ? "open-evals-custom-datasets-20261109-created-disposable-v1"
  : "open-evals-provided-output-20261109-created-disposable-v1";
const applicationName = `oe_provided_output_${randomUUID().replaceAll("-", "")}`;
const environmentKeys = ["DATABASE_URL", "POSTGRES_URL", "SUPABASE_DB_URL", "DATABASE_SSL", "SUPABASE_DB_SSL"];
const previousEnvironment = new Map(environmentKeys.map(key => [key, process.env[key]]));
let inspector, Client, connectionString, databaseName, fixture;
let core, custom, store, customStore, service, legacyEngine, stableStringify, stableHash;

function guardedUrl() {
  assert.equal(process.env.PROVIDED_OUTPUT_TEST_ALLOW, "local-disposable", "explicit disposable target required");
  assert.ok(testCohort === undefined || customDatasetCohort || httpTargetCohort, "unknown disposable verification cohort");
  let url;
  try { url = new URL(process.env.PROVIDED_OUTPUT_TEST_DATABASE_URL ?? ""); }
  catch { throw new Error("dedicated test database URL required"); }
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "loopback URL required");
  if (customDatasetCohort || httpTargetCohort) {
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.port, "65432");
    assert.equal(url.username, "postgres");
    assert.match(url.pathname, httpTargetCohort ? /^\/oe_http_eval_test_[0-9]+_[0-9]+$/ : /^\/oe_custom_datasets_test_[0-9]+_[0-9]+$/, "current owned database name required");
  } else {
    assert.match(url.pathname, /^\/oe_provided_output_test_[a-z0-9_]{1,38}$/, "dedicated database name required");
  }
  assert.equal(url.search, "", "connection overrides forbidden"); assert.equal(url.hash, "", "fragments forbidden");
  databaseName = url.pathname.slice(1);
  return url.toString();
}

async function verifyDatabase() {
  const rows = (await inspector.query(`select current_database() as name, shobj_description(d.oid, 'pg_database') as marker,
    pg_get_userbyid(d.datdba) = current_user as owned, host(inet_server_addr()) as address
    from pg_database d where d.datname = current_database()`)).rows;
  assert.equal(rows.length, 1); assert.equal(rows[0].name, databaseName); assert.equal(rows[0].marker, DATABASE_MARKER);
  assert.equal(rows[0].owned, true); assert.ok(["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(rows[0].address), "actual server must be loopback");
  const required = ["users", "workspaces", "workspace_memberships", "datasets", "dataset_versions", "dataset_rows", "eval_sets", "eval_set_versions",
    "eval_items", "eval_item_versions", "eval_set_item_versions", "run_plans", "eval_runs", "run_samples", "eval_results", "gate_results", "audit_events", "workflow_runs"];
  const tables = (await inspector.query("select name, to_regclass('public.' || name)::text as relation from unnest($1::text[]) name", [required])).rows;
  assert.equal(tables.length, required.length); assert.ok(tables.every(row => row.name === row.relation), "externally migrated schema required");
}

function active() { assert.ok(fixture?.created, "owned fixture required"); return fixture; }
const callbacks = { prepare: input => core.prepareProvidedOutputRunRecord(input), validateRecord: value => core.parseProvidedOutputRunRecord(value) };
function save(request, scope = active().scope) { return store.saveProvidedOutputRun(scope, request, callbacks); }
function read(publicRunId, workspaceId = active().scope.workspaceId) { return store.getProvidedOutputRun(workspaceId, publicRunId, callbacks.validateRecord); }
function rejected(status, code) {
  return error => { assert.equal(error.status, status); if (code) assert.equal(error.code, code); return true; };
}
async function profileCounts() {
  return (await inspector.query(`select
    (select count(*) from run_plans where workspace_id = any($1::text[])) as plans,
    (select count(*) from eval_runs where workspace_id = any($1::text[])) as runs,
    (select count(*) from run_samples s join eval_runs r on r.id = s.eval_run_id where r.workspace_id = any($1::text[])) as samples,
    (select count(*) from eval_results x join eval_runs r on r.id = x.eval_run_id where r.workspace_id = any($1::text[])) as results,
    (select count(*) from gate_results g join eval_runs r on r.id = g.eval_run_id where r.workspace_id = any($1::text[])) as gates,
    (select count(*) from audit_events where workspace_id = any($1::text[]) and action = 'provided_output.run.saved') as audits`, [active().workspaceIds])).rows[0];
}
const emptyCounts = { plans: "0", runs: "0", samples: "0", results: "0", gates: "0", audits: "0" };
const json = value => JSON.parse(JSON.stringify(value));

async function seedDataset({ count = 2, scope = active().scope, rowKeys, nullable = false } = {}) {
  const id = `po_dataset_${randomUUID()}`, versionId = `po_version_${randomUUID()}`;
  const rows = Array.from({ length: count }, (_, index) => ({ id: `po_row_${randomUUID()}`, rowKey: rowKeys?.[index] ?? String(index).padStart(3, "0") }));
  await inspector.query("begin");
  try {
    await inspector.query("insert into datasets (id, workspace_id, name, kind) values ($1, $2, $3, 'user')", [id, scope.workspaceId, `${applicationName}:${id}`]);
    await inspector.query("insert into dataset_versions (id, dataset_id, version, fingerprint, created_at) values ($1, $2, 7, $3, '2026-11-09T00:00:00.000Z')",
      [versionId, id, "authored-legacy-declared-fingerprint"]);
    for (const [index, row] of rows.entries()) await inspector.query(`insert into dataset_rows
      (id, dataset_version_id, row_key, input, expected_output, context, history, trace_fixture, metadata, review_status)
      values ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, 'reviewed')`,
    [row.id, versionId, row.rowKey, JSON.stringify({ prompt: `Authored input ${index}` }), JSON.stringify("APPROVED reference"),
      nullable ? index === 0 ? null : "null" : JSON.stringify({ context: index }), JSON.stringify([`History ${index}`]),
      JSON.stringify({ fixture: index }), JSON.stringify({ cohort: applicationName })]);
    await inspector.query("commit");
  } catch (error) { await inspector.query("rollback"); throw error; }
  return { id, versionId, rows };
}
async function seedCustom({ scope = active().scope, setId = randomUUID(), version = 1, expectedVersionId = null, contains = "APPROVED", threshold = 50 } = {}) {
  const prepared = custom.prepareCustomEvalSet({ schemaVersion: "custom-eval-set-draft-v1", setId, versionId: randomUUID(), version,
    expectedVersionId, name: "Authored saved response check", contains, datasetPassRateThreshold: threshold });
  return { prepared, saved: await customStore.saveCustomEvalSet(scope, prepared) };
}
async function selection({ dataset, customVersion, scope = active().scope } = {}) {
  const d = dataset ?? await seedDataset({ scope }), c = customVersion ?? (await seedCustom({ scope })).saved.version.id;
  return { dataset: d, evalSetVersionId: c, scope };
}
async function preview(selected, { runId = randomUUID(), output = "APPROVED actual response", outputs } = {}) {
  const inputs = await store.getProvidedOutputInputs(selected.scope.workspaceId, { datasetVersionId: selected.dataset.versionId, evalSetVersionId: selected.evalSetVersionId });
  assert.ok(inputs);
  const draft = core.prepareProvidedOutputRunDraft({ schemaVersion: "provided-output-run-draft-v1", runId,
    datasetVersionId: selected.dataset.versionId, evalSetVersionId: selected.evalSetVersionId,
    outputs: outputs ?? inputs.dataset.rows.map(row => ({ rowId: row.id, output })) });
  const plan = core.resolveProvidedOutputRun({ workspaceId: selected.scope.workspaceId, draft, ...inputs });
  return { inputs, plan, request: core.prepareProvidedOutputRunRequest({ schemaVersion: "provided-output-run-request-v1", draft, expectedPlanFingerprint: plan.fingerprint }) };
}

async function cleanupFixture() {
  if (!fixture?.created) return;
  await verifyDatabase();
  const f = fixture;
  const workspaces = (await inspector.query("select id, name from workspaces where id = any($1::text[]) order by id", [f.workspaceIds])).rows;
  assert.equal(workspaces.length, 2);
  for (const row of workspaces) assert.equal(row.name, `${applicationName}:${row.id}`, "foreign workspace must not be removed");
  const users = (await inspector.query("select id, email, name from users where id = any($1::text[])", [f.actorIds])).rows;
  assert.equal(users.length, 2);
  for (const user of users) { assert.equal(user.email, `${user.id}@provided-output.invalid`); assert.equal(user.name, applicationName); }
  await inspector.query("begin");
  try {
    await inspector.query("delete from eval_runs where workspace_id = any($1::text[])", [f.workspaceIds]);
    await inspector.query("delete from run_plans where workspace_id = any($1::text[])", [f.workspaceIds]);
    await inspector.query("delete from datasets where workspace_id = any($1::text[])", [f.workspaceIds]);
    await inspector.query("delete from eval_sets where workspace_id = any($1::text[])", [f.workspaceIds]);
    await inspector.query("delete from eval_items where workspace_id = any($1::text[])", [f.workspaceIds]);
    await inspector.query("delete from audit_events where workspace_id = any($1::text[])", [f.workspaceIds]);
    assert.deepEqual(await profileCounts(), emptyCounts);
    await inspector.query("delete from workspaces where id = any($1::text[])", [f.workspaceIds]);
    await inspector.query("delete from users where id = any($1::text[])", [f.actorIds]);
    assert.equal((await inspector.query("select id from workspaces where id = any($1::text[])", [f.workspaceIds])).rowCount, 0);
    assert.equal((await inspector.query("select id from users where id = any($1::text[])", [f.actorIds])).rowCount, 0);
    await inspector.query("commit"); fixture = undefined;
  } catch (error) { await inspector.query("rollback"); throw error; }
}

describe("provided-output persistence [tier3; authored UNRUN]", { concurrency: false, timeout: 240_000 }, () => {
  before(async () => {
    connectionString = guardedUrl();
    ({ Client } = createRequire(new URL("../../packages/db/package.json", import.meta.url))("pg"));
    inspector = new Client({ connectionString, ssl: false, application_name: `${applicationName}_inspector`,
      connectionTimeoutMillis: 5_000, statement_timeout: 15_000, query_timeout: 17_000 });
    await inspector.connect(); await verifyDatabase();
    for (const key of environmentKeys) delete process.env[key];
    const storeUrl = new URL(connectionString);
    storeUrl.searchParams.set("application_name", applicationName);
    storeUrl.searchParams.set("options", "-c statement_timeout=15000 -c lock_timeout=10000");
    process.env.DATABASE_URL = storeUrl.toString();
    core = await import("../../packages/core/src/provided-output-runs.ts");
    custom = await import("../../packages/core/src/custom-evals.ts");
    ({ stableStringify, stableHash } = await import("../../packages/core/src/hash.ts"));
    legacyEngine = await import("../../packages/core/src/eval-engine.ts");
    customStore = await import("../../packages/db/src/custom-evals.ts");
    store = await import("../../packages/db/src/provided-output-runs.ts");
    service = await import("../../packages/db/src/service.ts");
  });
  beforeEach(async () => {
    await verifyDatabase();
    const workspaceIds = [randomUUID(), randomUUID()], actorIds = [randomUUID(), randomUUID()];
    fixture = { workspaceIds, actorIds, scope: { workspaceId: workspaceIds[0], actorId: actorIds[0] },
      foreignScope: { workspaceId: workspaceIds[1], actorId: actorIds[1] }, created: false };
    await inspector.query("begin");
    try {
      for (const [index, id] of workspaceIds.entries()) {
        await inspector.query("insert into users (id, email, name) values ($1, $2, $3)", [actorIds[index], `${actorIds[index]}@provided-output.invalid`, applicationName]);
        await inspector.query("insert into workspaces (id, name, mode) values ($1, $2, 'local')", [id, `${applicationName}:${id}`]);
        await inspector.query("insert into workspace_memberships (workspace_id, user_id, role) values ($1, $2, 'owner')", [id, actorIds[index]]);
      }
      await inspector.query("commit"); fixture.created = true;
    } catch (error) { await inspector.query("rollback"); throw error; }
  });
  afterEach(cleanupFixture);
  after(async () => {
    try { await cleanupFixture(); }
    finally {
      for (const [key, value] of previousEnvironment) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      await inspector?.end();
    }
  });

  test("PO-PG01 scoped catalogues and exact saved custom versions work beyond the latest twenty", async () => {
    const d = await seedDataset(), setId = randomUUID(), versions = [];
    let parent = null;
    for (let version = 1; version <= 21; version++) {
      const value = await seedCustom({ setId, version, expectedVersionId: parent, contains: `APPROVED_${version}` });
      versions.push(value.saved.version); parent = value.saved.version.id;
    }
    const recent = await customStore.getCustomEvalSet(active().scope.workspaceId, setId);
    assert.equal(recent.hasMore, true); assert.equal(recent.versions.some(version => version.id === versions[0].id), false);
    const exact = await store.getProvidedOutputInputs(active().scope.workspaceId, { datasetVersionId: d.versionId, evalSetVersionId: versions[0].id });
    assert.deepEqual(exact.evalSet.contract, versions[0].contract); assert.equal(exact.evalSet.members[0].position, 0);
    const catalog = await store.listProvidedOutputSources(active().scope.workspaceId);
    assert.equal(catalog.datasets.some(row => row.versionId === d.versionId), true);
    assert.equal(catalog.evalSets.some(row => row.versionId === versions[0].id), true);
    assert.equal(catalog.datasetsHasMore, false); assert.equal(catalog.evalSetsHasMore, false);
    assert.deepEqual(await store.listProvidedOutputSources(active().foreignScope.workspaceId), { datasets: [], evalSets: [], datasetsHasMore: false, evalSetsHasMore: false });
    assert.deepEqual(await profileCounts(), emptyCounts);
  });

  test("PO-PG02 complete ordered snapshots preserve SQL absence, JSON null and every source field", async () => {
    const selected = await selection({ dataset: await seedDataset({ rowKeys: ["😀", "\ue000"], nullable: true }) });
    const p = await preview(selected), rows = p.inputs.dataset.rows;
    assert.deepEqual(rows.map(row => row.rowKey), ["\ue000", "😀"]);
    assert.deepEqual(rows[0].context, { present: true, value: null }); assert.deepEqual(rows[1].context, { present: false, value: null });
    assert.equal(rows[0].expectedOutput.value, "APPROVED reference"); assert.ok(rows[0].history.present && rows[0].traceFixture.present);
    assert.equal(rows[0].metadata.cohort, applicationName); assert.equal(rows[0].reviewStatus, "reviewed");
    assert.deepEqual(json(core.parseProvidedOutputDatasetSnapshot(p.inputs.dataset)), p.inputs.dataset);
    assert.equal(p.plan.sampleManifest.rows[0].sourceId, rows[0].id);
    await inspector.query("update dataset_rows set metadata = metadata || '{\"changed\":true}'::jsonb where id = $1", [rows[0].id]);
    const changed = await preview(selected, { runId: p.request.draft.runId });
    assert.notEqual(changed.plan.datasetFingerprint, p.plan.datasetFingerprint); assert.notEqual(changed.plan.fingerprint, p.plan.fingerprint);
  });

  test("PO-PG03 empty actual responses never fall back to saved expected answers and missing coverage writes nothing", async () => {
    const selected = await selection(), p = await preview(selected, { output: "" });
    const saved = await save(p.request);
    assert.equal(saved.record.execution.results.every(result => result.fields[0].value === false), true);
    assert.equal(saved.record.execution.gates.find(gate => gate.level === "run").passed, false);
    const actualPlan = (await inspector.query("select workspace_id, fingerprint, resolved_plan from run_plans where id = $1", [saved.record.plan.id])).rows[0];
    assert.equal(actualPlan.workspace_id, active().scope.workspaceId); assert.equal(actualPlan.fingerprint, saved.record.plan.fingerprint);
    assert.deepEqual(actualPlan.resolved_plan, json(saved.record));
    const actualRun = (await inspector.query("select workspace_id, run_plan_id, status, idempotency_key from eval_runs where id = $1", [saved.record.plan.runId])).rows[0];
    assert.deepEqual(actualRun, { workspace_id: active().scope.workspaceId, run_plan_id: saved.record.plan.id,
      status: "completed", idempotency_key: `provided-output-run-v1:${p.request.draft.runId}` });
    const actualResults = (await inspector.query("select id, original_output, normalized_fields from eval_results where eval_run_id = $1 order by id", [saved.record.plan.runId])).rows;
    assert.deepEqual(actualResults, saved.record.execution.results.map(result => ({ id: result.id, original_output: result.originalOutput,
      normalized_fields: result.fields })).sort((a, b) => a.id.localeCompare(b.id)));
    const actualGates = (await inspector.query("select id, level, scope_id, to_jsonb(score) as score, passed, decision, formula, reasons, fingerprint from gate_results where eval_run_id = $1 order by id", [saved.record.plan.runId])).rows;
    assert.deepEqual(actualGates, saved.record.execution.gates.map(gate => ({ id: gate.id, level: gate.level, scope_id: gate.scopeId,
      score: gate.score, passed: gate.passed, decision: gate.decision, formula: gate.formula, reasons: gate.reasons,
      fingerprint: gate.fingerprint })).sort((a, b) => a.id.localeCompare(b.id)));
    const audits = (await inspector.query("select actor_user_id, resource_type, resource_id, metadata, metadata_hash from audit_events where workspace_id = $1 and action = 'provided_output.run.saved'", [active().scope.workspaceId])).rows;
    const metadata = { publicRunId: p.request.draft.runId, runId: saved.record.plan.runId, planId: saved.record.plan.id,
      requestFingerprint: saved.record.requestFingerprint, planFingerprint: saved.record.plan.fingerprint, recordFingerprint: saved.record.fingerprint };
    assert.deepEqual(audits, [{ actor_user_id: active().scope.actorId, resource_type: "provided_output_run", resource_id: saved.record.plan.runId,
      metadata, metadata_hash: stableHash(metadata, 64) }]);
    assert.equal(JSON.stringify(audits).includes("APPROVED"), false); assert.equal(JSON.stringify(audits).includes("Authored input"), false);
    const missing = await preview(selected); missing.request.draft.outputs.pop();
    const beforeCounts = await profileCounts();
    await assert.rejects(save(missing.request), rejected(422, "provided_output_coverage_invalid"));
    assert.deepEqual(await profileCounts(), beforeCounts);
  });

  test("PO-PG04 all one hundred rows execute while an overflowing population is refused intact", async () => {
    const selected = await selection({ dataset: await seedDataset({ count: 100 }) }), p = await preview(selected);
    const saved = await save(p.request);
    assert.equal(saved.record.plan.dataset.rows.length, 100); assert.equal(saved.record.execution.results.length, 100);
    assert.equal(saved.record.execution.gates.length, 305);
    assert.deepEqual(await profileCounts(), { plans: "1", runs: "1", samples: "100", results: "100", gates: "305", audits: "1" });
    const overflow = await seedDataset({ count: 101 }), beforeCounts = await profileCounts();
    await assert.rejects(store.getProvidedOutputInputs(active().scope.workspaceId, { datasetVersionId: overflow.versionId, evalSetVersionId: selected.evalSetVersionId }), rejected(422, "provided_output_dataset_size"));
    assert.equal((await inspector.query("select count(*)::int as count from dataset_rows where dataset_version_id = $1", [overflow.versionId])).rows[0].count, 101);
    assert.deepEqual(await profileCounts(), beforeCounts);
  });

  test("PO-PG05 the canonical one-MiB snapshot boundary includes all saved-row structure", async () => {
    const selected = await selection({ dataset: await seedDataset({ count: 1 }) }), initial = await preview(selected);
    const proposed = structuredClone(initial.inputs.dataset); proposed.rows[0].input = "";
    const capacity = 1_048_576 - Buffer.byteLength(stableStringify(proposed)); assert.ok(capacity > 0);
    await inspector.query("update dataset_rows set input = to_jsonb($2::text) where id = $1", [proposed.rows[0].id, "x".repeat(capacity)]);
    const boundary = await preview(selected); assert.equal(Buffer.byteLength(stableStringify(boundary.inputs.dataset)), 1_048_576);
    assert.equal((await save(boundary.request)).record.plan.datasetFingerprint, boundary.plan.datasetFingerprint);
    const beforeCounts = await profileCounts();
    await inspector.query("update dataset_rows set input = to_jsonb($2::text) where id = $1", [proposed.rows[0].id, "x".repeat(capacity + 1)]);
    await assert.rejects(store.getProvidedOutputInputs(active().scope.workspaceId, { datasetVersionId: selected.dataset.versionId, evalSetVersionId: selected.evalSetVersionId }), rejected(422));
    assert.deepEqual(await profileCounts(), beforeCounts);
  });

  test("PO-PG06 exact lost-response retries replay one frozen record after source mutation and deletion", async () => {
    const selected = await selection(), p = await preview(selected), first = await save(p.request), beforeCounts = await profileCounts();
    await inspector.query("update dataset_rows set input = '{\"changed\":true}'::jsonb where dataset_version_id = $1", [selected.dataset.versionId]);
    await inspector.query("delete from datasets where id = $1", [selected.dataset.id]);
    await inspector.query("delete from eval_sets where id = $1", [first.record.plan.evalSet.contract.setId]);
    const replay = await save(p.request, { ...active().scope, actorId: active().foreignScope.actorId });
    assert.equal(replay.replayed, true); assert.deepEqual(replay.record, first.record);
    assert.deepEqual(await read(p.request.draft.runId), first.record); assert.deepEqual(await profileCounts(), beforeCounts);
    const listed = await store.listProvidedOutputRuns(active().scope.workspaceId, callbacks.validateRecord);
    assert.equal(listed.runs.length, 1); assert.equal(listed.runs[0].runId, p.request.draft.runId); assert.equal(listed.hasMore, false);
  });

  test("PO-PG07 a changed request cannot reuse a committed public run identity", async () => {
    const selected = await selection(), p = await preview(selected), first = await save(p.request), beforeCounts = await profileCounts();
    const changed = await preview(selected, { runId: p.request.draft.runId, output: "DIFFERENT actual response" });
    await assert.rejects(save(changed.request), rejected(409, "provided_output_storage_conflict"));
    assert.deepEqual(await read(p.request.draft.runId), first.record); assert.deepEqual(await profileCounts(), beforeCounts);
  });

  test("PO-PG08 preview drift in saved sources refuses a new run without writing its old plan", async () => {
    const selected = await selection(), p = await preview(selected);
    await inspector.query("update dataset_rows set history = '[\"changed history\"]'::jsonb where id = $1", [selected.dataset.rows[0].id]);
    await assert.rejects(save(p.request), rejected(409, "provided_output_preview_changed"));
    assert.equal(await read(p.request.draft.runId), undefined); assert.deepEqual(await profileCounts(), emptyCounts);
    const reviewed = await preview(selected, { runId: p.request.draft.runId });
    assert.equal((await save(reviewed.request)).replayed, false);
  });

  test("PO-PG09 workspace-bound source selection, public IDs and retrieval never adopt foreign data", async () => {
    const selected = await selection(), p = await preview(selected), first = await save(p.request);
    const foreign = active().foreignScope;
    assert.equal(await read(p.request.draft.runId, foreign.workspaceId), undefined);
    assert.equal(await store.getProvidedOutputInputs(foreign.workspaceId, { datasetVersionId: selected.dataset.versionId, evalSetVersionId: selected.evalSetVersionId }), undefined);
    await assert.rejects(save(p.request, foreign), rejected(404, "provided_output_not_found"));
    const foreignSelection = await selection({ scope: foreign }), other = await preview(foreignSelection, { runId: p.request.draft.runId });
    const second = await save(other.request, foreign);
    assert.notEqual(second.record.plan.id, first.record.plan.id); assert.notEqual(second.record.plan.runId, first.record.plan.runId);
    assert.deepEqual(await read(p.request.draft.runId), first.record);
    assert.deepEqual(await read(p.request.draft.runId, foreign.workspaceId), second.record);
  });

  test("PO-PG10 exact JSONB numeric value loss is refused before hashing or persistence", async () => {
    const selected = await selection(), rowId = selected.dataset.rows[0].id;
    for (const raw of ['{"nested":{"unsafe":9007199254740993}}', '{"nested":{"close":0.10000000000000001}}', '{"nested":{"tiny":1e-1000}}']) {
      await inspector.query("update dataset_rows set input = $2::jsonb where id = $1", [rowId, raw]);
      const stored = (await inspector.query("select input::text as raw from dataset_rows where id = $1", [rowId])).rows[0].raw;
      await assert.rejects(store.getProvidedOutputInputs(active().scope.workspaceId, { datasetVersionId: selected.dataset.versionId, evalSetVersionId: selected.evalSetVersionId }), rejected(422, "provided_output_dataset_precision"));
      assert.equal((await inspector.query("select input::text as raw from dataset_rows where id = $1", [rowId])).rows[0].raw, stored);
      assert.deepEqual(await profileCounts(), emptyCounts);
    }
    await inspector.query("update dataset_rows set input = '{\"equivalent\":2.0}'::jsonb where id = $1", [rowId]);
    assert.equal((await preview(selected)).inputs.dataset.rows.find(row => row.id === rowId).input.equivalent, 2);
  });

  test("PO-PG11 corrupt plan, sample, result, gate and audit projections fail closed without repair", async () => {
    const p = await preview(await selection()), saved = await save(p.request), runId = saved.record.plan.runId;
    const beforeCounts = await profileCounts();
    const mutations = [
      async () => { const original = (await inspector.query("select resolved_plan from run_plans where id = $1", [saved.record.plan.id])).rows[0].resolved_plan;
        const altered = structuredClone(original); altered.requestFingerprint = "0".repeat(64);
        await inspector.query("update run_plans set resolved_plan = $2::jsonb where id = $1", [saved.record.plan.id, JSON.stringify(altered)]);
        return () => inspector.query("update run_plans set resolved_plan = $2::jsonb where id = $1", [saved.record.plan.id, JSON.stringify(original)]); },
      async () => { const row = (await inspector.query("select id, snapshot_hash from run_samples where eval_run_id = $1 order by id limit 1", [runId])).rows[0];
        await inspector.query("update run_samples set snapshot_hash = $2 where id = $1", [row.id, "0".repeat(64)]);
        return () => inspector.query("update run_samples set snapshot_hash = $2 where id = $1", [row.id, row.snapshot_hash]); },
      async () => { const row = (await inspector.query("select id, normalized_fields from eval_results where eval_run_id = $1 order by id limit 1", [runId])).rows[0];
        await inspector.query("update eval_results set normalized_fields = '[]'::jsonb where id = $1", [row.id]);
        return () => inspector.query("update eval_results set normalized_fields = $2::jsonb where id = $1", [row.id, JSON.stringify(row.normalized_fields)]); },
      async () => { const row = (await inspector.query("select id, passed from gate_results where eval_run_id = $1 and level = 'run'", [runId])).rows[0];
        await inspector.query("update gate_results set passed = not passed where id = $1", [row.id]);
        return () => inspector.query("update gate_results set passed = $2 where id = $1", [row.id, row.passed]); },
      async () => { const row = (await inspector.query("select id, metadata_hash from audit_events where workspace_id = $1 and action = 'provided_output.run.saved'", [active().scope.workspaceId])).rows[0];
        await inspector.query("update audit_events set metadata_hash = $2 where id = $1", [row.id, "0".repeat(64)]);
        return () => inspector.query("update audit_events set metadata_hash = $2 where id = $1", [row.id, row.metadata_hash]); }
    ];
    for (const mutate of mutations) {
      const restore = await mutate();
      try { await assert.rejects(read(p.request.draft.runId), rejected(409, "provided_output_storage_conflict"));
        await assert.rejects(save(p.request), rejected(409, "provided_output_storage_conflict")); assert.deepEqual(await profileCounts(), beforeCounts); }
      finally { await restore(); }
      assert.deepEqual(await read(p.request.draft.runId), saved.record);
    }
  });

  test("PO-PG12 legacy readers hide private envelopes and legacy writers cannot alter profile identities", async () => {
    const p = await preview(await selection()), saved = await save(p.request), beforeCounts = await profileCounts();
    assert.deepEqual(await service.listRunBatches(active().scope.workspaceId), []);
    assert.equal(await service.getRunBatch(active().scope.workspaceId, saved.record.plan.id), undefined);
    const makeLegacy = () => {
      const plan = legacyEngine.resolveRunPlan({ id: `legacy_${randomUUID()}`, targetId: "authored-legacy-target", targetKind: "provided_output",
        rows: [{ id: `legacy-row-${randomUUID()}`, input: "authored", output: "APPROVED", metadata: {}, reviewStatus: "reviewed" }], evalSet: p.inputs.evalSet.contract });
      const results = plan.sampleManifest.rows.map(sample => legacyEngine.runDeterministicEval(p.inputs.evalSet.contract.itemVersions[0].item, sample));
      return { plan, results, gates: legacyEngine.evaluateGates(plan.id, p.inputs.evalSet.contract, results) };
    };
    const byId = makeLegacy(); byId.plan.id = saved.record.plan.id;
    const byHash = makeLegacy(); byHash.plan.planFingerprint = saved.record.plan.fingerprint;
    const byKey = makeLegacy(); byKey.idempotencyKey = `provided-output-run-v1:${p.request.draft.runId}`;
    const byMarker = makeLegacy(); byMarker.plan.schemaVersion = "provided-output-run-record-v1";
    for (const input of [byId, byHash, byKey, byMarker]) await assert.rejects(service.persistEvalRun(active().scope.workspaceId, input),
      error => { assert.equal(error.status, 409); assert.equal(error.message, "provided_output_legacy_collision"); return true; });
    await assert.rejects(service.persistEvalRun(active().foreignScope.workspaceId, byHash), error => {
      assert.equal(error.status, 409); assert.equal(error.message, "provided_output_legacy_collision"); return true;
    });
    assert.deepEqual(await read(p.request.draft.runId), saved.record); assert.deepEqual(await profileCounts(), beforeCounts);
  });

  test("engine profile preserves Python bytes and reserves its workspace identities", async () => {
    const engine = await import("../../packages/db/src/engine-runs.ts");
    const sets = await import("../../packages/db/src/engine-eval-sets.ts");
    const { prepareWorkspaceEngineDraft, buildWorkspaceEnginePlan, prepareEngineEvalSetDraft, prepareEngineEvalSetDefinition } =
      await import("../../packages/core/src/workspace-engine-run.ts");
    const { scope, foreignScope } = active();
    const dataset = await seedDataset();
    await inspector.query("update datasets set kind = 'golden' where id = $1 and workspace_id = $2", [dataset.id, scope.workspaceId]);
    await inspector.query("update dataset_rows set review_status = 'golden', trace_fixture = null where dataset_version_id = $1", [dataset.versionId]);
    const id = randomUUID();
    const setDraft = prepareEngineEvalSetDraft({ schemaVersion: "workspace-engine-eval-set-draft-v1",
      setId: randomUUID(), versionId: randomUUID(), expectedVersionId: null, name: "golden-confirmation",
      threshold: 80, evaluators: [{ name: "wording", metric_id: "rouge_l", threshold: 90 }] });
    const python = (command, input) => spawnSync(process.env.OPEN_EVALS_PYTHON ?? "python3", ["-B", "-m", "open_evals_engine", command, "-"], {
      env: { PYTHONPATH: fileURLToPath(new URL("../../python/open_evals_engine/src", import.meta.url)),
        PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: "1" }, input: JSON.stringify(input), encoding: "utf8", timeout: 15_000,
    });
    const admission = python("validate-evaluators", { evaluators: setDraft.evaluators });
    assert.equal(admission.status, 0, admission.stderr);
    const definition = prepareEngineEvalSetDefinition(admission.stdout, setDraft);
    const [first, retry] = await Promise.all([1, 2].map(() => sets.saveWorkspaceEngineEvalSet(scope, {
      setId: setDraft.setId, versionId: setDraft.versionId, expectedVersionId: null, name: setDraft.name,
      requestFingerprint: stableHash(setDraft, 64), definitionJson: stableStringify(definition),
    })));
    assert.deepEqual([first.replayed, retry.replayed].sort(), [false, true]);
    assert.equal(await sets.getWorkspaceEngineEvalSetVersion(foreignScope.workspaceId, setDraft.setId, setDraft.versionId), undefined);
    assert.deepEqual((await service.listScenarios(scope.workspaceId)).evalSets, []);
    const ref = { setId: setDraft.setId, versionId: setDraft.versionId, fingerprint: first.record.fingerprint };
    const draft = prepareWorkspaceEngineDraft({ schemaVersion: "workspace-engine-run-request-v2",
      runId: id, datasetVersionId: dataset.versionId, evalSetVersion: ref,
      outputs: dataset.rows.map(row => ({ rowId: row.id, output: "APPROVED reference" })) });
    const source = await engine.getWorkspaceEngineDataset(scope.workspaceId, dataset.versionId);
    assert.ok(source);
    const plan = buildWorkspaceEnginePlan(draft, source.snapshot, definition);
    const local = python("run", plan);
    assert.equal(local.status, 0, local.stderr);
    const receipt = { requestFingerprint: stableHash(draft, 64), datasetVersionId: dataset.versionId,
      datasetSnapshotFingerprint: source.fingerprint, artifactJson: local.stdout };
    const saves = await Promise.all([engine.saveWorkspaceEngineRun(scope, id, receipt, ref), engine.saveWorkspaceEngineRun(scope, id, receipt, ref)]);
    assert.deepEqual(saves.map(row => row.replayed).sort(), [false, true]);
    assert.equal((await engine.getWorkspaceEngineRun(scope.workspaceId, id)).artifactJson, local.stdout);
    assert.equal(await engine.getWorkspaceEngineRun(foreignScope.workspaceId, id), undefined);
    const stored = (await inspector.query("select id, fingerprint from run_plans where workspace_id = $1", [scope.workspaceId])).rows[0];
    assert.equal(await service.getRunBatch(scope.workspaceId, stored.id), undefined);
    assert.deepEqual(await service.listRunBatches(scope.workspaceId), []);
    const legacy = { plan: { id: randomUUID(), planFingerprint: stored.fingerprint, sampleManifest: { rows: [] } }, results: [], gates: [] };
    await assert.rejects(service.persistEvalRun(foreignScope.workspaceId, legacy), error => error.status === 409);
    await inspector.query("update run_plans set resolved_plan = jsonb_set(resolved_plan, '{artifactJson}', to_jsonb('changed'::text)) where id = $1", [stored.id]);
    await assert.rejects(engine.getWorkspaceEngineRun(scope.workspaceId, id), error => error.status === 409);
  });

  test("engine source-bound spans retain PostgreSQL provenance and reject a settlement changed during scoring", async t => {
    const engine = await import("../../packages/db/src/engine-runs.ts");
    const systems = await import("../../packages/db/src/system-runs.ts");
    const { prepareWorkspaceSystemCase } = await import("../../packages/core/src/workspace-system-run.ts");
    const { projectSystemToolTrace, readSystemPlan, runSystemArtifact, systemBindingReference } =
      await import("../../packages/core/src/system-run.ts");
    const { createWorkspaceEngineEvalSet } = await import("../../apps/web/lib/engine-eval-sets.ts");
    const { createWorkspaceEngineRun, verifyWorkspaceEngineRun } = await import("../../apps/web/lib/engine-runs.ts");
    const { scope, foreignScope } = active();
    const auth = { workspaceId: scope.workspaceId, user: { id: scope.actorId } };
    const dataset = await seedDataset();
    await inspector.query("update datasets set kind = 'golden' where id = $1 and workspace_id = $2", [dataset.id, scope.workspaceId]);
    await inspector.query("update dataset_rows set review_status = 'golden', trace_fixture = null where dataset_version_id = $1", [dataset.versionId]);
    const snapshot = await engine.getWorkspaceEngineDataset(scope.workspaceId, dataset.versionId);
    assert.ok(snapshot);
    const graph = readSystemPlan({ schema: "open-evals-system-plan-v3", id: "postgres-span-fixture", concurrency: 1,
      nodes: [{ id: "inspect", kind: "agent", adapter: "fixture", provider: "test", model: "fixture",
        instructions: "Inspect the fixture", dependsOn: [], reads: [], receiveInput: true, output: { type: "string" },
        toolEvidence: { argumentPaths: [] } }],
      outputs: ["inspect"], checks: [{ id: "lookup", kind: "tool_count", node: "inspect", severity: "required",
        tool: "lookup_status", minimum: 1, maximum: 1 }],
    });
    const driverPin = "e".repeat(64), reference = systemBindingReference(graph, driverPin);
    const sources = [];
    for (const row of snapshot.snapshot.rows) {
      const draft = { schemaVersion: "workspace-system-run-request-v2", runId: randomUUID(),
        datasetVersionId: dataset.versionId, rowId: row.id, systemId: graph.id,
        bindingFingerprint: reference.bindingFingerprint, expectedInputFingerprint: stableHash(row.input, 64) };
      const claim = await systems.claimWorkspaceSystemRun(scope, {
        runId: draft.runId, datasetVersionId: draft.datasetVersionId, rowId: draft.rowId, requestFingerprint: stableHash(draft, 64),
      }, datasetSnapshot => prepareWorkspaceSystemCase(draft, datasetSnapshot));
      assert.equal(claim.claimed, true);
      const artifact = await runSystemArtifact(graph, driverPin, JSON.parse(claim.workerRequestJson), {
        async invoke({ node }) {
          return { adapter: node.adapter, provider: node.provider, model: node.model, requestId: "fixture-" + row.id,
            output: "private fixture answer",
            toolTrace: projectSystemToolTrace(node, { complete: true, calls: [{ id: "lookup", tool: "lookup_status" }] }) };
        },
      });
      assert.equal(artifact.decision, "pass");
      const settled = await systems.settleWorkspaceSystemRun(scope, draft.runId, claim.claimToken, { artifactJson: JSON.stringify(artifact) });
      assert.equal(settled.state, "completed");
      sources.push({ runId: draft.runId, expectedArtifactFingerprint: artifact.fingerprint });
    }
    const loadSources = workspaceId => systems.getWorkspaceSystemSpanSources(workspaceId, sources.map(source => source.runId),
      dataset.versionId, snapshot.fingerprint);
    assert.deepEqual((await loadSources(scope.workspaceId)).map(row => row.rowId), snapshot.snapshot.rows.map(row => row.id));
    await assert.rejects(loadSources(foreignScope.workspaceId), { status: 404, message: "engine_system_span_source_not_found" });

    const token = "postgres-span-local-fixture-token-not-a-secret";
    const worker = spawn(process.env.OPEN_EVALS_PYTHON ?? "python3", ["-P", "-B", "-m", "open_evals_engine", "serve", "--port", "0"], {
      env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: "1", OPEN_EVALS_ENGINE_TOKEN: token,
        PYTHONPATH: process.env.OPEN_EVALS_TEST_ENGINE_PATH ?? fileURLToPath(new URL("../../python/open_evals_engine/src", import.meta.url)) },
      stdio: ["ignore", "pipe", "ignore"],
    });
    const stopped = once(worker, "exit");
    t.after(async () => { if (worker.exitCode === null && worker.signalCode === null) worker.kill(); await stopped; });
    const [ready] = await Promise.race([once(worker.stdout, "data", { signal: AbortSignal.timeout(5_000) }),
      stopped.then(() => { throw new Error("engine worker exited before startup"); })]);
    const address = /127\.0\.0\.1:\d+/.exec(String(ready))?.[0];
    assert.ok(address);
    const previous = new Map(["OPEN_EVALS_ENGINE_ORIGIN", "OPEN_EVALS_ENGINE_TOKEN"].map(key => [key, process.env[key]]));
    Object.assign(process.env, { OPEN_EVALS_ENGINE_ORIGIN: "http://" + address, OPEN_EVALS_ENGINE_TOKEN: token });
    t.after(() => { for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
    const post = (path, body) => new Request("http://localhost/api/v1/" + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const setId = randomUUID(), versionId = randomUUID(), runId = randomUUID();
    const set = await createWorkspaceEngineEvalSet(auth, post("engine-eval-sets", {
      schemaVersion: "workspace-engine-eval-set-draft-v1", setId, versionId, expectedVersionId: null,
      name: "postgres-span", threshold: 100,
      evaluators: [{ name: "lookup", metric_id: "trajectory_tool_used", threshold: 100, params: { tool: "lookup_status" } }],
    }));
    assert.equal(set.status, 201);
    const { version } = await set.json();
    const draft = { schemaVersion: "workspace-engine-run-request-v5", runId, datasetVersionId: dataset.versionId,
      evalSetVersion: { setId, versionId, fingerprint: version.fingerprint },
      unit: { kind: "trace_span", selector: { start_event_id: "node" } },
      systemSource: { nodeId: "inspect", runs: sources } };
    const run = value => createWorkspaceEngineRun(auth, post("eval-runs", value));

    const [{ id: workflowId, output }] = (await inspector.query(`select id, output from workflow_runs
      where workspace_id = $1 and workflow_id = 'workspace-system-run-storage-v1' and idempotency_key = $2`,
    [scope.workspaceId, "workspace-system-run-v1:" + sources[0].runId])).rows;
    const identity = createHash("sha256").update(JSON.stringify([scope.workspaceId, sources[0].runId])).digest("hex");
    const [{ fingerprint: claimPin }] = (await inspector.query("select fingerprint from run_plans where workspace_id = $1 and id = $2",
      [scope.workspaceId, "workspace_system_plan_" + identity])).rows;
    const digest = text => createHash("sha256").update(text).digest("hex");
    const rewritten = { ...output, artifactJson: output.artifactJson + "\n" };
    rewritten.artifactSha256 = digest(rewritten.artifactJson);
    rewritten.fingerprint = digest(JSON.stringify([claimPin, "completed", rewritten.artifactSha256]));
    const replace = value => inspector.query("update workflow_runs set output = $3::jsonb where workspace_id = $1 and id = $2",
      [scope.workspaceId, workflowId, JSON.stringify(value)]);
    const savedAudits = async () => (await inspector.query(
      "select count(*)::int as count from audit_events where workspace_id = $1 and action = 'engine.run.saved'",
      [scope.workspaceId])).rows[0].count;
    const counts = await profileCounts();
    const audits = await savedAudits();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      const response = await originalFetch(url, options);
      assert.equal(String(url), "http://" + address + "/v1/runs");
      assert.equal(response.status, 200);
      assert.equal((await replace(rewritten)).rowCount, 1);
      return response;
    };
    try {
      await assert.rejects(run(draft), { status: 409, message: "engine_system_span_source_changed" });
      assert.equal(await engine.getWorkspaceEngineRun(scope.workspaceId, runId), undefined);
      assert.deepEqual(await profileCounts(), counts);
      assert.equal(await savedAudits(), audits);
    } finally {
      globalThis.fetch = originalFetch;
      assert.equal((await replace(output)).rowCount, 1);
    }
    const [first, retry] = await Promise.all([run(draft), run({ ...draft, systemSource: { ...draft.systemSource, runs: [...sources].reverse() } })]);
    assert.deepEqual([first.status, retry.status].sort(), [200, 201]);
    const raw = await first.text();
    assert.equal(await retry.text(), raw);
    assert.equal((await engine.getWorkspaceEngineRun(scope.workspaceId, runId)).artifactJson, raw);
    assert.equal(await savedAudits(), audits + 1);
    const saved = JSON.parse(raw);
    assert.equal(saved.decision, "pass");
    assert.deepEqual(saved.plan.rows.map(row => row.observation_provenance.source_artifact_fingerprint),
      sources.map(source => source.expectedArtifactFingerprint));
    const verification = await verifyWorkspaceEngineRun(scope.workspaceId, runId,
      post("engine-runs/" + runId + "/verify", { expectedArtifactFingerprint: saved.fingerprint }));
    assert.deepEqual(await verification.json(), { runId, artifactFingerprint: saved.fingerprint, decision: "pass", verified: true });
  });

  test("engine calibrated release replays PostgreSQL records within the owning workspace", async t => {
    const engine = await import("../../packages/db/src/engine-runs.ts");
    const { prepareWorkspaceEngineDraft, buildWorkspaceEnginePlan } = await import("../../packages/core/src/workspace-engine-run.ts");
    const { compareWorkspaceEngineRuns } = await import("../../apps/web/lib/engine-runs.ts");
    const { scope, foreignScope } = active();
    const dataset = await seedDataset();
    await inspector.query("update datasets set kind = 'golden' where id = $1 and workspace_id = $2", [dataset.id, scope.workspaceId]);
    await inspector.query("update dataset_rows set review_status = 'golden', trace_fixture = null where dataset_version_id = $1", [dataset.versionId]);
    const source = await engine.getWorkspaceEngineDataset(scope.workspaceId, dataset.versionId);
    assert.ok(source);

    const executable = process.env.OPEN_EVALS_PYTHON ?? "python3";
    const token = "postgres-release-comparison-local-fixture-token";
    const env = { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: "1", OPEN_EVALS_ENGINE_TOKEN: token,
      PYTHONPATH: process.env.OPEN_EVALS_TEST_ENGINE_PATH ?? fileURLToPath(new URL("../../python/open_evals_engine/src", import.meta.url)) };
    const command = (name, input, expectedStatus = 0) => {
      const result = spawnSync(executable, ["-P", "-B", "-m", "open_evals_engine", name, "-"], {
        env, input: JSON.stringify(input), encoding: "utf8", timeout: 15_000
      });
      assert.equal(result.status, expectedStatus, result.error?.message ?? result.stderr);
      return result.stdout;
    };
    const target = "golden-confirmation";
    const planArms = {}, readback = {};
    for (const side of ["baseline", "candidate"]) {
      const runId = randomUUID();
      const draft = prepareWorkspaceEngineDraft({ schemaVersion: "workspace-engine-run-request-v1", runId,
        datasetVersionId: dataset.versionId, evalSet: target, threshold: 80,
        evaluators: [{ name: "wording", metric_id: "rouge_l", threshold: 90 }],
        outputs: dataset.rows.map(row => ({ rowId: row.id, output: "APPROVED reference" })) });
      const artifactJson = command("run", buildWorkspaceEnginePlan(draft, source.snapshot));
      await engine.saveWorkspaceEngineRun(scope, runId, { requestFingerprint: stableHash(draft, 64), datasetVersionId: dataset.versionId,
        datasetSnapshotFingerprint: source.fingerprint, artifactJson });
      const saved = await engine.getWorkspaceEngineRun(scope.workspaceId, runId);
      assert.equal(saved?.artifactJson, artifactJson);
      assert.equal(await engine.getWorkspaceEngineRun(foreignScope.workspaceId, runId), undefined);
      readback[side] = JSON.parse(saved.artifactJson);
      planArms[side] = { kind: "engine", run_id: runId, behavior_checksum: stableHash(side, 64), result_fingerprint: readback[side].fingerprint };
    }

    const casePin = "1".repeat(64), beforePin = "2".repeat(64), afterPin = "3".repeat(64);
    const pair = JSON.parse(command("calibration-pair-plan", {
      schema: "open-evals-paired-calibration-protocol-v1", check: "stability", threshold: 5,
      dataset_sha256: "4".repeat(64), rows: { fixture: casePin }, instruments: { baseline: beforePin, candidate: afterPin },
      runs: [{ baseline: "before", candidate: "after" }]
    }));
    const suite = JSON.parse(command("calibration-suite-plan", {
      schema: "open-evals-paired-calibration-suite-plan-v1", target, protocols: { wording: pair.fingerprint }
    }));
    const measures = value => ({ protocol: pair.protocol, protocol_fingerprint: pair.fingerprint, pairs: [{
      baseline: { id: "before", source_sha256: "5".repeat(64), instrument_sha256: beforePin,
        rows: { fixture: { evidence_sha256: casePin, value: 80 } } },
      candidate: { id: "after", source_sha256: stableHash(value, 64), instrument_sha256: afterPin,
        rows: { fixture: { evidence_sha256: casePin, value } } }
    }] });
    const calibrationFor = (value, expected) => {
      const record = JSON.parse(command("calibration-pair-run", measures(value), expected));
      return { plan: suite.plan, plan_fingerprint: suite.fingerprint, results: { wording: { record, fingerprint: record.fingerprint } } };
    };
    const plan = { schema: "open-evals-release-source-plan-v2", target, instrument_commit: "fixture-instrument",
      instrument_checksum: afterPin, absolute_threshold: 80, maximum_regression: 0,
      calibration_plan_fingerprint: suite.fingerprint, ...planArms };

    const worker = spawn(executable, ["-P", "-B", "-m", "open_evals_engine", "serve", "--port", "0"], {
      env, stdio: ["ignore", "pipe", "ignore"]
    });
    const stopped = once(worker, "exit");
    t.after(async () => { if (worker.exitCode === null && worker.signalCode === null) worker.kill(); await stopped; });
    const [ready] = await Promise.race([once(worker.stdout, "data", { signal: AbortSignal.timeout(5_000) }),
      stopped.then(() => { throw new Error("engine worker exited before startup"); })]);
    const address = /127\.0\.0\.1:\d+/.exec(String(ready))?.[0];
    assert.ok(address);
    const oldWorkerEnv = new Map(["OPEN_EVALS_ENGINE_ORIGIN", "OPEN_EVALS_ENGINE_TOKEN"].map(key => [key, process.env[key]]));
    process.env.OPEN_EVALS_ENGINE_ORIGIN = `http://${address}`;
    process.env.OPEN_EVALS_ENGINE_TOKEN = token;
    t.after(() => { for (const [key, value] of oldWorkerEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });

    const state = async () => ({ counts: await profileCounts(), audits: (await inspector.query(
      "select id, action, metadata_hash from audit_events where workspace_id = any($1::text[]) order by id", [active().workspaceIds]
    )).rows });
    const prior = await state();
    const request = calibration => new Request("http://localhost/api/v1/engine-runs/compare", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ plan, calibration })
    });
    for (const [calibration, expected] of [[null, "missing"], [calibrationFor(100, 3), "fail"], [calibrationFor(81, 0), "pass"]]) {
      const response = await compareWorkspaceEngineRuns(scope.workspaceId, request(calibration));
      assert.equal(response.status, 200);
      const receipt = await response.json();
      assert.equal(receipt.comparison.decision, "pass");
      assert.equal(receipt.calibration.decision, expected);
      assert.equal(receipt.decision, expected === "pass" ? "pass" : "fail");
      const cli = JSON.parse(command("release-source-verify", {
        record: receipt, sources: { ...readback, calibration }, expected_plan_fingerprint: stableHash(plan, 64)
      }));
      assert.equal(cli.fingerprint, receipt.fingerprint);
    }
    await assert.rejects(compareWorkspaceEngineRuns(foreignScope.workspaceId, request(null)),
      error => error.status === 404 && error.message === "engine_release_run_not_found");
    assert.deepEqual(await state(), prior);
  });

  test("system claims use one durable dispatch and preserve the worker artifact", async () => {
    const system = await import("../../packages/db/src/system-runs.ts");
    const { prepareWorkspaceSystemCase, readWorkspaceSystemDraft } = await import("../../packages/core/src/workspace-system-run.ts");
    const { readSystemPlan, systemBindingReference, runSystemArtifact } = await import("../../packages/core/src/system-run.ts");
    const { scope, foreignScope } = active();
    const dataset = await seedDataset({ count: 1 });
    await inspector.query("update datasets set kind = 'golden' where workspace_id = $1 and id = $2", [scope.workspaceId, dataset.id]);
    await inspector.query("update dataset_rows set review_status = 'golden' where dataset_version_id = $1", [dataset.versionId]);
    const plan = readSystemPlan({ schema: "open-evals-system-plan-v1", id: "fixture", concurrency: 1,
      nodes: [{ id: "confirm", kind: "agent", adapter: "fixture", provider: "test", model: "fixture",
        instructions: "Confirm the fixture", dependsOn: [], reads: [], receiveInput: true, output: { type: "string" } }], outputs: ["confirm"] });
    const reference = systemBindingReference(plan, "a".repeat(64));
    const request = readWorkspaceSystemDraft({ schemaVersion: "workspace-system-run-request-v1", runId: randomUUID(),
      datasetVersionId: dataset.versionId, rowId: dataset.rows[0].id, systemId: reference.systemId,
      bindingFingerprint: reference.bindingFingerprint });
    const { runId, datasetVersionId, rowId } = request;
    const selection = { runId, datasetVersionId, rowId, requestFingerprint: stableHash(request, 64) };
    const reserve = () => system.claimWorkspaceSystemRun(scope, selection, snapshot => prepareWorkspaceSystemCase(request, snapshot));
    const claims = await Promise.all([reserve(), reserve()]);
    const claimed = claims.find(claim => claim.claimed);
    assert.equal(claims.filter(claim => claim.claimed).length, 1);
    assert.equal(claims.find(claim => !claim.claimed).view.state, "running");
    assert.equal(await system.getWorkspaceSystemRun(foreignScope.workspaceId, runId), undefined);
    const artifact = await runSystemArtifact(plan, reference.driverSha256, JSON.parse(claimed.workerRequestJson), {
      invoke: async ({ node }) => ({ adapter: node.adapter, provider: node.provider, model: node.model, requestId: "local-fixture", output: "confirmed" })
    });
    const artifactJson = JSON.stringify(artifact);
    await assert.rejects(system.settleWorkspaceSystemRun(scope, runId, randomUUID(), { artifactJson }), { status: 409 });
    assert.deepEqual(await system.settleWorkspaceSystemRun(scope, runId, claimed.claimToken, { artifactJson }),
      { state: "completed", artifactJson });
    assert.deepEqual((await reserve()).view, { state: "completed", artifactJson });
    assert.deepEqual(await service.listRunBatches(scope.workspaceId), []);
    const row = (await inspector.query("select id, fingerprint from run_plans where workspace_id = $1", [scope.workspaceId])).rows[0];
    assert.equal(await service.getRunBatch(scope.workspaceId, row.id), undefined);
    const legacy = { plan: { id: randomUUID(), planFingerprint: row.fingerprint, sampleManifest: { rows: [] } }, results: [], gates: [] };
    await assert.rejects(service.persistEvalRun(foreignScope.workspaceId, legacy), { status: 409 });
    await inspector.query(`update workflow_runs set output = jsonb_set(output, '{artifactJson}', to_jsonb('changed'::text))
      where workspace_id = $1`, [scope.workspaceId]);
    await assert.rejects(system.getWorkspaceSystemRun(scope.workspaceId, runId), { status: 409 });
  });

  test("workspace system suites resume on their pinned worker through PostgreSQL without duplicate dispatch", async t => {
    const { createWorkspaceSystemSuite, loadWorkspaceSystemSuite, stepWorkspaceSystemSuite, reportWorkspaceSystemSuite,
      requestWorkspaceSystemSuiteCancellation }
      = await import("../../apps/web/lib/system-suites.ts");
    const { getWorkspaceSystemRun } = await import("../../packages/db/src/system-runs.ts");
    const { readSystemPlan, replaySystemArtifact, systemBindingReference } = await import("../../packages/core/src/system-run.ts");
    const portable = await extractPortableCli(t);
    const fromArchive = name => import(pathToFileURL(portable.file(`open-evals-workers/apps/cli/src/system/${name}.mjs`)));
    const { createSystemWorker } = await fromArchive("server");
    const { attestSystemWorkerSource } = await fromArchive("runtime-identity");
    const manifest = await readFile(portable.file("open-evals-workers/SHA256SUMS"));
    const workerSourceSha256 = createHash("sha256").update(manifest).digest("hex");
    const runtimeIntegrity = await attestSystemWorkerSource(workerSourceSha256);
    const { scope, foreignScope } = active();
    const dataset = await seedDataset({ count: 3 });
    await inspector.query("update datasets set kind = 'golden' where workspace_id = $1 and id = $2", [scope.workspaceId, dataset.id]);
    await inspector.query("update dataset_rows set review_status = 'golden' where dataset_version_id = $1", [dataset.versionId]);

    const plan = readSystemPlan({ schema: "open-evals-system-plan-v2", id: "postgres-suite-fixture", concurrency: 1,
      nodes: [{ id: "confirm", kind: "agent", adapter: "fixture", provider: "test", model: "fixture",
        instructions: "Confirm the fixture", dependsOn: [], reads: [], receiveInput: true, output: { type: "string" } }],
      outputs: ["confirm"], checks: [{ id: "confirmed", kind: "equals", severity: "required",
        source: { kind: "node_output", node: "confirm", path: [] }, expected: "confirmed" }],
    });
    const reference = systemBindingReference(plan, "a".repeat(64));
    const token = "postgres-suite-fixture-worker-token-only";
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    let calls = 0;
    const worker = createSystemWorker({ token, runtimeIntegrity, registry: { get(systemId, bindingFingerprint) {
      assert.equal(systemId, reference.systemId);
      assert.equal(bindingFingerprint, reference.bindingFingerprint);
      return { plan, reference, async driver({ node }) {
        const call = ++calls;
        if (call === 2) started.resolve();
        if (call <= 2) await release.promise;
        return { adapter: node.adapter, provider: node.provider, model: node.model, requestId: "postgres-suite-fixture", output: "confirmed" };
      } };
    } } });
    t.after(async () => {
      release.resolve();
      worker.closeAllConnections();
      if (worker.listening) await new Promise(resolve => worker.close(resolve));
    });
    worker.listen(0, "127.0.0.1");
    await once(worker, "listening");
    const environment = {
      OPEN_EVALS_SYSTEM_ORIGIN: `http://127.0.0.1:${worker.address().port}`, OPEN_EVALS_SYSTEM_TOKEN: token,
      OPEN_EVALS_SYSTEM_GRANTS: JSON.stringify([{ workspaceId: scope.workspaceId,
        systemId: reference.systemId, bindingFingerprint: reference.bindingFingerprint }]),
      OPEN_EVALS_SYSTEM_WORKER_SOURCE_SHA256: workerSourceSha256,
      PYTHONPATH: fileURLToPath(new URL("../../python/open_evals_engine/src", import.meta.url)),
    };
    const previous = new Map(Object.keys(environment).map(key => [key, process.env[key]]));
    Object.assign(process.env, environment);
    t.after(() => {
      for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    });

    const auth = ({ workspaceId, actorId }) => ({ workspaceId, user: { id: actorId } });
    const owner = auth(scope);
    const executionId = randomUUID();
    const base = "http://localhost/api/v1/system-suites";
    const jsonPost = (url, body) => new Request(url, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body) });
    const draft = { schemaVersion: "workspace-system-suite-draft-v2", executionId, maximumInvocations: 3,
      stopPolicy: { batchSize: 2, stopOnUnreachableDataset: true },
      agents: [{ systemId: reference.systemId, bindingFingerprint: reference.bindingFingerprint, riskProfile: "critical_risk",
        evalSetThreshold: 100, datasetPassRateThreshold: 100,
        datasets: [{ id: "golden", datasetVersionId: dataset.versionId, threshold: 100, rowIds: dataset.rows.map(row => row.id) }] }],
      policy: { overallThreshold: 100, ciThreshold: 100, criticalityThresholds: { critical: 100 } } };
    const create = () => createWorkspaceSystemSuite(owner, jsonPost(base, draft)).then(response => response.json());
    const [initial, duplicate] = await Promise.all([create(), create()]);
    assert.deepEqual(duplicate, initial);
    assert.equal(initial.status, "pending");
    assert.equal(initial.workerSourceSha256, workerSourceSha256);
    assert.equal(calls, 0);
    const plans = (await inspector.query(`select status, output->>'fingerprint' as fingerprint,
      (output->>'planJson')::jsonb->>'workerSourceSha256' as manifest from workflow_runs
      where workspace_id = $1 and workflow_id = 'workspace-system-suite-v1' and idempotency_key = $2`,
    [scope.workspaceId, executionId])).rows;
    assert.deepEqual(plans, [{ status: "planned", fingerprint: initial.approvalFingerprint, manifest: workerSourceSha256 }]);
    await assert.rejects(loadWorkspaceSystemSuite(auth(foreignScope), executionId), { status: 404 });
    await assert.rejects(loadWorkspaceSystemSuite(auth({ ...scope, actorId: foreignScope.actorId }), executionId), { status: 404 });

    const step = view => stepWorkspaceSystemSuite(owner, view.executionId, jsonPost(`${base}/${view.executionId}`, {
      expectedApprovalFingerprint: view.approvalFingerprint, expectedCheckpointFingerprint: view.checkpointFingerprint,
    })).then(response => response.json());
    const first = step(initial);
    try {
      await Promise.race([started.promise, first.then(() => assert.fail("Case did not reach the driver"))]);
      assert.equal((await step(initial)).status, "running");
      const running = await inspector.query("select status from eval_runs where workspace_id = $1", [scope.workspaceId]);
      assert.deepEqual(running.rows, [{ status: "running" }, { status: "running" }]);
      assert.equal(calls, 2);
    } finally { release.resolve(); }
    const prefix = await first;
    assert.equal(prefix.observedCases, 2);
    assert.deepEqual(await step(initial), prefix);
    const durableCounts = async () => (await inspector.query(`select
      (select count(*) from eval_runs where workspace_id = $1) as runs,
      (select count(*) from run_plans where workspace_id = $1) as plans,
      (select count(*) from run_samples s join eval_runs r on s.eval_run_id = r.id where r.workspace_id = $1) as samples,
      (select count(*) from workflow_runs where workspace_id = $1) as workflows,
      (select count(*) from audit_events where workspace_id = $1) as audit`, [scope.workspaceId])).rows[0];
    const savedPrefix = await durableCounts();
    process.env.OPEN_EVALS_SYSTEM_WORKER_SOURCE_SHA256 =
      (workerSourceSha256[0] === "0" ? "1" : "0") + workerSourceSha256.slice(1);
    try {
      await assert.rejects(step(prefix), { status: 409, message: "system_suite_worker_source_approval_changed" });
      assert.deepEqual(await durableCounts(), savedPrefix);
      assert.equal(calls, 2);
      assert.deepEqual(await (await loadWorkspaceSystemSuite(owner, executionId)).json(), { plan: initial.plan, ...prefix });
    } finally {
      process.env.OPEN_EVALS_SYSTEM_WORKER_SOURCE_SHA256 = workerSourceSha256;
    }
    const ready = await step(prefix);
    assert.equal(ready.status, "ready");
    assert.equal(ready.observedCases, 3);
    assert.deepEqual(await (await loadWorkspaceSystemSuite(owner, executionId)).json(), { plan: initial.plan, ...ready });
    assert.equal(calls, 3);

    const archived = (await inspector.query(`select output->>'artifactJson' as artifact from workflow_runs
      where workspace_id = $1 and workflow_id = 'workspace-system-run-storage-v1'`, [scope.workspaceId])).rows.map(row => row.artifact);
    assert.equal(archived.length, 3);
    for (const sample of ready.cases) {
      const stored = await getWorkspaceSystemRun(scope.workspaceId, sample.runId);
      assert.equal(stored.state, "completed");
      assert.ok(archived.includes(stored.artifactJson));
      const artifact = replaySystemArtifact(JSON.parse(stored.artifactJson));
      assert.equal(artifact.fingerprint, sample.fingerprint);
      assert.deepEqual(artifact.runtime, runtimeIntegrity.identity);
    }
    const report = () => reportWorkspaceSystemSuite(owner, executionId, jsonPost(`${base}/${executionId}/report`, {}));
    const raw = await (await report()).text();
    assert.equal(JSON.parse(raw).decision, "pass");
    assert.equal(await (await report()).text(), raw);
    assert.equal(calls, 3);

    const cancellationId = randomUUID();
    const cancellable = await (await createWorkspaceSystemSuite(owner, jsonPost(base, { ...draft, executionId: cancellationId }))).json();
    const cancel = () => requestWorkspaceSystemSuiteCancellation(owner, cancellationId,
      jsonPost(`${base}/${cancellationId}/cancellation-requests`, { expectedApprovalFingerprint: cancellable.approvalFingerprint }))
      .then(response => response.json());
    const [cancelled, retry] = await Promise.all([cancel(), cancel()]);
    assert.deepEqual(retry, cancelled);
    assert.equal(cancelled.status, "cancelled");
    assert.deepEqual(await step(cancellable), cancelled);
    const durable = await inspector.query(`select status, output->>'fingerprint' as fingerprint from workflow_runs
      where workspace_id = $1 and workflow_id = 'workspace-system-suite-v1' and idempotency_key = $2`,
    [scope.workspaceId, cancellationId]);
    assert.deepEqual(durable.rows, [{ status: "cancelled", fingerprint: cancellable.approvalFingerprint }]);
    assert.equal((await inspector.query("select id from eval_runs where workspace_id = $1", [scope.workspaceId])).rows.length, 3);
    assert.equal(calls, 3);
    t.diagnostic(JSON.stringify({ storage: "postgresql", workerSourceSha256,
      archiveSha256: createHash("sha256").update(await readFile(portable.archive)).digest("hex"),
      approval: initial.approvalFingerprint, prefix: prefix.checkpointFingerprint, completed: ready.checkpointFingerprint,
      report: JSON.parse(raw).fingerprint, cases: ready.cases.length, dispatches: calls,
      rotatedPinPreservedRows: true, cancellation: cancelled.status }));
  });

  test("gym claims retain Python episode bytes and reserve their workspace storage", async () => {
    const store = await import("../../packages/db/src/system-runs.ts");
    const { readWorkspaceGymDraft, prepareWorkspaceGymPlan } = await import("../../packages/core/src/workspace-gym-run.ts");
    const { scope, foreignScope } = active();
    const dataset = await seedDataset({ count: 1 });
    const template = { schema: "open-evals-gym-plan-v2", fixture: { id: "fixture/move-counter", fingerprint: "b".repeat(64) },
      agent: { id: "fixture/counter-policy", fingerprint: "c".repeat(64), provider: "fixture", model: "counter" },
      task: { goal: 9 }, seed: 7, max_steps: 3, gate: { expected_end: "terminated", min_reward: 0.75, state_equals: [] } };
    await inspector.query("update datasets set kind = 'golden' where workspace_id = $1 and id = $2", [scope.workspaceId, dataset.id]);
    await inspector.query("update dataset_rows set review_status = 'golden', input = $2::jsonb where dataset_version_id = $1",
      [dataset.versionId, JSON.stringify(template)]);
    const draft = readWorkspaceGymDraft({ schemaVersion: "workspace-gym-run-request-v1", runId: randomUUID(),
      datasetVersionId: dataset.versionId, rowId: dataset.rows[0].id });
    const planSha256 = stableHash(template, 64), { runId, rowId, datasetVersionId } = draft;
    const reserve = () => store.claimWorkspaceGymRun(scope, { runId, rowId, datasetVersionId, requestFingerprint: stableHash({ ...draft, planSha256 }, 64) },
      snapshot => prepareWorkspaceGymPlan(scope.workspaceId, draft, planSha256, snapshot));
    const claims = await Promise.all([reserve(), reserve()]);
    assert.equal(claims.filter(claim => claim.claimed).length, 1);
    const claim = claims.find(value => value.claimed);
    const engine = spawnSync(process.env.OPEN_EVALS_PYTHON ?? "python3", ["-P", "-B", "-m", "open_evals_engine", "gym-run-agent", "-",
      "--gym-registry", "test_gym_episode", "--gym-agent-registry", "test_gym_episode"], {
      env: { PATH: process.env.PATH, PYTHONPATH: ["src", "tests"].map(path =>
        fileURLToPath(new URL(`../../python/open_evals_engine/${path}`, import.meta.url))).join(delimiter) },
      input: claim.workerRequestJson, encoding: "utf8", timeout: 10_000,
    });
    assert.equal(engine.status, 0, engine.stderr);
    assert.match(engine.stdout, /"reward":1\.0/);
    const view = await store.settleWorkspaceGymRun(scope, runId, claim.claimToken, { artifactJson: engine.stdout });
    assert.deepEqual(view, { state: "completed", artifactJson: engine.stdout });
    assert.deepEqual((await reserve()).view, view);
    assert.equal(await store.getWorkspaceGymRun(foreignScope.workspaceId, runId), undefined);
    assert.equal(await store.getWorkspaceSystemRun(scope.workspaceId, runId), undefined);
    assert.deepEqual(await service.listRunBatches(scope.workspaceId), []);
    const row = (await inspector.query("select id, fingerprint from run_plans where workspace_id = $1", [scope.workspaceId])).rows[0];
    assert.match(row.id, /^workspace_gym_plan_/);
    const legacy = { plan: { id: randomUUID(), planFingerprint: row.fingerprint, sampleManifest: { rows: [] } }, results: [], gates: [] };
    await assert.rejects(service.persistEvalRun(foreignScope.workspaceId, legacy), { status: 409 });
  });

  test("PO-PG13 an actual audit trigger failure rolls back the complete run transaction", async () => {
    const p = await preview(await selection()), suffix = randomUUID().replaceAll("-", ""), functionName = `po_rollback_${suffix}`, triggerName = `po_audit_${suffix}`;
    let functionOid, triggerOid;
    try {
      await inspector.query(`create function public.${functionName}() returns trigger language plpgsql as $$ begin
        if NEW.workspace_id = '${active().scope.workspaceId}' and NEW.action = 'provided_output.run.saved' then
          raise exception 'provided_output_authored_rollback' using errcode = 'P0001'; end if; return NEW; end $$`);
      functionOid = (await inspector.query("select to_regprocedure($1)::oid as oid", [`public.${functionName}()`])).rows[0].oid;
      await inspector.query(`create trigger ${triggerName} before insert on public.audit_events for each row execute function public.${functionName}()`);
      triggerOid = (await inspector.query("select oid from pg_trigger where tgname = $1 and tgrelid = 'public.audit_events'::regclass and tgfoid = $2::oid", [triggerName, functionOid])).rows[0].oid;
      await assert.rejects(save(p.request), error => { assert.equal(error.code, "P0001"); return true; });
      assert.deepEqual(await profileCounts(), emptyCounts); assert.equal(await read(p.request.draft.runId), undefined);
    } finally {
      if (triggerOid) {
        assert.equal((await inspector.query("select oid from pg_trigger where tgname = $1 and tgrelid = 'public.audit_events'::regclass and tgfoid = $2::oid", [triggerName, functionOid])).rows[0]?.oid, triggerOid);
        await inspector.query(`drop trigger ${triggerName} on public.audit_events`);
      }
      if (functionOid) {
        assert.equal((await inspector.query("select to_regprocedure($1)::oid as oid", [`public.${functionName}()`])).rows[0].oid, functionOid);
        await inspector.query(`drop function public.${functionName}()`);
      }
    }
    assert.equal((await save(p.request)).replayed, false);
  });

  test("PO-PG14 positively blocked concurrent workspace writers accept one immutable intent", async () => {
    const selected = await selection(), runId = randomUUID(), left = await preview(selected, { runId, output: "APPROVED left" }), right = await preview(selected, { runId, output: "right fails configured text" });
    const blocker = new Client({ connectionString, ssl: false, application_name: `${applicationName}_blocker`,
      connectionTimeoutMillis: 5_000, statement_timeout: 15_000, query_timeout: 17_000 });
    let pending, released = false;
    await blocker.connect();
    try {
      await blocker.query("begin"); const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
      await blocker.query("select id from workspaces where id = $1 for update", [active().scope.workspaceId]);
      pending = Promise.allSettled([save(left.request), save(right.request)]);
      let waiting = 0;
      for (let attempt = 0; attempt < 125; attempt++) {
        waiting = Number((await inspector.query(`select count(*) from pg_stat_activity a where a.datname = current_database()
          and a.application_name = $1 and a.wait_event_type = 'Lock' and ($2::int = any(pg_blocking_pids(a.pid)) or exists (
            select 1 from pg_stat_activity predecessor where predecessor.pid = any(pg_blocking_pids(a.pid))
              and predecessor.datname = current_database() and predecessor.application_name = $1
              and $2::int = any(pg_blocking_pids(predecessor.pid))))`, [applicationName, pid])).rows[0].count);
        if (waiting === 2) break;
        await delay(40);
      }
      assert.equal(waiting, 2, "both actual writers must reach the held workspace lock before release");
      await blocker.query("commit"); released = true;
      const settled = await pending, accepted = settled.filter(result => result.status === "fulfilled"), refused = settled.filter(result => result.status === "rejected");
      assert.equal(accepted.length, 1); assert.equal(refused.length, 1); assert.equal(accepted[0].value.replayed, false);
      rejected(409, "provided_output_storage_conflict")(refused[0].reason);
      assert.deepEqual(await read(runId), accepted[0].value.record);
      const winner = accepted[0].value.record.plan.fingerprint === left.plan.fingerprint ? left.request : right.request;
      assert.equal((await save(winner)).replayed, true);
      assert.deepEqual(await profileCounts(), { plans: "1", runs: "1", samples: "2", results: "2", gates: "11", audits: "1" });
    } finally {
      try { if (!released) await blocker.query("rollback"); }
      finally { try { await pending; } finally { await blocker.end(); } }
    }
  });
});
