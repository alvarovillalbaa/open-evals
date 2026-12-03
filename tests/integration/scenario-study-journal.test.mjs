import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildScenarioCampaignPlan } from '../../apps/cli/src/scenario/campaign.mjs';
import { readScenarios } from '../../packages/core/src/scenario-run.ts';
import { pinnedSystemRunRequestSchema } from '../../packages/core/src/system-run.ts';
import { extractPortableCli } from './portable-workspace-cli.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const token = 'synthetic-paired-scenario-journal-token';
const path = '/v1/scenario-campaign-runs/studies/';
const campaignId = 'journaled-support';
const rates = { baseline: 1, candidate: 1, planner: 1, navigator: 1, judge: 1 };
const runtime = `
import { appendFileSync, existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const pause = new URL('./pause-candidate', import.meta.url);
export const scenarioCallReservations = ${JSON.stringify(rates)};
export function scenarioRuntime({ model }) {
  return { identity: { provider: 'fixture', model }, async call({ role }) {
    appendFileSync(new URL('./calls.log', import.meta.url), JSON.stringify({ model, role }) + '\\n');
    if (role === 'target' && model === 'candidate') {
      while (existsSync(pause)) await delay(15);
    }
    const text = role === 'judge'
      ? JSON.stringify({ passed: true, score: 94, rationale: 'Fixture.', evidenceTurns: [2] })
      : 'Confirm the support window.';
    return { text, requestId: crypto.randomUUID() };
  } };
}
`;

async function waitFor(work) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await work();
    if (result) return result;
    await delay(25);
  }
  assert.fail('Timed out waiting for the journal fixture');
}

