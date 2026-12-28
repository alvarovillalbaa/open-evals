import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';
import { matches, normalizePhone, normalizeTrajectory, openingObservation, runConversation } from '../src/trajectory.mjs';
import { verifyRelaySignature } from '../src/transports.mjs';

test('relay checks the provider signature against the configured endpoint', () => {
  const url = 'wss://phone-fixture.test/relay';
  const token = 'synthetic-test-token';
  const signature = createHmac('sha1', token).update('https://phone-fixture.test/relay').digest('base64');
  assert.equal(verifyRelaySignature(signature, url, token), true);
  assert.equal(verifyRelaySignature(signature, 'wss://unapproved.test/relay', token), false);
  assert.equal(verifyRelaySignature(signature, url, 'other'), false);
});

test('assertions handle punctuation without substring matches', () => {
  assert.equal(matches('Tour starts at 4 P.M.', ['4 p.m.']), true);
  assert.equal(matches('Nonrefundable', ['refundable']), false);
  assert.throws(() => normalizePhone('112'));
  assert.throws(() => normalizeTrajectory([{ say: 'Hello', expect: ['...'] }]));
});

test('phrase matching normalizes compatibility forms before lowercasing and preserves vowels written as marks', () => {
  for (const [transcript, phrase, expected] of [
    ['The 𝕄orning Pass is ready.', 'morning pass', true],
    ['Pass ９ closes at ＦＯＵＲ.', '9 closes at four', true],
    ['Cafe\u0301 opens.', 'CAFÉ', true],
    ['Café opens.', 'cafe', false],
    ['कला के बारे में', 'कला', true],
    ['कला के बारे में', 'कल', false],
    ['नौ बजे', 'नौ', true],
    ['नै बजे', 'नौ', false],
    ['⚑', '\u0301', false],
  ]) {
    assert.equal(matches(transcript, [phrase]), expected, `${JSON.stringify(transcript)} vs. ${JSON.stringify(phrase)}`);
  }
  assert.throws(() => normalizeTrajectory([{ say: 'Request a fixture.', expect: ['\u0301'] }]), /expected phrases/);
});

// T2. A scripted respondent supplies terminology for a later scored question.
test('an observation supplies context but cannot pass discovery or be stored alone', async () => {
  const observation = openingObservation;
  const question = { say: 'What time does the morning pass start?', expect: ['nine'] };
  assert.throws(() => normalizeTrajectory([observation]), /scored check/);
  assert.throws(() => normalizeTrajectory([question, observation]), /observations at the start/);
  assert.throws(() => normalizeTrajectory([observation, observation, observation, question]), /up to two observations/);
  assert.throws(() => normalizeTrajectory([{ ...observation, expect: ['morning pass'] }, question]), /without expected phrases/);
  assert.throws(() => normalizeTrajectory([{ ...observation, reject: ['morning pass'] }, question]), /disallowed phrases/);
  const choices = [{ finish: true }, { ...question, say: 'Does it start at nine?' }, question, { finish: true }];
  const contexts = [];
  const spoken = [];
  const result = await runConversation({ goal: 'Verify a detail about an actual option',
    exchange: async say => {
      spoken.push(say);
      return say === observation.say ? 'Our morning pass starts at nine.' : 'It begins at nine.';
    },
    choose: async context => { contexts.push(context); return choices.shift(); },
  });
  assert.deepEqual(spoken, [observation.say, question.say]);
  assert.deepEqual(contexts[0].transcript, [{ turn: 1, sent: observation.say, received: 'Our morning pass starts at nine.', observe: true }]);
  assert.deepEqual(contexts[1].feedback, { reason: 'check-required' });
  assert.deepEqual(contexts[2].feedback, { reason: 'expected-phrase-in-question' });
  assert.deepEqual(result.trajectory, [observation, question]);
  assert.equal(result.passed, true);

  let proposals = 0;
  await assert.rejects(runConversation({ goal: 'Verify a detail about an actual option',
    exchange: async say => { assert.equal(say, observation.say); return 'Morning passes are available.'; },
    choose: async () => { proposals++; return { finish: true }; },
  }), /proposal limit/);
  assert.equal(proposals, 7);
});

test('discovery records successful spoken turns and replay makes no Realtime request', async () => {
  const draft = await runConversation({ goal: 'Confirm hours', exchange: async () => 'Yes, the office opens at 9 a.m.',
    choose: async ({ transcript }) => transcript.length > 1 ? { finish: true } : { say: 'What are the hours?', expect: ['9 a.m.'] } });
  assert.equal(draft.passed, true);
  const replay = await runConversation({ trajectory: draft.trajectory, exchange: async () => 'It opens at 10 a.m.',
    choose: () => assert.fail('Replay does not instantiate the discovery provider') });
  assert.equal(replay.passed, false);
  assert.equal(replay.failedTurn, 2);
});

