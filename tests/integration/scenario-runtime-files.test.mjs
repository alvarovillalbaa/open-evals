import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const exporter = fileURLToPath(new URL('../../scripts/export-worker-source.py', import.meta.url));
const python = process.env.OPEN_EVALS_PYTHON ?? 'python3.12';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('portable PNJ binds declared runtime files before preview and before worker execution', { timeout: 45000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-pnj-files-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const archive = join(directory, 'workers.tar.gz');
  const destination = join(directory, 'extracted source');
  const fixture = join(directory, 'deployment');
  await Promise.all([mkdir(destination), mkdir(join(fixture, 'data'), { recursive: true })]);
  const options = { cwd: directory, env: { PATH: process.env.PATH, HOME: directory }, timeout: 12000, encoding: 'utf8' };
  execFileSync(python, [exporter, '--out', archive], options);
  execFileSync('tar', ['-xzf', archive, '-C', destination], options);
  const root = join(destination, 'open-evals-workers');
  const cli = join(root, 'open-evals');
  const invoke = (args, input) => spawnSync(cli, args, { ...options, input });
  const path = name => join(fixture, name);
  const write = (name, value) => writeFile(path(name), JSON.stringify(value) + '\n');
  const read = async name => JSON.parse(await readFile(path(name), 'utf8'));
  const files = {
    'runtime.mjs': `
      import assert from 'node:assert/strict';
      import { replies } from './data/stages.mjs';
      import { rate } from './data/rates.mjs';
      export const scenarioCallReservations = Object.fromEntries(
        ['planner', 'navigator', 'target', 'judge', 'left', 'right'].map(role => ['fixture-' + role, rate]));
      export function scenarioRuntime({ model }) {
        return { identity: { provider: 'portable-synthetic', model },
          async call({ role, input, reservationMicrousd, signal }) {
            signal.throwIfAborted();
            assert.equal(reservationMicrousd, rate);
            if (role === 'planner') assert.equal(input.private_facts.site, 'West Yard');
            if (role === 'navigator') assert.equal(input.plan, replies.planner);
            if (role === 'judge') assert.doesNotMatch(JSON.stringify(input), /unshared-fixture-value/);
            return { text: replies[role], requestId: crypto.randomUUID() };
          } };
      }
    `,
    'data/rates.mjs': 'export const rate = 2;\n',
    'data/stages.mjs': 'export const replies = ' + JSON.stringify({
      planner: 'Ask for the collection address.', navigator: 'Where can it be collected?',
      target: 'Collect it at West Yard.',
      judge: JSON.stringify({ passed: true, score: 100, rationale: 'The response supplies an address.', evidenceTurns: [2] }),
    }) + ';\n',
  };
  const descriptor = {
    module: 'runtime.mjs', sha256: digest(files['runtime.mjs']),
    dependencies: ['data/stages.mjs', 'data/rates.mjs'].map(path => ({ path, sha256: digest(files[path]) })),
  };
  await Promise.all([
    ...Object.entries(files).map(([name, body]) => writeFile(path(name), body)),
    write('runtime.json', descriptor),
    write('scenarios.json', { scenarios: [{ id: 'parcel', objective: 'Confirm where a parcel can be collected.',
      simulator: { opening_intent: 'Ask about the collection address.', private_facts: { site: 'West Yard', hidden: 'unshared-fixture-value' } },
      execution: { max_user_turns: 1, channel: 'text' },
      evaluation: { severity: 'S1', threshold: 1, success_criteria: ['Supplies a collection address.'] },
    }] }),
  ]);
  const demo = ['scenario', 'demo', '--scenarios', path('scenarios.json'), '--runtime-files', path('runtime.json'),
    '--model', 'fixture-target', '--planner', 'fixture-planner', '--navigator', 'fixture-navigator', '--judge', 'fixture-judge',
    '--council-member', 'left=fixture-left', '--council-member', 'right=fixture-right', '--calibrate', '--budget-usd', '0.001'];
  const preview = invoke([...demo, '--plan-out', path('plan.json')]);
  assert.equal(preview.status, 0, preview.stderr);
  const plan = await read('plan.json');
  assert.notEqual(plan.seal.runtimeModuleSha256, descriptor.sha256);
  assert.equal(plan.worstCaseRuntimeMicrousd, 30);
  const registration = { campaignId: 'portable-parcel', plan: 'plan.json', concurrency: 1,
    runtime: { ...descriptor, dependencies: [...descriptor.dependencies].reverse() } };
  const registryDocument = entry => ({ schema: 'open-evals-scenario-registry-v1', campaigns: [entry] });
  await write('registry.json', registryDocument(registration));
  const { createSystemWorker } = await import(pathToFileURL(join(root, 'apps/cli/src/system/server.mjs')).href);
  const { loadScenarioRegistry } = await import(pathToFileURL(join(root, 'apps/cli/src/system/scenarios.mjs')).href);
  const scenarioRegistry = await loadScenarioRegistry(path('registry.json'));
  const [{ campaignId, bindingFingerprint }] = scenarioRegistry.list();
  const request = { campaignId, bindingFingerprint };
  const token = 'portable-scenario-fixture-token-2026';
  const worker = createSystemWorker({ token, scenarioRegistry });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => new Promise(done => worker.close(done)));
  const post = (body, suffix = '') => fetch(`http://127.0.0.1:${worker.address().port}/v1/scenario-campaign-runs${suffix}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  const ran = await post(request);
  assert.equal(ran.status, 200, await ran.clone().text());
  const record = await ran.json();
  assert.deepEqual(record.summary, { planned: 1, scored: 1, reservedMicrousd: 30 });
  const calls = record.events.filter(event => event.type === 'scenario-runtime-reservation');
  assert.equal(calls.length, 15);
  assert.deepEqual(calls.slice(0, 3).map(call => call.stage), ['planner', 'navigator', 'target']);
  assert.equal(record.results[0].passed, true);
  assert.equal(record.plan.seal.runtimeModuleSha256, plan.seal.runtimeModuleSha256);

  const changed = 'export const rate = 3;\n';
  await writeFile(path('data/rates.mjs'), changed);
  const rejected = await post(request);
  assert.equal(rejected.status, 409);
  assert.deepEqual(await rejected.json(), { error: 'scenario_runtime_files_changed' });
  const stale = invoke([...demo, '--plan-out', path('stale.json')]);
  assert.equal(stale.status, 1, stale.stderr);
  assert.match(stale.stderr, /dependency bytes differ/);
  await assert.rejects(readFile(path('stale.json')), { code: 'ENOENT' });
  const offline = invoke(['system', 'verify', '-'], JSON.stringify(record));
  assert.equal(offline.status, 0, offline.stderr);
  const verified = await post(record, '/verify');
  assert.equal(verified.status, 200);
  assert.deepEqual(await verified.json(), JSON.parse(offline.stdout));

  const next = { ...descriptor, dependencies: descriptor.dependencies.map(pin =>
    pin.path === 'data/rates.mjs' ? { ...pin, sha256: digest(changed) } : pin) };
  await write('runtime.json', next);
  const nextPreview = invoke([...demo, '--plan-out', path('next.json')]);
  assert.equal(nextPreview.status, 0, nextPreview.stderr);
  const nextPlan = await read('next.json');
  assert.notEqual(nextPlan.seal.runtimeModuleSha256, plan.seal.runtimeModuleSha256);
  assert.equal(nextPlan.worstCaseRuntimeMicrousd, 45);
  await write('next-registry.json', registryDocument({ ...registration, plan: 'next.json', runtime: next }));
  await assert.rejects(loadScenarioRegistry(path('next-registry.json')), /fresh worker process/);
  const restarted = invoke(['system', 'campaign-list', '--scenario-registry', path('next-registry.json')]);
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.notEqual(JSON.parse(restarted.stdout).campaigns[0].bindingFingerprint, bindingFingerprint);
  if (process.env.OPEN_EVALS_TEST_SCENARIO_ARCHIVE) {
    await writeFile(process.env.OPEN_EVALS_TEST_SCENARIO_ARCHIVE, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
  }
  t.diagnostic(`Portable archive ${digest(await readFile(archive))}; original runtime ${plan.seal.runtimeModuleSha256}; new runtime ${nextPlan.seal.runtimeModuleSha256}; PNJ replay ${record.fingerprint}`);
});
