import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { devNull, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { runEngineSuite } from '../../apps/cli/src/system/suite-engine.mjs';
import { workerCommand } from '../../apps/cli/src/workers.mjs';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const engine = new URL('../../python/open_evals_engine/', import.meta.url);
const engineSource = fileURLToPath(new URL('src/', engine));
const registry = fileURLToPath(new URL('../../apps/cli/examples/system-suite-probe/registry.json', import.meta.url));
const optimizerRegistry = fileURLToPath(new URL('../../apps/cli/examples/optimizer-probe/registry.json', import.meta.url));
const capabilities = '/v1/capabilities';
const suiteRoutes = ['plan', 'run', 'verify'].map(operation => `/v1/system-suites/execution/${operation}`);
const token = 'worker-capabilities-fixture-not-a-credential';
const execute = promisify(execFile);
const authorization = { Authorization: `Bearer ${token}` };

test('System CLI probes allow the maximum worker run plus transport time', async t => {
  const connection = { OPEN_EVALS_SYSTEM_ORIGIN: 'http://127.0.0.1:3218', OPEN_EVALS_SYSTEM_TOKEN: token };
  const previous = Object.fromEntries(Object.keys(connection).map(key => [key, process.env[key]]));
  Object.assign(process.env, connection);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const timeouts = new WeakMap();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    const signal = timeout(milliseconds);
    timeouts.set(signal, milliseconds);
    return signal;
  });
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.Authorization, authorization.Authorization);
    if (options.method === 'GET') {
      assert.equal(url.pathname, capabilities);
      assert.equal(timeouts.get(options.signal), 5_000);
      return Response.json({ schema: 'open-evals-worker-capabilities-v1', kind: 'system', routes: [
        { method: 'GET', path: capabilities },
        ...suiteRoutes.map(path => ({ method: 'POST', path, maxRequestBytes: 512 * 1024 })),
      ] });
    }
    assert.equal(url.pathname, suiteRoutes[0]);
    assert.equal(timeouts.get(options.signal), 125_000);
    return Response.json({}, { status: 418 });
  });
  await assert.rejects(workerCommand('check', ['system', '--probe-suites']), /suite_probe_plan returned HTTP 418/);
  assert.equal(fetch.mock.callCount(), 2);
});

test('System aggregation supports the worker run budget and propagates its cancellation', async () => {
  const { signal } = new AbortController();
  const runEngine = async (args, raw, options) => {
    assert.deepEqual(args, ['suite-run', '-']);
    assert.equal(raw, '{}');
    assert.equal(options.timeout, 120_000);
    assert.equal(options.signal, signal);
    return { error: { code: 1 }, output: Buffer.alloc(0) };
  };
  await assert.rejects(runEngineSuite({}, signal, runEngine), /system_suite_engine_failed/);
});

async function check(kind, origin, required, givenToken = token, expectedWheel, ...probes) {
  const prefix = kind === 'engine' ? 'OPEN_EVALS_ENGINE' : 'OPEN_EVALS_SYSTEM';
  const env = { PATH: process.env.PATH, [`${prefix}_ORIGIN`]: origin, [`${prefix}_TOKEN`]: givenToken };
  // Probes make several HTTP requests, each with its own production timeout.
  const timeout = probes.some(option => option.startsWith('--probe')) ? 30_000 : 12_000;
  try {
    const { stdout, stderr } = await execute(process.execPath, [cli, 'workers', 'check', kind,
      ...required.flatMap(path => ['--require', path]), ...(expectedWheel ? ['--wheel-sha256', expectedWheel] : []),
      ...probes],
    { env, timeout });
    return { status: 0, stdout, stderr };
  } catch (error) {
    assert.equal(typeof error.code, 'number', error.killed
      ? `workers check ${kind} exceeded the ${timeout} ms test deadline (${error.signal})` : error.message);
    return { status: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

async function listen(t, server) {
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  await ready;
  return `http://127.0.0.1:${server.address().port}`;
}

async function childOrigin(t, child) {
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  const [line] = await Promise.race([once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) }),
    closed.then(() => { throw new Error('Worker exited before startup'); })]);
  const address = /127\.0\.0\.1:\d+/.exec(String(line))?.[0];
  assert.ok(address);
  return `http://${address}`;
}

function engineOrigin(t, args = []) {
  return childOrigin(t, spawn(process.env.OPEN_EVALS_PYTHON ?? 'python3.12',
    ['-P', '-B', '-m', 'open_evals_engine', 'serve', '--port', '0', ...args], {
      env: { PATH: process.env.PATH, PYTHONPATH: fileURLToPath(new URL('src/', engine)), OPEN_EVALS_ENGINE_TOKEN: token },
      stdio: ['ignore', 'pipe', 'inherit'],
    }));
}

