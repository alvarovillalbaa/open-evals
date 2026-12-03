import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { loadScenarioRegistry } from '../../apps/cli/src/system/scenarios.mjs';
import { fingerprintScenarioCliArchive, fingerprintScenarioCliRecovery, importScenarioCliArchive, importScenarioCliRecovery }
  from '../../packages/core/src/scenario-campaign-import.mjs';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));

function system(args, value, status = 0) {
  const result = spawnSync(process.execPath, [cli, 'system', ...args], {
    env: {}, input: value && JSON.stringify(value), encoding: 'utf8', timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  return result.stdout ? JSON.parse(result.stdout) : undefined;
}

function importCampaign(directory, pin) {
  system(['campaign-source-pin', directory, '--out', pin]);
  return system(['campaign-import', directory, '--source-pin', pin]);
}

test('graph recovery keeps scored cases and forbids repeat target dispatch', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-graph-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const local = name => join(root, name);
  const receipts = async () => (await readFile(local('calls.txt'), 'utf8')).trim().split('\n');
  const plan = { schema: 'open-evals-system-plan-v1', id: 'recovery-graph', concurrency: 1,
    nodes: ['llm', 'agent'].map((kind, index) => ({ id: kind, kind, instructions: 'Return the case identifier',
      adapter: 'fixture', provider: 'fixture', model: 'fixture-' + kind, receiveInput: index === 0,
      dependsOn: index ? ['llm'] : [], reads: index ? ['llm'] : [], output: { type: 'string' } })),
    outputs: ['agent'] };
  const driver = `
    import { appendFile } from 'node:fs/promises';
    export async function runSystemNode({ node, evidence }) {
      const text = evidence.input?.transcript.at(-1).content ?? evidence.dependencies[0].output;
      await appendFile('calls.txt', text + ':' + node.id + '\\n');
      if (process.env.FIXTURE_STOP === 'target' && text === 'second' && node.id === 'llm') process.exit(75);
      return { output: text, adapter: node.adapter, provider: node.provider, model: node.model, requestId: crypto.randomUUID() };
    }
  `;
  await Promise.all([
    writeFile(local('driver.mjs'), driver),
    writeFile(local('target.json'), JSON.stringify({ kind: 'system', module: 'driver.mjs', plan })),
    writeFile(local('cases.json'), JSON.stringify({ scenarios: ['first', 'second'].map(id => ({ id, objective: id,
      simulator: { opening_intent: id, scripted_opening: id },
      execution: { channel: 'text', max_user_turns: 3 },
      evaluation: { severity: 'S1', success_criteria: ['Return the identifier'], threshold: 0.8 },
    })) })),
    writeFile(local('runtime.mjs'), `
      export const eveSessionReservationMicrousd = 10000;
      export function eveRuntime({ model, budgetMicrousd, append }) {
        let reserved = 0;
        return { identity: { provider: 'fixture' }, async call({ role, input }) {
          reserved += eveSessionReservationMicrousd;
          if (reserved > budgetMicrousd) throw new Error('Fixture exceeded its remaining budget');
          await append({ type: 'eve-reservation', model, reserveMicrousd: 10000 });
          if (process.env.FIXTURE_STOP === 'planner' && role === 'planner' && input.objective === 'second') process.exit(75);
          if (process.env.FIXTURE_STOP === 'failed-planner' && role === 'planner' && input.objective === 'second') throw new Error('Fixture planner failed');
          const text = role === 'judge'
            ? JSON.stringify({ passed: true, score: 90, rationale: 'Identifier returned', evidenceTurns: [2] })
            : role === 'navigator' ? '[END]' : 'Ask once';
          return { text, requestId: crypto.randomUUID() };
        } };
      }
    `),
  ]);
  const args = ['scenario', 'demo', '--scenarios', 'cases.json', '--runtime', 'runtime.mjs', '--judge', 'fixture-judge',
    '--target-config', 'target.json', '--budget-usd', '0.1', '--execute'];
  const env = value => ({ HOME: root, TMPDIR: root, FIXTURE_STOP: value });
  const run = (destination, parent, fault = '') => spawnSync(process.execPath,
    [cli, ...args, '--out', destination, ...(parent ? ['--resume-from', parent] : [])],
    { cwd: root, env: env(fault), encoding: 'utf8', timeout: 10_000 });
  const parent = 'interrupted';
  assert.equal(run(parent, null, 'planner').status, 75);
  await assert.rejects(stat(local(parent + '/results.json')), { code: 'ENOENT' });
  assert.deepEqual(await receipts(), ['first:llm', 'first:agent']);
  await writeFile(local('driver.mjs'), driver + '\n// changed target\n');
  const changed = run('changed', parent);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /same sealed campaign plan/);
  await writeFile(local('driver.mjs'), driver);

  async function contend(destination) {
    const child = spawn(process.execPath, [cli, ...args, '--out', destination, '--resume-from', parent],
      { cwd: root, env: env(''), signal: AbortSignal.timeout(10_000) });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [status] = await once(child, 'close');
    return { destination, status, stdout, stderr };
  }
  const siblings = await Promise.all([contend('resume-a'), contend('resume-b')]);
  assert.deepEqual(siblings.map(item => item.status).sort(), [0, 1]);
  const winner = siblings.find(item => item.status === 0);
  const loser = siblings.find(item => item.status === 1);
  assert.match(loser.stderr, /already reserved a recovery attempt/);
  assert.equal((await stat(local(parent + '/.graph-recovery.claim'))).mode & 0o777, 0o600);
  const continued = JSON.parse(winner.stdout);
  assert.deepEqual({ ...continued, out: 'resumed' },
    { out: 'resumed', planned: 2, scored: 2, reused: 1, previouslyCommittedMicrousd: 40_000 });
  assert.deepEqual(await receipts(), ['first:llm', 'first:agent', 'second:llm', 'second:agent']);
  const unclaimed = run('bad-child', loser.destination);
  assert.equal(unclaimed.status, 1);
  assert.match(unclaimed.stderr, /original parent reservation/);
  await assert.rejects(stat(local('bad-child')), { code: 'ENOENT' });
  const replayed = run('verified-noop', winner.destination);
  assert.equal(replayed.status, 0, replayed.stderr);
  assert.equal(JSON.parse(replayed.stdout).reused, 2);
  assert.equal(await readFile(local('verified-noop/events.jsonl'), 'utf8'), '');
  assert.deepEqual(await receipts(), ['first:llm', 'first:agent', 'second:llm', 'second:agent']);

  assert.equal(run('uncertain', null, 'target').status, 75);
  const beforeBlocked = await receipts();
  const blocked = run('blocked', 'uncertain');
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /already invoked its graph target/);
  assert.deepEqual(await receipts(), beforeBlocked);
  await assert.rejects(stat(local('blocked')), { code: 'ENOENT' });

  const failed = run('failed-planner', null, 'failed-planner');
  assert.equal(failed.status, 3, failed.stderr);
  await writeFile(local('driver.mjs'), 'throw new Error("Replay loaded the target driver");');
  const single = importCampaign(local('failed-planner'), local('failed-planner.pin.json'));
  assert.equal(single.schema, 'open-evals-scenario-campaign-import-v1');
  const source = async (directory, complete) => ({
    plan: await readFile(local(directory + '/plan.json'), 'utf8'),
    journal: await readFile(local(directory + '/events.jsonl'), 'utf8'),
    results: complete ? await readFile(local(directory + '/results.json'), 'utf8') : null,
  });
  const sources = [await source(parent, false), await source(winner.destination, true)];
  const expectedArchive = await importScenarioCliRecovery(fingerprintScenarioCliRecovery(sources), sources);
  const archive = importCampaign(local(winner.destination), local('graph-recovery.pin.json'));
  assert.deepEqual(archive, expectedArchive);
  assert.equal(archive.schema, 'open-evals-scenario-campaign-import-v2');
  assert.deepEqual(archive.summary, { planned: 2, scored: 2, reservedMicrousd: 70_000, attempts: 2, reused: 1 });
  const verified = system(['verify', '-'], archive);
  assert.equal(verified.verified, true);
  assert.equal(verified.fingerprint, archive.fingerprint);
  assert.deepEqual(system(['verify', '-', '--fingerprint', archive.fingerprint], archive), verified);
  system(['verify', '-', '--fingerprint', single.fingerprint], archive, 2);
  const unsafe = structuredClone(archive.sources);
  unsafe[0].journal = await readFile(local('uncertain/events.jsonl'), 'utf8');
  const changedPin = fingerprintScenarioCliRecovery(unsafe).attempts[0];
  const changedChild = JSON.parse(unsafe[1].plan);
  changedChild.recovery = { ...changedChild.recovery, ...changedPin };
  unsafe[1].plan = JSON.stringify(changedChild);
  await assert.rejects(importScenarioCliRecovery(fingerprintScenarioCliRecovery(unsafe), unsafe),
    /already invoked its graph target/);

  const token = 'fixture-token-for-graph-recovery';
  const worker = createSystemWorker({ token, scenarioRegistry: { get() { throw new Error('Replay touched the registry'); } } });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => { worker.closeAllConnections(); return new Promise(resolve => worker.close(resolve)); });
  const failureRequest = { artifact: archive, fingerprint: archive.fingerprint };
  const response = await fetch(`http://127.0.0.1:${worker.address().port}/v1/scenario-campaign-runs/failures`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(failureRequest), signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), system(['campaign-failures', '-'], failureRequest));
  await t.test('self-hosted archive verification, failure review and calibration use the pinned import', async t => {
    const child = spawn(process.execPath, [cli, 'system', 'serve', '--scenario-archives', '--port', '0'], {
      cwd: root, env: { HOME: root, TMPDIR: root, OPEN_EVALS_SYSTEM_TOKEN: token }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    const closed = once(child, 'close');
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed; });
    const [line] = await Promise.race([once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) }),
      closed.then(() => { throw new Error('Archive worker exited before startup'); })]);
    const address = /127\.0\.0\.1:\d+/.exec(String(line))?.[0];
    assert.ok(address, String(line));
    const origin = 'http://' + address;
    const path = '/v1/scenario-campaign-archives';
    const headers = { Authorization: 'Bearer ' + token };
    async function post(route, value, status = 200, credentials = headers) {
      const response = await fetch(origin + route, { method: 'POST',
        headers: { 'Content-Type': 'application/json', ...credentials }, body: JSON.stringify(value),
        signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, status, await response.clone().text());
      return response.json();
    }
    const inventory = await fetch(origin + '/v1/capabilities', { headers, signal: AbortSignal.timeout(5000) });
    assert.equal(inventory.status, 200);
    const actions = ['verify', 'failures', 'failures/review-case', 'calibration-case', 'calibration-review'];
    assert.deepEqual((await inventory.json()).routes, [...actions.map(action => ({ method: 'POST',
      path: path + '/' + action, maxRequestBytes: 12 * 1024 * 1024 + 1024 })), { method: 'GET', path: '/v1/capabilities' }]);
    assert.deepEqual(await post(path + '/verify', failureRequest), verified);
    const singleRequest = { artifact: single, fingerprint: single.fingerprint };
    assert.deepEqual(await post(path + '/verify', singleRequest), system(['verify', '-'], single));
    assert.deepEqual(await post(path + '/failures', failureRequest), system(['campaign-failures', '-'], failureRequest));
    const failures = await post(path + '/failures', singleRequest);
    assert.equal(failures.failures.length, 1);
    const reviewRequest = { ...singleRequest, runId: failures.failures[0].runId };
    const review = await post(path + '/failures/review-case', reviewRequest);
    assert.deepEqual(review, system(['campaign-failure-case', '-'], reviewRequest));
    assert.deepEqual(review.evidence.output, []);
    await post(path + '/verify', { artifact: archive }, 422);
    await post(path + '/verify', { artifact: archive, fingerprint: null }, 422);
    await post(path + '/verify', { artifact: archive, fingerprint: single.fingerprint }, 422);
    await post(path + '/verify', { ...failureRequest, artifact: { ...archive, summary: { ...archive.summary, scored: 0 } } }, 422);
    await post(path + '/failures/review-case', { ...reviewRequest, fingerprint: archive.fingerprint }, 422);
    await post(path + '/verify', failureRequest, 401, {});
    await post('/v1/scenario-campaign-runs/verify', archive, 404);

    const runId = JSON.parse(archive.sources.at(-1).results).find(row => row.scenarioId === 'first').runId;
    const parentStart = archive.sources[0].journal.trim().split('\n').map(JSON.parse)
      .find(event => event.type === 'case-started' && event.scenarioId === 'first');
    assert.equal(runId, parentStart.runId);
    const selection = { ...failureRequest, runId };
    const scored = await post(path + '/calibration-case', { ...selection, group: 'reserved-cohort' });
    const cliPin = ['--fingerprint', archive.fingerprint, '--run', runId];
    assert.deepEqual(scored, system(['campaign-calibration-case', '-', ...cliPin, '--group', 'reserved-cohort'], archive));
    assert.equal(scored.observation.score, 0.9);
    assert.equal((await post(path + '/calibration-case', { ...selection, group: 'reserved-cohort', policy: true })).observation.score, 1);
    const blind = await post(path + '/calibration-review', selection);
    assert.deepEqual(blind, { id: scored.id, evidence: scored.evidence });
    assert.deepEqual(blind, system(['campaign-calibration-review', '-', ...cliPin], archive));
    assert.doesNotMatch(JSON.stringify(blind), /Identifier returned|Ask once|fixture-judge|source_sha256|observation|score|receipt:/);
    const singleId = JSON.parse(single.sources.results).find(row => row.status === 'scored').runId;
    const singleBlind = await post(path + '/calibration-review', { ...singleRequest, runId: singleId });
    assert.notEqual(singleBlind.id, blind.id);
    assert.deepEqual(singleBlind.evidence, blind.evidence);
    await post(path + '/calibration-review', { ...singleRequest, runId: failures.failures[0].runId }, 422);
    await post(path + '/calibration-review', { ...selection, fingerprint: single.fingerprint }, 422);
    await post(path + '/calibration-review', { ...selection, group: 'reserved-cohort' }, 422);
    await post(path + '/calibration-review', selection, 401, {});
    const wrongSchema = { ...selection, artifact: { schema: 'open-evals-scenario-campaign-artifact-v2' } };
    assert.deepEqual(await post(path + '/calibration-case', { ...wrongSchema, group: 'reserved-cohort' }, 422),
      { error: 'invalid_scenario_cli_artifact' });
    const registered = await fetch(`http://127.0.0.1:${worker.address().port}/v1/scenario-campaign-runs/calibration-case`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...selection, group: 'reserved-cohort' }), signal: AbortSignal.timeout(5000),
    });
    assert.equal(registered.status, 422);
    assert.deepEqual(await registered.json(), { error: 'scenario_calibration_requires_registered_archive' });
  });
  if (process.env.OPEN_EVALS_TEST_GRAPH_RECOVERY_ARTIFACT) {
    await writeFile(process.env.OPEN_EVALS_TEST_GRAPH_RECOVERY_ARTIFACT, JSON.stringify(archive) + '\n',
      { flag: 'wx', mode: 0o600 });
  }
});

