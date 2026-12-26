import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { realtimeAudioSession, realtimeTextSession, runRelaySocket } from '../src/transports.mjs';
import { openingObservation } from '../src/trajectory.mjs';

class FixtureSocket extends EventEmitter {
  readyState = 1;
  sent = [];
  terminated = false;

  send(raw) {
    const command = JSON.parse(raw);
    this.sent.push(command);
    this.emit('sent', command);
  }
  receive(type, fields) { this.emit('message', JSON.stringify({ type, ...fields })); }
  close() { this.readyState = 3; this.emit('close'); }
  terminate() { this.terminated = true; this.close(); }
}

function openFixture(socket, override = {}) {
  const defaultSession = { id: 'sess_fixture', type: 'realtime', output_modalities: ['audio'], max_output_tokens: 'inf' };
  socket.on('sent', command => {
    if (command.type === 'session.update') socket.receive('session.updated', { session: { ...defaultSession, ...command.session, ...override } });
  });
  queueMicrotask(() => socket.receive('session.created', { session: defaultSession }));
  return socket;
}

function finish(socket, itemId, parts, id) {
  socket.receive('response.done', { response: { id, metadata: { qa_turn: itemId }, status: 'completed', usage: { input_tokens: 12, output_tokens: 4 },
    output: [{ type: 'message', role: 'assistant', content: parts.map(text => ({ type: 'output_text', text })) }],
  } });
}

function finishDecision(socket, command, decision, id, name = 'phone_qa_decision') {
  socket.receive('response.done', { response: { id, metadata: command.response.metadata, status: 'completed',
    output: [{ type: 'function_call', status: 'completed', name, arguments: JSON.stringify(decision) }] } });
}

test('Realtime waits for the matching user item and returns only that turn’s completed response', async () => {
  const socket = new FixtureSocket();
  const session = await realtimeTextSession('fixture-key', 'fixture-model', 'Follow the test.', { connect: (url, options) => {
    assert.equal(url, 'wss://api.openai.com/v1/realtime?model=fixture-model');
    assert.equal(options.headers.Authorization, 'Bearer fixture-key');
    return openFixture(socket);
  } });
  assert.deepEqual(socket.sent[0].session.output_modalities, ['text']);
  assert.equal(socket.sent[0].session.max_output_tokens, 350);
  const itemIds = new Set();
  for (const [index, text] of ['First question', 'Follow-up'].entries()) {
    const turn = session.turn(text);
    const create = socket.sent.at(-1);
    itemIds.add(create.item.id);
    assert.equal(create.type, 'conversation.item.create');
    assert.equal(create.item.content[0].text, text);
    await assert.rejects(session.turn('Overlapping question'), /already in flight/);
    socket.receive('conversation.item.done', { item: { id: 'previous_item' } });
    assert.equal(socket.sent.at(-1), create);
    socket.receive('conversation.item.done', { item: create.item });
    await Promise.resolve();
    assert.deepEqual(socket.sent.at(-1), { type: 'response.create', response: { output_modalities: ['text'], metadata: { qa_turn: create.item.id } } });
    finish(socket, 'previous_item', ['Previous response'], 'resp_wrong');
    finish(socket, create.item.id, ['Fixture ', 'answer.'], `resp_${index}`);
    assert.deepEqual(await turn, { output: 'Fixture answer.', requestId: `resp_${index}`, usage: { input_tokens: 12, output_tokens: 4 } });
    assert.equal(socket.listenerCount('message'), 0);
  }
  session.close();
  assert.equal(itemIds.size, 2);
  for (const id of itemIds) assert.match(id, /^item_[a-f0-9]{24}$/);
});

test('Realtime stops an aborted turn before asking the provider to generate', async () => {
  const socket = new FixtureSocket();
  const session = await realtimeTextSession('fixture-key', 'fixture-model', 'Follow the test.', { connect: () => openFixture(socket) });
  const controller = new AbortController();
  const turn = session.turn('Do not generate', { signal: controller.signal });
  controller.abort();
  await assert.rejects(turn, { name: 'AbortError' });
  assert.deepEqual(socket.sent.map(command => command.type), ['session.update', 'conversation.item.create']);
  assert.equal(socket.terminated, true);
  assert.equal(socket.listenerCount('message'), 0);
  await assert.rejects(session.turn('Do not reuse the partial conversation'), /session is closed/);
});