test('the self-hosted engine advertises installed route limits and runs and verifies a deterministic case', { timeout: 45000 }, async t => {
  const defaultOrigin = await engineOrigin(t);
  const denied = await fetch(defaultOrigin + capabilities);
  assert.equal(denied.status, 401);
  assert.deepEqual(await denied.json(), { error: 'engine_auth_required' });
  const wrongMethod = await fetch(defaultOrigin + capabilities, { method: 'POST', headers: authorization });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('Allow'), 'GET');
  const ready = await check('engine', defaultOrigin, ['/v1/runs', '/v1/calibration/reference']);
  assert.equal(ready.status, 0, ready.stderr);
  const inventory = JSON.parse(ready.stdout);
  assert.deepEqual(inventory.missing, []);
  const runRoute = inventory.routes.find(route => route.path === '/v1/runs');
  assert.deepEqual(runRoute, { method: 'POST', path: '/v1/runs', maxRequestBytes: 1048576 });
  const result = await fetch(defaultOrigin + capabilities, { headers: authorization });
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual({ ...(await result.json()), missing: [] }, inventory);
  const unpinned = await check('engine', defaultOrigin, ['/v1/runs'], token, 'a'.repeat(64));
  assert.equal(unpinned.status, 3);
  assert.equal(JSON.parse(unpinned.stdout).wheelMatches, false);

  const gymEndpoint = '/v1/gym/agent-episodes';
  const missing = await check('engine', defaultOrigin, [gymEndpoint]);
  assert.equal(missing.status, 3);
  assert.deepEqual(JSON.parse(missing.stdout).missing, [gymEndpoint]);
  const gymOrigin = await engineOrigin(t, ['--gym-registry', fileURLToPath(new URL('examples/gym_finite_registry.py', engine)),
    '--gym-agent-registry', fileURLToPath(new URL('examples/gym_finite_agents.py', engine))]);
  const gym = await check('engine', gymOrigin, [gymEndpoint, '/v1/gym/releases/compare']);
  assert.equal(gym.status, 0, gym.stderr);
  assert.doesNotMatch(gym.stdout, /gym_finite_registry|gym_finite_agents|not-a-credential/);

  const checked = await check('engine', defaultOrigin, [], token, undefined, '--probe', '--probe-batches');
  assert.equal(checked.status, 0, checked.stderr);
  const { probe, batchProbe } = JSON.parse(checked.stdout);
  assert.equal(probe.verified, true);
  assert.equal(probe.calibrationPreviewVerified, true);
  assert.match(probe.runFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(batchProbe.verified, true);
  assert.match(batchProbe.planFingerprint, /^[a-f0-9]{64}$/);
  assert.match(batchProbe.checkpointFingerprint, /^[a-f0-9]{64}$/);
  assert.match(batchProbe.runFingerprint, /^[a-f0-9]{64}$/);
  t.diagnostic(`Verified resumed batch receipt ${JSON.stringify(batchProbe)}`);
});

test('the CLI checks the attested engine wheel independently of the enabled routes', { timeout: 25000 }, async t => {
  const wheel = 'a'.repeat(64);
  const inventory = {
    schema: 'open-evals-worker-capabilities-v2', kind: 'engine',
    distribution: { version: '0.1.0', sourceSha256: 'b'.repeat(64), wheelSha256: wheel },
    routes: [{ method: 'GET', path: capabilities }, { method: 'POST', path: '/v1/runs', maxRequestBytes: 1048576 }],
  };
  const origin = await listen(t, createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(inventory));
  }));
  const matching = await check('engine', origin, ['/v1/runs'], token, wheel);
  assert.equal(matching.status, 0, matching.stderr);
  assert.deepEqual(JSON.parse(matching.stdout), { ...inventory, missing: [], wheelMatches: true });
  const different = await check('engine', origin, ['/v1/runs'], token, 'c'.repeat(64));
  assert.equal(different.status, 3);
  assert.deepEqual(JSON.parse(different.stdout), { ...inventory, missing: [], wheelMatches: false });
  const missing = await check('engine', origin, ['/v1/gym/episodes'], token, wheel);
  assert.equal(missing.status, 3);
  assert.equal(JSON.parse(missing.stdout).wheelMatches, true);
  inventory.distribution = { ...inventory.distribution, origin: '/private/path' };
  const malformed = await check('engine', origin, ['/v1/runs'], token, wheel);
  assert.equal(malformed.status, 2);
  assert.equal(malformed.stderr.trim(), 'worker_capabilities_invalid');
});

