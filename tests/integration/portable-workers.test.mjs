import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const exporter = fileURLToPath(new URL('../../scripts/export-worker-source.py', import.meta.url));
const python = process.env.OPEN_EVALS_PYTHON ?? 'python3.12';
const retainedArchive = process.env.OPEN_EVALS_WORKER_ARCHIVE;
const retainedDigest = process.env.OPEN_EVALS_WORKER_ARCHIVE_SHA256;
const startupTimeout = retainedArchive ? 30000 : 10000;
const commandTimeout = retainedArchive ? 120000 : 45000;
const rejectionTimeout = retainedArchive ? 15000 : 5000;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function startWorker(t, executable, args, options) {
  const worker = spawn(executable, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(worker, 'close');
  t.after(async () => {
    if (worker.exitCode === null && worker.signalCode === null) {
      try {
        process.kill(-worker.pid, 'SIGTERM');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    await closed;
  });
  let stderr = '';
  worker.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const output = createInterface({ input: worker.stdout });
  const [line] = await Promise.race([
    once(output, 'line', { signal: AbortSignal.timeout(startupTimeout) }),
    closed.then(() => { throw new Error(stderr || 'Worker exited before listening'); }),
  ]);
  assert.match(line, /listening on 127\.0\.0\.1:\d+$/);
  return 'http://' + line.split(' ').at(-1);
}

test('the portable source distribution runs both workers from a fresh extraction', {
  timeout: retainedArchive ? 315000 : 110000,
}, async t => {
  if (retainedArchive !== undefined || retainedDigest !== undefined) {
    assert.ok(retainedArchive && /^[a-f0-9]{64}$/.test(retainedDigest ?? ''),
      'Set OPEN_EVALS_WORKER_ARCHIVE and OPEN_EVALS_WORKER_ARCHIVE_SHA256 together');
  }
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-portable-'));
  const destination = join(directory, 'extracted with spaces');
  try {
    await mkdir(destination);
    const env = {
      PATH: process.env.PATH, HOME: directory, OPEN_EVALS_PYTHON: python,
      OPEN_EVALS_ENGINE_TOKEN: 'portable-engine-fixture-token-2026',
      OPEN_EVALS_SYSTEM_TOKEN: 'portable-system-fixture-token-2026',
    };
    const options = { cwd: directory, env };
    const run = (file, args) => execFileSync(file, args, { ...options, timeout: commandTimeout, encoding: 'utf8' });
    const archivePath = join(directory, 'workers.tar.gz');
    if (!retainedArchive) run(python, [exporter, '--out', archivePath]);
    const archive = await readFile(retainedArchive ? resolve(retainedArchive) : archivePath);
    if (retainedArchive) {
      assert.equal(digest(archive), retainedDigest);
      await writeFile(archivePath, archive, { flag: 'wx' });
    } else {
      const repeated = join(directory, 'repeat.tar.gz');
      run(python, [exporter, '--out', repeated]);
      assert.deepEqual(await readFile(repeated), archive);
      assert.equal(spawnSync(python, [exporter, '--out', archivePath], options).status, 2);
      assert.deepEqual(await readFile(archivePath), archive);
    }
    run('tar', ['-xzf', archivePath, '-C', destination]);

    const root = join(destination, 'open-evals-workers');
    const manifestPath = join(root, 'SHA256SUMS');
    const manifest = await readFile(manifestPath);
    const manifestSha256 = digest(manifest);
    const checksums = manifest.toString('utf8').trim().split('\n');
    const names = [];
    for (const entry of checksums) {
      const [hash, name] = entry.split('  ');
      assert.match(name, /^(?!.*(?:\.git|node_modules|__pycache__|\.env|docs\/results)).+$/);
      assert.equal(digest(await readFile(join(root, name))), hash);
      names.push('open-evals-workers/' + name);
    }
    assert.deepEqual(run('tar', ['-tzf', archivePath]).trim().split('\n').sort(),
      [...names, 'open-evals-workers/SHA256SUMS'].sort());
    for (const file of ['pyproject.toml', 'uv.lock', 'src/open_evals_optimizers/gepa_worker.py']) {
      assert.ok(names.includes('open-evals-workers/python/open_evals_optimizers/' + file), file);
    }
    const cli = join(root, 'open-evals');
    const verifier = join(root, 'apps/cli/bin/open-evals.mjs');
    assert.match(run(cli, ['--help']), /engine\|system\|workers\|scenario\|benchmark\|suite\|gym\|campaign/);
    assert.match(run(cli, ['campaign', '--help']), /campaign verify/);
    assert.match(run(cli, ['calibration', '--help']), /calibration packet/);
    assert.match(run(cli, ['eval', '--help']), /eval replay-comparison/);
    assert.match(run(cli, ['system', '--help']), /improvement-attribution-\{candidate\|qualify-plan\}/);
    assert.match(run(cli, ['system', '--help']), /experiment-qualified-\{plan\|verify\}/);
    assert.match(run(verifier, ['system', '--help']), /system verify/);
    assert.equal(spawnSync(cli, ['workspace'], options).status, 2);
    assert.match(run(cli, ['scenario', '--help']), /scenario improve/);
    assert.match(run(cli, ['benchmark', 'run', '--help']), /benchmark run/);
    assert.match(run(cli, ['suite', '--help']), /suite compare-plan/);
    assert.match(run(cli, ['gym', '--help']), /gym export/);
    const examplePlan = join(root, 'python/open_evals_engine/examples/deterministic-plan.json');
    const exampleRun = join(directory, 'example-run.json');
    run(cli, ['engine', 'run', examplePlan, '--out', exampleRun]);
    assert.equal(JSON.parse(run(cli, ['engine', 'verify', exampleRun])).verified, true);
    run(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { openAIAgentsSystemJudge, openAIAgentsImprovementModule }
        from '${pathToFileURL(join(root, 'packages/adapters/src/openai-agents.ts')).href}';
      import { openAIDecisionsDecider }
        from '${pathToFileURL(join(root, 'packages/adapters/src/openai-decisions.ts')).href}';
      for (const adapter of [openAIAgentsSystemJudge, openAIAgentsImprovementModule, openAIDecisionsDecider]) {
        assert.equal(typeof adapter, 'function');
      }
    `]);

    const pin = join(directory, 'engine-source-lock.json');
    run(cli, ['engine', 'distribution-source-pin', join(root, 'python/open_evals_engine'), '--out', pin]);
    const { source_lock_sha256: sourceLock } = JSON.parse(run(cli, ['engine', 'distribution-source-attest', pin]));
    assert.match(sourceLock, /^[a-f0-9]{64}$/);
    // Keep worker teardown inside this test's lifetime so the extraction stays available.
    await t.test('engine API and batched replay', async task => {
      env.OPEN_EVALS_ENGINE_ORIGIN = await startWorker(task, cli, ['engine', 'serve', '--source-lock', pin, '--port', '0'], options);
      const unauthorized = await fetch(env.OPEN_EVALS_ENGINE_ORIGIN + '/v1/capabilities', { signal: AbortSignal.timeout(5000) });
      assert.equal(unauthorized.status, 401);
      await unauthorized.body.cancel();
      const checked = JSON.parse(run(cli, ['workers', 'check', 'engine', '--probe', '--probe-batches', '--source-lock-sha256', sourceLock]));
      assert.equal(checked.sourceLockMatches, true);
      assert.match(checked.probe.runFingerprint, /^[a-f0-9]{64}$/);
      assert.match(checked.batchProbe.runFingerprint, /^[a-f0-9]{64}$/);
      const disabled = spawnSync(cli, ['workers', 'check', 'engine', '--probe-gym'], { ...options, encoding: 'utf8' });
      assert.equal(disabled.status, 3, disabled.stderr);
      assert.deepEqual(JSON.parse(disabled.stdout).missing, ['/v1/gym/episodes', '/v1/gym/agent-episodes', '/v1/gym/episodes/verify']);
      task.diagnostic('Engine probe ' + checked.probe.runFingerprint + '; batches ' + checked.batchProbe.runFingerprint);
    });
    await t.test('scripted and managed gym episodes replay from the extracted registry', async task => {
      const example = join(root, 'python/open_evals_engine/examples');
      const gymEnv = { ...env, PYTHONPATH: example };
      gymEnv.OPEN_EVALS_ENGINE_ORIGIN = await startWorker(task, cli, ['engine', 'serve', '--source-lock', pin,
        '--gym-registry', 'gym_worker_probe', '--gym-agent-registry', 'gym_worker_probe',
        '--system-verifier', verifier, '--port', '0'], { ...options, env: gymEnv });
      const checked = JSON.parse(execFileSync(cli, ['workers', 'check', 'engine', '--probe-gym',
        '--source-lock-sha256', sourceLock], { ...options, env: gymEnv, timeout: commandTimeout, encoding: 'utf8' }));
      assert.equal(checked.sourceLockMatches, true);
      assert.equal(checked.gymProbe.fixtureFingerprint, digest(await readFile(join(example, 'gym_worker_probe.py'))));
      assert.equal(checked.gymProbe.verified, true);
      assert.equal(checked.gymProbe.agentTokens, 10);
      assert.notEqual(checked.gymProbe.scriptedFingerprint, checked.gymProbe.agentFingerprint);
      task.diagnostic('Gym scripted ' + checked.gymProbe.scriptedFingerprint + '; managed ' + checked.gymProbe.agentFingerprint +
        '; fixture ' + checked.gymProbe.fixtureFingerprint);
    });
    await t.test('graph suites and optimizer A/B replay', async task => {
      const args = ['system', 'serve', '--source-lock', pin,
        '--registry', join(root, 'apps/cli/examples/system-suite-probe/registry.json'),
        '--improvement-registry', join(root, 'apps/cli/examples/optimizer-probe/registry.json'),
        '--experiments', '--port', '0', '--worker-source-sha256'];
      const wrongPin = (manifestSha256[0] === '0' ? '1' : '0') + manifestSha256.slice(1);
      const rejectsStartup = rejectedPin => {
        const worker = spawnSync(cli, [...args, rejectedPin], { ...options, timeout: rejectionTimeout, encoding: 'utf8' });
        assert.equal(worker.status, 1, worker.stderr);
        assert.equal(worker.stdout, '');
        assert.match(worker.stderr, /system_worker_source_mismatch/);
      };
      rejectsStartup(wrongPin);
      const outside = Buffer.from('source outside the archive');
      await writeFile(join(destination, 'outside.txt'), outside);
      for (const entry of [checksums[0], `${digest(outside)}  ../outside.txt`]) {
        const malformed = Buffer.concat([manifest, Buffer.from(entry + '\n')]);
        try {
          await writeFile(manifestPath, malformed);
          rejectsStartup(digest(malformed));
        } finally {
          await writeFile(manifestPath, manifest);
        }
      }
      env.OPEN_EVALS_SYSTEM_ORIGIN = await startWorker(task, cli, [...args, manifestSha256], options);
      const unauthorized = await fetch(env.OPEN_EVALS_SYSTEM_ORIGIN + '/v1/runtime-identity', { signal: AbortSignal.timeout(5000) });
      assert.equal(unauthorized.status, 401);
      await unauthorized.body.cancel();
      const checkArgs = ['workers', 'check', 'system', '--probe-suites', '--probe-optimizer',
        '--source-lock-sha256', sourceLock, '--worker-source-sha256'];
      const checked = JSON.parse(run(cli, [...checkArgs, manifestSha256]));
      assert.equal(checked.sourceLockMatches, true);
      assert.equal(checked.workerSourceMatches, true);
      assert.deepEqual(checked.runtime, {
        schema: 'open-evals-system-runtime-identity-v1',
        sourceManifestSha256: manifestSha256,
        fileCount: names.length,
        nodeVersion: process.version,
      });
      assert.match(checked.suiteProbe.reportFingerprint, /^[a-f0-9]{64}$/);
      assert.match(checked.optimizerProbe.successorRunFingerprint, /^[a-f0-9]{64}$/);
      const wrongClient = spawnSync(cli, [...checkArgs, wrongPin], { ...options, timeout: rejectionTimeout, encoding: 'utf8' });
      assert.equal(wrongClient.status, 3, wrongClient.stderr);
      const mismatch = JSON.parse(wrongClient.stdout);
      assert.equal(mismatch.workerSourceMatches, false);
      assert.equal(mismatch.suiteProbe, undefined);
      assert.equal(mismatch.optimizerProbe, undefined);

      const source = join(root, 'apps/cli/src/system/server.mjs');
      const original = await readFile(source);
      const copy = join(directory, 'identical-server.mjs');
      await writeFile(copy, original);
      const request = (path, init = {}) => fetch(env.OPEN_EVALS_SYSTEM_ORIGIN + path, {
        ...init,
        headers: { Authorization: 'Bearer ' + env.OPEN_EVALS_SYSTEM_TOKEN, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      try {
        await writeFile(source, Buffer.concat([original, Buffer.from('\n// changed on disk\n')]));
        const rejectedRun = await request('/v1/system-runs', { method: 'POST', body: '{}' });
        assert.equal(rejectedRun.status, 503);
        assert.deepEqual(await rejectedRun.json(), { error: 'system_worker_source_mismatch' });
        await rm(source);
        await symlink(copy, source);
        const identity = await request('/v1/runtime-identity');
        assert.equal(identity.status, 503);
        assert.deepEqual(await identity.json(), { error: 'system_worker_source_mismatch' });
      } finally {
        await rm(source, { force: true });
        await writeFile(source, original);
      }
      const restored = await request('/v1/runtime-identity');
      assert.equal(restored.status, 200);
      assert.deepEqual(await restored.json(), checked.runtime);
      task.diagnostic('Graph report ' + checked.suiteProbe.reportFingerprint +
        '; optimizer successor ' + checked.optimizerProbe.successorRunFingerprint +
        '; worker manifest ' + manifestSha256);
    });
    await t.test('an experiments-only worker can attest the engine', async task => {
      const experimentEnv = { ...env };
      experimentEnv.OPEN_EVALS_SYSTEM_ORIGIN = await startWorker(task, cli,
        ['system', 'serve', '--experiments', '--source-lock', pin, '--port', '0'],
        { ...options, env: experimentEnv });
      const report = JSON.parse(execFileSync(cli, ['workers', 'check', 'system', '--require',
        '/v1/prompt-experiments/graph-continue', '--source-lock-sha256', sourceLock],
      { ...options, env: experimentEnv, timeout: commandTimeout, encoding: 'utf8' }));
      assert.equal(report.sourceLockMatches, true);
      const pinned = spawnSync(cli, ['workers', 'check', 'system', '--worker-source-sha256', manifestSha256],
        { ...options, env: experimentEnv, timeout: rejectionTimeout, encoding: 'utf8' });
      assert.equal(pinned.status, 3, pinned.stderr);
      assert.deepEqual(JSON.parse(pinned.stdout).missing, ['/v1/runtime-identity']);
      const response = await fetch(experimentEnv.OPEN_EVALS_SYSTEM_ORIGIN + '/v1/system-plans', {
        headers: { Authorization: 'Bearer ' + env.OPEN_EVALS_SYSTEM_TOKEN },
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 404);
      await response.body.cancel();
    });
    t.diagnostic(`Portable archive ${digest(archive)}, ${archive.byteLength} bytes, ${names.length + 1} files; engine lock ${sourceLock}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
