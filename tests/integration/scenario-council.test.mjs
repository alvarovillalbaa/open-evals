import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { loadScenarioRegistry } from '../../apps/cli/src/system/scenarios.mjs';
import { projectScenarioCalibrationCase } from '../../packages/core/src/scenario-campaign-artifact.mjs';
import { fingerprintScenarioCliArchive, importScenarioCliArchive } from '../../packages/core/src/scenario-campaign-import.mjs';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
function invokeCli(group, args, options) {
  const result = spawnSync(process.execPath, [cli, group, ...args], { ...options, encoding: 'utf8', timeout: 20000 });
  assert.ifError(result.error);
  return result;
}
const run = (args, mode = '') => invokeCli('scenario', args, { env: { COUNCIL_FIXTURE_MODE: mode } });
const systemRun = (args, input) => invokeCli('system', args, { input });
const json = async path => JSON.parse(await readFile(path, 'utf8'));

async function fixture(t, runtimeName) {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-council-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scenarios = join(root, 'scenarios.json');
  const runtime = join(root, 'runtime.mjs');
  const fixtureScenario = { id: 'total', objective: 'Verify the total',
    simulator: { opening_intent: 'Ask for a total', scripted_opening: 'What is the total?', private_facts: { hidden: 'private' } },
    execution: { channel: 'text', max_user_turns: 1 },
    evaluation: { severity: 'S1', success_criteria: ['States exactly 40'], threshold: 0.9 } };
  await Promise.all([
    writeFile(scenarios, JSON.stringify({ scenarios: [fixtureScenario] })),
    writeFile(runtime, `
      import assert from 'node:assert/strict';
      export const eveSessionReservationMicrousd = 10000;
      let barrier = Promise.withResolvers();
      export function ${runtimeName}({ model, append }) {
        return { identity: { provider: 'fixture', model }, async call({ role, instructions, input, tools }) {
          if ('${runtimeName}' === 'eveRuntime') {
            await append({ type: 'eve-reservation', model, reserveMicrousd: eveSessionReservationMicrousd });
          }
          let text;
          if (role !== 'judge') {
            if (role === 'planner' || role === 'navigator') {
              assert.equal((role === 'planner' ? input : input.simulator).private_facts.hidden, 'private');
            } else assert.deepEqual(Object.keys(input), ['transcript']);
            text = role === 'target' ? 'The total is 40.' : 'Ask once for the total';
          } else {
            assert.equal(input.simulator, undefined);
            assert.equal(input.private_facts, undefined);
            assert.deepEqual(input.rubric.success_criteria, ['States exactly 40']);
            if ('${runtimeName}' === 'openaiRuntime') assert.equal(input.transcript, undefined);
            const trace = tools.length ? await tools[0].invoke() : input.transcript;
            assert.equal(trace[1].lines[0].text, 'The total is 40.');
            if (instructions.includes('Consider the council votes')) {
              await append({ type: 'fixture-adjudication' });
              assert.deepEqual(input.councilVotes.map(({ memberId, passed }) => [memberId, passed]),
                [['literal', true], ['strict', false]]);
              assert.deepEqual(Object.keys(input.councilVotes[0]), ['memberId', 'passed', 'score', 'rationale', 'evidenceTurns']);
              text = JSON.stringify({ criteria: [{ criterion: 1, status: 'met',
                rationale: 'The answer states 40', evidenceLineIds: ['2.1'] }] });
            } else {
              assert.equal(input.councilVotes, undefined);
              if (model === 'lead') await barrier.promise;
              else { barrier.resolve(); barrier = Promise.withResolvers(); }
              const passed = model === 'lead';
              text = JSON.stringify({ passed, score: passed ? 100 : 0, rationale: 'Independent vote', evidenceTurns: [2] });
              if (process.env.COUNCIL_FIXTURE_MODE === 'duplicate') return { text, requestId: 'shared-receipt' };
            }
          }
          return { text, requestId: crypto.randomUUID(), usage: [{ inputTokens: 3, outputTokens: 2 }],
            ...(role === 'planner' && process.env.COUNCIL_FIXTURE_MODE === 'wrong-stage-model' ? { model: 'unplanned' } : {}) };
        } };
      }
    `),
  ]);
  return { root, runtime, args: ['demo', '--scenarios', scenarios, '--runtime', runtime, '--judge', 'lead',
    '--model', 'target', '--judge-protocol', 'criteria-v4'],
    members: ['--council-member', 'literal=lead', '--council-member', 'strict=skeptical'] };
}