test('journaled Planner–Navigator–Judge studies resume only untouched arms', { timeout: 75000 }, async t => {
  const portable = await extractPortableCli(t, { frozenArchive: process.env.OPEN_EVALS_TEST_WORKER_ARCHIVE });
  const { file, executable, child } = portable;
  const manifest = sha(await readFile(file('open-evals-workers/SHA256SUMS')));
  const { loadScenarioRegistry } = await import(pathToFileURL(file('open-evals-workers/apps/cli/src/system/scenarios.mjs')));
  const scenarios = readScenarios({ scenarios: [{
    id: 'support-window', objective: 'Find the support window.',
    simulator: { opening_intent: 'Ask when support opens.' },
    execution: { channel: 'text', max_user_turns: 1 },
    evaluation: { severity: 'S1', success_criteria: ['Answer the question.'] },
  }] });
  await writeFile(file('runtime.mjs'), runtime);
  const campaigns = [];
  for (const arm of ['baseline', 'candidate']) {
    const plan = buildScenarioCampaignPlan({
      scenarios, requested: [arm], targetInstructions: 'Target for ' + arm,
      externalTarget: null,
      judgeModel: 'judge', stageModels: { planner: 'planner', navigator: 'navigator' },
      runtimeId: 'scenarioRuntime', runtimeModuleSha256: sha(runtime), runtimeCallReservations: rates,
      reservationBudgetMicrousd: 25,
    });
    const name = arm + '.json';
    await writeFile(file(name), JSON.stringify(plan));
    campaigns.push({ campaignId, plan: name, runtime: 'runtime.mjs', concurrency: 1 });
  }
  const registryFile = file('registry.json');
  await writeFile(registryFile, JSON.stringify({ schema: 'open-evals-scenario-registry-v1', campaigns }));
  const registry = await loadScenarioRegistry(registryFile);
  const requests = registry.list().map(({ bindingFingerprint }, index) => ({
    campaignId, bindingFingerprint, executionId: '00000000-0000-4000-8000-00000000000' + (index + 1),
  }));
  const plan = {
    schema: 'open-evals-scenario-study-plan-v1', baseline: requests[0], candidate: requests[1],
    variants: [{ id: 'support', baseline: 'baseline', candidate: 'candidate' }],
    minimumCandidatePassRate: 100, maximumCaseScoreDrop: 0, maximumStageInvocations: 12,
    maximumExternalInvocations: 0, maximumReservationMicrousd: 50,
  };
  const key = sha('durable paired scenario study');
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const headers = { ...auth, 'Idempotency-Key': key };
  const workers = [];
  t.after(async () => {
    await Promise.all(workers.map(worker => worker.stop()));
  });
  async function worker(directory) {
    const process = spawn(executable, ['system', 'serve', '--scenario-registry', registryFile,
      '--scenario-journal', directory, '--worker-source-sha256', manifest, '--timeout-ms', '25000', '--port', '0'],
    { cwd: child.cwd, env: { ...child.env, OPEN_EVALS_SYSTEM_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(process, 'exit');
    let stderr = '';
    process.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4096); });
    const lines = createInterface({ input: process.stdout });
    const stop = async (signal = 'SIGTERM') => {
      if (process.exitCode === null && process.signalCode === null) process.kill(signal);
      await exited;
    };
    workers.push({ stop });
    const url = await Promise.race([
      once(lines, 'line').then(([line]) => line.match(/(127\.0\.0\.1:\d+)$/)?.[1]),
      exited.then(() => assert.fail(`Worker stopped before listening. ${stderr}`)),
    ]);
    assert.ok(url, stderr);
    return { origin: 'http://' + url, stop };
  }
  const journal = file('journal');
  const restored = file('restored');
  const interrupted = file('interrupted');
  const damaged = file('damaged');
  for (const directory of [journal, restored, interrupted, damaged]) await mkdir(directory, { mode: 0o700 });
  async function post(origin, suffix, body, expected, sentHeaders = headers) {
    const response = await fetch(origin + path + suffix, {
      method: 'POST', headers: sentHeaders, body, signal: AbortSignal.timeout(9000),
    });
    const text = await response.text();
    assert.equal(response.status, expected, text.slice(0, 500));
    return { text, value: JSON.parse(text) };
  }
  const calls = async () => (await readFile(file('calls.log'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  })).split('\n').filter(Boolean).map(line => JSON.parse(line));
  const targetCalls = async (model) => (await calls()).filter(row => row.role === 'target' && row.model === model).length;
  const { origin, stop } = await worker(journal);
  const approved = (await post(origin, 'plan', JSON.stringify(plan), 200, auth)).value;
  const payload = { plan: approved.plan, expectedPlanFingerprint: approved.planFingerprint };
  const body = JSON.stringify({ schema: pinnedSystemRunRequestSchema, expectedSourceManifestSha256: manifest, payload });

  for (const suffix of ['recover', 'resume']) {
    assert.equal((await post(origin, 'journal/' + suffix, body, 404)).value.error, 'scenario_study_reservation_not_found');
  }
  await post(origin, 'journal/run', body, 422, auth);
  await post(origin, 'journal/run', body, 401, { 'Content-Type': 'application/json' });
  const wrong = JSON.stringify({ ...JSON.parse(body), expectedSourceManifestSha256: '0'.repeat(64) });
  await post(origin, 'journal/run', wrong, 409);
  assert.deepEqual(await readdir(journal), []);

  const connection = httpRequest(origin + path + 'journal/run', { method: 'POST', headers: {
    ...headers, 'Content-Length': Buffer.byteLength(body),
  } });
  connection.on('error', () => {});
  await writeFile(file('pause-candidate'), '');
  connection.end(body);
  await waitFor(async () => await targetCalls('candidate') === 1);
  connection.destroy();
  const during = await post(origin, 'journal/recover', body, 409);
  assert.equal(during.value.error, 'scenario_study_outcome_unavailable');
  await unlink(file('pause-candidate'));
  const savedStudy = 'scenario_study-' + key + '.result.json';
  await waitFor(() => stat(join(journal, savedStudy)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  }));
  await stop();

  const restarted = await worker(journal);
  const original = await post(restarted.origin, 'journal/recover', body, 200);
  assert.equal(original.value.decision, 'pass');
  for (const suffix of ['run', 'resume']) {
    assert.equal((await post(restarted.origin, 'journal/' + suffix, body, 200)).text, original.text);
  }
  assert.equal((await post(restarted.origin, 'journal/recover', body + '\n', 409)).value.error,
    'scenario_study_idempotency_conflict');
  assert.equal((await calls()).length, 8);
  await restarted.stop();

  const baselineEntry = 'scenario_study_arm-' + sha(requests[0].executionId);
  const savedFiles = await readdir(journal);
  assert.equal(savedFiles.length, 6);
  for (const name of savedFiles) {
    assert.equal((await stat(join(journal, name))).mode & 0o777, 0o600);
  }
  for (const name of ['scenario_study-' + key + '.claim', baselineEntry + '.claim', baselineEntry + '.result.json']) {
    const data = await readFile(join(journal, name));
    await writeFile(join(restored, name), data, { mode: 0o600 });
    await writeFile(join(damaged, name), data, { mode: 0o600 });
  }
  const damagePath = join(damaged, baselineEntry + '.result.json');
  const alteredReceipt = JSON.parse(await readFile(damagePath));
  const alteredArchive = JSON.parse(alteredReceipt.artifactJson);
  alteredArchive.summary = {};
  alteredReceipt.artifactJson = JSON.stringify(alteredArchive);
  alteredReceipt.artifactSha256 = sha(alteredReceipt.artifactJson);
  await writeFile(damagePath, JSON.stringify(alteredReceipt));
  const withDamage = await worker(damaged);
  assert.equal((await post(withDamage.origin, 'journal/resume', body, 422)).value.error,
    'invalid_scenario_campaign_artifact');
  assert.equal((await calls()).length, 8);
  await withDamage.stop();
  const first = await worker(restored);
  const rival = await worker(restored);
  await post(first.origin, 'journal/recover', body, 409);
  await post(first.origin, 'journal/run', body, 409);
  await writeFile(file('pause-candidate'), '');
  const resuming = post(first.origin, 'journal/resume', body, 200);
  await waitFor(async () => await targetCalls('candidate') === 2);
  assert.equal((await post(rival.origin, 'journal/resume', body, 409)).value.error,
    'scenario_study_arm_outcome_unavailable');
  assert.equal(await targetCalls('baseline'), 1);
  await unlink(file('pause-candidate'));
  const resumed = await resuming;
  assert.deepEqual(resumed.value.sources.baseline, original.value.sources.baseline);
  assert.equal((await calls()).length, 12);
  assert.equal((await post(rival.origin, 'journal/recover', body, 200)).text, resumed.text);
  const otherKey = { ...headers, 'Idempotency-Key': sha('same two admitted arms') };
  assert.equal((await post(rival.origin, 'journal/run', body, 200, otherKey)).text, resumed.text);
  const rebound = { ...plan, baseline: { ...requests[1], executionId: requests[0].executionId },
    candidate: { ...requests[0], executionId: requests[1].executionId },
    variants: [{ id: 'support', baseline: 'candidate', candidate: 'baseline' }] };
  const reboundPlan = (await post(rival.origin, 'plan', JSON.stringify(rebound), 200, auth)).value;
  const reboundBody = JSON.stringify({ ...JSON.parse(body), payload: {
    plan: reboundPlan.plan, expectedPlanFingerprint: reboundPlan.planFingerprint,
  } });
  const wrongBinding = { ...headers, 'Idempotency-Key': sha('reuse execution IDs under different bindings') };
  assert.equal((await post(rival.origin, 'journal/run', reboundBody, 409, wrongBinding)).value.error,
    'scenario_study_arm_idempotency_conflict');
  assert.equal((await calls()).length, 12);

  const proof = {
    record: resumed.value, expectedPlanFingerprint: approved.planFingerprint,
    expectedRecordFingerprint: resumed.value.fingerprint,
  };
  const proofFile = file('resumed-proof.json');
  await writeFile(proofFile, JSON.stringify(proof), { mode: 0o600 });
  const verify = await portable.invoke(['system', 'campaign-study-verify', proofFile]);
  assert.equal(verify.code, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).fingerprint, resumed.value.fingerprint);

  await writeFile(file('pause-candidate'), '');
  const doomed = await worker(interrupted);
  const lost = fetch(doomed.origin + path + 'journal/run', { method: 'POST', headers, body }).catch(() => null);
  await waitFor(async () => await targetCalls('candidate') === 3);
  await doomed.stop('SIGKILL');
  await lost;
  await unlink(file('pause-candidate'));
  const count = (await calls()).length;
  const recovered = await worker(interrupted);
  assert.equal((await post(recovered.origin, 'journal/recover', body, 409)).value.error, 'scenario_study_outcome_unavailable');
  assert.equal((await post(recovered.origin, 'journal/resume', body, 409)).value.error, 'scenario_study_arm_outcome_unavailable');
  const fresh = { ...plan, baseline: { ...plan.baseline, executionId: '00000000-0000-4000-8000-000000000003' } };
  const freshPlan = (await post(recovered.origin, 'plan', JSON.stringify(fresh), 200, auth)).value;
  const freshBody = JSON.stringify({ ...JSON.parse(body), payload: {
    plan: freshPlan.plan, expectedPlanFingerprint: freshPlan.planFingerprint,
  } });
  const freshKey = { ...headers, 'Idempotency-Key': sha('untouched baseline and unknown candidate') };
  assert.equal((await post(recovered.origin, 'journal/run', freshBody, 409, freshKey)).value.error,
    'scenario_study_arm_outcome_unavailable');
  assert.equal((await calls()).length, count);
  if (process.env.OPEN_EVALS_TEST_SCENARIO_STUDY_PROOF) {
    await writeFile(process.env.OPEN_EVALS_TEST_SCENARIO_STUDY_PROOF, JSON.stringify(proof), { flag: 'wx', mode: 0o600 });
  }
  t.diagnostic(`Recovered ${resumed.value.fingerprint}; admitted arm preserved as unknown after worker death.`);
});

test('a journal receipt can retain escaped study JSON above the private file default', async t => {
  const portable = await extractPortableCli(t, { frozenArchive: process.env.OPEN_EVALS_TEST_WORKER_ARCHIVE });
  const { openSystemStudyJournal } = await import(pathToFileURL(portable.file('open-evals-workers/apps/cli/src/system/study-journal.mjs')));
  const directory = portable.file('bounded-journal');
  await mkdir(directory, { mode: 0o700 });
  const value = { backslashes: '\\'.repeat(9 * 1024 * 1024) };
  const raw = JSON.stringify(value);
  const maximum = 20 * 1024 * 1024;
  const key = sha('maximum escaped receipt');
  const journal = await openSystemStudyJournal(directory, maximum, 'scenario_study');
  const entry = journal.operation(key, Buffer.from('input'));
  assert.equal(await entry.dispatch(() => value), raw);
  assert.ok((await stat(join(directory, 'scenario_study-' + key + '.result.json'))).size > 32 * 1024 * 1024);
  assert.equal(await entry.read(), raw);
});