// T2. Both drivers use fictional conversations and do not contact any service.
test('CLI seals and replays browser and Realtime target evidence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-targets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = join(root, 'runtime.mjs');
  const scenarios = join(root, 'scenarios.json');
  const driver = join(root, 'driver.mjs');
  const config = join(root, 'target.json');
  await writeFile(scenarios, JSON.stringify({ scenarios: [{ id: 'hours', objective: 'Verify office hours',
    simulator: { opening_intent: 'Ask when the office opens', private_facts: { note: 'SIMULATOR-PRIVATE' } },
    execution: { channel: 'text', max_user_turns: 2 },
    evaluation: { severity: 'S1', success_criteria: ['Confirm the hours'] } }] }));
  await writeFile(runtime, `
    export const eveSessionReservationMicrousd = 10000;
    export function eveRuntime() {
      return { identity: { provider: 'fixture' }, async call({ role, input }) {
        if (role === 'judge' && process.env.SCENARIO_TEST_RECEIPT === 'invalid-judge') {
          return { text: 'Invalid fixture verdict', requestId: crypto.randomUUID() };
        }
        if (role === 'navigator' && process.env.SCENARIO_TEST_RECEIPT === 'navigator-end') {
          return { text: '[END]', requestId: crypto.randomUUID() };
        }
        const text = role === 'judge' ? JSON.stringify({ passed: true, score: 100, rationale: 'Hours confirmed', evidenceTurns: [2, 4] })
          : role === 'navigator' ? (input.transcript.length ? 'And Saturday?' : 'When do you open?') : 'Ask about both days';
        return { text, requestId: crypto.randomUUID() };
      } };
    }
  `);
  const driverSource = `
    const answer = message => message === 'And Saturday?' ? 'Ten to noon' : 'Nine to five';
    export function runBrowserChat(_config, run) { return run(async message => answer(message)); }
    export function realtimeTextSession() {
      let turns = 0;
      return { close() {}, async turn(message) {
        turns++;
        const mode = process.env.SCENARIO_TEST_RECEIPT;
        return { output: answer(message), requestId: 'rt-' + (mode === 'duplicate' ? 1 : turns),
          ...(mode === 'missing' ? {} : { usage: { input_tokens: 8 * turns, output_tokens: 3 } }) };
      } };
    }
  `;
  await writeFile(driver, driverSource);
  const driverSha256 = createHash('sha256').update(driverSource).digest('hex');
  const run = (args, receipt = '') => spawnSync(process.execPath, [cli, 'scenario', ...args], {
    encoding: 'utf8', timeout: 5000, env: { OPENAI_API_KEY: 'fixture-key', SCENARIO_TEST_RECEIPT: receipt },
  });
  const demo = ['demo', '--scenarios', scenarios, '--runtime', runtime, '--judge', 'fixture', '--target-config', config];
  const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
  const browser = { kind: 'browser', module: driver, identity: 'fictional-chatbot', url: 'https://staging.qa.test/chat',
    inputName: 'Message', submitName: 'Send', responseSelector: '.reply' };
  const realtime = { kind: 'openai-realtime', module: driver, model: 'realtime-fixture' };

  for (const [target, reason] of [[{ ...browser, responseSelector: '' }, /reply locator/],
    ...['id', 'data-Reply', 'data-', 'data-qa] .reply', 'data-a\n', null, 12].map(responseIdAttribute =>
      [{ ...browser, responseIdAttribute }, /response IDs/]),
    [{ ...realtime, model: '' }, /Realtime model/], [{ ...realtime, identity: 'another-model' }, /Realtime model/]]) {
    await writeFile(config, JSON.stringify(target));
    const result = run(demo);
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
  }

  const savedRuns = new Map();
  for (const [target, provider, identity] of [[browser, 'playwright', browser.identity], [realtime, 'openai-realtime', realtime.model]]) {
    await writeFile(config, JSON.stringify(target));
    const preview = run(demo);
    assert.equal(preview.status, 0, preview.stderr);
    const summary = JSON.parse(preview.stdout);
    assert.deepEqual(summary.targetModels, [identity]);
    assert.equal(summary.externalTargetModuleSha256, driverSha256);
    assert.equal(summary.maxExternalTargetTurns, 2);
    const dest = join(root, provider);
    const result = run([...demo, '--execute', '--out', dest]);
    assert.equal(result.status, 0, result.stderr);
    const saved = await readJson(join(dest, 'plan.json'));
    assert.equal(saved.sha256, summary.sha256);
    assert.equal(saved.seal.externalTargetModuleSha256, driverSha256);
    const journal = join(dest, 'events.jsonl');
    const events = (await readFile(journal, 'utf8')).trim().split('\n').map(JSON.parse);
    const replies = events.filter(event => event.type === 'completed' && event.stage === 'target');
    assert.deepEqual(replies.map(({ provider, model, output }) => [provider, model, output]),
      [[provider, identity, 'Nine to five'], [provider, identity, 'Ten to noon']]);
    if (provider === 'openai-realtime') assert.deepEqual(replies.map(event => [event.requestId, event.inputTokens, event.outputTokens]),
      [['rt-1', 8, 3], ['rt-2', 16, 3]]);
    savedRuns.set(provider, { dest, events, journal });
  }

  for (const fault of ['missing', 'duplicate']) {
    const dest = join(root, fault);
    const result = run([...demo, '--execute', '--out', dest], fault);
    assert.equal(result.status, 3, result.stderr);
    const [row] = await readJson(join(dest, 'results.json'));
    assert.equal(row.status, 'infrastructure_error');
    const journal = await readFile(join(dest, 'events.jsonl'), 'utf8');
    assert.match(journal, /"type":"failed","stage":"target"/);
    assert.doesNotMatch(journal, /"stage":"judge"/);
  }
  for (const fault of ['invalid-judge', 'navigator-end']) {
    const dest = join(root, fault);
    const result = run([...demo, '--execute', '--out', dest], fault);
    assert.equal(result.status, 3, result.stderr);
  }

  await writeFile(driver, 'throw new Error("Offline replay must not load a target driver");');
  for (const fault of ['missing', 'duplicate']) {
    const dest = join(root, fault);
    const artifact = importCampaign(dest, join(root, fault + '.pin.json'));
    const [row] = await readJson(join(dest, 'results.json'));
    const failedStage = (await readFile(join(dest, 'events.jsonl'), 'utf8')).trim().split('\n')
      .map(JSON.parse).find(event => event.type === 'failed');
    const request = { artifact, fingerprint: artifact.fingerprint };
    const report = system(['campaign-failures', '-'], request);
    assert.deepEqual(report.failures, [{ runId: row.runId, kind: 'stage_failure', stage: 'target',
      sequence: failedStage.sequence, superseded: false }]);
    assert.doesNotMatch(JSON.stringify(report), /Nine to five|When do you open|rt-1/);
    system(['campaign-failures', '-'], { ...request, fingerprint: '0'.repeat(64) }, 2);
    const reviewRequest = { ...request, runId: row.runId };
    const review = system(['campaign-failure-case', '-'], reviewRequest);
    assert.equal(review.evidence.input, 'Verify office hours');
    assert.deepEqual(JSON.parse(review.evidence.rubric).success_criteria, ['Confirm the hours']);
    assert.deepEqual(review.evidence.output, fault === 'missing' ? [{ role: 'user', content: 'When do you open?' }] : [
      { role: 'user', content: 'When do you open?' }, { role: 'assistant', content: 'Nine to five' },
      { role: 'user', content: 'And Saturday?' },
    ]);
    assert.doesNotMatch(JSON.stringify(review), /SIMULATOR-PRIVATE|rt-1|Ten to noon|requestId|score/);
    system(['campaign-failure-case', '-'], { ...reviewRequest, runId: 'unavailable' }, 2);
    if (fault === 'missing') {
      const altered = structuredClone(artifact.sources);
      const events = altered.journal.trim().split('\n').map(JSON.parse);
      events.find(event => event.type === 'invoked' && event.stage === 'target').input.transcript[0].content = 'Unrecorded message';
      altered.journal = events.map(event => JSON.stringify(event)).join('\n') + '\n';
      const pinned = await importScenarioCliArchive(fingerprintScenarioCliArchive(altered), altered);
      system(['campaign-failure-case', '-'], { artifact: pinned, fingerprint: pinned.fingerprint, runId: row.runId }, 2);
    }
  }
  for (const [fault, classification] of [
    ['invalid-judge', { kind: 'invalid_judge_verdict', stage: 'judge' }],
    ['navigator-end', { kind: 'unattributed_failure' }],
  ]) {
    const dest = join(root, fault);
    const artifact = importCampaign(dest, join(root, fault + '.pin.json'));
    const [row] = await readJson(join(dest, 'results.json'));
    const report = system(['campaign-failures', '-'], { artifact, fingerprint: artifact.fingerprint });
    assert.deepEqual(report.failures, [{ runId: row.runId, ...classification, superseded: false }]);
    assert.doesNotMatch(JSON.stringify(report), /Invalid fixture verdict/);
    const review = system(['campaign-failure-case', '-'], { artifact, fingerprint: artifact.fingerprint, runId: row.runId });
    assert.equal(review.evidence.output.length, fault === 'navigator-end' ? 0 : 4);
    assert.doesNotMatch(JSON.stringify(review), /Invalid fixture verdict|SIMULATOR-PRIVATE/);
  }
  for (const [provider, { dest, events, journal }] of savedRuns) {
    const report = join(root, `${provider}-replay.json`);
    const replay = run(['replay', dest, report]);
    assert.equal(replay.status, 0, replay.stderr);
    assert.deepEqual(JSON.parse(replay.stdout), { verified: 1, total: 1 });
    if (provider === 'playwright') {
      events.find(event => event.type === 'invoked' && event.stage === 'target').input.transcript[0].content = 'Different question';
    } else {
      events.find(event => event.type === 'completed' && event.stage === 'target').model = 'another-model';
    }
    await writeFile(journal, events.map(event => JSON.stringify(event)).join('\n') + '\n');
    const altered = join(root, `${provider}-altered.json`);
    const result = run(['replay', dest, altered]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal((await readJson(altered)).results[0].replay, 'invalid_trace');
  }
});

