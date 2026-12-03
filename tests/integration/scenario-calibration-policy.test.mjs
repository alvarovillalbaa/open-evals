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
import { checkScenarioComparisonPlans } from '../../packages/core/src/scenario-campaign-comparison.mjs';
import { replayCampaign, verifyCampaignPlan } from '../../packages/core/src/scenario-campaign-replay.mjs';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
function invoke(args, input) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    input: input === undefined ? undefined : JSON.stringify(input), env: {}, encoding: 'utf8', timeout: 10000,
  });
  assert.ifError(result.error);
  return result;
}

test('scenario repeatability pins the sample count, score dispersion and reservations across CLI and HTTP', async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-repeatability-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = join(root, 'runtime.mjs');
  const cases = join(root, 'cases.json');
  await writeFile(cases, JSON.stringify({ scenarios: [{ id: 'total', objective: 'Verify the total',
    simulator: { opening_intent: 'Ask for a total', scripted_opening: 'What is the total?' },
    execution: { channel: 'text', max_user_turns: 1 },
    evaluation: { severity: 'S1', success_criteria: ['States exactly 40'], threshold: 0.8 } }] }));
  await writeFile(runtime, `
    import assert from 'node:assert/strict';
    export const eveSessionReservationMicrousd = 10000;
    const judgments = new Map();
    export function eveRuntime({ model, append }) {
      return { identity: { provider: 'fixture', model }, async call({ role, instructions, input }) {
        await append({ type: 'eve-reservation', model, reserveMicrousd: eveSessionReservationMicrousd });
        if (role !== 'judge') return { text: role === 'target' ? 'The total is 40.' : 'Ask for the total',
          requestId: crypto.randomUUID() };
        const key = JSON.stringify([model, instructions]);
        const evidence = JSON.stringify(input);
        const sample = judgments.get(key) ?? { evidence, count: 0 };
        assert.equal(evidence, sample.evidence);
        judgments.set(key, sample);
        const scores = model === 'member' || !instructions.includes('Consider the council votes') && model === 'council-lead'
          ? [100] : [100, 84, 88, 92, 96, 100];
        const score = scores[sample.count++ % scores.length];
        return { text: JSON.stringify({ score, passed: true, rationale: 'The answer states 40', evidenceTurns: [2] }),
          requestId: model === 'duplicate' ? 'reused-receipt' : crypto.randomUUID() };
      } };
    }
  `);
  const demo = ['scenario', 'demo', '--scenarios', cases, '--runtime', runtime, '--model', 'target'];
  const solo = ['--judge', 'lead', '--calibrate', '--calibration-attempts', '5'];
  const council = ['--judge', 'council-lead', '--planner', 'planner', '--council-member', 'first=council-lead',
    '--council-member', 'second=member', '--calibrate', '--calibration-max-stddev', '6'];
  for (const [id, settings, cost] of [['solo', solo, '0.08'], ['council', council, '0.20']]) {
    const preview = invoke([...demo, ...settings, '--budget-usd', cost, '--plan-out', join(root, id + '.json')]);
    assert.equal(preview.status, 0, preview.stderr);
  }
  const maximum = invoke([...demo, '--calibrate', '--calibration-attempts', '20', '--judge', 'lead']);
  assert.equal(maximum.status, 0, maximum.stderr);
  assert.equal(JSON.parse(maximum.stdout).maxStageInvocations, 23);
  for (const options of [
    ['--calibration-attempts', '5'], ['--calibrate', '--calibration-attempts', '4'],
    ['--calibrate', '--calibration-attempts', '21'], ['--calibrate', '--calibration-max-stddev', '50.000001'],
  ]) assert.equal(invoke([...demo, '--judge', 'lead', ...options]).status, 1);
  const lowBudget = invoke([...demo, ...solo, '--execute', '--budget-usd', '0.079999', '--out', join(root, 'underfunded')]);
  assert.equal(lowBudget.status, 1);
  assert.match(lowBudget.stderr, /reservation of at least \$0.08/);

  const registryPath = join(root, 'registry.json');
  await writeFile(registryPath, JSON.stringify({ schema: 'open-evals-scenario-registry-v1',
    campaigns: ['solo', 'council'].map(campaignId =>
      ({ campaignId, plan: campaignId + '.json', runtime: 'runtime.mjs', concurrency: 1 })) }));
  const registry = await loadScenarioRegistry(registryPath);
  const request = id => {
    const { campaignId, bindingFingerprint } = registry.list().find(entry => entry.campaignId === id);
    return { campaignId, bindingFingerprint };
  };
  const local = invoke(['system', 'campaign-run', '-', '--scenario-registry', registryPath], request('solo'));
  assert.equal(local.status, 0, local.stderr);
  const soloArchive = JSON.parse(local.stdout);
  const token = 'scenario-repeatability-fixture-token-0000';
  const server = createSystemWorker({ token, scenarioRegistry: registry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => server.close(done)));
  const post = (value, suffix = '') => fetch(`http://127.0.0.1:${server.address().port}/v1/scenario-campaign-runs${suffix}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(value), signal: AbortSignal.timeout(6000),
  });
  const response = await post(request('council'));
  assert.equal(response.status, 200, await response.clone().text());
  const councilArchive = await response.json();
  const calibrationOf = artifact => artifact.events.find(event => event.type === 'judge-calibration');
  for (const [artifact, cap, calls] of [[soloArchive, 5, 8], [councilArchive, 6, 20]]) {
    const { plan, events, results, summary } = artifact;
    assert.equal(plan.seal.version, 3);
    assert.deepEqual(plan.seal.calibrationSettings, { attempts: 5, maximumScoreStdDev: cap });
    assert.equal(plan.maxStageInvocations, calls);
    assert.deepEqual(summary, { planned: 1, scored: 1, reservedMicrousd: calls * 10000 });
    const calibration = calibrationOf(artifact).calibration;
    assert.equal(calibration.trials.length, 5);
    assert.equal(calibration.scoreRange, 16);
    assert.equal(calibration.variance, 32);
    assert.equal(calibration.scoreStdDev, Math.sqrt(32));
    assert.equal(calibration.agreement, 1);
    assert.equal(calibration.stable, cap === 6);
    const [replay] = await replayCampaign({ plan, original: results, events });
    assert.equal(replay.calibration.replay, 'verified');
    assert.equal(replay.calibration.stable, cap === 6);
    assert.equal(replay.calibration.maximumScoreStdDev, cap);
    assert.equal(replay.calibration.scoreStdDev, Math.sqrt(32));
  }
  assert.equal(councilArchive.plan.maxCouncilMemberInvocations, 12);
  assert.ok(calibrationOf(councilArchive).calibration.trials.every(trial => trial.council.votes.length === 2));
  const downgraded = structuredClone(soloArchive.plan);
  downgraded.seal.version = 1;
  downgraded.sha256 = createHash('sha256').update(JSON.stringify(downgraded.seal)).digest('hex');
  assert.throws(() => verifyCampaignPlan(downgraded), /calibration settings differ/);
  const otherPolicy = { ...soloArchive.plan, calibrationSettings: { attempts: 5, maximumScoreStdDev: 6 } };
  assert.throws(() => checkScenarioComparisonPlans(soloArchive.plan, otherPolicy, []), /instrument differs/);

  const duplicateOut = join(root, 'duplicate');
  const duplicateDemo = [...demo, '--calibrate', '--calibration-attempts', '5', '--judge', 'duplicate', '--execute'];
  const duplicate = invoke([...duplicateDemo, '--out', duplicateOut]);
  assert.equal(duplicate.status, 0, duplicate.stderr);
  const journal = (await readFile(join(duplicateOut, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const failed = calibrationOf({ events: journal });
  assert.equal(failed.status, 'infrastructure_error');
  assert.equal(failed.calibration, undefined);
  const pin = join(root, 'source-pin.json');
  assert.equal(invoke(['system', 'campaign-source-pin', duplicateOut, '--out', pin]).status, 0);
  const imported = invoke(['system', 'campaign-import', duplicateOut, '--source-pin', pin]);
  assert.equal(imported.status, 0, imported.stderr);
  const incomplete = JSON.parse(imported.stdout);
  assert.deepEqual(incomplete.summary, { planned: 1, scored: 1, reservedMicrousd: 80000 });
  assert.equal(invoke(['system', 'verify', '-'], incomplete).status, 0);
  const recovered = invoke([...duplicateDemo, '--resume-from', duplicateOut, '--out', join(root, 'recovered')]);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).reused, 1);
  assert.equal(invoke([...duplicateDemo, '--calibration-max-stddev', '6',
    '--resume-from', duplicateOut, '--out', join(root, 'wrong-policy')]).status, 1);

  await writeFile(runtime, 'throw new Error("Replay cannot import the runtime");');
  assert.equal((await post(councilArchive, '/verify')).status, 200);
  assert.equal(invoke(['system', 'verify', '-'], soloArchive).status, 0);
  for (const edit of [
    archive => { calibrationOf(archive).calibration.trials.pop(); },
    archive => { calibrationOf(archive).calibration.trials[0].requestId =
      archive.events.find(event => event.type === 'completed' && event.stage === 'judge').requestId; },
    archive => { calibrationOf(archive).calibration.scoreStdDev = 0; },
    archive => { archive.events = archive.events.filter(event => event.type !== 'judge-calibration'); },
    archive => { archive.plan.maxStageInvocations--; },
  ]) {
    const { fingerprint, ...altered } = structuredClone(soloArchive);
    edit(altered);
    altered.fingerprint = createHash('sha256').update(JSON.stringify(altered)).digest('hex');
    assert.equal((await post(altered, '/verify')).status, 422);
  }
});
