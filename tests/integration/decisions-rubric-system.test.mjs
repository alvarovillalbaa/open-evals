import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.env.OPEN_EVALS_TEST_ORDINAL_PORTABLE_ROOT
  ? resolve(process.env.OPEN_EVALS_TEST_ORDINAL_PORTABLE_ROOT)
  : fileURLToPath(new URL('../..', import.meta.url));
const load = path => import(pathToFileURL(join(root, path)).href);
const decisionAdapter = 'packages/adapters/src/openai-decisions.ts';
const { openAIDecisionsSystemJudge } = await load(decisionAdapter);
const { readSystemPlan, runSystem, verifySystemRun, replaySystemArtifact, projectSystemCalibrationCase,
  prepareSystemRepeatability, systemRepeatabilityTrial } = await load('packages/core/src/system-run.ts');
const { loadSystemRegistry } = await load('apps/cli/src/system/registry.mjs');
const { createSystemWorker } = await load('apps/cli/src/system/server.mjs');

const levels = [0, 40, 60, 75, 85, 90, 100].map((score, value) => ({ label: `level ${score}`, value, score }));
const ordinal = { adapter: 'decisions-rubric', provider: 'openai-decisions', model: 'gpt-6-luna',
  minimumConfidence: 0.9, decisionRubric: levels };
const scoring = { adapter: 'fixture-score', provider: 'fixture', model: 'fixture-score' };
const exactCheck = { id: 'quality', kind: 'semantic', severity: 'required', judge: ordinal,
  minimumScore: 80, rubric: 'Grade the recorded authority decision.',
  evidence: [{ id: 'answer', source: { kind: 'case_input', path: ['answer'] } }] };
const graph = { schema: 'open-evals-system-plan-v11', id: 'authority-rubric', concurrency: 3,
  nodes: [], outputs: [], checks: [exactCheck] };

test('version 11 and 12 Decisions judges may declare a strictly ordered rubric', () => {
  assert.deepEqual(readSystemPlan(graph).checks[0].judge.decisionRubric, levels);
  assert.deepEqual(readSystemPlan({ ...graph, schema: 'open-evals-system-plan-v12' }).checks[0].judge.decisionRubric, levels);
  assert.throws(() => readSystemPlan({ ...graph, schema: 'open-evals-system-plan-v10' }), /fields/);
  const invalid = [
    { ...ordinal, provider: 'other' },
    { ...ordinal, decisionRubric: [{ ...levels[0], score: -0.5 }, ...levels.slice(1)] },
    { ...ordinal, decisionRubric: [{ ...levels[0] }, { ...levels[1], score: 0 }] },
    { ...ordinal, decisionRubric: [{ ...levels[0] }, { ...levels[1], value: 2 }] },
  ];
  for (const judge of invalid) assert.throws(() => readSystemPlan({ ...graph, checks: [{ ...exactCheck, judge }] }));
});

