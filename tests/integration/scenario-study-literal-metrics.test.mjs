import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { stableHash } from '../../packages/core/src/hash.ts';
import { sealScenarioStudyPlan } from '../../packages/core/src/scenario-study.mjs';
import { extractPortableCli } from './portable-workspace-cli.mjs';

const fixtures = new URL('../../docs/results/2026/11-26/scenario-reply-trajectory/', import.meta.url);
const load = async name => JSON.parse(await readFile(new URL(name, fixtures), 'utf8'));
const { record: archived } = await load('verify-input.json');
const { trajectoryGates: [{ scenarioId, variantId, span }], ...previous } = archived.plan;
const reply = 'Verify booking before changing it.';
const exact = {
  id: 'exact', scenarioId, variantId, span,
  reference: reply + '\n\nUse Manage booking to choose a date.',
  metric: 'text_equals', implementationVersion: 1, minimumCandidateScore: 100, maximumScoreDrop: 0,
};
const contains = { ...exact, id: 'contains', metric: 'text_contains', reference: '\n\n' };
const studyPlan = (...metricGates) => ({ ...previous, schema: 'open-evals-scenario-study-plan-v4', metricGates });
const token = 'local-scenario-literal-metrics-test-token';

test('literal reply checks can block an otherwise passing scenario study and release', { timeout: 60_000 }, async t => {
  assert.throws(() => sealScenarioStudyPlan(studyPlan({ ...contains, reference: '' })), /Invalid scenario metric gate/);
  const engineWheel = process.env.OPEN_EVALS_TEST_INSTALLED_ENGINE;
  const frozenArchive = process.env.OPEN_EVALS_TEST_FROZEN_WORKERS;
  const distributionPin = process.env.OPEN_EVALS_TEST_ENGINE_PIN;
  const portable = await extractPortableCli(t, { engineWheel, frozenArchive });
  const systemVerifier = engineWheel ? portable.file('open-evals-workers/apps/cli/bin/open-evals.mjs') : portable.executable;
  const python = process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12';
  let installedEngine, engineOrigin, expectedWheel, startWorker = createSystemWorker;
  if (distributionPin) {
    assert.ok(engineWheel && frozenArchive);
    const module = name => pathToFileURL(portable.file('open-evals-workers/apps/cli/src/system/' + name + '.mjs'));
    ({ createSystemWorker: startWorker } = await import(module('server')));
    const { attestSystemEngine } = await import(module('registry'));
    installedEngine = await attestSystemEngine(distributionPin);
    expectedWheel = JSON.parse(await readFile(distributionPin, 'utf8')).wheel_sha256;
    const child = spawn(python, ['-I', '-B', '-m', 'open_evals_engine', 'serve', '--port', '0',
      '--system-verifier', systemVerifier, '--distribution-pin', distributionPin], {
      cwd: portable.child.cwd, env: { PATH: process.env.PATH, OPEN_EVALS_PYTHON: python, OPEN_EVALS_ENGINE_TOKEN: token },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = once(child, 'exit');
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; });
    const [ready] = await Promise.race([once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) }),
      exited.then(() => { throw new Error('Installed engine worker exited before startup'); })]);
    const address = /127\.0\.0\.1:\d+/.exec(String(ready))?.[0];
    assert.ok(address);
    engineOrigin = 'http://' + address;
  }
  const worker = startWorker({ token, scenarioRegistry: {}, engine: installedEngine });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => new Promise(resolve => { worker.closeAllConnections(); worker.close(resolve); }));
  const systemOrigin = `http://127.0.0.1:${worker.address().port}`;
  const request = (origin, path, body, bearer = token) => fetch(origin + path, {
    headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  });
  const checkedRequest = async (origin, path, body) => {
    const response = await request(origin, path, body);
    const value = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
  };
  if (engineOrigin) {
    for (const origin of [systemOrigin, engineOrigin]) {
      const value = await checkedRequest(origin, '/v1/capabilities');
      assert.equal(value.distribution.wheelSha256, expectedWheel);
    }
  }

  let input = 0;
  async function cli(args, body, exit = 0) {
    const file = portable.file(`literal-input-${++input}.json`);
    await writeFile(file, JSON.stringify(body), { mode: 0o600 });
    const result = await portable.invoke([...args, file], { OPEN_EVALS_PYTHON: python });
    assert.equal(result.code, exit, result.stderr);
    return JSON.parse(result.stdout);
  }
  const route = '/v1/scenario-campaign-runs/studies/';
  async function qualify(plan, expected, scores) {
    const { planFingerprint: expectedPlanFingerprint } = sealScenarioStudyPlan(plan);
    const studyRequest = { plan, expectedPlanFingerprint, sources: archived.sources };
    assert.equal((await request(systemOrigin, route + 'collect', studyRequest, 'invalid')).status, 401);
    const { status } = await request(systemOrigin, route + 'collect', {
      ...studyRequest, plan: { ...plan, metricGates: [{ ...exact, implementationVersion: 2 }] },
      expectedPlanFingerprint: stableHash({ ...plan, metricGates: [{ ...exact, implementationVersion: 2 }] }, 64),
    });
    assert.equal(status, 422);
    const record = await cli(['system', 'campaign-study-collect'], studyRequest, expected === 'pass' ? 0 : 3);
    assert.equal(record.comparison.decision, 'pass');
    assert.equal(record.decision, expected);
    assert.equal(record.metricReport.evidenceFingerprint, null);
    assert.deepEqual(record.metricReport.gates.map(({ baseline, candidate, outcome }) => [baseline, candidate, outcome]), scores);
    assert.deepEqual(await checkedRequest(systemOrigin, route + 'collect', studyRequest), record);
    const verify = { record, expectedPlanFingerprint, expectedRecordFingerprint: record.fingerprint };
    const receipt = await cli(['system', 'campaign-study-verify'], verify);
    assert.equal(receipt.verified, true);
    assert.deepEqual(await checkedRequest(systemOrigin, route + 'verify', verify), receipt);
    const draft = await load('release-draft.json');
    const target = plan.baseline.campaignId;
    draft.comparison_plans[target].plan_fingerprint = expectedPlanFingerprint;
    const releasePlan = await cli(['engine', 'release-evidence-plan'], draft);
    const evidence = { ...releasePlan, impact: draft.impact, calibrations: {}, comparisons: {
      [target]: { record, expected_plan_fingerprint: expectedPlanFingerprint, expected_record_fingerprint: record.fingerprint },
    } };
    const report = await cli(['engine', 'release-evidence-check', '--system-verifier', systemVerifier],
      evidence, expected === 'pass' ? 0 : 3);
    assert.equal(report.decision, expected);
    assert.equal(report.comparisons[target].source_fingerprint, record.fingerprint);
    if (engineOrigin) {
      assert.deepEqual(await checkedRequest(engineOrigin, '/v1/release/evidence/check', evidence), report);
    }
    return { planFingerprint: expectedPlanFingerprint, studyFingerprint: record.fingerprint,
      releaseFingerprint: report.fingerprint, decision: report.decision, metricReport: record.metricReport };
  }
  const blocked = await qualify(studyPlan(exact, contains), 'fail', [[100, 0, 'threshold_failed'], [100, 100, 'pass']]);
  const allowed = await qualify(studyPlan({ ...exact, span: { firstTurn: 1, lastTurn: 1 }, reference: reply }, contains),
    'pass', [[100, 100, 'pass'], [100, 100, 'pass']]);
  t.diagnostic(JSON.stringify({ blocked, allowed, ...(expectedWheel ? { wheelSha256: expectedWheel } : {}) }));
});
