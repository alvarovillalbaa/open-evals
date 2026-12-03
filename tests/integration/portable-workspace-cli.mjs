import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exporter = fileURLToPath(new URL("../../scripts/export-worker-source.py", import.meta.url));

export async function extractPortableCli(task, { frozenArchive, engineWheel } = {}) {
  const python = process.env.OPEN_EVALS_TEST_PYTHON ?? "python3.12";
  const directory = await mkdtemp(join(tmpdir(), "open-evals-workspace-cli-"));
  task.after(() => rm(directory, { recursive: true }));
  const file = name => join(directory, name);
  const exec = promisify(execFile);
  const child = { cwd: directory, env: { PATH: process.env.PATH, HOME: directory, OPEN_EVALS_PYTHON: python }, timeout: 10000 };
  const archive = file("open-evals-workers.tar.gz");
  if (frozenArchive) {
    await copyFile(frozenArchive, archive);
  } else {
    await exec(python, [exporter, "--out", archive], child);
  }
  await exec("tar", ["-xzf", archive], child);
  const executable = file("open-evals-workers/open-evals");
  if (engineWheel) {
    const wheel = resolve(engineWheel);
    Object.assign(child.env, { PYTHONPATH: wheel,
      PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1" });
    const { stdout } = await exec(python, ["-P", "-B", "-c", "import open_evals_engine; print(open_evals_engine.__file__)"], child);
    assert.equal(stdout.trim(), `${wheel}/open_evals_engine/__init__.py`);
  }
  async function invoke(args, extra = {}) {
    // Older frozen archives always put their source tree first on PYTHONPATH.
    const command = engineWheel ? process.execPath : executable;
    const commandArgs = engineWheel ? [file("open-evals-workers/apps/cli/bin/open-evals.mjs"), ...args] : args;
    const { stdout, stderr, code = 0 } = await exec(command, commandArgs, {
      ...child, env: { ...child.env, ...extra }, timeout: 20000,
    }).catch(error => {
      if (typeof error.code !== "number") throw error;
      return error;
    });
    assert.doesNotMatch(stdout + stderr, /fixture_session|unshared benchmark configuration|private_reached/);
    return { stdout, stderr, code };
  }
  return { file, child, archive, executable, invoke };
}

export async function portableWorkspaceCli(task, group, routes, transform = bytes => bytes) {
  const { file, child, archive, executable, invoke } = await extractPortableCli(task);
  const save = (name, value) => writeFile(file(name), JSON.stringify(value), { mode: 0o600 });
  const read = async name => JSON.parse(await readFile(file(name), "utf8"));
  const sessionFile = file("session");
  const cookie = "fixture_session=" + randomUUID();
  await writeFile(sessionFile, cookie + "\n", { mode: 0o600 });
  let endpoint, fixtureError, requests = 0;
  const listener = createServer(async (request, response) => {
    try {
      requests++;
      assert.equal(request.headers.cookie, cookie);
      assert.equal(request.headers.authorization, undefined);
      const id = request.url.match(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/i)?.[0];
      const path = id ? request.url.replace(id, ":id") : request.url;
      const handler = routes.get(request.method + " " + path);
      assert.ok(handler, path);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const reply = await handler(new Request(endpoint + request.url, {
        method: request.method, headers: request.headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      }), { params: Promise.resolve({ executionId: id, runId: id }) });
      const bytes = transform(await reply.text());
      response.writeHead(reply.status, Object.fromEntries(reply.headers));
      response.end(bytes);
    } catch (error) {
      fixtureError = error;
      response.writeHead(500).end();
    }
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  task.after(() => new Promise(resolve => { listener.closeAllConnections(); listener.close(resolve); }));
  endpoint = "http://127.0.0.1:" + listener.address().port;
  async function cli(args, expected = 0, extra = {}) {
    const { stdout, stderr, code } = await invoke([group, ...args, "--json"], {
      OPEN_EVALS_URL: endpoint, OPEN_EVALS_SESSION_FILE: sessionFile, ...extra,
    });
    assert.ifError(fixtureError);
    assert.equal(code, expected, stdout + stderr);
    return JSON.parse(stdout || stderr);
  }
  return { file, save, read, child, archive, executable, endpoint, sessionFile, cli, requestCount: () => requests };
}
