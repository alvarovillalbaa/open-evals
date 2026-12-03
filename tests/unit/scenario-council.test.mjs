import assert from 'node:assert/strict';
import test from 'node:test';
import { councilJudge, lineCriteriaJudgeProtocolV4, runScenario } from '../../packages/core/src/scenario-run.ts';

const scenario = {
  id: 'total',
  objective: 'Get the confirmed total',
  simulator: { opening_intent: 'Ask the total', scripted_opening: 'What is the total?',
    private_facts: { draft: 32 } },
  execution: { channel: 'text', max_user_turns: 1 },
  evaluation: { success_criteria: ['States exactly 40'], severity: 'critical' },
};
const reply = (output, requestId) => ({ output, provider: 'fixture', model: 'fixture-model', requestId });
const vote = (passed, requestId) => reply(JSON.stringify({
  passed, score: passed ? 100 : 0, rationale: 'Reviewed the answer', evidenceTurns: [2],
}), requestId);
const invocation = signal => ({ stage: 'judge', signal, instructions: 'Judge the evidence',
  input: { rubric: { success_criteria: ['States exactly 40'] }, transcript: ['What is the total?', '40'] } });

test('scenario council runs independent votes in parallel and lets the final judge resolve disagreement', async () => {
  const started = [];
  const finished = [];
  const secondStarted = Promise.withResolvers();
  const firstMayFinish = Promise.withResolvers();
  let persistedVotes;
  const judge = councilJudge({
    members: [
      { id: 'strict', async judge({ input }) {
        started.push('strict');
        assert.equal(input.councilVotes, undefined);
        input.rubric.success_criteria[0] = 'Member-local edit';
        await secondStarted.promise;
        await firstMayFinish.promise;
        finished.push('strict');
        return vote(false, 'req-strict');
      } },
      { id: 'literal', async judge({ input }) {
        started.push('literal');
        assert.deepEqual(started, ['strict', 'literal']);
        assert.deepEqual(input.rubric.success_criteria, ['States exactly 40']);
        assert.equal(input.councilVotes, undefined);
        assert.equal(input.transcript[1].lines[0].text, '40');
        assert.equal(input.private_facts, undefined);
        finished.push('literal');
        secondStarted.resolve();
        firstMayFinish.resolve();
        return vote(true, 'req-literal');
      } },
    ],
    onVotes(votes) {
      persistedVotes = structuredClone(votes);
      votes[0].verdict.rationale = 'Observer-local edit';
    },
    async adjudicator({ input, instructions }) {
      assert.match(instructions, /Judge independently/);
      assert.deepEqual(finished, ['literal', 'strict']);
      assert.deepEqual(persistedVotes.map(({ memberId, requestId }) => [memberId, requestId]),
        [['strict', 'req-strict'], ['literal', 'req-literal']]);
      assert.deepEqual(input.councilVotes.map(({ memberId, passed }) => [memberId, passed]),
        [['strict', false], ['literal', true]]);
      assert.deepEqual(Object.keys(input.councilVotes[0]), ['memberId', 'passed', 'score', 'rationale', 'evidenceTurns']);
      assert.equal(input.councilVotes[0].rationale, 'Reviewed the answer');
      assert.deepEqual(input.rubric.success_criteria, ['States exactly 40']);
      return reply(JSON.stringify({ criteria: [{ criterion: 1, status: 'met', rationale: 'States the confirmed total',
        evidenceLineIds: ['2.1'] }] }), 'req-adjudicator');
    },
  });
  const events = [];
  const result = await runScenario(scenario, {
    planner: async () => reply('Ask for the total'),
    navigator: async () => assert.fail('The authored opening supplies the only user turn'),
    target: async () => reply('40'),
    targetInstructions: 'Give the total',
    judge, judgeProtocol: lineCriteriaJudgeProtocolV4, onEvent: event => events.push(event),
  });
  assert.equal(result.passed, true);
  assert.equal(result.verdict.score, 100);
  assert.deepEqual(result.verdict.evidenceTurns, [2]);
  assert.equal(events.find(event => event.type === 'completed' && event.stage === 'judge').requestId, 'req-adjudicator');
});

test('an invalid vote cancels other members and prevents adjudication', async () => {
  let peerSignal;
  const cancelled = Promise.withResolvers();
  const judge = councilJudge({
    members: [
      { id: 'invalid', judge: async () => reply('invalid JSON', 'req-invalid') },
      { id: 'active', async judge({ signal }) {
        peerSignal = signal;
        return new Promise((_, reject) => signal.addEventListener('abort', () => {
          cancelled.resolve();
          reject(signal.reason);
        }, { once: true }));
      } },
    ],
    adjudicator: async () => assert.fail('An invalid member prevents a decision'),
  });
  await assert.rejects(judge(invocation(new AbortController().signal)), /Council member invalid/);
  await cancelled.promise;
  assert.equal(peerSignal.aborted, true);
});

test('council rejects duplicate IDs, preexisting votes and aborted invocations', async () => {
  const judge = async () => assert.fail('Invalid inputs must stop before model calls');
  assert.throws(() => councilJudge({ members: [{ id: 'same', judge }, { id: 'same', judge }], adjudicator: judge }),
    /distinct stable IDs/);
  const council = councilJudge({ members: [{ id: 'one', judge }, { id: 'two', judge }], adjudicator: judge });
  const request = invocation(new AbortController().signal);
  request.input.councilVotes = [];
  await assert.rejects(council(request), /preexisting council votes/);
  await assert.rejects(council(invocation(AbortSignal.abort())), { name: 'AbortError' });
});