test('the release probe matches an archived mixed decision through the actual engine and system verifier', { timeout: 45000 }, async t => {
  const python = process.env.OPEN_EVALS_PYTHON ?? 'python3.12';
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-worker-release-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const request = join(directory, 'request.json');
  const report = join(directory, 'report.json');
  const fixture = `
from pathlib import Path
from test_release_evidence import COUNCIL, add_system_evidence, fixture
from open_evals_engine.artifacts import encode_artifact
import json
import sys

draft, request = fixture()
draft["schema"] = "open-evals-release-evidence-request-v2"
draft["comparison_plans"] = {
    target: {"kind": "engine", "plan_fingerprint": pin}
    for target, pin in draft["comparison_plans"].items()
}
record = json.loads((COUNCIL / "comparison.json").read_bytes())
sources = json.loads((COUNCIL / "request.json").read_bytes())["sources"]
pin = (COUNCIL / "approved-plan.sha256").read_text().strip()
add_system_evidence(draft, request, record["plan"]["systemId"], "system", record, pin, sources)
Path(sys.argv[1]).write_bytes(encode_artifact(request))
`;
  const env = { PATH: process.env.PATH, PYTHONPATH: [engineSource, fileURLToPath(new URL('tests/', engine))].join(delimiter) };
  await execute(python, ['-P', '-B', '-c', fixture, request], { env });
  await assert.rejects(execute(python, ['-P', '-B', '-m', 'open_evals_engine', 'release-evidence-check', request,
    '--system-verifier', cli, '--out', report], { env }), { code: 3 });
  const archived = await readFile(report);
  const expected = JSON.parse(archived);
  assert.equal(expected.decision, 'fail');
  assert.equal(expected.comparisons.confirmations.decision, 'pass');
  assert.equal(expected.comparisons['check-amount'].kind, 'system');
  const digest = createHash('sha256').update(archived).digest('hex');
  const origin = await engineOrigin(t, ['--system-verifier', cli]);
  const result = await check('engine', origin, [], token, undefined,
    '--probe-release', request, '--release-report-sha256', digest);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).releaseProbe, {
    verified: true, decision: 'fail', planFingerprint: expected.plan_fingerprint,
    reportFingerprint: expected.fingerprint, reportSha256: digest,
  });
  const mismatch = await check('engine', origin, [], token, '0'.repeat(64),
    '--probe-release', join(directory, 'nonexistent.json'), '--release-report-sha256', digest);
  assert.equal(mismatch.status, 3, mismatch.stderr);
  assert.equal(JSON.parse(mismatch.stdout).wheelMatches, false);
  assert.equal(JSON.parse(mismatch.stdout).releaseProbe, undefined);
  t.diagnostic(`Verified mixed release report ${expected.fingerprint} (${digest})`);
});

test('the release probe sends the original request bytes and fails closed on a report hash mismatch', { timeout: 25000 }, async t => {
  const path = '/v1/release/evidence/check';
  const digest = 'a'.repeat(64);
  const original = '{ "z": 1.0, "a": [2] }\n';
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-release-probe-bytes-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const requestFile = join(directory, 'request.json');
  await writeFile(requestFile, original);
  let method = 'GET';
  let maximum = 1;
  const received = [];
  const responseBody = {
    schema: 'open-evals-release-evidence-report-v2', decision: 'pass',
    plan_fingerprint: digest, fingerprint: digest,
  };
  const origin = await listen(t, createServer(async (request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    if (request.url === capabilities) {
      response.end(JSON.stringify({ schema: 'open-evals-worker-capabilities-v1', kind: 'engine', routes: [
        { method: 'GET', path: capabilities },
        { method, path, ...(method === 'POST' ? { maxRequestBytes: maximum } : {}) },
      ] }));
    } else {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      received.push(Buffer.concat(chunks).toString());
      response.end(JSON.stringify(responseBody) + '\n');
    }
  }));
  const args = ['--probe-release', requestFile, '--release-report-sha256', digest];
  const missing = await check('engine', origin, [], token, undefined, ...args);
  assert.equal(missing.status, 3, missing.stderr);
  assert.deepEqual(JSON.parse(missing.stdout).missing, [path]);
  method = 'POST';
  const oversized = await check('engine', origin, [], token, undefined, ...args);
  assert.equal(oversized.status, 2);
  assert.equal(oversized.stderr.trim(), 'worker_release_probe_request_unreadable');
  assert.deepEqual(received, []);
  maximum = 1024;
  const wrongReport = await check('engine', origin, [], token, undefined, ...args);
  assert.equal(wrongReport.status, 3, wrongReport.stderr);
  assert.equal(JSON.parse(wrongReport.stdout).releaseProbe.verified, false);
  assert.deepEqual(received, [original]);
});