test('CLI scores a mixed system and replays failed graph branches without loading its driver', async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-system-target-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = join(root, 'runtime.mjs');
  const driver = join(root, 'driver.mjs');
  const scenarios = join(root, 'scenarios.json');
  const config = join(root, 'target.json');
  const buildNode = (id, kind, dependsOn = [], reads = []) => ({ id, kind, dependsOn, reads, instructions: `Run ${id}`,
    adapter: `fixture-${kind}-adapter`, provider: 'fixture-provider', model: `fixture-${kind}-model`,
    receiveInput: id === 'opening', output: { type: 'string' } });
  const plan = { schema: 'open-evals-system-plan-v1', id: 'office-hours-system', concurrency: 2,
    nodes: [buildNode('opening', 'llm'), buildNode('closing', 'agent'),
      buildNode('merge', 'agent', ['opening', 'closing'], ['opening', 'closing']),
      buildNode('publish', 'llm', ['merge', 'closing'], ['merge'])], outputs: ['publish'] };
  await Promise.all([
    writeFile(scenarios, JSON.stringify({ scenarios: [{ id: 'hours', objective: 'Verify office hours',
      simulator: { opening_intent: 'Ask when the office opens', scripted_opening: 'What are the hours?' },
      execution: { channel: 'text', max_user_turns: 1 }, evaluation: { severity: 'S1', success_criteria: ['Confirm the hours'] } }] })),
    writeFile(config, JSON.stringify({ kind: 'system', module: driver, plan })),
    writeFile(runtime, `
      export const eveSessionReservationMicrousd = 10000;
      export function eveRuntime({ model, append }) {
        return { identity: { provider: 'fixture' }, async call({ role, input }) {
          await append({ type: 'eve-reservation', model, reserveMicrousd: 10000 });
          if (role === 'judge' && input.transcript[1]?.content !== 'Nine to five') throw new Error('Unexpected projected answer');
          const text = role === 'judge' ? JSON.stringify({ passed: true, score: 100, rationale: 'Hours confirmed', evidenceTurns: [2] })
            : 'Ask when the office opens';
          return { text, requestId: crypto.randomUUID() };
        } };
      }
    `),
    writeFile(driver, `
      import assert from 'node:assert/strict';
      const parallel = Promise.withResolvers();
      export async function runSystemNode({ node, evidence }) {
        const { id, provider, model, adapter } = node;
        if (id !== 'opening') assert.equal('input' in evidence, false);
        let output;
        if (id === 'opening') {
          assert.deepEqual(evidence.input, { transcript: [{ role: 'user', content: 'What are the hours?' }] });
          await parallel.promise;
          if (process.env.GRAPH_FIXTURE_MODE === 'fail') throw new Error('Fixture provider unavailable');
          output = process.env.GRAPH_FIXTURE_MODE === 'quality' ? 'Eight' : 'Nine';
        } else if (id === 'closing') {
          parallel.resolve();
          output = 'five';
        } else if (id === 'publish' && process.env.GRAPH_FIXTURE_MODE === 'quality') {
          output = 'Nine to five';
        } else {
          output = evidence.dependencies.map(item => item.output).join(' to ');
        }
        return { provider, model, adapter, requestId: id + '-fixture-call', output };
      }
      export async function judgeSystemEvidence({ judge, evidence, council }) {
        assert.deepEqual(evidence, [{ id: 'hour', value: 'five' }]);
        if (judge.provider === 'openai-decisions') {
          const { adapter, provider, model } = judge;
          return { adapter, provider, model, requestId: 'scoped-' + model, usage: { inputTokens: 10, outputTokens: 2 },
            decision: { passProbability: 0.52, evidenceConfidence: 0.99, selectedEvidenceId: 'hour' } };
        }
        if (council.phase === 'adjudicator') {
          assert.deepEqual(council.votes.map(vote => [vote.memberId, vote.score]), [['second', 95], ['third', 95]]);
          assert.deepEqual(council.quorum, { minimumScored: 2, abstainedMemberIds: ['first'] });
        }
        return { ...judge, requestId: 'scoped-' + judge.model, score: council.phase === 'adjudicator' ? 70 : 95,
          rationale: 'Assessed whether the output specifies the time zone.',
          citations: [{ evidenceId: 'hour', quote: 'five' }] };
      }
    `),
  ]);
  const run = (args, mode = '') => spawnSync(process.execPath, [cli, 'scenario', ...args], {
    encoding: 'utf8', timeout: 8000, env: { GRAPH_FIXTURE_MODE: mode },
  });
  const demo = ['demo', '--scenarios', scenarios, '--runtime', runtime, '--judge', 'fixture', '--target-config', config];
  const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
  const readJournal = async dest => (await readFile(join(dest, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const preview = run(demo);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).maxExternalNodeCalls, 4);
  const scored = join(root, 'scored');
  const success = run([...demo, '--execute', '--out', scored]);
  assert.equal(success.status, 0, success.stderr);
  const savedPlan = await readJson(join(scored, 'plan.json'));
  assert.equal(savedPlan.seal.maxExternalNodeCalls, 4);
  assert.equal(savedPlan.sha256, JSON.parse(preview.stdout).sha256);
  const journal = await readJournal(scored);
  const target = journal.find(event => event.type === 'completed' && event.stage === 'target');
  assert.equal(target.model, plan.id);
  assert.equal(target.requestId, `system:${target.systemRun.fingerprint}`);
  assert.deepEqual(target.systemRun.events.slice(0, 2).map(event => [event.type, event.nodeId]),
    [['started', 'opening'], ['started', 'closing']]);
  const judge = journal.find(event => event.type === 'invoked' && event.stage === 'judge');
  assert.deepEqual(judge.input.transcript, [
    { role: 'user', content: 'What are the hours?' }, { role: 'assistant', content: 'Nine to five' },
  ]);
  const failed = join(root, 'failed');
  const failure = run([...demo, '--execute', '--out', failed], 'fail');
  assert.equal(failure.status, 3, failure.stderr);
  const failedJournal = await readJournal(failed);
  assert.equal(failedJournal.some(event => event.stage === 'judge'), false);
  const failureEvent = failedJournal.find(event => event.type === 'failed' && event.stage === 'target');
  assert.deepEqual(failureEvent.systemRun.events.filter(event => event.type === 'blocked').map(event => event.nodeId), ['merge', 'publish']);

  const checked = { ...plan, schema: 'open-evals-system-plan-v2', checks: [
    { id: 'opening-hour', kind: 'equals', severity: 'required',
      source: { kind: 'handoff', from: 'opening', to: 'merge', path: [] }, expected: 'Nine' },
    { id: 'disagreement', kind: 'same_value', severity: 'required', source: { kind: 'node_output', node: 'merge', path: [] },
      reference: { kind: 'node_output', node: 'publish', path: [] } },
    { id: 'parallel', kind: 'parallel_overlap', severity: 'required', nodes: ['opening', 'closing'] },
    { id: 'alternate-close', kind: 'equals', severity: 'diagnostic', source: { kind: 'node_output', node: 'closing', path: [] }, expected: 'six' },
  ] };
  await writeFile(config, JSON.stringify({ kind: 'system', module: driver, plan: checked }));
  const quality = join(root, 'quality');
  const control = join(root, 'control');
  const interrupted = join(root, 'interrupted');
  for (const [dest, mode, passed] of [[control, '', true], [quality, 'quality', false]]) {
    const outcome = run([...demo, '--execute', '--out', dest], mode);
    assert.equal(outcome.status, 0, outcome.stderr);
    const [row] = await readJson(join(dest, 'results.json'));
    assert.equal(row.status, 'scored');
    assert.equal(row.verdict.score, 100);
    assert.equal(row.passed, passed);
    assert.equal(row.systemEvaluations[0].passed, passed);
    assert.deepEqual(row.systemEvaluations[0].checks.map(check => check.status),
      [passed ? 'passed' : 'failed', passed ? 'passed' : 'failed', 'passed', 'failed']);
  }
  const interruptedRun = run([...demo, '--execute', '--out', interrupted], 'fail');
  assert.equal(interruptedRun.status, 3, interruptedRun.stderr);

  const semantic = { ...plan, schema: 'open-evals-system-plan-v7', concurrency: 3, checks: [
    { id: 'closing-context', kind: 'semantic', severity: 'required', minimumScore: 80,
      rubric: 'Does the closing time specify a time zone?',
      judge: { adapter: 'qualitative-fixture', provider: 'fixture-provider', model: 'fixture-qualitative' },
      council: [
        { id: 'first', adapter: 'decision-fixture', provider: 'openai-decisions', model: 'fixture-first', minimumConfidence: 0.9 },
        { id: 'second', adapter: 'qualitative-fixture', provider: 'fixture-provider', model: 'fixture-second' },
        { id: 'third', adapter: 'qualitative-fixture', provider: 'fixture-provider', model: 'fixture-third' },
      ],
      councilQuorum: 2,
      evidence: [{ id: 'hour', source: { kind: 'node_output', node: 'closing', path: [] } }] },
  ] };
  await writeFile(config, JSON.stringify({ kind: 'system', module: driver, plan: semantic }));
  const semanticDestination = join(root, 'semantic');
  const semanticRun = run([...demo, '--execute', '--out', semanticDestination]);
  assert.equal(semanticRun.status, 0, semanticRun.stderr);
  assert.equal((await readJson(join(semanticDestination, 'plan.json'))).seal.maxExternalJudgeCalls, 4);
  const semanticJournal = await readJournal(semanticDestination);
  const graphRun = semanticJournal.find(event => event.type === 'completed' && event.stage === 'target').systemRun;
  assert.equal(graphRun.schema, 'open-evals-system-run-v7');
  assert.equal(graphRun.judgments[0].council.votes[0].reason, 'decision_abstained');
  assert.equal(graphRun.judgments[0].council.votes[0].receipt.decision.selectedEvidenceId, 'hour');
  const [semanticRow] = await readJson(join(semanticDestination, 'results.json'));
  assert.equal(semanticRow.verdict.score, 100);
  assert.equal(semanticRow.passed, false);

  const scenarioManifest = join(root, 'scenario-registry.json');
  await writeFile(scenarioManifest, JSON.stringify({ schema: 'open-evals-scenario-registry-v1', campaigns: [
    { campaignId: 'graph-scenario', plan: 'semantic/plan.json', runtime: 'runtime.mjs', concurrency: 1 },
  ] }));
  const scenarioRegistry = await loadScenarioRegistry(scenarioManifest);
  const token = 'fixture-external-target-scenario-token';
  const worker = createSystemWorker({ token, scenarioRegistry });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => new Promise(resolve => worker.close(resolve)));
  const { campaignId, bindingFingerprint } = scenarioRegistry.list()[0];
  const url = `http://127.0.0.1:${worker.address().port}/v1/scenario-campaign-runs`;
  const post = (path, value) => fetch(path, { method: 'POST', body: JSON.stringify(value), signal: AbortSignal.timeout(5000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
  const replayable = await post(url, { campaignId, bindingFingerprint });
  assert.equal(replayable.status, 200);
  const artifact = await replayable.json();
  assert.deepEqual(artifact.summary, { planned: 1, scored: 1, reservedMicrousd: 20000 });
  assert.equal(artifact.results[0].passed, false);
  const archivedCheck = artifact.events.find(event => event.systemRun).systemRun.judgments[0];
  assert.equal(archivedCheck.council.votes[0].reason, 'decision_abstained');
  assert.equal(archivedCheck.receipt.score, 70);
  assert.equal((await post(`${url}/verify`, artifact)).status, 200);

  await Promise.all([driver, runtime].map(path => writeFile(path, 'throw new Error("Offline replay loaded a driver");')));
  await assert.rejects(loadScenarioRegistry(scenarioManifest), /module bytes differ/);
  const failedImport = importCampaign(failed, join(root, 'failed-graph.pin.json'));
  const failureRequest = { artifact: failedImport, fingerprint: failedImport.fingerprint };
  const report = system(['campaign-failures', '-'], failureRequest);
  const failedTurn = (await readJournal(failed)).find(event => event.type === 'failed');
  assert.deepEqual(report.failures, [{ runId: failedTurn.runId, kind: 'system_target_failure', stage: 'target',
    sequence: failedTurn.sequence, systemRunFingerprint: failedTurn.systemRun.fingerprint, superseded: false }]);
  const httpReport = await post(`${url}/failures`, failureRequest);
  assert.equal(httpReport.status, 200);
  assert.equal(httpReport.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await httpReport.json(), report);
  assert.equal((await post(`${url}/failures`, { ...failureRequest, fingerprint: '0'.repeat(64) })).status, 422);
  const unauthorized = await fetch(`${url}/failures`, { method: 'POST' });
  assert.equal(unauthorized.status, 401);
  const reviewRequest = { ...failureRequest, runId: failedTurn.runId };
  const review = system(['campaign-failure-case', '-'], reviewRequest);
  const response = await post(`${url}/failures/review-case`, reviewRequest);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), review);
  assert.equal(review.evidence.output.at(-1).role, 'user');
  assert.equal((await post(`${url}/failures/review-case`, { ...reviewRequest, fingerprint: '0'.repeat(64) })).status, 422);
  const scoredFailure = await post(`${url}/failures`, { artifact, fingerprint: artifact.fingerprint });
  assert.equal(scoredFailure.status, 200);
  assert.deepEqual((await scoredFailure.json()).failures,
    [{ runId: artifact.results[0].runId, kind: 'scored_failure', score: 100, superseded: false }]);
  const improvementUrl = new URL('/v1/prompt-improvement/evidence', url);
  const improvementRequest = { artifact, fingerprint: artifact.fingerprint, model: artifact.results[0].model };
  const improvement = system(['improvement-evidence', '-'], improvementRequest);
  const improvementHttp = await post(improvementUrl, improvementRequest);
  assert.equal(improvementHttp.status, 200);
  assert.deepEqual(await improvementHttp.json(), improvement);
  assert.equal(improvement.sourceFingerprint, artifact.fingerprint);
  assert.equal(improvement.evidence.passedCases, 0);
  const [lowest] = improvement.evidence.lowestFailingCases;
  assert.equal(lowest.score, 100);
  assert.deepEqual(lowest.failedSystemChecks, [archivedCheck.checkId]);
  assert.doesNotMatch(JSON.stringify(improvement), /transcript|rationale|citations|targetInstructions/);
  assert.equal((await post(improvementUrl, { ...improvementRequest, model: 'not-in-the-campaign' })).status, 422);
  assert.equal((await post(improvementUrl, { ...failureRequest, model: artifact.results[0].model })).status, 422);
  const fromDisk = importCampaign(semanticDestination, join(root, 'semantic-graph.pin.json'));
  const importedImprovement = { artifact: fromDisk, fingerprint: fromDisk.fingerprint, model: improvementRequest.model };
  const archivedEvidence = system(['improvement-evidence', '-'], importedImprovement);
  assert.equal(archivedEvidence.sourceFingerprint, fromDisk.fingerprint);
  assert.deepEqual(archivedEvidence.evidence, {
    ...improvement.evidence,
    lowestFailingCases: [{ ...lowest, runId: JSON.parse(fromDisk.sources.results)[0].runId }],
  });
  assert.deepEqual(await (await post(improvementUrl, importedImprovement)).json(), archivedEvidence);
  for (const [dest, expected] of [[scored, 'verified'], [failed, 'verified_failure'], [control, 'verified'], [quality, 'verified'],
    [interrupted, 'verified_failure'], [semanticDestination, 'verified']]) {
    const report = `${dest}-report.json`;
    const replay = run(['replay', dest, report]);
    assert.equal(replay.status, 0, replay.stderr);
    const [row] = (await readJson(report)).results;
    assert.equal(row.replay, expected);
    if (dest === control || dest === quality) {
      assert.equal(row.passed, dest === control);
      assert.equal(row.systemEvaluations[0].passed, dest === control);
    } else if (dest === interrupted) {
      assert.deepEqual(row.systemEvaluations[0].checks.map(check => check.status), ['unavailable', 'unavailable', 'unavailable', 'failed']);
    } else if (dest === semanticDestination) {
      assert.equal(row.passed, false);
      assert.equal(row.systemEvaluations[0].checks[0].status, 'failed');
    } else {
      assert.equal(row.systemEvaluations, undefined);
    }
  }
  const page = join(root, 'quality.html');
  assert.equal(run(['replay', quality, page, '--html']).status, 0);
  assert.match(await readFile(page, 'utf8'), /Fail · Transcript 100\/100[\s\S]*System checks[\s\S]*opening-hour/);
  const forged = await readJson(join(quality, 'results.json'));
  forged[0].passed = true;
  await writeFile(join(quality, 'results.json'), JSON.stringify(forged));
  const forgedReport = join(root, 'forged-report.json');
  assert.equal(run(['replay', quality, forgedReport]).status, 0);
  assert.equal((await readJson(forgedReport)).results[0].replay, 'invalid_trace');
  const altered = join(root, 'altered-report.json');
  target.systemRun.events.find(event => event.type === 'completed').receipt.adapter = 'different-adapter';
  await writeFile(join(scored, 'events.jsonl'), journal.map(event => JSON.stringify(event)).join('\n') + '\n');
  const tampered = run(['replay', scored, altered]);
  assert.equal(tampered.status, 0, tampered.stderr);
  assert.equal((await readJson(altered)).results[0].replay, 'invalid_trace');

  delete savedPlan.seal;
  await writeFile(join(scored, 'plan.json'), JSON.stringify(savedPlan));
  const unsealed = run(['replay', scored, join(root, 'unsealed-report.json')]);
  assert.equal(unsealed.status, 1);
  assert.match(unsealed.stderr, /requires a sealed graph and driver/);
});