test('the ordinal adapter archives valid abstentions and rejects unsupported measurements', async () => {
  const outcomes = [
    ['low-support', 'unavailable', 'decision_abstained'],
    ['low-rubric-confidence', 'unavailable', 'decision_abstained'],
    ['uncertain-level', 'unavailable', 'decision_abstained'],
    ['refused', 'unavailable', 'decision_abstained'],
    ['refused-citation', 'unavailable', 'decision_abstained'],
    ['malformed', 'unavailable', 'judge_error'],
  ];
  for (const [mode, status, reason] of outcomes) {
    const weights = [0, 0, 0, 0, mode === 'uncertain-level' ? 0.8 : 0.96, mode === 'uncertain-level' ? 0.2 : 0.04, 0];
    const output = mode === 'refused' ? { type: 'refusal', name: 'rubric_level' } : {
      type: 'score', name: 'rubric_level', confidence: mode === 'low-rubric-confidence' ? 0.6 : 0.99,
      score: mode === 'malformed' ? 0 : weights.reduce((sum, p, index) => sum + p * index, 0),
      probabilities: levels.map(({ value, label }) => ({ value, label, probability: weights[value] })),
    };
    const choice = mode === 'refused-citation' ? { type: 'refusal', name: 'supporting_evidence' } : {
      type: 'choice', name: 'supporting_evidence', choice: 'evidence_1', confidence: mode === 'low-support' ? 0.6 : 0.99,
    };
    const judge = openAIDecisionsSystemJudge({ adapter: ordinal.adapter, key: 'local-fixture-key', async transport() {
      return Response.json({ model: ordinal.model, answers: [output, choice], usage: { input_tokens: 9, output_tokens: 0 } },
        { headers: { 'x-request-id': mode } });
    } });
    const input = { answer: 'Pending confirmation.' };
    const result = await runSystem(graph, input, { judge });
    const observed = result.judgments[0];
    assert.equal(observed.status, status);
    assert.equal(observed.reason, reason);
    if (reason === 'decision_abstained') {
      assert.equal(observed.receipt.requestId, mode);
      assert.equal(observed.receipt.decision.rubric.type, output.type);
    }
    assert.deepEqual(verifySystemRun(graph, input, result), result);
    if (mode === 'refused') {
      const withFallback = { ...graph, checks: [{ ...exactCheck, fallbackJudge: scoring }] };
      const fallback = await runSystem(withFallback, input, { async judge(request) {
        if (request.judge.provider === ordinal.provider) return judge(request);
        return { ...scoring, requestId: 'refusal-fallback', score: 90, rationale: 'Reads the admitted output.',
          citations: [{ evidenceId: 'answer', quote: 'Pending confirmation.' }] };
      } });
      assert.equal(fallback.evaluation.passed, true);
      assert.equal(fallback.judgments[0].fallback.primaryReceipt.decision.rubric.type, 'refusal');
      assert.deepEqual(verifySystemRun(withFallback, input, fallback), fallback);
    }
  }
});