test('the gym judgment probe matches an archived receipt through the actual engine and system verifier', { timeout: 45000 }, async t => {
  const fixtures = new URL('../../docs/results/2026/11-25/gym-trajectory-judgment/', import.meta.url);
  const { proofs } = JSON.parse(await readFile(new URL('verification.json', fixtures), 'utf8'));
  const origin = await engineOrigin(t, ['--system-verifier', cli]);
  for (const { file, sha256, receipt } of proofs) {
    const path = fileURLToPath(new URL(file, fixtures));
    assert.equal(createHash('sha256').update(await readFile(path)).digest('hex'), sha256);
    const digest = createHash('sha256').update(JSON.stringify(receipt) + '\n').digest('hex');
    const options = ['--probe-gym-judgment', path, '--gym-judgment-receipt-sha256'];
    const matched = await check('engine', origin, [], token, undefined, ...options, digest);
    assert.equal(matched.status, 0, matched.stderr);
    assert.deepEqual(JSON.parse(matched.stdout).gymJudgmentProbe, {
      verified: true, decision: receipt.decision, episodeFingerprint: receipt.episode_fingerprint,
      receiptFingerprint: receipt.fingerprint, receiptSha256: digest,
    });
    const wrong = await check('engine', origin, [], token, undefined, ...options, '0'.repeat(64));
    assert.equal(wrong.status, 3, wrong.stderr);
    assert.equal(JSON.parse(wrong.stdout).gymJudgmentProbe.verified, false);
  }
  const unconfigured = await engineOrigin(t);
  const missing = await check('engine', unconfigured, [], token, undefined,
    '--probe-gym-judgment', fileURLToPath(new URL('unopened.json', fixtures)),
    '--gym-judgment-receipt-sha256', '0'.repeat(64));
  assert.equal(missing.status, 3, missing.stderr);
  assert.deepEqual(JSON.parse(missing.stdout).missing, ['/v1/gym/episodes/judgment/verify']);
});

test('the engine probe requires the right POST routes and rejects a worker that only advertises them', { timeout: 25000 }, async t => {
  const wheel = 'a'.repeat(64);
  const post = path => ({ method: 'POST', path, maxRequestBytes: 1048576 });
  const previewPath = '/v1/calibration/sources/render-preview';
  const routes = [{ method: 'GET', path: capabilities }, post('/v1/runs'), post('/v1/runs/verify'),
    { method: 'GET', path: previewPath }];
  const inventory = { schema: 'open-evals-worker-capabilities-v2', kind: 'engine', routes,
    distribution: { version: '0.1.0', sourceSha256: 'b'.repeat(64), wheelSha256: wheel } };
  let posts = 0;
  const origin = await listen(t, createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    if (request.method === 'POST') posts++;
    response.end(JSON.stringify(inventory));
  }));
  const wrongMethod = await check('engine', origin, [], token, wheel, '--probe');
  assert.equal(wrongMethod.status, 3);
  assert.deepEqual(JSON.parse(wrongMethod.stdout).missing, [previewPath]);
  assert.equal(JSON.parse(wrongMethod.stdout).probe, undefined);

  routes[3] = post(previewPath);
  const wrongWheel = await check('engine', origin, [], token, 'c'.repeat(64), '--probe');
  assert.equal(wrongWheel.status, 3);
  assert.equal(JSON.parse(wrongWheel.stdout).wheelMatches, false);
  assert.equal(posts, 0);

  const invalidRun = await check('engine', origin, [], token, wheel, '--probe');
  assert.equal(invalidRun.status, 2);
  assert.equal(invalidRun.stderr.trim(), 'worker_probe_run_invalid');
  assert.equal(posts, 1);

  const batchPlan = '/v1/matrix/batches/plan', batchStep = '/v1/matrix/batches/step';
  routes.push(post(batchPlan), { method: 'GET', path: batchStep });
  const unavailableBatches = await check('engine', origin, [batchStep], token, wheel, '--probe-batches');
  assert.equal(unavailableBatches.status, 3);
  assert.deepEqual(JSON.parse(unavailableBatches.stdout).missing, [batchStep]);
  assert.equal(posts, 1);
  routes[routes.length - 1] = post(batchStep);
  const wrongBatchWheel = await check('engine', origin, [], token, 'c'.repeat(64), '--probe-batches');
  assert.equal(wrongBatchWheel.status, 3);
  assert.equal(JSON.parse(wrongBatchWheel.stdout).batchProbe, undefined);
  assert.equal(posts, 1);
  const falseBatchAdvertisement = await check('engine', origin, [], token, wheel, '--probe-batches');
  assert.equal(falseBatchAdvertisement.status, 2);
  assert.equal(falseBatchAdvertisement.stderr.trim(), 'worker_batch_probe_plan_invalid');
  assert.equal(posts, 2);
});

