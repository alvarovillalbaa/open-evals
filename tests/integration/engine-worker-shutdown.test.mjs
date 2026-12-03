import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = resolve(process.env.OPEN_EVALS_TEST_WORKER_ROOT ?? fileURLToPath(new URL('../..', import.meta.url)));
const cli = join(root, 'apps/cli/bin/open-evals.mjs');
const token = 'local-fixture-worker-token-for-shutdown';
const headers = { Authorization: 'Bearer ' + token };
const pin = process.env.OPEN_EVALS_TEST_ENGINE_PIN;
const posix = process.platform !== 'win32';

async function waitFor(check, message) {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await pause(20);
  }
  assert.fail(message);
}

function acceptsConnections(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', error => error.code === 'ECONNREFUSED' ? resolve(false) : reject(error));
  });
}

function pythonChild(pid) {
  return Number(execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' })
    .trim().split('\n').map(line => line.trim().split(/\s+/))
    .find(([, parent]) => Number(parent) === pid)?.[0]);
}

async function startWorker(t, directory, args = [], { direct = false } = {}) {
  const python = process.env.OPEN_EVALS_PYTHON ?? 'python3.12';
  const env = { PATH: process.env.PATH, HOME: directory, TMPDIR: directory,
    OPEN_EVALS_PYTHON: python, OPEN_EVALS_ENGINE_TOKEN: token, PYTHONDONTWRITEBYTECODE: '1' };
  if (!pin) env.PYTHONPATH = join(root, 'python/open_evals_engine/src');
  const worker = spawn(direct ? python : process.execPath,
    [...(direct ? ['-P', '-B', '-m', 'open_evals_engine'] : [cli, 'engine']), 'serve', '--port', '0',
      ...(pin ? ['--distribution-pin', pin] : []), ...args],
  { cwd: directory, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(worker, 'close');
  t.after(async () => {
    try { process.kill(-worker.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
    await closed;
  });
  let stderr = '';
  worker.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: worker.stdout });
  const [line] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(10000) }),
    closed.then(() => { throw new Error(stderr || 'Engine exited before listening'); }),
  ]);
  const port = Number(line.match(/listening on 127\.0\.0\.1:(\d+)$/)?.[1]);
  assert.ok(port, line);
  const child = direct ? worker.pid : pythonChild(worker.pid);
  assert.ok(child, 'The Python server must belong to the launcher');
  const origin = 'http://127.0.0.1:' + port;
  const capabilities = await fetch(origin + '/v1/capabilities', { headers, signal: AbortSignal.timeout(5000) });
  assert.equal(capabilities.status, 200);
  await capabilities.json();
  return { worker, child, origin, port, closed };
}

test('SIGTERM to the engine launcher stops accepting work and drains an admitted job', {
  skip: !posix, timeout: 25000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-engine-stop-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const admitted = join(directory, 'admitted');
  const release = join(directory, 'release');
  const verifier = join(directory, 'test-verifier');
  await writeFile(verifier, `#!/usr/bin/env node
(async () => {
  const assert = require('node:assert/strict');
  const { existsSync, writeFileSync } = require('node:fs');
  const { setTimeout } = require('node:timers/promises');
  assert.deepEqual(process.argv.slice(2), ['system', 'dataset-candidate-rows', '-']);
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks));
  assert.equal(request.target_slug, 'fixture');
  writeFileSync(${JSON.stringify(admitted)}, String(process.pid), { flag: 'wx' });
  while (!existsSync(${JSON.stringify(release)})) await setTimeout(20);
  process.stdout.write(JSON.stringify({
    binding_fingerprint: request.source.expected_binding_fingerprint, output_id: 'answer',
    member_fingerprints: [], rows: [],
  }));
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
`, { mode: 0o700 });
  const { worker, child, origin, port, closed } = await startWorker(t, directory, ['--system-verifier', verifier]);
  const request = fetch(origin + '/v1/datasets/candidates', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      schema: 'open-evals-dataset-candidates-request-v2', target_slug: 'fixture',
      dataset_kind: 'golden', selection: 'passed', min_score: 0, limit: null,
      ranking: { evaluator: 'quality', fraction_basis_points: 100 },
      source: { kind: 'system', expected_binding_fingerprint: 'a'.repeat(64), output_id: 'answer', members: [] },
    }),
  }).then(async response => ({ status: response.status, record: await response.json() }))
    .catch(error => ({ error }));
  const verifierPid = await waitFor(async () => {
    try { return Number(await readFile(admitted, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }, 'The worker never admitted the request');
  assert.equal(worker.kill('SIGTERM'), true);
  await waitFor(async () => !await acceptsConnections(port), 'The server did not close its listener');
  assert.equal(worker.exitCode, null);
  assert.doesNotThrow(() => process.kill(child, 0));
  assert.doesNotThrow(() => process.kill(verifierPid, 0));
  assert.equal(worker.kill('SIGTERM'), true);
  await writeFile(release, '');
  const response = await request;
  assert.equal(response.status, 200, response.error?.message ?? JSON.stringify(response.record));
  assert.equal(response.record.status, 'candidate');
  assert.deepEqual(await closed, [0, null]);
  assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
  assert.throws(() => process.kill(verifierPid, 0), { code: 'ESRCH' });
  assert.equal(await acceptsConnections(port), false);
});

test('SIGINT to the idle engine launcher closes its Python process and listener', {
  skip: !posix, timeout: 15000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-engine-interrupt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { worker, child, port, closed } = await startWorker(t, directory);
  assert.equal(worker.kill('SIGINT'), true);
  assert.deepEqual(await closed, [0, null]);
  assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
  assert.equal(await acceptsConnections(port), false);
});

test('SIGTERM to the direct Python entrypoint also closes the listener', {
  skip: !posix, timeout: 15000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-engine-direct-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { worker, port, closed } = await startWorker(t, directory, [], { direct: true });
  assert.equal(worker.kill('SIGTERM'), true);
  assert.deepEqual(await closed, [0, null]);
  assert.equal(await acceptsConnections(port), false);
});