test('grounding uses full observations without joining separate replies', async () => {
  const preview = 'note '.repeat(400);
  const clarification = { say: 'Can you tell me one more detail?', observe: true };
  const invented = { say: 'Which ticket can I request?', expect: ['pass nine'] };
  const grounded = { ...invented, expect: ['morning pass'], expectAny: ['ten', 'nine'] };
  const proposals = [clarification, invented, grounded, { finish: true }];
  const replies = [preview + 'Morning pass.', 'Nine is the opening time.', 'Morning pass available at nine.'];
  const spoken = [];
  const contexts = [];
  const result = await runConversation({ goal: 'Check a test pass',
    choose: async context => { contexts.push(context); return proposals.shift(); },
    exchange: async say => { spoken.push(say); return replies.shift(); },
  });
  assert.deepEqual(spoken, [openingObservation.say, clarification.say, grounded.say]);
  assert.deepEqual(contexts[2].feedback, { reason: 'expected-phrase-not-observed' });
  assert.equal(contexts[0].transcript[0].received, preview);
  assert.equal(contexts[0].transcript[0].receivedTruncated, true);
  assert.equal(result.transcript[0].received, preview);
  assert.deepEqual(result.trajectory, [openingObservation, clarification, grounded]);
  assert.deepEqual(result.transcript[2].matchedAlternatives, ['nine']);
  assert.equal(result.passed, true);
});

test('phrase alternatives require a literal match and preserve required and disallowed checks', async () => {
  const say = 'What is the opening time?';
  const alternatives = ['nine a.m.', 'nine in the morning'];
  const trajectory = [{ say, expect: ['morning pass'], expectAny: alternatives, reject: ['cancelled'] }];
  const replay = (steps, heard) => runConversation({ trajectory: steps, exchange: async () => heard,
    choose: () => assert.fail('Replay cannot use Realtime') });
  const passed = await replay(trajectory, 'The morning pass starts at nine in the morning.');
  assert.equal(passed.passed, true);
  assert.deepEqual(passed.transcript[0].matchedAlternatives, [alternatives[1]]);
  assert.equal((await replay([{ say, expect: alternatives }], passed.transcript[0].received)).passed, false);
  assert.equal((await replay(trajectory, 'The afternoon pass starts at nine a.m.')).passed, false);
  assert.equal((await replay(trajectory, 'The morning pass starts at ninety a.m.')).passed, false);
  assert.equal((await replay(trajectory, 'The morning passage starts at nine a.m.')).passed, false);
  assert.equal((await replay([{ say, expectAny: alternatives }], 'I have no information.')).passed, false);
  const rejected = await replay(trajectory, 'The morning pass at nine a.m. has been cancelled.');
  assert.equal(rejected.passed, false);
  assert.deepEqual(rejected.transcript[0].matchedDisallowed, ['cancelled']);
  assert.throws(() => normalizeTrajectory([{ say, observe: true, expectAny: alternatives }, ...trajectory]), /without expected phrases/);
  assert.throws(() => normalizeTrajectory([{ say, expectAny: [] }]), /alternative phrases/);
  assert.throws(() => normalizeTrajectory([{ say, expectAny: alternatives, reject: ['nine'] }]), /contains a disallowed phrase/);
});

// T2. Synthetic exchange and deterministic planning.
test('unmatched discovery remains bounded at five exchanges', async () => {
  const allowances = [];
  const result = await runConversation({ goal: 'Check test office hours',
    exchange: async say => say === openingObservation.say ? 'The office opens at 9.' : 'No hours are available.',
    choose: async ({ remaining }) => {
      allowances.push(remaining);
      return { say: 'When do you open?', expect: ['opens at 9'] };
    } });
  assert.deepEqual(allowances, [4, 3, 2, 1]);
  assert.equal(result.transcript.length, 5);
  assert.equal(result.passed, false);
  assert.equal(result.failedTurn, 2);
});

test('an invalid proposal receives feedback within a seven-proposal limit before any speech', async () => {
  const invalid = { say: 'When do you open?', expect: ['one', 'two', 'three', 'four', 'five', 'six'] };
  const asked = [];
  const contexts = [];
  const result = await runConversation({ goal: 'Confirm opening hours', exchange: async say => { asked.push(say); return 'We open at nine.'; },
    choose: async context => {
      contexts.push(context);
      if (contexts.length === 1) return invalid;
      if (context.transcript.length === 1) return { say: 'When do you open?', expect: ['nine'] };
      return { finish: true };
    } });
  assert.deepEqual(asked, [openingObservation.say, 'When do you open?']);
  assert.deepEqual(contexts[1].feedback, { reason: 'invalid-turn' });
  assert.equal(contexts[1].remaining, 4);
  assert.equal(contexts[2].feedback, undefined);
  assert.equal(result.passed, true);
  let attempts = 0;
  await assert.rejects(runConversation({ goal: 'Confirm opening hours', exchange: async say => {
    assert.equal(say, openingObservation.say, 'No invalid proposal may be spoken');
    return 'The office opens at nine.';
  },
    choose: async () => { attempts++; return invalid; } }), /reached its proposal limit/);
  assert.equal(attempts, 7);
});