test('the system inventory follows enabled registries without reading their assets', { timeout: 25000 }, async t => {
  let registryCalls = 0;
  const registry = {
    list() { registryCalls++; throw new Error('The inventory should not list registry entries'); },
    get() { registryCalls++; throw new Error('The inventory should not load a binding'); },
  };
  const origin = await listen(t, createSystemWorker({ token, registry, scenarioRegistry: registry, experiments: true }));
  const requested = ['/v1/system-plans', '/v1/system-runs', '/v1/scenario-campaign-runs', '/v1/prompt-experiments/verify',
    '/v1/scenario-campaign-runs/trajectory/plan', '/v1/scenario-campaign-runs/trajectory/evaluate',
    '/v1/scenario-campaign-runs/trajectory/verify', '/v1/scenario-campaign-runs/failures',
    '/v1/scenario-campaign-runs/failures/review-case', '/v1/scenario-campaign-runs/comparisons/plan',
    '/v1/scenario-campaign-runs/comparisons/compare', '/v1/scenario-campaign-runs/comparisons/verify'];
  const result = await check('system', origin, requested);
  assert.equal(result.status, 0, result.stderr);
  const byPath = Object.fromEntries(JSON.parse(result.stdout).routes.map(route => [route.path, route]));
  assert.deepEqual(byPath[requested[0]], { method: 'GET', path: requested[0] });
  assert.equal(byPath[requested[1]].maxRequestBytes, 512 * 1024);
  assert.equal(byPath[requested[4]].maxRequestBytes, 32 * 1024);
  assert.equal(byPath['/v1/scenario-campaign-runs/comparisons/verify'].maxRequestBytes, 26 * 1024 * 1024);
  const missing = await check('system', origin, ['/v1/prompt-improvement/runs']);
  assert.equal(missing.status, 3);
  assert.deepEqual(JSON.parse(missing.stdout).missing, ['/v1/prompt-improvement/runs']);
  const unauthorized = await check('system', origin, [], token + '-invalid');
  assert.equal(unauthorized.status, 2);
  assert.match(unauthorized.stderr, /HTTP 401/);
  assert.doesNotMatch(unauthorized.stderr, /not-a-credential/);
  assert.equal((await check('engine', origin, [])).stderr.trim(), 'worker_capabilities_invalid');
  assert.equal((await check('system', origin, [], token, undefined, '--probe-batches')).status, 2);
  assert.equal(registryCalls, 0);
});

test('the optimizer worker probe resumes holdout, replays A/B and exercises a synthetic successor', { timeout: 25000 }, async t => {
  const origin = await childOrigin(t, spawn(process.execPath, [cli, 'system', 'serve',
    '--improvement-registry', optimizerRegistry, '--experiments', '--port', '0'], {
    env: { PATH: process.env.PATH, OPEN_EVALS_SYSTEM_TOKEN: token },
    stdio: ['ignore', 'pipe', 'inherit'],
  }));
  const probe = await check('system', origin, [], token, undefined, '--probe-optimizer');
  assert.equal(probe.status, 0, probe.stderr);
  const result = JSON.parse(probe.stdout);
  assert.deepEqual(result.missing, []);
  const { optimizerProbe: receipt } = result;
  assert.equal(receipt.verified, true);
  assert.equal(receipt.winner, 'beam');
  assert.deepEqual(receipt.holdoutCalls, { beam: 2, control: 1 });
  assert.equal(receipt.decision, 'candidate_eligible');
  assert.ok(Math.min(receipt.exposures.baseline, receipt.exposures.candidate) >= 8);
  for (const key of ['studyFingerprint', 'checkpointFingerprint', 'studyRecordFingerprint', 'experimentPlanFingerprint',
    'reportFingerprint', 'successorBindingFingerprint', 'successorRunFingerprint']) assert.match(receipt[key], /^[a-f0-9]{64}$/);
  assert.doesNotMatch(probe.stdout + probe.stderr, /not-a-credential|driver\.mjs|report an outage|Add a routing hint/);
  t.diagnostic(`Verified synthetic optimizer receipt ${JSON.stringify(receipt)}`);
});