test('independent planner and navigator models bind budgets and replay through CLI and HTTP', { timeout: 55000 }, async t => {
  const { root, args, members } = await fixture(t, 'eveRuntime');
  const models = ['--planner', 'planning-model', '--navigator', 'navigation-model'];
  const authored = run([...args, ...models, ...members, '--calibrate', '--budget-usd', '0.14']);
  assert.equal(authored.status, 0, authored.stderr);
  assert.deepEqual(JSON.parse(authored.stdout).reservationByModel,
    { lead: 80000, 'planning-model': 10000, target: 10000, skeptical: 40000 });
  const scenarios = join(root, 'scenarios.json');
  const suite = await json(scenarios);
  delete suite.scenarios[0].simulator.scripted_opening;
  suite.scenarios[0].execution.max_user_turns = 2;
  await writeFile(scenarios, JSON.stringify(suite));
  const planFile = join(root, 'independent-plan.json');
  const runArgs = [...args, ...models, ...members, '--calibrate', '--budget-usd', '0.17'];
  const preview = run([...runArgs, '--plan-out', planFile]);
  assert.equal(preview.status, 0, preview.stderr);
  const plan = await json(planFile);
  assert.equal(plan.seal.version, 2);
  assert.deepEqual(plan.seal.stageModels, { planner: 'planning-model', navigator: 'navigation-model' });
  assert.deepEqual(plan.stageModels, plan.seal.stageModels);
  assert.equal(plan.maxStageInvocations, 17);
  assert.equal(plan.worstCaseEveMicrousd, 170000);
  assert.deepEqual(plan.reservationByModel, { lead: 80000, 'planning-model': 10000, 'navigation-model': 20000,
    target: 20000, skeptical: 40000 });

  const registryPath = join(root, 'independent-registry.json');
  await writeFile(registryPath, JSON.stringify({ schema: 'open-evals-scenario-registry-v1', campaigns: [
    { campaignId: 'separate-models', plan: 'independent-plan.json', runtime: 'runtime.mjs', concurrency: 1 },
  ] }));
  const scenarioRegistry = await loadScenarioRegistry(registryPath);
  const [{ campaignId, bindingFingerprint }] = scenarioRegistry.list();
  const request = { campaignId, bindingFingerprint };
  const token = 'independent-campaign-stages-fixture-token';
  const server = createSystemWorker({ token, scenarioRegistry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => server.close(done)));
  const route = '/v1/scenario-campaign-runs';
  const post = (value, path = route) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(value), signal: AbortSignal.timeout(6000),
  });
  const cli = systemRun(['campaign-run', '-', '--scenario-registry', registryPath], JSON.stringify(request));
  assert.equal(cli.status, 0, cli.stderr);
  const response = await post(request);
  assert.equal(response.status, 200, await response.clone().text());
  const archive = await response.json();
  const expectedRoles = [
    ['planner', 'planning-model'], ['navigator', 'navigation-model'], ['target', 'target'],
    ['navigator', 'navigation-model'], ['target', 'target'], ['judge', 'lead'],
  ];
  for (const record of [JSON.parse(cli.stdout), archive]) {
    assert.deepEqual(record.summary, { planned: 1, scored: 1, reservedMicrousd: 170000 });
    assert.deepEqual(record.events.filter(event => event.type === 'completed').map(event => [event.stage, event.model]), expectedRoles);
    assert.ok(record.results[0].passed);
  }
  const verification = systemRun(['verify', '-'], JSON.stringify(archive));
  assert.equal(verification.status, 0, verification.stderr);
  assert.deepEqual(await (await post(archive, `${route}/verify`)).json(), JSON.parse(verification.stdout));
  t.diagnostic(`Stage model plan ${plan.sha256}; registered fixture ${archive.fingerprint}`);

  for (const edit of [
    value => { value.events.find(event => event.stage === 'planner' && event.type === 'completed').model = 'lead'; },
    value => { value.events.find(event => event.stage === 'navigator' && event.type === 'completed').model = 'target'; },
    value => { value.events.find(event => event.stage === 'navigator' && event.type === 'invoked').input.turnsRemaining = 1; },
    value => { value.events.find(event => event.stage === 'target' && event.type === 'invoked').input.private_facts = {}; },
    value => { value.plan.stageModels.planner = 'lead'; },
    value => { value.plan.reservationByModel['planning-model'] += 10000; },
  ]) {
    const { fingerprint: _fingerprint, ...edited } = structuredClone(archive);
    edit(edited);
    assert.equal((await post({ ...edited, fingerprint: createHash('sha256').update(JSON.stringify(edited)).digest('hex') },
      `${route}/verify`)).status, 422);
  }
  const out = join(root, 'first');
  const started = run([...runArgs, '--execute', '--out', out]);
  assert.equal(started.status, 0, started.stderr);
  const resumedDirectory = join(root, 'resumed');
  const resumed = run([...runArgs, '--execute', '--resume-from', out, '--out', resumedDirectory]);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).reused, 1);
  assert.equal(JSON.parse(resumed.stdout).previouslyCommittedMicrousd, 170000);
  const pinFile = join(root, 'recovery-source-pin.json');
  const sourcePin = systemRun(['campaign-source-pin', resumedDirectory, '--out', pinFile]);
  assert.equal(sourcePin.status, 0, sourcePin.stderr);
  const imported = systemRun(['campaign-import', resumedDirectory, '--source-pin', pinFile]);
  assert.equal(imported.status, 0, imported.stderr);
  const importVerification = systemRun(['verify', '-'], imported.stdout);
  assert.equal(importVerification.status, 0, importVerification.stderr);
  assert.equal(JSON.parse(importVerification.stdout).scored, 1);
  const drifted = run([...runArgs, '--execute', '--resume-from', out, '--planner', 'different', '--out', join(root, 'drifted')]);
  assert.equal(drifted.status, 1);
  assert.match(drifted.stderr, /same sealed campaign plan/);
  const rejected = join(root, 'wrong-receipt');
  assert.equal(run([...runArgs, '--execute', '--out', rejected], 'wrong-stage-model').status, 3);
  const journal = (await readFile(join(rejected, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(journal.some(event => event.type === 'failed' && event.stage === 'planner'));
  assert.ok(!journal.some(event => event.type === 'invoked' && event.stage === 'target'));
});

test('registered transcript councils execute through CLI and HTTP and replay offline', { timeout: 45000 }, async t => {
  const { root, runtime, args, members } = await fixture(t, 'eveRuntime');
  const plan = join(root, 'plan.json');
  const preview = run([...args, ...members, '--calibrate', '--budget-usd', '0.14', '--plan-out', plan]);
  assert.equal(preview.status, 0, preview.stderr);
  const registryPath = join(root, 'registry.json');
  await writeFile(registryPath, JSON.stringify({ schema: 'open-evals-scenario-registry-v1', campaigns: [
    { campaignId: 'fixture-council', plan: 'plan.json', runtime: 'runtime.mjs', concurrency: 1 },
  ] }));
  const scenarioRegistry = await loadScenarioRegistry(registryPath);
  const [reference] = scenarioRegistry.list();
  assert.equal(reference.planSha256, JSON.parse(preview.stdout).sha256);
  const { campaignId, bindingFingerprint } = reference;
  const request = { campaignId, bindingFingerprint };
  const system = (args, value) => invokeCli('system', args, { input: JSON.stringify(value), env: {} });
  const listed = system(['campaign-list', '--scenario-registry', registryPath]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout), { campaigns: [reference] });
  const local = system(['campaign-run', '-', '--scenario-registry', registryPath], request);
  assert.equal(local.status, 0, local.stderr);
  const artifact = JSON.parse(local.stdout);
  const token = 'fixture-scenario-worker-token-0000000';
  const worker = spawn(process.execPath, [cli, 'system', 'serve', '--scenario-registry', registryPath, '--port', '0'],
    { env: { OPEN_EVALS_SYSTEM_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(worker, 'exit');
  const lines = createInterface({ input: worker.stdout });
  let errors = '';
  worker.stderr.on('data', chunk => { errors += chunk; });
  t.after(async () => { worker.kill(); await exited; lines.close(); });
  const [startup] = await Promise.race([once(lines, 'line', { signal: AbortSignal.timeout(5000) }),
    exited.then(() => { throw new Error(errors); })]);
  const address = startup.match(/127\.0\.0\.1:\d+$/)?.[0];
  assert.ok(address, startup);
  const origin = `http://${address}`;
  const auth = { Authorization: `Bearer ${token}` };
  const path = '/v1/scenario-campaign-runs';
  const post = (body, url = path, headers = auth) => fetch(origin + url, { method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(6000) });
  assert.deepEqual(await (await fetch(origin + '/v1/scenario-campaigns', { headers: auth })).json(), { campaigns: [reference] });
  assert.equal((await post(request, path, {})).status, 401);
  assert.equal((await post({ ...request, bindingFingerprint: '0'.repeat(64) })).status, 409);
  assert.equal((await post({ ...request, scenarios: [] })).status, 422);
  const response = await post(request);
  assert.equal(response.status, 200);
  const remote = await response.json();
  assert.deepEqual(remote.summary, { planned: 1, scored: 1, reservedMicrousd: 140000 });
  assert.deepEqual(remote.summary, artifact.summary);
  assert.deepEqual(remote.results[0].verdict, artifact.results[0].verdict);
  assert.equal(remote.events.find(event => event.type === 'judge-calibration').calibration.trials.length, 3);
  assert.equal(remote.events.find(event => event.type === 'completed' && event.stage === 'judge').council.votes.length, 2);

  await writeFile(runtime, 'throw new Error("Replay cannot load the runtime");');
  await assert.rejects(loadScenarioRegistry(registryPath), /module bytes differ/);
  const verified = system(['verify', '-'], remote);
  assert.equal(verified.status, 0, verified.stderr);
  assert.deepEqual(await (await post(remote, `${path}/verify`)).json(), JSON.parse(verified.stdout));
  const selection = { artifact: remote, fingerprint: remote.fingerprint, runId: remote.results[0].runId, group: 'review-cohort' };
  const calibrationPath = `${path}/calibration-case`;
  const calibration = ['campaign-calibration-case', '-', '--fingerprint', selection.fingerprint,
    '--run', selection.runId, '--group', selection.group];
  const final = system(calibration, remote);
  assert.equal(final.status, 0, final.stderr);
  const projection = JSON.parse(final.stdout);
  assert.equal(projection.schema, 'open-evals-scenario-calibration-case-v1');
  assert.equal(projection.observation.score, 1);
  assert.deepEqual(projection.evidence.output, [
    { messageIndex: 1, role: 'user', lines: [{ lineId: '1.1', text: 'What is the total?' }] },
    { messageIndex: 2, role: 'assistant', lines: [{ lineId: '2.1', text: 'The total is 40.' }] },
  ]);
  const projected = await post(selection, calibrationPath);
  assert.equal(projected.status, 200);
  assert.equal((await projected.text()) + '\n', final.stdout);
  const councilMember = system([...calibration, '--member', 'strict'], remote);
  assert.equal(councilMember.status, 0, councilMember.stderr);
  const member = JSON.parse(councilMember.stdout);
  assert.equal(member.observation.score, 0);
  assert.equal(member.instrument.model, 'skeptical');
  assert.notEqual(member.instrument.prompt_sha256, projection.instrument.prompt_sha256);
  assert.notEqual(member.source_sha256, projection.source_sha256);
  assert.deepEqual(member.evidence, projection.evidence);
  assert.doesNotMatch(final.stdout, /private_facts|councilVotes|Independent vote|"rationale"/);
  assert.equal((await post(selection, calibrationPath, {})).status, 401);
  assert.equal((await post({ ...selection, memberId: 'unknown' }, calibrationPath)).status, 422);
  assert.equal((await post({ ...selection, fingerprint: '0'.repeat(64) }, calibrationPath)).status, 422);
  for (const edit of [
    altered => { altered.results[0].verdict.score--; },
    altered => { altered.events.find(event => event.type === 'eve-reservation').reserveMicrousd += 100; },
    altered => {
      const { runId, model, scenarioId } = altered.results[0];
      altered.results[0] = { runId, model, scenarioId, status: 'infrastructure_error' };
      altered.summary.scored = 0;
    },
  ]) {
    const altered = structuredClone(remote);
    delete altered.fingerprint;
    edit(altered);
    altered.fingerprint = createHash('sha256').update(JSON.stringify(altered)).digest('hex');
    assert.equal((await post(altered, `${path}/verify`)).status, 422);
    assert.equal((await post({ ...selection, artifact: altered, fingerprint: altered.fingerprint }, calibrationPath)).status, 422);
  }
});

test('registered scenario judgments flow through blind review and disjoint holdout qualification', async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-scenario-holdout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scenario = { id: 'amount', objective: 'Confirm the account total',
    simulator: { opening_intent: 'Ask for the total', scripted_opening: 'What is the account total?', private_facts: { secret: 'hidden' } },
    execution: { channel: 'text', max_user_turns: 1 },
    evaluation: { severity: 'S1', success_criteria: ['States exactly 40'], threshold: 0.9 } };
  const targets = ['fit-positive', 'fit-negative', 'holdout-positive', 'holdout-negative', 'withheld'];
  await writeFile(join(root, 'scenarios.json'), JSON.stringify({ scenarios: [scenario] }));
  await writeFile(join(root, 'runtime.mjs'), `
    export const eveSessionReservationMicrousd = 10000;
    export const eveRuntime = ({ model, append }) => ({ identity: { provider: 'fixture' },
      async call({ role, input }) {
        await append({ type: 'eve-reservation', model, reserveMicrousd: eveSessionReservationMicrousd });
        let text = 'Ask for the account total.';
        if (role === 'target') {
          const amount = model === 'withheld' ? 'unavailable' : model.endsWith('-positive') ? '40' : '39';
          text = 'The account total for ' + model + ' is ' + amount + '.';
        } else if (role === 'judge') {
          const observed = input.transcript[1].lines[0].text;
          const status = observed.endsWith('40.') ? 'met' : observed.endsWith('39.') ? 'missed' : 'input_missing';
          text = JSON.stringify({ criteria: [{ criterion: 1, status, rationale: 'Checked the recorded amount.', evidenceLineIds: ['2.1'] }] });
        }
        return { text, requestId: crypto.randomUUID(), usage: [{ inputTokens: 2, outputTokens: 1 }] };
      },
    });
  `);
  const preview = run(['demo', '--scenarios', join(root, 'scenarios.json'), '--runtime', join(root, 'runtime.mjs'),
    '--judge', 'lead', ...targets.flatMap(model => ['--model', model]), '--judge-protocol', 'criteria-v4', '--plan-out', join(root, 'plan.json')]);
  assert.equal(preview.status, 0, preview.stderr);
  const registryPath = join(root, 'registry.json');
  await writeFile(registryPath, JSON.stringify({ schema: 'open-evals-scenario-registry-v1',
    campaigns: [{ campaignId: 'review-case', plan: 'plan.json', runtime: 'runtime.mjs', concurrency: 1 }] }));
  const reference = (await loadScenarioRegistry(registryPath)).list()[0];
  const { campaignId, bindingFingerprint } = reference;
  const execution = systemRun(['campaign-run', '-', '--scenario-registry', registryPath],
    JSON.stringify({ campaignId, bindingFingerprint, executionId: '00000000-0000-4000-8000-000000000001' }));
  assert.equal(execution.status, 0, execution.stderr);
  const artifact = JSON.parse(execution.stdout);
  assert.equal(artifact.schema, 'open-evals-scenario-campaign-artifact-v2');
  assert.equal(artifact.summary.scored, 5);
  const cases = await Promise.all(artifact.results.map(({ runId, model }) => projectScenarioCalibrationCase(
    artifact, { fingerprint: artifact.fingerprint, runId, group: model },
  )));
  assert.deepEqual(cases.map(item => item.observation.score), [1, 0, 1, 0, null]);
  assert.equal(new Set(cases.map(item => item.instrument.prompt_sha256)).size, 1);
  assert.equal(new Set(cases.map(item => item.source_sha256)).size, cases.length);

  const python = process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12';
  const pythonPath = fileURLToPath(new URL('../../python/open_evals_engine/src', import.meta.url));
  function engine(operation, value) {
    const response = spawnSync(python, ['-B', '-P', '-m', 'open_evals_engine', operation, '-'], {
      input: JSON.stringify(value), encoding: 'utf8', env: { ...process.env, PYTHONPATH: pythonPath }, timeout: 20000,
    });
    assert.ifError(response.error);
    assert.equal(response.status, 0, response.stderr);
    return JSON.parse(response.stdout);
  }
  const views = cases.map(item => engine('calibration-review-view', item));
  const reserved = cases.slice(2, 4).map(item => engine('calibration-manifest-row', item));
  const independentlyLabeled = ['pass', 'fail', 'pass', 'fail'];
  function reviewedRow(index) {
    const item = cases[index];
    assert.deepEqual(Object.keys(views[index]), ['evidence', 'evidence_sha256', 'id', 'schema']);
    assert.deepEqual(views[index].evidence, item.evidence);
    const label = independentlyLabeled[index];
    const reviews = ['a', 'b'].map(reviewer => ({
      id: `review-${index}-${reviewer}`, reviewer: `reviewer-${reviewer}`, role: 'primary', label,
      score: label === 'pass' ? 1 : 0, critical_failure: false, evidence_sha256: views[index].evidence_sha256,
    }));
    return engine('calibration-row', { case: item, reviews });
  }
  const plan = { schema: 'open-evals-judge-calibration-plan-v2', instrument: cases[0].instrument,
    calibration_rows: [0, 1].map(reviewedRow), holdout_manifest: reserved,
    policy: { thresholds: [0.5, 0.9], minimum_labels_per_class: 1, minimum_class_coverage: 1,
      minimum_reference_coverage: 1, maximum_false_positive_rate: 0, maximum_false_negative_rate: 0, agreement_tolerance: 0 } };
  const fit = engine('calibration-fit', plan);
  assert.equal(fit.decision, 'pass');
  assert.equal(fit.threshold, 0.9);
  const qualification = engine('calibration-qualify', { fit, fit_fingerprint: fit.fingerprint, holdout_rows: [2, 3].map(reviewedRow) });
  assert.equal(qualification.decision, 'pass');
  assert.equal(engine('calibration-verify', qualification).verified, true);
  assert.doesNotMatch(JSON.stringify(views), /"observation"|"instrument"|private_facts|Checked the recorded amount/);
  t.diagnostic(`scenario calibration qualification ${qualification.fingerprint}`);
});

test('a cancelled scenario campaign keeps its worker slot until the pinned runtime settles', { timeout: 10000 }, async t => {
  const { root, args, members } = await fixture(t, 'eveRuntime');
  const preview = run([...args, ...members, '--plan-out', join(root, 'plan.json')]);
  assert.equal(preview.status, 0, preview.stderr);
  const path = join(root, 'registry.json');
  await writeFile(path, JSON.stringify({ schema: 'open-evals-scenario-registry-v1', campaigns: [
    { campaignId: 'held-runtime', plan: 'plan.json', runtime: 'runtime.mjs', concurrency: 1 },
  ] }));
  const real = await loadScenarioRegistry(path);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const scenarioRegistry = { list: real.list, get(request) {
    return { ...real.get(request), createRuntime: () => ({ async call({ role, signal }) {
      calls.push(role);
      started.resolve(signal);
      return release.promise;
    } }) };
  } };
  const token = 'fixture-scenario-worker-token-0000000';
  const worker = createSystemWorker({ token, scenarioRegistry, runTimeoutMs: 400 });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(async () => { release.resolve({ text: 'late' }); await new Promise(resolve => worker.close(resolve)); });
  const { campaignId, bindingFingerprint } = real.list()[0];
  const post = () => fetch(`http://127.0.0.1:${worker.address().port}/v1/scenario-campaign-runs`, { method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ campaignId, bindingFingerprint }), signal: AbortSignal.timeout(3000) });
  const timed = post();
  const signal = await started.promise;
  assert.equal((await timed).status, 504);
  assert.equal(signal.aborted, true);
  assert.equal((await post()).status, 503);
  release.resolve({ text: 'late' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['planner']);
});

test('CLI archives disagreement, calibrates the entire council, and verifies recovery accounting', async t => {
  const { root, runtime, args, members } = await fixture(t, 'eveRuntime');
  const demo = [...args, ...members, '--calibrate', '--budget-usd', '0.14'];
  const preview = run(demo);
  assert.equal(preview.status, 0, preview.stderr);
  const summary = JSON.parse(preview.stdout);
  assert.deepEqual(summary.council, [{ id: 'literal', model: 'lead' }, { id: 'strict', model: 'skeptical' }]);
  assert.equal(summary.maxCouncilMemberInvocations, 8);
  assert.equal(summary.maxStageInvocations, 14);
  assert.deepEqual(summary.reservationByModel, { lead: 90000, skeptical: 40000, target: 10000 });

  const lowBudget = run([...args, ...members, '--calibrate', '--budget-usd', '0.139999',
    '--execute', '--out', join(root, 'under-budget')]);
  assert.equal(lowBudget.status, 1);
  assert.match(lowBudget.stderr, /reservation of at least \$0.14/);
  const duplicateMember = run([...args, ...members, '--council-member', 'literal=skeptical']);
  assert.equal(duplicateMember.status, 1);
  assert.match(duplicateMember.stderr, /duplicate council member/);

  const dest = join(root, 'scored');
  const finished = run([...demo, '--execute', '--out', dest]);
  assert.equal(finished.status, 0, finished.stderr);
  assert.equal((await json(join(dest, 'plan.json'))).sha256, summary.sha256);
  const journal = join(dest, 'events.jsonl');
  const original = await readFile(journal, 'utf8');
  const events = original.trim().split('\n').map(JSON.parse);
  const judge = events.find(event => event.stage === 'judge' && event.type === 'completed');
  assert.deepEqual(judge.council.votes.map(vote => [vote.model, vote.verdict.score]), [['lead', 100], ['skeptical', 0]]);
  const trials = events.find(event => event.type === 'judge-calibration').calibration.trials;
  const receipts = [judge, ...trials].flatMap(result => [result.requestId, ...result.council.votes.map(vote => vote.requestId)]);
  assert.equal(new Set(receipts).size, 12);
  assert.equal(events.filter(event => event.type === 'fixture-adjudication').length, 4);

  const recovered = run([...demo, '--execute', '--resume-from', dest, '--out', join(root, 'recovered')]);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(JSON.parse(recovered.stdout), { out: join(root, 'recovered'), planned: 1,
    scored: 1, reused: 1, previouslyCommittedMicrousd: 140000 });

  const originalRuntime = await readFile(runtime, 'utf8');
  await writeFile(runtime, 'throw new Error("Replay must not import the provider runtime");');
  async function replay(name) {
    const report = join(root, name);
    const verified = run(['replay', dest, report]);
    assert.equal(verified.status, 0, verified.stderr);
    return (await json(report)).results[0];
  }
  const result = await replay('verified.json');
  assert.equal(result.replay, 'verified');
  assert.equal(result.verdict.score, 100);
  assert.deepEqual(result.council, judge.council);
  assert.equal(result.calibration.replay, 'verified');
  assert.equal(result.calibration.stable, true);
  const html = join(root, 'verified.html');
  const rendered = run(['replay', dest, html, '--html']);
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(await readFile(html, 'utf8'), /Council votes/);

  const pinFile = join(root, 'source-pin.json');
  const importedFile = join(root, 'portable.json');
  const sealed = systemRun(['campaign-source-pin', dest, '--out', pinFile]);
  assert.equal(sealed.status, 0, sealed.stderr);
  const pinned = await json(pinFile);
  const sources = { plan: await readFile(join(dest, 'plan.json'), 'utf8'), journal: original,
    results: await readFile(join(dest, 'results.json'), 'utf8') };
  for (const [name, raw] of Object.entries(sources)) {
    assert.equal(pinned[name + 'Sha256'], createHash('sha256').update(raw).digest('hex'));
  }
  const imports = ['campaign-import', dest, '--source-pin', pinFile];
  const imported = systemRun([...imports, '--out', importedFile]);
  assert.equal(imported.status, 0, imported.stderr);
  const archive = await json(importedFile);
  assert.equal(archive.schema, 'open-evals-scenario-campaign-import-v1');
  assert.deepEqual(archive.sources, sources);
  assert.deepEqual(archive.summary, { planned: 1, scored: 1, reservedMicrousd: 140000 });
  const proof = systemRun(['verify', importedFile]);
  assert.equal(proof.status, 0, proof.stderr);
  assert.deepEqual(JSON.parse(proof.stdout), { verified: true, fingerprint: archive.fingerprint, pin: pinned, ...archive.summary });
  const projected = systemRun(['campaign-calibration-case', importedFile, '--fingerprint', archive.fingerprint,
    '--run', result.runId, '--group', 'imported-review', '--member', 'strict']);
  assert.equal(projected.status, 0, projected.stderr);
  assert.equal(JSON.parse(projected.stdout).observation.score, 0);
  assert.notEqual(systemRun([...imports, '--out', importedFile]).status, 0);
  assert.deepEqual(await json(importedFile), archive);

  await writeFile(journal, original + '\n');
  assert.equal(systemRun(imports).status, 2);
  await writeFile(journal, original);
  const replaced = { ...archive, sources: { ...sources, journal: original + '\n' } };
  delete replaced.fingerprint;
  replaced.fingerprint = createHash('sha256').update(JSON.stringify(replaced)).digest('hex');
  assert.equal(systemRun(['verify', '-'], JSON.stringify(replaced)).status, 2);
  const duplicate = sources.results.replace('"runId":', '"runId":"duplicated-key","runId":');
  assert.notEqual(duplicate, sources.results);
  await writeFile(join(dest, 'results.json'), duplicate);
  const duplicatePin = join(root, 'duplicate-pin.json');
  assert.equal(systemRun(['campaign-source-pin', dest, '--out', duplicatePin]).status, 0);
  assert.equal(systemRun(['campaign-import', dest, '--source-pin', duplicatePin]).status, 2);
  await writeFile(join(dest, 'results.json'), sources.results);
  const withAncestry = { ...sources, plan: await readFile(join(root, 'recovered', 'plan.json'), 'utf8') };
  await assert.rejects(importScenarioCliArchive(fingerprintScenarioCliArchive(withAncestry), withAncestry), /complete campaign archive/);

  const writeJournal = async () => writeFile(journal, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  const oldReceipt = judge.council.votes[0].requestId;
  judge.council.votes[0].requestId = 'different-receipt';
  await writeJournal();
  assert.equal((await replay('edited-receipt.json')).replay, 'invalid_trace');
  judge.council.votes[0].requestId = oldReceipt;
  trials[0].council.adjudicationHash = 'a'.repeat(64);
  await writeJournal();
  const faultyCalibration = await replay('edited-calibration.json');
  assert.equal(faultyCalibration.replay, 'verified');
  assert.equal(faultyCalibration.calibration.replay, 'invalid_trace');
  await writeFile(runtime, originalRuntime);
  const invalidRecovery = run([...demo, '--execute', '--resume-from', dest, '--out', join(root, 'invalid-recovery')]);
  assert.equal(invalidRecovery.status, 1);
  assert.match(invalidRecovery.stderr, /could not verify an archived council calibration/);
});

test('Agents SDK fixture sees votes in the adjudicator input and reads the transcript through its tool', async t => {
  const { root, args, members } = await fixture(t, 'openaiRuntime');
  const dest = join(root, 'scored');
  const finished = run([...args, ...members, '--execute', '--out', dest]);
  assert.equal(finished.status, 0, finished.stderr);
  const events = (await readFile(join(dest, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(events.filter(event => event.type === 'judge-evidence-read').length, 3);
  const bad = join(root, 'bad');
  const rejected = run([...args, ...members, '--execute', '--out', bad], 'duplicate');
  assert.equal(rejected.status, 3, rejected.stderr);
  const rejectedJournal = await readFile(join(bad, 'events.jsonl'), 'utf8');
  assert.doesNotMatch(rejectedJournal, /fixture-adjudication/);
  assert.match(rejectedJournal, /"type":"failed","stage":"judge"/);
});
