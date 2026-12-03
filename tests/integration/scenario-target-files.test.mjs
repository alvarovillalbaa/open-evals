import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { loadScenarioRegistry } from '../../apps/cli/src/system/scenarios.mjs';
import { verifyCampaignPlan } from '../../packages/core/src/scenario-campaign-replay.mjs';
import { createWorkerFetch } from './worker-request-fixture.mjs';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const digest = value => createHash('sha256').update(value).digest('hex');

async function overLoopback(t, worker, token) {
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => new Promise(resolve => worker.close(resolve)));
  return (body, suffix = '') => fetch(`http://127.0.0.1:${worker.address().port}/v1/scenario-campaign-runs${suffix}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
}

function inProcess(_t, worker, token) {
  const origin = 'http://127.0.0.1:4170';
  const send = createWorkerFetch(worker, origin);
  return (body, suffix = '') => send(`${origin}/v1/scenario-campaign-runs${suffix}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function checkTargetFiles(t, connect) {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-target-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const local = file => join(root, file);
  const writeJson = (file, value) => writeFile(local(file), JSON.stringify(value));
  const readJson = async file => JSON.parse(await readFile(local(file), 'utf8'));
  const run = (args, input) => spawnSync(process.execPath, [cli, ...args], {
    cwd: root, env: { HOME: root, TMPDIR: root }, encoding: 'utf8', timeout: 8000, input,
  });
  const entry = `
    import { suffix } from './words.mjs';
    export function runBrowserChat(_config, run) {
      return run(async () => (await import('./hours.mjs')).hours + suffix);
    }
  `;
  const hours = 'export const hours = "Nine to five";';
  const changed = 'export const hours = "Ten to six";';
  const words = 'export const suffix = ".";';
  const driver = { module: 'chat.mjs', sha256: digest(entry),
    dependencies: [{ path: 'words.mjs', sha256: digest(words) }, { path: 'hours.mjs', sha256: digest(hours) }] };
  const config = { kind: 'browser', identity: 'fixture-chat', url: 'http://127.0.0.1:4170',
    inputName: 'Message', submitName: 'Send', responseSelector: '.reply', driver };
  await Promise.all([
    writeFile(local('chat.mjs'), entry), writeFile(local('hours.mjs'), hours), writeFile(local('words.mjs'), words),
    writeJson('target.json', config),
    writeJson('scenarios.json', { scenarios: [{ id: 'hours', objective: 'Confirm opening hours',
      simulator: { opening_intent: 'Ask about opening hours', scripted_opening: 'When do you open?' },
      execution: { channel: 'text', max_user_turns: 1 },
      evaluation: { severity: 'S1', success_criteria: ['Reported opening hours'] } }] }),
    writeFile(local('runtime.mjs'), `
      export const eveSessionReservationMicrousd = 100;
      export function eveRuntime() {
        return { identity: { provider: 'fixture' }, async call({ role, input }) {
          const text = role === 'judge'
            ? JSON.stringify({ passed: true, score: 100, rationale: input.transcript.at(-1).content, evidenceTurns: [2] })
            : 'Ask about the opening hours';
          return { text, requestId: crypto.randomUUID() };
        } };
      }
    `),
  ]);
  const demo = ['scenario', 'demo', '--scenarios', 'scenarios.json', '--target-config', 'target.json', '--runtime', 'runtime.mjs',
    '--judge', 'fixture'];
  const preview = file => run([...demo, '--plan-out', file]);
  const first = preview('plan.json');
  assert.equal(first.status, 0, first.stderr);
  const plan = await readJson('plan.json');
  assert.notEqual(plan.externalTargetModuleSha256, driver.sha256);
  assert.deepEqual(plan.externalTarget.driver.dependencies.map(dep => dep.path), ['hours.mjs', 'words.mjs']);
  const forged = structuredClone(plan);
  forged.externalTargetModuleSha256 = forged.seal.externalTargetModuleSha256 = driver.sha256;
  forged.sha256 = digest(JSON.stringify(forged.seal));
  assert.throws(() => verifyCampaignPlan(forged), /target file binding/);

  await writeJson('target.json', { ...config, driver: { ...driver, dependencies: [...driver.dependencies].reverse() } });
  assert.equal(preview('permuted.json').status, 0);
  assert.deepEqual(await readJson('permuted.json'), plan);
  for (const malformed of [
    { ...config, module: 'chat.mjs' },
    { ...config, driver: { ...driver, dependencies: [] } },
    { ...config, driver: { ...driver, dependencies: [{ path: '../hours.mjs', sha256: digest(hours) }] } },
    { ...config, driver: { ...driver, dependencies: [...driver.dependencies, { path: './hours.mjs', sha256: digest(hours) }] } },
  ]) {
    await writeJson('target.json', malformed);
    const rejected = preview('invalid.json');
    assert.equal(rejected.status, 1, rejected.stderr);
    await assert.rejects(readFile(local('invalid.json')), { code: 'ENOENT' });
  }
  await writeJson('target.json', config);
  const direct = run([...demo, '--execute', '--out', 'direct']);
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal((await readJson('direct/results.json'))[0].transcript.at(-1).content, 'Nine to five.');

  const registry = file => ({ schema: 'open-evals-scenario-registry-v1',
    campaigns: [{ campaignId: 'hours', plan: file, runtime: 'runtime.mjs', concurrency: 1 }] });
  await writeJson('registry.json', registry('plan.json'));
  const scenarioRegistry = await loadScenarioRegistry(local('registry.json'));
  const [{ campaignId, bindingFingerprint }] = scenarioRegistry.list();
  const request = { campaignId, bindingFingerprint };
  const token = 'scenario-target-files-test-token';
  const worker = createSystemWorker({ token, scenarioRegistry });
  const post = await connect(t, worker, token);
  // The worker has loaded the entry but has never imported its dynamic dependency.
  await writeFile(local('hours.mjs'), changed);
  const staleStartup = run(['system', 'campaign-list', '--scenario-registry', 'registry.json']);
  assert.notEqual(staleStartup.status, 0, staleStartup.stdout);
  assert.match(staleStartup.stderr, /dependency bytes differ/);
  const rejected = await post(request);
  assert.equal(rejected.status, 409, await rejected.clone().text());
  assert.deepEqual(await rejected.json(), { error: 'scenario_target_files_changed' });
  const stale = run([...demo, '--execute', '--out', 'stale']);
  assert.equal(stale.status, 1, stale.stderr);
  assert.match(stale.stderr, /dependency bytes differ/);
  await assert.rejects(readFile(local('stale/plan.json')), { code: 'ENOENT' });

  await writeFile(local('hours.mjs'), hours);
  const ok = await post(request);
  assert.equal(ok.status, 200, await ok.clone().text());
  const archive = await ok.json();
  assert.equal(archive.results[0].transcript.at(-1).content, 'Nine to five.');
  assert.equal(archive.plan.externalTargetModuleSha256, plan.externalTargetModuleSha256);

  await writeFile(local('hours.mjs'), changed);
  const nextDriver = { ...driver, dependencies: driver.dependencies.map(dep =>
    dep.path === 'hours.mjs' ? { ...dep, sha256: digest(changed) } : dep) };
  await writeJson('target.json', { ...config, driver: nextDriver });
  assert.equal(preview('next.json').status, 0);
  const next = await readJson('next.json');
  assert.notEqual(next.externalTargetModuleSha256, plan.externalTargetModuleSha256);
  await writeJson('next-registry.json', registry('next.json'));
  await assert.rejects(loadScenarioRegistry(local('next-registry.json')), /fresh worker process/);
  const restarted = run(['system', 'campaign-list', '--scenario-registry', 'next-registry.json']);
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.notEqual(JSON.parse(restarted.stdout).campaigns[0].bindingFingerprint, bindingFingerprint);
  await rm(local('chat.mjs'));
  await rm(local('hours.mjs'));
  const archived = run(['system', 'verify', '-'], JSON.stringify(archive));
  assert.equal(archived.status, 0, archived.stderr);
  const verified = await post(archive, '/verify');
  assert.equal(verified.status, 200, await verified.clone().text());
  assert.deepEqual(await verified.json(), JSON.parse(archived.stdout));
}

test('scenario target file sets bind preview, worker execution and offline replay over HTTP',
  { timeout: 30_000 }, t => checkTargetFiles(t, overLoopback));

test('scenario target file sets bind preview, in-process worker execution and offline replay',
  { timeout: 30_000 }, t => checkTargetFiles(t, inProcess));