test('the optimizer worker probe requires the expected routes and registered synthetic bindings before starting', { timeout: 25000 }, async t => {
  let lists = 0, dispatches = 0;
  const improvementRegistry = {
    list() { lists++; return []; },
    get() { dispatches++; throw new Error('Unexpected optimizer dispatch'); },
  };
  const noExperiments = await listen(t, createSystemWorker({ token, improvementRegistry }));
  const missing = await check('system', noExperiments, [], token, undefined, '--probe-optimizer');
  assert.equal(missing.status, 3, missing.stderr);
  assert.ok(JSON.parse(missing.stdout).missing.includes('/v1/prompt-experiments/continue'));
  assert.equal(lists, 0);

  const wrongRegistry = await listen(t, createSystemWorker({ token, improvementRegistry, experiments: true }));
  const unattested = await check('system', wrongRegistry, [], token, '1'.repeat(64), '--probe-optimizer');
  assert.equal(unattested.status, 3, unattested.stderr);
  assert.equal(JSON.parse(unattested.stdout).wheelMatches, false);
  assert.equal(lists, 0);
  const unknown = await check('system', wrongRegistry, [], token, undefined, '--probe-optimizer');
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stderr.trim(), 'worker_optimizer_probe_registry_invalid');
  assert.equal(lists, 1);
  assert.equal(dispatches, 0);
});

const systemServe = [cli, 'system', 'serve', '--registry', registry, '--port', '0'];
function probeEnvironment(python, searchPath = engineSource) {
  return { PATH: process.env.PATH, OPEN_EVALS_SYSTEM_TOKEN: token, OPEN_EVALS_PYTHON: python, PYTHONPATH: searchPath };
}

function systemProbeOrigin(t, python = process.env.OPEN_EVALS_PYTHON ?? 'python3.12', pin, searchPath) {
  return childOrigin(t, spawn(process.execPath, [...systemServe, ...(pin ? ['--distribution-pin', pin] : [])], {
    env: probeEnvironment(python, searchPath),
    stdio: ['ignore', 'pipe', 'inherit'],
  }));
}

test('the system probe resumes a pinned fixture through the self-hosted worker and verifies its Python suite', { timeout: 30000 }, async t => {
  const origin = await systemProbeOrigin(t);
  const verified = await check('system', origin, [], token, undefined, '--probe-suites');
  assert.equal(verified.status, 0, verified.stderr);
  const { missing, suiteProbe } = JSON.parse(verified.stdout);
  assert.deepEqual(missing, []);
  assert.equal(suiteProbe.verified, true);
  for (const field of ['bindingFingerprint', 'planFingerprint', 'checkpointFingerprint', 'executionFingerprint', 'reportFingerprint']) {
    assert.match(suiteProbe[field], /^[a-f0-9]{64}$/);
  }
  assert.notEqual(suiteProbe.checkpointFingerprint, suiteProbe.executionFingerprint);
  assert.doesNotMatch(verified.stdout, /not-a-credential|driver\.mjs|support:high/);
  t.diagnostic(`Verified system suite receipt ${JSON.stringify(suiteProbe)}`);
});

async function rejectsSystemPin(pin, env, args = systemServe) {
  await assert.rejects(execute(process.execPath, [...args, '--distribution-pin', pin], { env, timeout: 20000 }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.equal(error.stderr.trim(), 'system_engine_distribution_attestation_failed');
    return true;
  });
}

test('system startup rejects an invalid distribution pin before opening a port', { timeout: 45000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-system-pin-'));
  t.after(() => rm(directory, { recursive: true }));
  const pin = join(directory, 'pin.json');
  await writeFile(pin, JSON.stringify({ schema: 'open-evals-engine-wheel-pin-v1' }));
  const python = process.env.OPEN_EVALS_PYTHON ?? 'python3.12';
  const env = probeEnvironment(python);
  await rejectsSystemPin(pin, env);
  await rejectsSystemPin(pin, env, [cli, 'system', 'serve',
    '--scenario-registry', join(directory, 'campaigns.json'), '--port', '0']);
});

