import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

// T3: synthetic fixtures in a disposable loopback PostgreSQL cluster.
const repo = fileURLToPath(new URL("../../", import.meta.url));
const [webArchive, workerArchive, wheel, wheelPin, postgresBin, campaignCheck, frontierCheck] = process.argv.slice(2).map(path => resolve(path));
assert.ok(postgresBin, "Pass the web archive, worker archive, wheel, wheel pin and Postgres bin directory");
const pinFrontierWorker = process.env.OE_FIXTURE_PINNED_SYSTEM_WORKER === "1";
assert.ok(!pinFrontierWorker || frontierCheck, "Pass the frontier fixture when pinning its worker");
const isolatedLinux = process.platform === "linux" && process.env.OE_FIXTURE_ISOLATED_GUEST === "1";
if (isolatedLinux) {
  assert.notEqual(process.getuid(), 0, "Use the unprivileged fixture user");
  assert.deepEqual(await readdir("/sys/class/net"), ["lo"], "Use a loopback-only guest");
  assert.deepEqual(await readdir("/sys/block"), [], "Use a diskless guest");
} else {
  assert.equal(process.platform, "darwin", "Use macOS sandbox-exec or the isolated Linux guest");
}
const temp = await realpath(tmpdir());
const scratch = await mkdtemp(join(temp, "oe-fixture-cohorts-"));
const web = join(scratch, "web");
const engine = join(scratch, "engine/bin/python");
const cluster = join(scratch, "pg");
const worker = join(scratch, "open-evals-workers");
const cli = join(worker, "apps/cli/bin/open-evals.mjs");
const secret = randomBytes(32).toString("hex");
const baseEnv = { PATH: process.env.PATH, TMPDIR: scratch, LC_ALL: "C", TZ: "UTC", PYTHONDONTWRITEBYTECODE: "1" };
const childEnv = { ...baseEnv, OPEN_EVALS_PYTHON: engine };
const profile = '(version 1)(allow default)(deny network*)(deny file-write*)' +
  '(deny file-read* (regex "/[.]env([.]|$)"))' +
  `(allow file-write* (subpath ${JSON.stringify(scratch)}))(allow file-write* (literal "/dev/null"))` +
  '(allow network-bind network-inbound (local ip "localhost:*"))' +
  '(allow network-outbound (remote ip "localhost:*"))';
const [nodeLauncher, ...nodeArgs] = isolatedLinux ? [process.execPath] : ["/usr/bin/sandbox-exec", "-p", profile, process.execPath];
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const json = async path => JSON.parse(await readFile(path, "utf8"));
const privateFile = async (name, bytes) => {
  const path = join(scratch, name);
  await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
  return path;
};
const jsonFile = (name, value) => privateFile(name, JSON.stringify(value));
const exec = (program, args, options = {}) => execFileSync(program, args, {
  cwd: scratch, env: baseEnv, encoding: "utf8", timeout: 30_000, ...options,
});
const offline = (args, input) => JSON.parse(exec(nodeLauncher, [...nodeArgs, cli, ...args], {
  env: childEnv, input: JSON.stringify(input), maxBuffer: 2 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
}));
const startWorker = (args, env) => spawn(nodeLauncher, [...nodeArgs, cli, ...args], {
  cwd: scratch, env: { ...childEnv, ...env }, stdio: ["ignore", "pipe", "inherit"],
});
const pg = (program, args, options) => exec(join(postgresBin, program), args, options);

async function port() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const selected = listener.address().port;
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return selected;
}

function session({ workspaceId, userId, role }) {
  const payload = Buffer.from(JSON.stringify({ workspaceId, userId, role, expiresAt: Date.now() + 600_000 })).toString("base64url");
  return "open_evals_session=" + payload + "." + createHmac("sha256", secret).update(payload).digest("base64url");
}

function prepare(label, rows) {
  const text = rows.map(row => JSON.stringify(row) + "\n").join("");
  const request = {
    schema: "open-evals-dataset-preparation-request-v1",
    dataset: { name: label, kind: "synthetic_seed" },
    source: { format: "jsonl", text, sha256: sha(text) },
    target_scope: null, include_golden_output: false,
  };
  return { request, expected_fingerprint: offline(["engine", "dataset-prepare", "-"], request).fingerprint };
}