test('Realtime audio commits the current PCM turn and ignores responses for another item', async () => {
  const socket = new FixtureSocket();
  const session = await realtimeAudioSession('fixture-key', 'fixture-model', 'Follow the test.', {
    connect: () => openFixture(socket), maxOutputTokens: 180,
  });
  const configuration = socket.sent[0].session;
  assert.deepEqual(configuration.output_modalities, ['audio']);
  assert.equal(configuration.audio.input.turn_detection, null);
  assert.deepEqual(configuration.audio.input.format, { type: 'audio/pcm', rate: 24000 });
  await assert.rejects(session.turn(Buffer.alloc(4798)), /Expected/);
  const pending = session.turn(Buffer.alloc(12_000, 1));
  assert.deepEqual(socket.sent.slice(1).map(event => event.type), [
    'input_audio_buffer.append', 'input_audio_buffer.append', 'input_audio_buffer.commit',
  ]);
  assert.equal(Buffer.concat(socket.sent.slice(1, 3).map(event => Buffer.from(event.audio, 'base64'))).length, 12_000);
  socket.receive('input_audio_buffer.committed', { item_id: 'audio_current' });
  await Promise.resolve();
  assert.deepEqual(socket.sent.at(-1), { type: 'response.create', response: {
    output_modalities: ['audio'], metadata: { qa_turn: 'audio_current' },
  } });
  finish(socket, 'previous_item', ['Old'], 'resp_old');
  socket.receive('response.done', { response: { id: 'resp_current', status: 'completed', metadata: { qa_turn: 'audio_current' },
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_audio', transcript: 'March twenty-one' }] }] } });
  assert.deepEqual(await pending, { output: 'March twenty-one', requestId: 'resp_current', itemId: 'audio_current', usage: null, interrupted: false });
  assert.equal(socket.listenerCount('message'), 0);
  session.close();
});

for (const status of ['cancelled', 'completed', 'incomplete']) {
test(`Realtime audio interruption truncates the played prefix when the provider ends as ${status}`, async () => {
  const socket = new FixtureSocket();
  const session = await realtimeAudioSession('fixture-key', 'fixture-model', 'Follow the test.', { connect: () => openFixture(socket) });
  const pending = session.turn(Buffer.alloc(6000), { interruptAfterAudioMs: 200 });
  socket.receive('input_audio_buffer.committed', { item_id: 'audio_current' });
  await Promise.resolve();
  socket.receive('response.created', { response: { id: 'resp_current', metadata: { qa_turn: 'audio_current' } } });
  const chunk = { response_id: 'resp_current', item_id: 'assistant_current', content_index: 0, delta: Buffer.alloc(4800).toString('base64') };
  socket.receive('response.output_audio.delta', { ...chunk, response_id: 'resp_previous' });
  socket.receive('response.output_audio.delta', chunk);
  assert.equal(socket.sent.at(-1).type, 'response.create');
  socket.receive('response.output_audio.delta', chunk);
  const { event_id, ...cancel } = socket.sent.at(-1);
  assert.match(event_id, /^cancel_[a-f0-9]{24}$/);
  assert.deepEqual(cancel, { type: 'response.cancel', response_id: 'resp_current' });
  socket.receive('response.output_audio.delta', chunk);
  assert.equal(socket.sent.filter(event => event.type === 'response.cancel').length, 1);
  socket.receive('response.done', { response: { id: 'resp_current', status, metadata: { qa_turn: 'audio_current' }, output: [],
    status_details: status === 'incomplete' ? { reason: 'max_output_tokens' } : null } });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(socket.sent.at(-1), { type: 'conversation.item.truncate', item_id: 'assistant_current', content_index: 0, audio_end_ms: 200 });
  if (status !== 'cancelled') socket.receive('error', { error: { event_id, message: 'Response already ended' } });
  socket.receive('conversation.item.truncated', { item_id: 'assistant_current', content_index: 0, audio_end_ms: 200 });
  assert.equal((await pending).interrupted, true);
  session.close();
});
}

// T2. The session configuration is returned by a local socket fixture.
test('Realtime rejects a session that did not confirm the requested text configuration', async () => {
  for (const { maxOutputTokens, ...override } of [{ id: 'sess_other' }, { output_modalities: ['audio'] },
    { max_output_tokens: 'inf' }, { max_output_tokens: 351 }, { maxOutputTokens: 768, max_output_tokens: 769 }]) {
    const socket = new FixtureSocket();
    const open = realtimeTextSession('fixture-key', 'fixture-model', 'Follow the test.', {
      maxOutputTokens, connect: () => openFixture(socket, override),
    });
    await assert.rejects(open, /Realtime did not confirm the text session configuration/);
    assert.equal(socket.terminated, true);
    assert.deepEqual(socket.sent.map(command => command.type), ['session.update']);
    assert.equal(socket.listenerCount('message'), 0);
  }
});

test('Phone relay rejects an explicit invalid trajectory without starting discovery or speaking', async () => {
  const relay = new FixtureSocket();
  await assert.rejects(runRelaySocket(relay, { trajectory: null }, {
    key: 'fixture-key', connect: () => assert.fail('Invalid replay cannot open a model session'),
  }), /one to five turns/);
  assert.deepEqual(relay.sent.map(frame => frame.type), ['end']);
});

test('Phone relay grounds a scored check in an opening observation and replays without a model', async () => {
  const observation = openingObservation;
  const question = { finish: false, say: 'When does the morning pass begin?', expectAny: ['opens at nine', 'starts at 9 a.m.'] };
  function phoneFixture() {
    const socket = new FixtureSocket();
    socket.on('sent', command => {
      if (command.type !== 'text') return;
      socket.receive('prompt', { last: false, voicePrompt: 'Interim fragment' });
      socket.receive('prompt', { last: true, voicePrompt: command.token === observation.say
        ? 'The morning pass is available. The desk opens at nine.' : 'The morning pass opens at nine.' });
    });
    return socket;
  }
  const provider = new FixtureSocket();
  let count = 0;
  provider.on('sent', command => {
    if (command.type === 'response.create') {
      const context = JSON.parse(command.response.input[0].content[0].text);
      const decision = [question, { finish: true }][count++];
      if (count === 1) assert.deepEqual(context.transcript, [{
        turn: 1, sent: observation.say, received: 'The morning pass is available. The desk opens at nine.', observe: true,
      }]);
      finishDecision(provider, command, decision, `resp_${count}`);
    }
  });
  const relay = phoneFixture();
  const discovery = await runRelaySocket(relay, { goal: 'Verify office hours', coverage: ['Verified greeting'] }, { key: 'fixture-key', connect: () => openFixture(provider) });
  assert.equal(discovery.passed, true);
  assert.equal(provider.sent[0].session.max_output_tokens, 768);
  assert.equal(discovery.transcript[0].observe, true);
  assert.equal(discovery.transcript[1].passed, true);
  assert.deepEqual(discovery.transcript[1].matchedAlternatives, [question.expectAny[0]]);
  assert.equal(provider.readyState, 3);
  assert.deepEqual(provider.sent.map(command => command.type), ['session.update', 'response.create', 'response.create']);
  const firstResponse = provider.sent[1].response;
  assert.equal(firstResponse.conversation, 'none');
  assert.deepEqual(firstResponse.tool_choice, { type: 'function', name: 'phone_qa_decision' });
  assert.deepEqual(firstResponse.tools.map(tool => tool.name), ['phone_qa_decision']);
  assert.equal(firstResponse.tools[0].parameters.properties.expect.maxItems, 5);
  assert.equal(firstResponse.tools[0].parameters.properties.expectAny.maxItems, 5);
  assert.deepEqual(firstResponse.tools[0].parameters.properties.reject.items, { type: 'string', minLength: 1, maxLength: 90 });
  assert.equal(firstResponse.tools[0].parameters.properties.reject.maxItems, 5);
  assert.equal(firstResponse.tools[0].parameters.properties.observe.type, 'boolean');
  assert.deepEqual(JSON.parse(firstResponse.input[0].content[0].text).coverage, ['Verified greeting']);
  assert.deepEqual(relay.sent.map(command => command.type), ['text', 'text', 'end']);
  const replay = await runRelaySocket(phoneFixture(), { trajectory: discovery.trajectory }, { connect: () => assert.fail('Replay must use stored turns') });
  assert.deepEqual(replay, discovery);
});

test('Phone relay does not ground a check in an interim prompt or a clipped word', async () => {
  const prefix = 'note '.repeat(399) + ' ';
  const observed = prefix + 'ninety. The morning pass starts there.';
  const clipped = { say: 'What is the opening time?', expect: ['nine'] };
  const grounded = { say: 'Which pass is available?', expect: ['morning pass'], expectAny: ['nine', 'ninety'] };
  function phoneFixture() {
    const socket = new FixtureSocket();
    socket.on('sent', command => {
      if (command.type !== 'text') return;
      if (command.token === openingObservation.say) {
        socket.receive('prompt', { last: false, voicePrompt: 'It starts at nine.' });
        socket.receive('prompt', { last: true, voicePrompt: observed });
      } else {
        socket.receive('prompt', { last: true, voicePrompt: 'The morning pass starts at ninety.' });
      }
    });
    return socket;
  }
  const provider = new FixtureSocket();
  const decisions = [{ finish: false, ...clipped }, { finish: false, ...grounded }, { finish: true }];
  const contexts = [];
  provider.on('sent', command => {
    if (command.type !== 'response.create') return;
    contexts.push(JSON.parse(command.response.input[0].content[0].text));
    finishDecision(provider, command, decisions.shift(), `resp_boundary_${contexts.length}`);
  });
  const relay = phoneFixture();
  const discovery = await runRelaySocket(relay, { goal: 'Check a test pass' }, {
    key: 'fixture-key', connect: () => openFixture(provider),
  });
  assert.deepEqual(relay.sent.filter(event => event.type === 'text').map(event => event.token),
    [openingObservation.say, grounded.say]);
  assert.equal(contexts[0].transcript[0].received, prefix + 'nine');
  assert.equal(contexts[0].transcript[0].receivedTruncated, true);
  assert.deepEqual(contexts[1].feedback, { reason: 'expected-phrase-not-observed' });
  assert.deepEqual(discovery.transcript[1].matchedAlternatives, ['ninety']);
  assert.equal(discovery.passed, true);
  const replay = await runRelaySocket(phoneFixture(), { trajectory: discovery.trajectory }, {
    connect: () => assert.fail('Replay must use stored turns'),
  });
  assert.deepEqual(replay, discovery);
});

// T2. The provider and relay are local fixtures.
test('Phone relay grounds multilingual checks in finalized words and replays the same distinctions', async () => {
  const observation = 'कला and the 𝕄orning Pass are available.';
  const check = { say: 'Which options are available?', expect: ['कला', 'morning pass'], reject: ['कल'] };
  const proposals = [
    { finish: false, say: 'What is the pickup day?', expect: ['कल'] },
    { finish: false, ...check },
    { finish: true },
  ];
  const contexts = [];
  function relayFixture(answer) {
    const socket = new FixtureSocket();
    socket.on('sent', command => {
      if (command.type !== 'text') return;
      socket.receive('prompt', { last: false, voicePrompt: 'कल' });
      socket.receive('prompt', { last: true, voicePrompt: command.token === openingObservation.say ? observation : answer });
    });
    return socket;
  }
  const provider = new FixtureSocket();
  provider.on('sent', command => {
    if (command.type !== 'response.create') return;
    contexts.push(JSON.parse(command.response.input[0].content[0].text));
    finishDecision(provider, command, proposals.shift() ?? { finish: true }, `resp_${contexts.length}`);
  });
  const accepted = 'कला. 𝕄orning pass.';
  const relay = relayFixture(accepted);
  const found = await runRelaySocket(relay, { goal: 'Check the named options' },
    { key: 'fixture-key', connect: () => openFixture(provider) });
  assert.deepEqual(contexts.map(context => context.feedback?.reason), [undefined, 'expected-phrase-not-observed', undefined]);
  assert.deepEqual(relay.sent.filter(command => command.type === 'text').map(command => command.token),
    [openingObservation.say, check.say]);
  assert.deepEqual(found.trajectory, [openingObservation, check]);
  assert.equal(found.passed, true);
  assert.equal(found.transcript[1].received, accepted);
  const replay = reply => runRelaySocket(relayFixture(reply), { trajectory: found.trajectory },
    { connect: () => assert.fail('Stored replay must skip Realtime') });
  assert.deepEqual(await replay(accepted), found);
  const contradiction = await replay('कला. Morning pass. कल.');
  assert.equal(contradiction.passed, false);
  assert.equal(contradiction.failedTurn, 2);
  assert.deepEqual(contradiction.transcript[1].matchedDisallowed, ['कल']);
});

test('Phone relay stops discovery when the provider returns an unexpected tool', async () => {
  const relay = new FixtureSocket();
  relay.on('sent', command => {
    if (command.type === 'text') relay.receive('prompt', { last: true, voicePrompt: 'The test office opens at nine.' });
  });
  const provider = new FixtureSocket();
  provider.on('sent', command => {
    if (command.type === 'response.create') finishDecision(provider, command, { finish: true }, 'resp_wrong', 'different_tool');
  });
  await assert.rejects(runRelaySocket(relay, { goal: 'Verify office hours' }, {
    key: 'fixture-key', connect: () => openFixture(provider),
  }), /Expected one completed Phone QA decision tool call/);
  assert.deepEqual(relay.sent.map(command => command.type), ['text', 'end']);
  assert.equal(provider.terminated, true);
});

test('Phone relay disconnect cancels the pending Realtime connection', async () => {
  const relay = new FixtureSocket();
  const provider = new FixtureSocket();
  const run = runRelaySocket(relay, { goal: 'Test after disconnect' }, { key: 'fixture-key', connect: () => provider });
  relay.close();
  await assert.rejects(run, /Phone relay disconnected/);
  assert.equal(provider.terminated, true);
  assert.equal(provider.listenerCount('message'), 0);
  assert.deepEqual(relay.sent, []);
});

// T2. Both sockets are fixtures and receive synthetic call content.
test('discovery can follow up on an unexpected reply while replay stops at the first failed check', async () => {
  const steps = [
    { say: 'Authorized QA call. Can I ask for the office hours?', expect: ['here are the office hours'] },
    { say: 'I mean the test location. What time does it open?', expect: ['opens at 9'] },
  ];
  const replies = ['Which location are you asking about?', 'The test location opens at 9.'];
  function phoneFixture() {
    const socket = new FixtureSocket();
    let turn = 0;
    socket.on('sent', command => {
      if (command.type === 'text') socket.receive('prompt', { last: true, voicePrompt: command.token === openingObservation.say
        ? 'Yes, here are the office hours.' : replies[turn++] });
    });
    return socket;
  }
  const provider = new FixtureSocket();
  const inputs = [];
  provider.on('sent', command => {
    if (command.type === 'response.create') {
      inputs.push(JSON.parse(command.response.input[0].content[0].text));
      const step = steps[inputs.length - 1];
      finishDecision(provider, command, step ? { finish: false, ...step } : { finish: true }, `resp_followup_${inputs.length}`);
    }
  });

  const relay = phoneFixture();
  const discovery = await runRelaySocket(relay, { goal: 'Check the opening time' }, { key: 'fixture-key', connect: () => openFixture(provider) });
  assert.equal(inputs.length, 3);
  assert.deepEqual(inputs[1].transcript, discovery.transcript.slice(0, 2));
  assert.deepEqual(discovery.transcript.map(turn => turn.passed), [undefined, false, true]);
  assert.equal(discovery.passed, false);
  assert.equal(discovery.failedTurn, 2);
  assert.deepEqual(relay.sent.map(command => command.type), ['text', 'text', 'text', 'end']);

  const replayRelay = phoneFixture();
  const replay = await runRelaySocket(replayRelay, { trajectory: steps }, { connect: () => assert.fail('Replay must use stored turns') });
  assert.equal(replay.passed, false);
  assert.equal(replay.failedTurn, 1);
  assert.deepEqual(replay.transcript, [{ ...discovery.transcript[1], turn: 1 }]);
  assert.deepEqual(replayRelay.sent.map(command => command.type), ['text', 'end']);
});
