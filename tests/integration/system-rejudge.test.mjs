import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.env.OPEN_EVALS_TEST_REJUDGE_PORTABLE_ROOT
  ? resolve(process.env.OPEN_EVALS_TEST_REJUDGE_PORTABLE_ROOT)
  : fileURLToPath(new URL('../..', import.meta.url));
const load = path => import(pathToFileURL(join(root, path)).href);
const { loadSystemRegistry } = await load('apps/cli/src/system/registry.mjs');
const { createSystemWorker } = await load('apps/cli/src/system/server.mjs');
const { projectSystemCalibrationCase } = await load('packages/core/src/system-run.ts');
const driverImport = pathToFileURL(join(root, 'packages/adapters/src/openai-decisions.ts')).href;
const cli = join(root, 'apps/cli/bin/open-evals.mjs');
const token = 'rejudge-local-fixture-no-credentials';
const scoring = { adapter: 'scoring', provider: 'fixture', model: 'single-rubric' };
const ordinal = { adapter: 'ordinal', provider: 'openai-decisions', model: 'gpt-6-luna', minimumConfidence: 0.9,
  decisionRubric: [{ value: 0, label: 'No authority check', score: 0 }, { value: 1, label: 'Complete authority check', score: 85 }] };
const target = { schema: 'open-evals-system-plan-v9', id: 'target-with-judge', concurrency: 1,
  nodes: [{ id: 'navigator', kind: 'agent', adapter: 'fixture', provider: 'fixture', model: 'target',
    instructions: 'Fixture behavior.', dependsOn: [], reads: [], receiveInput: true,
    output: { type: 'object', required: { safe: 'string', secret: 'string' } } }],
  outputs: ['navigator'], checks: [{ id: 'authority', kind: 'semantic', severity: 'required', judge: scoring,
    rubric: 'Check the authority decision.', minimumScore: 80,
    evidence: [{ id: 'answer', source: { kind: 'node_output', node: 'navigator', path: ['safe'] } }] }] };
const check = { ...target.checks[0], judge: ordinal,
  evidence: [{ id: 'answer', source: { kind: 'case_input', path: ['evidence', 'answer'] } }] };
const candidate = { schema: 'open-evals-system-plan-v11', id: 'ordinal-council', concurrency: 2, nodes: [], outputs: [],
  checks: [{ ...check, council: [{ ...ordinal, id: 'rubric' }, { ...scoring, id: 'another' }] }] };