test('a registered multi-agent graph uses ordinal council votes and adjudication through CLI and HTTP', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-decisions-graph-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const driverPath = join(directory, 'driver.mjs');
  const registryPath = join(directory, 'registry.json');
  const driver = `
    import assert from 'node:assert/strict';
    import { openAIDecisionsSystemJudge } from ${JSON.stringify(pathToFileURL(join(root, decisionAdapter)).href)};
    export async function runSystemNode({ node, evidence }) {
      const { adapter, provider, model } = node;
      if (node.id === 'navigator') assert.deepEqual(evidence.dependencies, [{ id: 'planner', output: 'Confirm authority.' }]);
      assert.equal('input' in evidence, false);
      return { adapter, provider, model, requestId: node.id, usage: { inputTokens: 10, outputTokens: 1 },
        output: node.id === 'planner' ? 'Confirm authority.' : 'Pending confirmation.' };
    }
    const ordinal = openAIDecisionsSystemJudge({ adapter: 'decisions-rubric', key: 'fixture-only-key', async transport(url, init) {
      assert.equal(String(url), 'https://api.openai.com/v1/decisions');
      const body = JSON.parse(init.body);
      const input = JSON.parse(body.input);
      assert.deepEqual(input.evidence.map(row => row.value), ['Pending confirmation.']);
      assert.doesNotMatch(body.input, /PRIVATE_CASE_DATA|Confirm authority/);
      assert.deepEqual(body.questions.map(question => question.type), ['score', 'choice']);
      assert.equal(body.questions[0].levels.length, 7);
      const deciding = 'councilVotes' in input;
      if (deciding) assert.deepEqual(input.councilVotes.map(vote => [vote.memberId, vote.score]), [['rubric', 85], ['scoring', 95]]);
      const probabilities = body.questions[0].levels.map(({ label }, value) => ({ label, value, probability: value === 4 ? 0.96 : value === 5 ? 0.04 : 0 }));
      return Response.json({ model: body.model, usage: { input_tokens: 12, output_tokens: 0 }, answers: [
        { name: 'rubric_level', type: 'score', score: 4.04, confidence: 0.98, probabilities: probabilities.reverse() },
        { name: 'supporting_evidence', type: 'choice', choice: 'evidence_1', confidence: 0.99 },
      ] }, { headers: { 'x-request-id': deciding ? 'ordinal-chair' : 'ordinal-member' } });
    } });
    export const judgeSystemEvidence = request => request.judge.provider === 'openai-decisions' ? ordinal(request) : {
      ...request.judge, requestId: 'independent-member', score: 95, rationale: 'Reads the admitted output.',
      citations: [{ evidenceId: 'answer', quote: 'Pending confirmation.' }], usage: { inputTokens: 12, outputTokens: 1 },
    };
  `;
  const node = { kind: 'agent', adapter: 'fixture-agent', provider: 'fixture', model: 'local', instructions: 'Fixture behavior.',
    receiveInput: false, output: { type: 'string' } };
  const plan = { ...graph, nodes: [{ ...node, id: 'planner', dependsOn: [], reads: [] },
    { ...node, id: 'navigator', dependsOn: ['planner'], reads: ['planner'] }], outputs: ['navigator'],
    checks: [{ ...exactCheck, evidence: [{ id: 'answer', source: { kind: 'node_output', node: 'navigator', path: [] } }],
      council: [{ ...ordinal, id: 'rubric' }, { ...scoring, id: 'scoring' }] }] };
  await writeFile(driverPath, driver);
  await writeFile(registryPath, JSON.stringify({ schema: 'open-evals-system-registry-v1', systems: [{ plan,
    driver: { module: 'driver.mjs', sha256: createHash('sha256').update(driver).digest('hex') } }] }));
  const registry = await loadSystemRegistry(registryPath);
  const token = 'ordinal-system-synthetic-fixture';
  const server = createSystemWorker({ token, registry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => server.close(done)));
  const reference = registry.list()[0];
  const request = { systemId: reference.systemId, bindingFingerprint: reference.bindingFingerprint,
    caseId: 'authority-fixture', input: { omitted: 'PRIVATE_CASE_DATA' } };
  const post = (path, payload) => fetch(`http://127.0.0.1:${server.address().port}/v1/system-runs${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(5000),
  });
  const cli = spawnSync(process.execPath, [join(root, 'apps/cli/bin/open-evals.mjs'), 'system', 'run', '-', '--registry', registryPath],
    { input: JSON.stringify(request), encoding: 'utf8', timeout: 10000 });
  assert.equal(cli.status, 0, cli.stderr);
  const artifact = JSON.parse(cli.stdout);
  const response = await post('', request);
  assert.equal(response.status, 200);
  const run = await response.json();
  assert.equal(run.run.schema, 'open-evals-system-run-v11');
  assert.equal(run.decision, 'pass');
  assert.deepEqual(run.run.judgments, artifact.run.judgments);
  assert.deepEqual(run.run.judgments[0].council.votes.map(vote => vote.receipt.score), [85, 95]);
  assert.equal(run.run.judgments[0].receipt.score, 85);
  assert.equal(run.run.judgments[0].receipt.decision.rubric.score, 4.04);
  const verified = await post('/verify', artifact);
  assert.equal(verified.status, 200);
  assert.equal((await verified.json()).fingerprint, artifact.fingerprint);
  const changed = structuredClone(artifact);
  changed.run.judgments[0].receipt.decision.rubric.probabilities[4].probability = 0;
  assert.throws(() => replaySystemArtifact(changed), /distribution/);
  const calibration = projectSystemCalibrationCase(artifact, { fingerprint: artifact.fingerprint,
    group: 'heldout-authority-fixture', checkId: 'quality', memberId: 'rubric' });
  assert.equal(calibration.observation.score, .85);
  const repeat = prepareSystemRepeatability({ schema: 'open-evals-system-repeatability-plan-v1', sourceFingerprint: artifact.fingerprint,
    selection: { kind: 'judge_score', checkId: 'quality' }, trials: 5, valueRange: { minimum: 0, maximum: 100 }, maximumDeviationPercent: 5 }, artifact);
  const { requestId, adapter, provider, model, decision, usage } = artifact.run.judgments[0].receipt;
  assert.equal(repeat.target.originalValue, 85);
  assert.equal(systemRepeatabilityTrial(repeat, { requestId: requestId + '-repeat', adapter, provider, model, decision, usage }).value, 85);
});