test('both source-locked workers verify their jobs and fail closed on runtime drift', { timeout: 110000 }, async t => {
  const python = process.env.OPEN_EVALS_PYTHON ?? 'python3.12';
  const work = await mkdtemp(join(tmpdir(), 'open-evals-source-lock-'));
  t.after(() => rm(work, { recursive: true }));
  const env = { PATH: process.env.PATH, PYTHONPATH: engineSource };
  const packageProject = fileURLToPath(engine);
  const { stdout: locked } = await execute(python,
    ['-P', '-B', '-m', 'open_evals_engine', 'distribution-source-pin', packageProject],
    { env, timeout: 15000 });
  const pin = JSON.parse(locked);
  const project = join(work, 'engine');
  const staged = [
    ...Object.entries(pin.build_inputs),
    ...Object.entries(pin.files).map(([name, hash]) => ['src/' + name, hash]),
  ];
  for (const [name, hash] of staged) {
    const bytes = await readFile(join(packageProject, name));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
    const file = join(project, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  const lock = join(work, 'source-lock.json');
  await writeFile(lock, locked);
  const expected = createHash('sha256').update(locked.trimEnd()).digest('hex');
  const pythonEnv = { PATH: process.env.PATH, PYTHONPATH: join(project, 'src') };
  const invalid = join(work, 'invalid-source-lock.json');
  await writeFile(invalid, JSON.stringify({ ...pin, build_inputs: { ...pin.build_inputs, 'README.md': '0'.repeat(64) } }));
  const engineArgs = ['-P', '-B', '-X', 'pycache_prefix=' + devNull, '-m', 'open_evals_engine', 'serve', '--port', '0', '--source-lock'];
  await assert.rejects(execute(python, [...engineArgs, invalid],
    { env: { ...pythonEnv, OPEN_EVALS_ENGINE_TOKEN: token }, timeout: 15000 }),
  error => error.code === 2 && error.stdout === '' && /engine_source_lock_mismatch/.test(error.stderr));

  const engineWorker = await childOrigin(t, spawn(python, [...engineArgs, lock], {
    env: { ...pythonEnv, OPEN_EVALS_ENGINE_TOKEN: token }, stdio: ['ignore', 'pipe', 'inherit'],
  }));
  const systemWorker = await childOrigin(t, spawn(process.execPath, [...systemServe, '--source-lock', lock], {
    env: probeEnvironment(python, pythonEnv.PYTHONPATH), stdio: ['ignore', 'pipe', 'inherit'],
  }));
  for (const [kind, origin, probe] of [
    ['engine', engineWorker, '--probe'], ['system', systemWorker, '--probe-suites'],
  ]) {
    const match = await check(kind, origin, [], token, undefined, '--source-lock-sha256', expected, probe);
    assert.equal(match.status, 0, match.stderr);
    const report = JSON.parse(match.stdout);
    assert.equal(report.schema, 'open-evals-worker-capabilities-v3');
    assert.deepEqual(report.source, { version: pin.version, sourceSha256: pin.source_sha256, sourceLockSha256: expected });
    assert.equal(report.sourceLockMatches, true);
    assert.equal((report.probe ?? report.suiteProbe).verified, true);
    assert.equal(report.distribution, undefined);
    assert.doesNotMatch(match.stdout, /source-lock\.json|file:\/\/|not-a-credential/);
    const mismatch = await check(kind, origin, [], token, undefined, '--source-lock-sha256', '0'.repeat(64), probe);
    assert.equal(mismatch.status, 3);
    assert.equal(JSON.parse(mismatch.stdout).sourceLockMatches, false);
    assert.equal(JSON.parse(mismatch.stdout).probe, undefined);
    assert.equal(JSON.parse(mismatch.stdout).suiteProbe, undefined);
    const wheel = await check(kind, origin, [], token, expected);
    assert.equal(wheel.status, 3);
    assert.equal(JSON.parse(wheel.stdout).wheelMatches, false);
  }

  const module = join(project, 'src/open_evals_engine/bfcl_gym.py');
  const original = await readFile(module);
  await writeFile(module, Buffer.concat([original, Buffer.from('\n# Test-only source drift\n')]));
  for (const [origin, route, error] of [
    [engineWorker, '/v1/runs', 'engine_worker_source_lock_mismatch'],
    [systemWorker, '/v1/system-runs', 'system_engine_source_lock_mismatch'],
  ]) {
    const inventory = await fetch(origin + capabilities, { headers: authorization });
    assert.equal(inventory.status, 503);
    assert.deepEqual(await inventory.json(), { error });
    const dispatch = await fetch(origin + route, {
      method: 'POST', headers: { ...authorization, 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(dispatch.status, 503);
    assert.deepEqual(await dispatch.json(), { error });
  }
  await writeFile(module, original);
  for (const origin of [engineWorker, systemWorker]) {
    assert.equal((await fetch(origin + capabilities, { headers: authorization })).status, 200);
  }
});

test('the system worker advertises its pinned Python engine and replays the suite through it', {
  timeout: 45000, skip: !process.env.OPEN_EVALS_TEST_ENGINE_PIN && 'Supply an engine wheel pin and its runtime search path',
}, async t => {
  const pin = process.env.OPEN_EVALS_TEST_ENGINE_PIN;
  const site = process.env.OPEN_EVALS_TEST_ENGINE_PATH ?? '';
  const python = process.env.OPEN_EVALS_PYTHON ?? 'python3.12';
  const expected = JSON.parse(await readFile(pin, 'utf8'));
  const origin = await systemProbeOrigin(t, python, pin, site);
  assert.equal((await fetch(origin + capabilities)).status, 401);
  const match = await check('system', origin, suiteRoutes, token, expected.wheel_sha256, '--probe-suites');
  assert.equal(match.status, 0, match.stderr);
  const inventory = JSON.parse(match.stdout);
  assert.equal(inventory.schema, 'open-evals-worker-capabilities-v2');
  assert.deepEqual(inventory.distribution, { version: expected.version, sourceSha256: expected.source_sha256, wheelSha256: expected.wheel_sha256 });
  assert.equal(inventory.wheelMatches, true);
  assert.equal(inventory.suiteProbe.verified, true);
  assert.doesNotMatch(match.stdout, /origin|file:\/\/|not-a-credential/);
  const wrongSha = (expected.wheel_sha256[0] === '0' ? '1' : '0') + expected.wheel_sha256.slice(1);
  const different = await check('system', origin, suiteRoutes, token, wrongSha, '--probe-suites');
  assert.equal(different.status, 3);
  assert.equal(JSON.parse(different.stdout).wheelMatches, false);
  assert.equal(JSON.parse(different.stdout).suiteProbe, undefined);
  const unpinned = await systemProbeOrigin(t, python);
  const unavailable = await check('system', unpinned, suiteRoutes, token, expected.wheel_sha256, '--probe-suites');
  assert.equal(unavailable.status, 3);
  assert.equal(JSON.parse(unavailable.stdout).wheelMatches, false);
  assert.equal(JSON.parse(unavailable.stdout).suiteProbe, undefined);
  await rejectsSystemPin(pin, probeEnvironment(python, [engineSource, site].join(delimiter)));
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-system-pin-'));
  t.after(() => rm(directory, { recursive: true }));
  const wrongPin = join(directory, 'wrong-pin.json');
  await writeFile(wrongPin, JSON.stringify({ ...expected, wheel_sha256: wrongSha }));
  await rejectsSystemPin(wrongPin, probeEnvironment(python, site));
  t.diagnostic(`Attested ${expected.wheel_sha256} and replayed ${inventory.suiteProbe.reportFingerprint}`);
});

test('the system probe detects that an available graph worker cannot aggregate its suite', { timeout: 25000 }, async t => {
  const origin = await systemProbeOrigin(t, '/nonexistent-open-evals-probe-python');
  const inventory = await check('system', origin, [...suiteRoutes, '/v1/system-suites/execution/cancel']);
  assert.equal(inventory.status, 0, inventory.stderr);
  const incomplete = await check('system', origin, [], token, undefined, '--probe-suites');
  assert.equal(incomplete.status, 2);
  assert.equal(incomplete.stderr.trim(), 'worker_suite_probe_aggregation_unavailable');
  assert.equal(incomplete.stdout, '');
});

test('the system probe refuses a missing method before dispatch and rejects an unverified plan', { timeout: 25000 }, async t => {
  const routes = [{ method: 'GET', path: capabilities }, ...suiteRoutes.map(path => ({ method: 'POST', path, maxRequestBytes: 1048576 }))];
  routes[routes.length - 1] = { method: 'GET', path: suiteRoutes[2] };
  const inventory = { schema: 'open-evals-worker-capabilities-v1', kind: 'system', routes };
  const posted = [];
  const origin = await listen(t, createServer((request, response) => {
    if (request.method === 'POST') {
      posted.push(request.url);
      request.resume();
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(inventory));
  }));
  const unavailable = await check('system', origin, [], token, undefined, '--probe-suites');
  assert.equal(unavailable.status, 3);
  assert.deepEqual(JSON.parse(unavailable.stdout).missing, [suiteRoutes[2]]);
  assert.deepEqual(posted, []);

  routes[routes.length - 1] = { method: 'POST', path: suiteRoutes[2], maxRequestBytes: 1048576 };
  const unsupported = await check('system', origin, [], token, undefined, '--probe-suites');
  assert.equal(unsupported.status, 2);
  assert.equal(unsupported.stderr.trim(), 'worker_suite_probe_plan_invalid');
  assert.deepEqual(posted, [suiteRoutes[0]]);
  const wrongKind = await check('engine', origin, [], token, undefined, '--probe-suites');
  assert.equal(wrongKind.status, 2);
  assert.match(wrongKind.stderr, /open-evals workers check/);
});

test('the CLI rejects malformed or oversized inventories and unsafe origins', { timeout: 25000 }, async t => {
  let payload = '{"schema":"open-evals-worker-capabilities-v1","kind":"system","kind":"system","routes":[]}';
  const origin = await listen(t, createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(payload);
  }));
  const invalid = await check('system', origin, []);
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stderr.trim(), 'worker_capabilities_invalid');
  payload = ' '.repeat(32 * 1024 + 1);
  assert.equal((await check('system', origin, [])).stderr.trim(), 'worker_capabilities_invalid');
  const unsafe = await check('system', 'http://example.invalid', []);
  assert.equal(unsafe.status, 2);
  assert.match(unsafe.stderr, /Configure OPEN_EVALS_SYSTEM_ORIGIN and OPEN_EVALS_SYSTEM_TOKEN/);
});