let pgStarted = false;
let server;
async function stopWeb() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const stopped = once(server, "exit");
  server.kill();
  await stopped;
}

try {
  await mkdir(web);
  exec("tar", ["-xzf", webArchive, "-C", web]);
  exec("tar", ["-xzf", workerArchive, "-C", scratch]);
  const workerChecks = exec(isolatedLinux ? "sha256sum" : "shasum", [...(isolatedLinux ? [] : ["-a", "256"]), "-c", "SHA256SUMS"],
    { cwd: worker }).trim().split("\n").length;
  const workerSourceSha256 = pinFrontierWorker ? sha(await readFile(join(worker, "SHA256SUMS"))) : undefined;
  exec("python3.12", ["-I", "-B", "-m", "venv", ...(isolatedLinux ? ["--without-pip"] : []), join(scratch, "engine")]);
  exec(isolatedLinux ? "python3.12" : engine, ["-I", "-B", "-m", "pip", "--isolated", ...(isolatedLinux ? ["--python", engine] : []),
    "--disable-pip-version-check", "--no-cache-dir", "install", "--no-index", "--no-deps", "--no-compile", wheel]);
  exec(engine, ["-I", "-B", "-m", "open_evals_engine", "distribution-attest", wheelPin, "--require-wheel-receipt"]);

  const databasePort = await port();
  const webPort = await port();
  const dbArgs = ["-X", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-p", String(databasePort), "-U", "oe_fixture", "-d", "postgres"];
  pg("initdb", ["--pgdata", cluster, "--username", "oe_fixture", "--auth", "trust", "--no-locale", "--encoding", "UTF8"]);
  const pgLog = join(scratch, "pg.log");
  try {
    pg("pg_ctl", ["-D", cluster, "-l", pgLog, "-o", `-h 127.0.0.1 -k "" -p ${databasePort}`, "-w", "start"]);
    pgStarted = true;
  } catch (error) {
    process.stderr.write(await readFile(pgLog, "utf8").catch(() => ""));
    throw error;
  }
  for (const name of ["0001_init.sql", "0002_hosted_integrations.sql", "0003_supabase_hosted_auth_rls.sql"]) {
    const path = "packages/db/migrations/" + name;
    const sql = await readFile(join(repo, path), "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return exec("git", ["show", ":" + path], { cwd: repo });
    });
    pg("psql", dbArgs, { input: sql });
  }
  const workspaceId = randomUUID();
  const editor = { workspaceId, userId: randomUUID(), role: "editor" };
  const viewer = { workspaceId, userId: randomUUID(), role: "viewer" };
  const foreign = { workspaceId: randomUUID(), userId: randomUUID(), role: "editor" };
  pg("psql", dbArgs, { input: `insert into workspaces (id, name) values ('${workspaceId}', 'Optimizer'), ('${foreign.workspaceId}', 'Foreign');` +
    [editor, viewer, foreign].map(({ workspaceId, userId, role }) => `insert into users (id) values ('${userId}');
      insert into workspace_memberships (workspace_id, user_id, role) values ('${workspaceId}', '${userId}', '${role}');`).join("") });
  const editorFile = await privateFile("editor.session", session(editor));
  const viewerFile = await privateFile("viewer.session", session(viewer));
  const foreignFile = await privateFile("foreign.session", session(foreign));
  const endpoint = `http://127.0.0.1:${webPort}`;
  async function startWeb(workerEnv = {}) {
    server = spawn(nodeLauncher, [...nodeArgs, "apps/web/server.js"], {
      cwd: web, env: { ...baseEnv, NODE_ENV: "production", AUTH_MODE: "hosted", AUTH_SECRET: secret,
        DATABASE_URL: `postgresql://oe_fixture@127.0.0.1:${databasePort}/postgres`,
        HOSTNAME: "127.0.0.1", PORT: String(webPort), NEXT_TELEMETRY_DISABLED: "1", LOCAL_DATA_DIR: join(scratch, "web-data"),
        ...workerEnv },
      stdio: ["ignore", "ignore", "inherit"],
    });
    for (let attempt = 0; attempt < 60; attempt++) {
      assert.equal(server.exitCode, null);
      const ready = await fetch(endpoint + "/api/v1/auth/session", {
        headers: { cookie: session(editor) }, signal: AbortSignal.timeout(1000),
      }).catch(() => null);
      if (ready?.ok) return;
      await delay(150);
    }
    assert.fail("Standalone web session route did not respond");
  }
  const workspaceCommand = (group, operation, file, out, sessionFile, pin) => JSON.parse(exec(nodeLauncher, [
    ...nodeArgs, cli, group, operation, "--endpoint", endpoint,
    "--file", file, "--out", out, "--session-file", sessionFile,
    ...(pin ? ["--artifact-fingerprint", pin] : []), "--json",
  ], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] }));
  const command = (...args) => workspaceCommand("dataset", ...args);
  async function save(label, verification, owner, sessionFile, previous) {
    const destination = {
      workspaceId: owner.workspaceId, datasetId: previous?.datasetId ?? randomUUID(), versionId: randomUUID(),
      name: previous?.name ?? label, version: previous ? 2 : 1, expectedVersionId: previous?.versionId ?? null,
    };
    const request = await jsonFile(label + ".destination", { verification, destination });
    const intentPath = join(scratch, label + ".intent");
    const intent = command("fixture-preview", request, intentPath, sessionFile);
    const receiptPath = join(scratch, label + ".receipt");
    const saved = command("fixture-save", intentPath, receiptPath, sessionFile, intent.fingerprint);
    assert.equal(saved.replayed, false);
    const receipt = await json(receiptPath);
    assert.equal(receipt.recordFingerprint, saved.recordFingerprint);
    return { destination, receiptPath, source: { receipt, expectedRecordFingerprint: saved.recordFingerprint, verification } };
  }
  const row = (qualityRole, value, groupId, id = qualityRole, datasetId = "fixtures/support") => ({
    id, input: "request: " + value, expected: { value: 1 },
    metadata: { critical: false, data_classification: {
      schema: "open-evals-fixture-data-classification-v2", datasetId, groupId, generationMode: "synthetic_output",
      sourceProvenance: "synthetic", qualityRole, evidenceRole: "evaluated_subject", sensitivity: "internal",
    } },
  });
  const train = prepare("training", [row("train", "reset access", "support:access")]);
  const test = prepare("evaluation", [
    row("validation", "escalate an incident", "support:escalation"),
    row("holdout", "report an outage", "support:outage"),
    row("holdout", "the service is unavailable", "support:outage", "sibling", "fixtures/variants"),
  ]);
  const revision = prepare("training-revised", [row("train", "renew temporary access", "support:access")]);
  const overlap = prepare("training-overlap", [
    row("train", "open an availability ticket", "support:outage", "related", "fixtures/copied-cases"),
  ]);

  await startWeb();
  const chunks = join(web, "apps/web/.next/static/chunks");
  const chunk = (await readdir(chunks)).sort().find(name => name.endsWith(".js"));
  assert.ok(chunk, "The standalone archive must include a client chunk");
  const clientAsset = await fetch(endpoint + "/_next/static/chunks/" + encodeURIComponent(chunk));
  assert.equal(clientAsset.status, 200);
  assert.equal(sha(Buffer.from(await clientAsset.arrayBuffer())), sha(await readFile(join(chunks, chunk))));
  const a = await save("training", train, editor, editorFile);
  const b = await save("evaluation", test, editor, editorFile);
  const c = await save("training-v2", revision, editor, editorFile, a.destination);
  const d = await save("foreign", test, foreign, foreignFile);
  const related = await save("overlapping-training", overlap, editor, editorFile);
  await stopWeb();
  await startWeb();

  const inputsPath = join(scratch, "training.inputs");
  const inputs = command("fixture-inputs", a.receiptPath, inputsPath, viewerFile, a.source.expectedRecordFingerprint);
  assert.equal(inputs.rowCount, 1);
  assert.equal((await json(inputsPath)).rows[0].input, "request: reset access");

  const request = { schemaVersion: "open-evals-workspace-fixture-cohorts-request-v1", sources: [a.source, b.source] };
  const requestFile = await jsonFile("cohort-request", request);
  const out = join(scratch, "cohorts.json");
  const result = command("fixture-cohorts", requestFile, out, viewerFile);
  assert.equal(result.cohortWrite, "created");
  assert.equal(result.sourceCount, 2);
  assert.equal((await stat(out)).mode & 0o777, 0o600);
  assert.equal(command("fixture-cohorts", requestFile, out, viewerFile).cohortWrite, "unchanged");
  const exported = await json(out);
  assert.deepEqual(exported.sources.map(source => source.versionId), [a.destination.versionId, b.destination.versionId]);
  assert.equal(exported.fingerprint, result.fingerprint);
  assert.deepEqual(exported.cohorts, offline(["engine", "dataset-improvement-cohorts", "-"], { preparations: [train, test] }));
  const { datasets, dataClassification } = exported.cohorts.planFields;
  assert.equal(dataClassification.schema, "open-evals-improvement-data-classification-v2");
  assert.deepEqual(datasets.holdout.map(({ id }) => dataClassification.rows[id].groupId), ["support:outage", "support:outage"]);
  const checks = ["served the extracted Next.js client chunk byte for byte",
    "signed viewer export after append and web restart", "private idempotent output",
    "exact match to native engine", "saved grouped holdout retains sibling case IDs"];

  for (const [name, sources, error] of [
    ["bad record pin", [{ ...a.source, expectedRecordFingerprint: "0".repeat(64) }, b.source], "receipt_mismatch"],
    ["tampered proof", [{ ...a.source, verification: { ...train, expected_fingerprint: "0".repeat(64) } }, b.source], "verification_failed"],
    ["rebound source and receipt", [{ ...a.source, verification: revision, receipt: {
      ...a.source.receipt, preparationFingerprint: revision.expected_fingerprint,
    } }, b.source], "cohort_source_mismatch"],
    ["duplicate source across versions", [a.source, c.source, b.source], "verification_failed"],
    ["related case in two splits", [a.source, b.source, related.source], "verification_failed"],
    ["foreign workspace", [a.source, d.source], "workspace_mismatch"],
  ]) {
    const file = await jsonFile(name + ".request", { ...request, sources });
    const rejected = join(scratch, name + ".out");
    assert.throws(() => command("fixture-cohorts", file, rejected, viewerFile),
      failure => failure.status === 1 && JSON.parse(failure.stderr).error === "dataset_fixture_" + error, name);
    await assert.rejects(access(rejected), { code: "ENOENT" });
    checks.push(name + " rejected without output");
  }

  const probe = join(worker, "apps/cli/examples/optimizer-probe");
  const entry = (await json(join(probe, "registry.json"))).campaigns[1];
  Object.assign(entry.plan, exported.cohorts.planFields);
  await copyFile(join(probe, "driver.mjs"), join(scratch, "driver.mjs"));
  const registry = await jsonFile("registry.json", { schema: "open-evals-improvement-registry-v1", campaigns: [entry] });
  const { improvementBinding } = await import(pathToFileURL(join(worker, "packages/core/src/improvement-evidence.mjs")));
  const { campaignId, bindingFingerprint } = improvementBinding(entry.campaignId, entry.plan, entry.driver.sha256);
  const artifact = offline(["system", "improve", "-", "--improvement-registry", registry], { campaignId, bindingFingerprint });
  assert.equal(artifact.result.improved, true);
  assert.deepEqual(artifact.plan.dataClassification, exported.cohorts.planFields.dataClassification);
  assert.equal(offline(["system", "verify", "-"], artifact).verified, true);
  checks.push("registered beam optimizer improved and replayed");
  if (campaignCheck) {
    const { verifyWorkspaceFixtureCampaign } = await import(pathToFileURL(campaignCheck));
    checks.push(...await verifyWorkspaceFixtureCampaign({
      exportFile: out, workspaceCohorts: exported, runCli: offline, saveJson: jsonFile, worker,
      startWorker,
    }));
  }
  if (frontierCheck) {
    const { verifyWorkspaceSuiteFrontier } = await import(pathToFileURL(frontierCheck));
    const datasetInputs = join(scratch, "evaluation.inputs");
    command("fixture-inputs", b.receiptPath, datasetInputs, editorFile, b.source.expectedRecordFingerprint);
    const dataset = await json(datasetInputs);
    const frontier = await verifyWorkspaceSuiteFrontier({
      scratch, workspaceId, dataset, runCli: offline, startWorker, workerSourceSha256,
      saveJson: jsonFile, saveFile: privateFile,
      suite: (...args) => workspaceCommand("suite", ...args),
      editorSession: editorFile, viewerSession: viewerFile, foreignSession: foreignFile,
      async restartWeb(env) { await stopWeb(); await startWeb(env); },
      counts: () => JSON.parse(pg("psql", [...dbArgs, "-Atc", `select json_build_object(
        'runs',(select count(*) from eval_runs),'plans',(select count(*) from run_plans),
        'workflows',(select count(*) from workflow_runs),'audit',(select count(*) from audit_events),
        'rowDigest', (
          select md5(string_agg(table_name || ':' || row_data, E'\\n' order by table_name, row_data))
          from (
            select 'eval_runs' table_name, to_jsonb(r)::text row_data from eval_runs r
            union all select 'run_plans', to_jsonb(p)::text from run_plans p
            union all select 'run_samples', to_jsonb(s)::text from run_samples s
            union all select 'workflow_runs', to_jsonb(w)::text from workflow_runs w
            union all select 'workflow_events', to_jsonb(e)::text from workflow_events e
            union all select 'audit_events', to_jsonb(a)::text from audit_events a
          ) recorded
        ))`]).trim()),
    });
    checks.push(...frontier);
    if (pinFrontierWorker) {
      for (const [route, key, expected] of [
        ["/api/v1/harbor", "tasks", { versions: [], hasMore: false }],
        ["/api/v3/eval-items", "items", []],
        ["/api/v3/eval-sets", "sets", []],
      ]) {
        assert.equal((await fetch(endpoint + route)).status, 401, route);
        const response = await fetch(endpoint + route, { headers: { cookie: session(viewer) } });
        assert.equal(response.status, 200, route);
        assert.deepEqual((await response.json())[key], expected, route);
      }
      checks.push("Harbor and Matching catalogs remained accessible with a signed workspace session");
    }
  }
  let retrieval;
  if (process.env.OE_WORKSPACE_RETRIEVAL_FIXTURE) {
    const { verifyWorkspaceRetrievalCapture } = await import(pathToFileURL(resolve(process.env.OE_WORKSPACE_RETRIEVAL_FIXTURE)));
    const workspaceCli = (sessionFile, ...args) => JSON.parse(exec(nodeLauncher,
      [...nodeArgs, cli, ...args, "--endpoint", endpoint, "--session-file", sessionFile, "--json"],
      { env: childEnv, stdio: ["ignore", "pipe", "pipe"] }));
    retrieval = await verifyWorkspaceRetrievalCapture({ endpoint, scratch, worker, startWorker, port, startWeb, stopWeb,
      editor, viewer, foreign, session, editorFile, viewerFile, foreignFile, jsonFile, privateFile, workspaceCli });
    checks.push("saved and transferred observed retrieval with the standalone web and exact Engine");
  }
  const postgres = pg("psql", [...dbArgs, "-Atc", "show server_version"]).trim();
  const scratchKiB = Number(exec("du", ["-sk", scratch]).split(/\s/)[0]);
  process.stdout.write(JSON.stringify({ checks, postgres, node: process.version, workerChecks, workerSourceSha256,
    scratchKiB, ...(retrieval === undefined ? {} : { retrieval }) }, null, 2) + "\n");
} finally {
  try {
    await stopWeb();
  } finally {
    if (pgStarted) pg("pg_ctl", ["-D", cluster, "-m", "fast", "-w", "stop"]);
    await rm(scratch, { recursive: true, force: true });
    await assert.rejects(access(scratch), { code: "ENOENT" });
  }
}
