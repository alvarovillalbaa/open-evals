import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(process.env.OPEN_EVALS_TEST_WORKER_ROOT ?? fileURLToPath(new URL('../..', import.meta.url)));
const cli = join(root, 'apps/cli/bin/open-evals.mjs');
const python = process.env.OPEN_EVALS_PYTHON ?? 'python3.12';
const token = 'startup-deadline-fixture-token-not-a-credential';
const installedPin = process.env.OPEN_EVALS_TEST_ENGINE_PIN;
const testDefaultLimit = process.env.OPEN_EVALS_TEST_STARTUP_DEFAULT_LIMIT === '1';

async function listen(t, args, options) {
  const child = spawn(process.execPath, [cli, ...args], { ...options, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    await closed;
  });
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(35_000) }),
    closed.then(() => { throw new Error(stderr || 'Worker exited before listening'); }),
  ]);
  assert.match(line, /listening on 127\.0\.0\.1:\d+$/);
  return `http://${line.split(' ').at(-1)}/v1/capabilities`;
}

test('startup deadlines bound attestation without changing the engine identity checks', {
  concurrency: 2, timeout: 80_000, skip: process.platform === 'win32',
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-attest-startup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, PYTHONDONTWRITEBYTECODE: '1',
    OPEN_EVALS_ENGINE_TOKEN: token, OPEN_EVALS_SYSTEM_TOKEN: token };
  const pin = installedPin ?? join(directory, 'source-lock.json');
  if (!installedPin) {
    const project = join(root, 'python/open_evals_engine');
    env.PYTHONPATH = join(project, 'src');
    execFileSync(python, ['-P', '-B', '-m', 'open_evals_engine', 'distribution-source-pin', project, '--out', pin], { env });
  }
  const interpreter = execFileSync(python, ['-Ic', 'import sys; print(sys.executable)'], { env, encoding: 'utf8' }).trim();
  const approved = JSON.parse(await readFile(pin, 'utf8'));
  const mismatched = join(directory, 'different-pin.json');
  const digestField = installedPin ? 'wheel_sha256' : 'source_sha256';
  await writeFile(mismatched, JSON.stringify({ ...approved, [digestField]: '0'.repeat(64) }));

  await Promise.all(['engine', 'system'].map(role => t.test(role, async sub => {
    const normal = join(directory, `${role}-no-delay`);
    const shim = join(directory, `${role}-python`);
    // Impose a delay on the real attest command. For engine serve, retain the
    // package's real CLI and point its child interpreter at the same shim.
    await writeFile(shim, `#!/usr/bin/env python3
import os, sys, time
python = ${JSON.stringify(interpreter)}
args = sys.argv[1:]
if any(name in args for name in ('distribution-attest', 'distribution-source-attest')):
    if not os.path.exists(${JSON.stringify(normal)}):
        time.sleep(${testDefaultLimit ? 17 : 2.5})
elif 'serve' in args:
    module = args.index('-m')
    invoke = "import runpy, sys; sys.executable = sys.argv.pop(1); runpy.run_module('open_evals_engine', run_name='__main__')"
    args = [*args[:module], '-c', invoke, __file__, *args[module + 2:]]
os.execv(python, [python, *args])
`, { mode: 0o700 });
    const options = { cwd: directory, env: { ...env, OPEN_EVALS_PYTHON: shim } };
    const serve = [role, 'serve', '--port', '0', ...(role === 'system' ? ['--experiments'] : [])];
    const identity = installedPin ? '--distribution-pin' : '--source-lock';
    const timeout = '--attestation-timeout-seconds';
    const failure = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...serve, identity, pin, ...(testDefaultLimit ? [] : [timeout, '1'])],
        { ...options, signal: AbortSignal.timeout(30_000), stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '', error = '';
      child.stdout.setEncoding('utf8').on('data', data => { output += data; });
      child.stderr.setEncoding('utf8').on('data', data => { error += data; });
      child.once('error', reject);
      child.once('close', status => resolve({ status, output, error }));
    });
    assert.ok(failure.status > 0);
    assert.equal(failure.output, '');
    assert.match(failure.error, /attestation_(timed_out|failed)/);

    const endpoint = await listen(sub, [...serve, identity, pin, timeout, '60'], options);
    const headers = { Authorization: `Bearer ${token}` };
    const anonymous = await fetch(endpoint, { signal: AbortSignal.timeout(5000) });
    assert.equal(anonymous.status, 401);
    await anonymous.arrayBuffer();
    if (!installedPin && role === 'system' && testDefaultLimit) {
      const stale = await fetch(endpoint, { headers, signal: AbortSignal.timeout(22_000) });
      assert.equal(stale.status, 503);
      assert.equal((await stale.json()).error, 'system_engine_source_lock_mismatch');
    }
    await writeFile(normal, '');
    const accepted = await fetch(endpoint, { headers, signal: AbortSignal.timeout(5000) });
    assert.equal(accepted.status, 200);
    const inventory = await accepted.json();
    const reported = installedPin ? inventory.distribution : inventory.source;
    assert.equal(reported.version, approved.version);
    assert.equal(reported.sourceSha256, approved.source_sha256);
    if (installedPin) assert.equal(reported.wheelSha256, approved.wheel_sha256);

    const invoke = (...args) => spawnSync(process.execPath, [cli, ...serve, ...args],
      { ...options, encoding: 'utf8', timeout: 7000 });
    const wrong = invoke(identity, mismatched, timeout, '60');
    assert.ok(wrong.status > 0, wrong.stderr);
    assert.equal(wrong.stdout, '');
    const wrongIdentity = role === 'system'
      ? `system_engine_${installedPin ? 'distribution' : 'source'}_attestation_failed`
      : installedPin ? 'engine_installed_wheel_mismatch' : 'invalid_engine_source_lock';
    assert.ok(wrong.stderr.includes(wrongIdentity), wrong.stderr);
    for (const invalid of ['0', '121', '1.5']) {
      assert.match(invoke(identity, pin, timeout, invalid).stderr, /must be 1–120 seconds|invalid int/);
    }
    assert.match(invoke(timeout, '60').stderr, /requires an engine identity pin/);
  })));
});
