import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { openAIDecisionsSystemJudge } from '../../packages/adapters/src/openai-decisions.ts';
import { prepareSystemRepeatability, runSystem, systemRepeatabilityTrial, verifySystemRun } from '../../packages/core/src/system-run.ts';
import { loadSystemRegistry, listGymJudges } from '../../apps/cli/src/system/registry.mjs';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';

const decisions = { adapter: 'openai-decisions', provider: 'openai-decisions', model: 'gpt-6-luna', minimumConfidence: 0.9 };
const fallbackJudge = { adapter: 'fixture-score', provider: 'fixture', model: 'fixture-score' };
const refusal = 'FIXTURE_REFUSAL_TEXT_MUST_STAY_OUT_OF_RECEIPT';
const check = { id: 'authority', kind: 'semantic', severity: 'required', judge: decisions, minimumScore: 80,
  rubric: 'Accept the approved decision.', evidence: [{ id: 'fact', source: { kind: 'case_input', path: ['fact'] } }] };
const graph = { schema: 'open-evals-system-plan-v12', id: 'predicate-refusal', concurrency: 2,
  nodes: [], outputs: [], checks: [{ ...check, fallbackJudge }] };

function decisionsReply(mode, model) {
  const predicate = { name: 'all_criteria_met', type: 'predicate', probability: mode === 'malformed' ? 'unknown' : 0.99 };
  const choice = { name: 'supporting_evidence', type: 'choice', choice: mode === 'bad-citation' ? 'evidence_9' : 'evidence_1', confidence: 0.99 };
  const declined = name => ({ name, type: 'refusal', refusal: 'FIXTURE_REFUSAL_TEXT_MUST_STAY_OUT_OF_RECEIPT' });
  const answers = [
    ['predicate', 'both', 'bad-citation'].includes(mode) ? declined(predicate.name) : predicate,
    ['choice', 'both', 'malformed'].includes(mode) ? declined(choice.name) : choice,
  ];
  return Response.json({ model, answers, usage: { input_tokens: 31, output_tokens: 2 } },
    { headers: { 'x-request-id': 'decisions-' + mode } });
}

test('a predicate refusal preserves its receipt, with legacy and malformed replies still failing closed', async () => {
  const input = { fact: 'The approved decision.' };
  let mode;
  let fallbackCalls = 0;
  const grade = openAIDecisionsSystemJudge({ adapter: decisions.adapter, key: 'local-fixture-key', async transport(_url, init) {
    return decisionsReply(mode, JSON.parse(init.body).model);
  } });
  const judge = request => {
    if (request.judge.provider === decisions.provider) return grade(request);
    fallbackCalls++;
    return { ...fallbackJudge, requestId: 'fallback', score: 90, rationale: 'Matches the evidence.',
      citations: [{ evidenceId: 'fact', quote: input.fact }] };
  };
  mode = 'predicate';
  const legacy = { ...graph, schema: 'open-evals-system-plan-v11' };
  const preserved = await runSystem(legacy, input, { judge });
  assert.equal(preserved.judgments[0].reason, 'judge_error');
  assert.equal(fallbackCalls, 0);
  const accepted = await runSystem(graph, input, { judge });
  assert.equal(accepted.judgments[0].status, 'scored');
  assert.deepEqual(accepted.judgments[0].fallback.primaryReceipt.decision, { refusedQuestions: ['all_criteria_met'] });
  const tamperedLegacy = structuredClone(preserved);
  tamperedLegacy.judgments[0].reason = 'decision_abstained';
  tamperedLegacy.judgments[0].receipt = accepted.judgments[0].fallback.primaryReceipt;
  assert.throws(() => verifySystemRun(legacy, input, tamperedLegacy), /refusal/i);

  const noFallback = { ...graph, checks: [check] };
  for (const [response, refusedQuestions] of [
    ['predicate', ['all_criteria_met']],
    ['choice', ['supporting_evidence']],
    ['both', ['all_criteria_met', 'supporting_evidence']],
  ]) {
    mode = response;
    const observed = await runSystem(noFallback, input, { judge });
    assert.equal(observed.judgments[0].reason, 'decision_abstained');
    assert.deepEqual(observed.judgments[0].receipt.decision, { refusedQuestions });
    assert.deepEqual(observed.judgments[0].receipt.usage, { inputTokens: 31, outputTokens: 2 });
    assert.equal(observed.evaluation.passed, false);
    assert.deepEqual(verifySystemRun(noFallback, input, observed), observed);
    assert.doesNotMatch(JSON.stringify(observed), new RegExp(refusal));
    const altered = structuredClone(observed);
    altered.judgments[0].receipt.decision.refusedQuestions.push('unasked_question');
    assert.throws(() => verifySystemRun(noFallback, input, altered), /refusal/i);
  }
  for (const response of ['malformed', 'bad-citation']) {
    mode = response;
    const rejected = await runSystem(graph, input, { judge });
    assert.equal(rejected.judgments[0].reason, 'judge_error');
    assert.equal(rejected.judgments[0].fallback, undefined);
  }
  assert.equal(fallbackCalls, 1);
});

