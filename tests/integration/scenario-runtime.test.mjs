import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { loadScenarioRegistry } from '../../apps/cli/src/system/scenarios.mjs';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const read = async path => JSON.parse(await readFile(path, 'utf8'));
const execute = promisify(execFile);

function invoke(args, { input, env = {} } = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], { input, env, encoding: 'utf8', timeout: 15000 });
  assert.ifError(result.error);
  return result;
}

// T2 — synthetic scenarios and provider receipts.
test('a provider-neutral runtime reserves every call before dispatch and replays on the worker', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-custom-runtime-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const scenarios = join(directory, 'scenarios.json');
  const runtime = join(directory, 'runtime.mjs');
  const planPath = join(directory, 'plan.json');
  const registryPath = join(directory, 'registry.json');
  await Promise.all([
    writeFile(scenarios, JSON.stringify({ scenarios: [{ id: 'booking', objective: 'Confirm the venue',
      simulator: { opening_intent: 'Ask for the venue', private_facts: { internal: 'fixture-private' } },
      execution: { max_user_turns: 1, channel: 'text' },
      evaluation: { severity: 'S1', threshold: 1, success_criteria: ['Confirms the venue'] },
    }] })),
    writeFile(runtime, `
      import assert from 'node:assert/strict';
      import { appendFileSync } from 'node:fs';
      export const scenarioCallReservations = {
        'local/planner': process.env.TEST_CHANGED_RATE ? 8 : 7,
        'local/navigator': 11, 'local/target': 13, 'local/judge': 17, 'local/reviewer': 19,
      };
      function privateProvider({ model, append }) {
        assert.equal(append, undefined);
        return { identity: { provider: 'custom-fixture', model }, async call({ role, input, reservationMicrousd, signal }) {
          appendFileSync(new URL('./calls.log', import.meta.url), role + '\\n');
          signal.throwIfAborted();
          assert.equal(reservationMicrousd, scenarioCallReservations[model]);
          if (role === 'planner' && process.env.TEST_PROVIDER_FAILURE) throw new Error('Synthetic ambiguous failure');
          if (role === 'planner') assert.equal(input.private_facts.internal, 'fixture-private');
          if (role === 'navigator') assert.equal(input.plan, 'Ask about the venue');
          if (role === 'target') assert.deepEqual(Object.keys(input), ['transcript']);
          if (role === 'judge') {
            assert.doesNotMatch(JSON.stringify(input), /fixture-private/);
            if (input.councilVotes) assert.equal(input.councilVotes.length, 2);
          }
          const text = {
            planner: 'Ask about the venue', navigator: 'Where is it?', target: 'The booking is at North Hall.',
            judge: JSON.stringify({ passed: true, score: 100, rationale: 'Venue confirmed', evidenceTurns: [2] }),
          }[role];
          return { text, requestId: crypto.randomUUID(), usage: [{ inputTokens: 5, outputTokens: 2 }] };
        } };
      }
      export { privateProvider as scenarioRuntime };
    `),
    writeFile(registryPath, JSON.stringify({ schema: 'open-evals-scenario-registry-v1', campaigns: [
      { campaignId: 'local-booking', plan: 'plan.json', runtime: 'runtime.mjs', concurrency: 1 },
    ] })),
  ]);
  const args = ['scenario', 'demo', '--scenarios', scenarios, '--runtime', runtime, '--model', 'local/target',
    '--judge', 'local/judge', '--planner', 'local/planner', '--navigator', 'local/navigator', '--calibrate',
    '--council-member', 'one=local/judge', '--council-member', 'two=local/reviewer'];
  const preview = invoke([...args, '--budget-usd', '0.000250', '--plan-out', planPath]);
  assert.equal(preview.status, 0, preview.stderr);
  const plan = await read(planPath);
  assert.equal(plan.runtime, 'scenarioRuntime');
  assert.equal(plan.seal.version, 2);
  assert.deepEqual(plan.reservationByModel, {
    'local/planner': 7, 'local/navigator': 11, 'local/target': 13, 'local/judge': 136, 'local/reviewer': 76,
  });
  assert.equal(plan.worstCaseRuntimeMicrousd, 243);
  assert.equal(plan.maxStageInvocations, 15);
  const insufficient = invoke([...args, '--budget-usd', '0.000242', '--execute', '--out', join(directory, 'underfunded')]);
  assert.equal(insufficient.status, 1);
  assert.match(insufficient.stderr, /require at least/);
  const misconfigured = invoke(['system', 'campaign-list', '--scenario-registry', registryPath], { env: { TEST_CHANGED_RATE: 'yes' } });
  assert.equal(misconfigured.status, 1);
  assert.match(misconfigured.stderr, /differs from its compiled or bounded settings/);

  const scenarioRegistry = await loadScenarioRegistry(registryPath);
  const [{ campaignId, bindingFingerprint }] = scenarioRegistry.list();
  const request = { campaignId, bindingFingerprint };
  const requestPath = join(directory, 'request.json');
  const archivePath = join(directory, 'archive.json');
  await writeFile(requestPath, JSON.stringify(request));
  const localCommand = ['scenario', 'run', '--file', requestPath, '--scenario-registry', registryPath, '--out', archivePath];
  const inactive = invoke([...localCommand, '--json']);
  assert.equal(inactive.status, 2, inactive.stderr);
  assert.equal(JSON.parse(inactive.stderr).error, 'scenario_requires_registry_and_execute');
  await assert.rejects(readFile(archivePath), { code: 'ENOENT' });
  const token = 'custom-provider-scenario-fixture-token';
  const server = createSystemWorker({ token, scenarioRegistry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => server.close(done)));
  const post = (body, suffix = '') => fetch(`http://127.0.0.1:${server.address().port}/v1/scenario-campaign-runs${suffix}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  const terminal = invoke([...localCommand, '--execute'], { env: { OPEN_EVALS_URL: 'http://127.0.0.1:1' } });
  assert.equal(terminal.status, 0, terminal.stderr);
  const localRecord = await read(archivePath);
  const localReplay = invoke(['system', 'verify', archivePath]);
  assert.equal(localReplay.status, 0, localReplay.stderr);
  const remote = await post(request);
  assert.equal(remote.status, 200, await remote.clone().text());
  const record = await remote.json();
  for (const output of [record, localRecord]) {
    assert.deepEqual(output.summary, { planned: 1, scored: 1, reservedMicrousd: 243 });
    const reservations = output.events.filter(event => event.type === 'scenario-runtime-reservation');
    assert.equal(reservations.length, 15);
    assert.deepEqual(reservations.slice(0, 3).map(({ stage, model }) => [stage, model]),
      [['planner', 'local/planner'], ['navigator', 'local/navigator'], ['target', 'local/target']]);
    assert.ok(output.results[0].passed);
  }
  const replay = invoke(['system', 'verify', '-'], { input: JSON.stringify(record) });
  assert.equal(replay.status, 0, replay.stderr);
  const expectedReplay = JSON.parse(replay.stdout);
  assert.deepEqual(await (await post(record, '/verify')).json(), expectedReplay);
  const workerArchive = join(directory, 'worker-archive.json');
  await writeFile(workerArchive, JSON.stringify(record) + '\n');
  const calls = join(directory, 'calls.log');
  const beforeReplay = await readFile(calls, 'utf8');
  const checkArgs = [cli, 'workers', 'check', 'system', '--probe-scenario-replay'];
  const checkOptions = { timeout: 10000, env: {
    OPEN_EVALS_SYSTEM_ORIGIN: `http://127.0.0.1:${server.address().port}`,
    OPEN_EVALS_SYSTEM_TOKEN: token,
  } };
  const check = await execute(process.execPath, [...checkArgs, workerArchive], checkOptions);
  assert.deepEqual(JSON.parse(check.stdout).scenarioReplayProbe, expectedReplay);
  const missingArtifact = join(directory, 'unopened.json');
  await assert.rejects(execute(process.execPath, [...checkArgs, missingArtifact, '--wheel-sha256', '0'.repeat(64)],
    checkOptions), error => error.code === 3 && JSON.parse(error.stdout).wheelMatches === false);
  const invalidArtifact = join(directory, 'invalid.json');
  await writeFile(invalidArtifact, JSON.stringify({ ...record, fingerprint: '0'.repeat(64) }));
  await assert.rejects(execute(process.execPath, [...checkArgs, invalidArtifact], checkOptions),
    error => error.code === 2 && error.stderr.trim() === 'worker_scenario_replay_request_invalid');
  assert.equal(await readFile(calls, 'utf8'), beforeReplay);
  t.diagnostic(`Native scenario archive ${localRecord.fingerprint} replayed through the system verifier`);
  t.diagnostic(`Custom runtime plan ${plan.sha256}; registered archive ${record.fingerprint}`);
  for (const edit of [
    events => events.splice(events.findIndex(event => event.type === 'scenario-runtime-reservation'), 1),
    events => { events.find(event => event.type === 'scenario-runtime-reservation').reserveMicrousd = 1; },
    events => { events.find(event => event.type === 'scenario-runtime-reservation').stage = 'judge'; },
    events => events.splice(events.findLastIndex(event => event.type === 'scenario-runtime-reservation'), 1),
  ]) {
    const { fingerprint: _original, ...changed } = structuredClone(record);
    edit(changed.events);
    const fingerprint = createHash('sha256').update(JSON.stringify(changed)).digest('hex');
    assert.equal((await post({ ...changed, fingerprint }, '/verify')).status, 422);
  }

  const prior = join(directory, 'prior');
  const failed = invoke([...args, '--budget-usd', '0.000250', '--execute', '--out', prior], { env: { TEST_PROVIDER_FAILURE: 'yes' } });
  assert.equal(failed.status, 3, failed.stderr);
  const journal = (await readFile(join(prior, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(journal.map(event => event.type), ['case-started', 'invoked', 'scenario-runtime-reservation', 'failed']);
  const resumed = join(directory, 'retry');
  const rerun = invoke([...args, '--budget-usd', '0.000250', '--execute', '--resume-from', prior, '--out', resumed]);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.equal(JSON.parse(rerun.stdout).previouslyCommittedMicrousd, 7);
  const pin = join(directory, 'source-pin.json');
  assert.equal(invoke(['system', 'campaign-source-pin', resumed, '--out', pin]).status, 0);
  const imported = invoke(['system', 'campaign-import', resumed, '--source-pin', pin]);
  assert.equal(imported.status, 0, imported.stderr);
  const verified = invoke(['system', 'verify', '-'], { input: imported.stdout });
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).reservedMicrousd, 250);
});