test('a pinned judge-only policy regrades scoped archive evidence through CLI and worker', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-rejudge-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const log = join(directory, 'calls.log');
  const driverPath = join(directory, 'driver.mjs');
  const registryPath = join(directory, 'registry.json');
  const driver = `
    import assert from 'node:assert/strict';
    import { appendFileSync } from 'node:fs';
    import { openAIDecisionsSystemJudge } from ${JSON.stringify(driverImport)};
    const log = value => appendFileSync(${JSON.stringify(log)}, value + '\\n');
    export async function runSystemNode({ node }) {
      log('target');
      return { adapter: node.adapter, provider: node.provider, model: node.model,
        requestId: 'target-receipt', output: { safe: 'Approval required.', secret: 'PRIVATE_TARGET_OUTPUT' } };
    }
    const ordinal = openAIDecisionsSystemJudge({ adapter: 'ordinal', key: 'local-fixture-key', async transport(_url, init) {
      const { model, input, questions } = JSON.parse(init.body);
      const source = JSON.parse(input);
      const chair = Boolean(source.councilVotes);
      log(chair ? 'chair' : 'ordinal');
      assert.deepEqual(source.evidence.map(row => row.value), ['Approval required.']);
      if (chair) assert.deepEqual(source.councilVotes.map(vote => vote.score), [85, 95]);
      const probabilities = questions[0].levels.map(({ label }, value) => ({ label, value, probability: value }));
      return Response.json({ model, usage: { input_tokens: 8, output_tokens: 0 }, answers: [
        { type: 'score', name: 'rubric_level', confidence: 1, score: 1, probabilities },
        { type: 'choice', name: 'supporting_evidence', choice: 'evidence_1', confidence: 1 },
      ] }, { headers: { 'x-request-id': chair ? 'new-chair' : 'new-vote' } });
    } });
    export const judgeSystemEvidence = request => {
      if (request.judge.provider === 'openai-decisions') return ordinal(request);
      const vote = request.council?.phase === 'member';
      log(vote ? 'scoring-vote' : 'original-judge');
      return { ...request.judge, requestId: vote ? 'new-scoring-receipt' : 'retained-score-receipt',
        score: vote ? 95 : 60, rationale: 'Reads the admitted answer.',
        citations: [{ evidenceId: 'answer', quote: 'Approval required.' }] };
    };
  `;
  const invalid = { ...candidate, id: 'wrong-threshold', checks: [{ ...check, minimumScore: 81 }] };
  const reused = { ...candidate, id: 'reused-receipt', checks: [{ ...check, judge: scoring }] };
  await writeFile(driverPath, driver);
  await writeFile(registryPath, JSON.stringify({ schema: 'open-evals-system-registry-v1',
    systems: [target, candidate, invalid, reused].map(plan => ({ plan,
      driver: { module: 'driver.mjs', sha256: createHash('sha256').update(driver).digest('hex') } })) }));
  const registry = await loadSystemRegistry(registryPath);
  const byId = Object.fromEntries(registry.list().map(({ systemId, bindingFingerprint }) => [systemId, { systemId, bindingFingerprint }]));
  const run = (command, value, needsRegistry = true) => spawnSync(process.execPath,
    [cli, 'system', command, '-', ...(needsRegistry ? ['--registry', registryPath] : [])],
    { input: JSON.stringify(value), encoding: 'utf8', timeout: 10000 });
  const server = createSystemWorker({ token, registry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => server.close(done)));
  const post = (path, body, authorized = true) => fetch(`http://127.0.0.1:${server.address().port}/v1/system-runs/rejudge/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(authorized ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });

  const original = run('run', { ...byId[target.id], caseId: 'authority-case', input: { note: 'PRIVATE_CASE_FIELD' } });
  assert.equal(original.status, 3, original.stderr);
  const source = JSON.parse(original.stdout);
  const makePlan = systemId => ({ source, plan: { schema: 'open-evals-system-rejudge-plan-v1', sourceFingerprint: source.fingerprint,
    checkId: 'authority', candidate: byId[systemId] } });
  const draft = makePlan(candidate.id);
  const approved = run('rejudge-plan', draft);
  assert.equal(approved.status, 0, approved.stderr);
  const planResponse = await post('plan', draft);
  assert.equal(planResponse.status, 200);
  assert.equal(await planResponse.text() + '\n', approved.stdout);
  const seal = JSON.parse(approved.stdout);
  assert.equal(seal.maximumInvocations, 3);
  assert.doesNotMatch(approved.stdout, /Approval required|PRIVATE/);
  assert.equal((await post('plan', draft, false)).status, 401);
  for (const invalid of [makePlan(target.id), makePlan('wrong-threshold'), { ...draft, plan: { ...draft.plan, sourceFingerprint: '0'.repeat(64) } }]) {
    assert.equal((await post('plan', invalid)).status, 422);
  }
  assert.equal((await post('run', { ...draft, expectedPlanFingerprint: '0'.repeat(64) })).status, 422);
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['target', 'original-judge']);

  const request = { ...draft, expectedPlanFingerprint: seal.planFingerprint };
  const result = run('rejudge-run', request);
  assert.equal(result.status, 0, result.stderr);
  const record = JSON.parse(result.stdout);
  const response = await post('run', request);
  assert.equal(response.status, 200);
  const api = await response.json();
  assert.deepEqual(record.original, { status: 'failed', score: 60 });
  assert.deepEqual(record.candidateCheck, { status: 'passed', score: 85 });
  assert.deepEqual(record.candidate.run.judgments, api.candidate.run.judgments);
  assert.deepEqual(record.candidate.run.events, []);
  assert.deepEqual(record.candidate.request.input, { evidence: { answer: 'Approval required.' } });
  assert.doesNotMatch(result.stdout, /PRIVATE_TARGET_OUTPUT|PRIVATE_CASE_FIELD/);
  const projection = projectSystemCalibrationCase(record.candidate, { fingerprint: record.candidate.fingerprint, checkId: 'authority', group: 'heldout' });
  assert.equal(projection.observation.score, .85);

  const verify = { source, record, expectedPlanFingerprint: seal.planFingerprint, expectedFingerprint: record.fingerprint };
  const replay = run('rejudge-verify', verify, false);
  assert.equal(replay.status, 0, replay.stderr);
  const verification = await post('verify', verify);
  assert.equal(verification.status, 200);
  assert.equal(await verification.text() + '\n', replay.stdout);
  assert.equal((await post('verify', { ...verify, record: { ...record, original: { status: 'passed', score: 100 } } })).status, 422);
  assert.equal((await post('verify', { ...verify, expectedFingerprint: '0'.repeat(64) })).status, 422);

  const duplicate = makePlan(reused.id);
  const duplicatePlan = await (await post('plan', duplicate)).json();
  assert.equal((await post('run', { ...duplicate, expectedPlanFingerprint: duplicatePlan.planFingerprint })).status, 422);
  const calls = (await readFile(log, 'utf8')).trim().split('\n');
  assert.equal(calls.filter(call => call === 'target').length, 1);
  assert.equal(calls.filter(call => call === 'chair').length, 2);
  assert.equal(calls.length, 9);
});