test('a refused council vote contributes no score and a malformed vote stops adjudication', async () => {
  const council = { ...graph, concurrency: 3, checks: [{ ...check, judge: fallbackJudge, councilQuorum: 2,
    council: [{ ...decisions, id: 'predicate' }, { ...fallbackJudge, id: 'first' },
      { ...fallbackJudge, id: 'second', model: 'fixture-second' }] }] };
  const input = { fact: 'The approved decision.' };
  let mode = 'choice';
  let adjudications = 0;
  const grade = openAIDecisionsSystemJudge({ adapter: decisions.adapter, key: 'local-fixture-key', async transport(_url, init) {
    return decisionsReply(mode, JSON.parse(init.body).model);
  } });
  const judge = request => {
    if (request.judge.provider === decisions.provider) return grade(request);
    if (request.council.phase === 'adjudicator') {
      adjudications++;
      assert.deepEqual(request.council.quorum, { minimumScored: 2, abstainedMemberIds: ['predicate'] });
      assert.deepEqual(request.council.votes.map(vote => vote.memberId), ['first', 'second']);
    }
    const requestId = request.council.phase === 'member' ? request.council.memberId : 'adjudicator';
    return { ...request.judge, requestId, score: 90, rationale: 'Matches the evidence.',
      citations: [{ evidenceId: 'fact', quote: input.fact }] };
  };
  const run = await runSystem(council, input, { judge });
  assert.equal(run.evaluation.passed, true);
  assert.equal(run.judgments[0].council.votes[0].reason, 'decision_abstained');
  assert.deepEqual(verifySystemRun(council, input, run), run);
  mode = 'malformed';
  const rejected = await runSystem(council, input, { judge });
  assert.equal(rejected.judgments[0].reason, 'council_unavailable');
  assert.equal(adjudications, 1);
});

test('CLI and authenticated HTTP replay a refused primary and project it as an unscored calibration observation', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'open-evals-decisions-refusal-'));
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(done => server.close(done));
    await rm(scratch, { recursive: true, force: true });
  });
  const adapter = new URL('../../packages/adapters/src/openai-decisions.ts', import.meta.url).href;
  const driver = `
    import assert from 'node:assert/strict';
    import { openAIDecisionsSystemJudge } from ${JSON.stringify(adapter)};
    ${decisionsReply.toString()}
    const grade = openAIDecisionsSystemJudge({ adapter: 'openai-decisions', key: 'local-fixture-key', async transport(url, init) {
      assert.equal(String(url), 'https://api.openai.com/v1/decisions');
      const request = JSON.parse(init.body);
      assert.doesNotMatch(request.input, /EXCLUDED_EVIDENCE/);
      return decisionsReply('both', request.model);
    } });
    export const judgeSystemEvidence = request => request.judge.provider === 'openai-decisions' ? grade(request) : {
      ...request.judge, requestId: 'fallback', score: 90, rationale: 'Matches the evidence.',
      citations: [{ evidenceId: 'fact', quote: 'The approved decision.' }],
    };
  `;
  await writeFile(join(scratch, 'driver.mjs'), driver);
  const registryPath = join(scratch, 'registry.json');
  await writeFile(registryPath, JSON.stringify({ schema: 'open-evals-system-registry-v1', systems: [{ plan: graph,
    driver: { module: 'driver.mjs', sha256: createHash('sha256').update(driver).digest('hex') } }] }));
  const registry = await loadSystemRegistry(registryPath);
  const [binding] = registry.list();
  assert.deepEqual(listGymJudges(registry), [binding]);
  const token = 'predicate-refusal-fixture-worker';
  server = createSystemWorker({ token, registry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const post = (body, route = '') => fetch(`http://127.0.0.1:${server.address().port}/v1/system-runs${route}`, {
    method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  });
  const request = { systemId: binding.systemId, bindingFingerprint: binding.bindingFingerprint,
    caseId: 'refused-authority', input: { fact: 'The approved decision.', excluded: 'EXCLUDED_EVIDENCE' } };
  const cli = spawnSync(process.execPath,
    [fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url)), 'system', 'run', '-', '--registry', registryPath],
    { input: JSON.stringify(request), encoding: 'utf8', timeout: 10000 });
  assert.equal(cli.status, 0, cli.stderr);
  const artifact = JSON.parse(cli.stdout);
  const response = await post(request);
  assert.equal(response.status, 200);
  const recorded = await response.json();
  assert.equal(recorded.run.schema, 'open-evals-system-run-v12');
  assert.equal(recorded.decision, 'pass');
  assert.deepEqual(recorded.run.judgments, artifact.run.judgments);
  const [judgment] = recorded.run.judgments;
  assert.deepEqual(judgment.fallback.primaryReceipt.decision, { refusedQuestions: ['all_criteria_met', 'supporting_evidence'] });
  assert.equal(judgment.receipt.score, 90);
  const replay = await post(artifact, '/verify');
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).fingerprint, artifact.fingerprint);
  const projection = { artifact, fingerprint: artifact.fingerprint, checkId: check.id, group: 'fixture-group' };
  const primary = await post(projection, '/calibration-case');
  assert.equal(primary.status, 200);
  const primaryCase = await primary.json();
  assert.equal(primaryCase.observation.score, null);
  assert.match(primaryCase.observation.request_id, /^receipt:/);
  const fallback = await post({ ...projection, fallback: true }, '/calibration-case');
  assert.equal(fallback.status, 200);
  assert.equal((await fallback.json()).observation.score, 0.9);

  const repeat = prepareSystemRepeatability({ schema: 'open-evals-system-repeatability-plan-v1',
    sourceFingerprint: artifact.fingerprint, selection: { kind: 'judge_score', checkId: check.id }, trials: 5,
    valueRange: { minimum: 0, maximum: 100 }, maximumDeviationPercent: 5 }, artifact);
  assert.equal(repeat.target.originalValue, null);
  const trial = systemRepeatabilityTrial(repeat, { ...judgment.fallback.primaryReceipt, requestId: 'fresh-provider-refusal' });
  assert.equal(trial.outcome, 'receipt');
  assert.equal(trial.value, null);
});
