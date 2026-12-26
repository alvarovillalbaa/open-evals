import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, Readable } from 'node:stream';
import test from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { createPhoneQaServer } from '../src/app.mjs';
import { createTelephony } from '../src/telephony.mjs';
import { openingObservation, runConversation } from '../src/trajectory.mjs';

function createRequester(server, phone) {
  return (url, body) => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify({ phone, ...body }))] : []);
    Object.assign(req, { url, method: body ? 'POST' : 'GET', headers: { host: '127.0.0.1:4174',
      origin: 'http://127.0.0.1:4174', 'content-type': 'application/json' } });
    return new Promise(resolve => server.emit('request', req, { headersSent: false,
      writeHead(status) { this.status = status; this.headersSent = true; },
      end(body) { resolve({ status: this.status, body: JSON.parse(body) }); } }));
  };
}

async function completed(request, id, terminalState = 'completed') {
  for (let i = 0; i < 100; i++) {
    const { body } = await request(`/api/run?id=${id}`);
    if (body.state === terminalState) return body.results;
    assert.equal(body.state, 'running');
    await setTimeout(5);
  }
  assert.fail('The instrumented job did not settle');
}

async function waitForStatusLookup(started) {
  // Like a listening server, this keeps the event loop alive for the unref'ed poll.
  const deadline = new AbortController();
  try {
    return await Promise.race([
      started,
      setTimeout(1000, undefined, { signal: deadline.signal }).then(() => assert.fail('The status lookup did not start')),
    ]);
  } finally {
    deadline.abort();
  }
}

test('phone jobs gate calls, skip duplicate discoveries, and replay only stored trajectories for the same number', async t => {
  const root = await mkdtemp(join(tmpdir(), 'phone-qa-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const phone = '+15550100001';
  const other = '+15550100002';
  let active = 0;
  let peak = 0;
  let discoveryCalls = 0;
  let replays = 0;
  let needsClarification = false;
  const observation = openingObservation;
  const observedCoverage = [];
  let release;
  const firstBatch = new Promise(resolve => { release = resolve; });
  const server = await createPhoneQaServer({ port: 4174, data: pathToFileURL(root + '/'), allowed: new Set([phone, other]),
    discoveryEnabled: true, queueCall: async (destination, goal, trajectory, coverage) => {
      assert.equal(destination, phone);
      active++;
      peak = Math.max(peak, active);
      try {
        if (trajectory) { assert.equal(coverage, undefined); replays++; }
        else { observedCoverage.push(coverage); discoveryCalls++; await firstBatch; }
        const result = await runConversation({ goal, trajectory,
          exchange: async message => message === observation.say ? 'We provide office hours. The office opens at 9 a.m.'
            : needsClarification && message === 'What are the hours?' ? 'Which office?' : 'The office opens at 9 a.m.',
          choose: trajectory ? () => assert.fail('Replay cannot call the discovery model') : async ({ transcript }) => {
            if (transcript.length === 1) return { say: 'What are the hours?', expect: ['9 a.m.'] };
            if (transcript.length === 2 && !transcript[1].passed) return { say: 'The test office, please.', expect: ['9 a.m.'] };
            return { finish: true };
          } });
        return { status: 'scored', result };
      } finally { active--; }
    } });
  const request = createRequester(server, phone);
  assert.equal((await request('/api/run', { discover: 3, consent: false })).status, 400);
  assert.equal((await request('/api/run', { phone: '+15550100003', discover: 1, consent: true })).status, 400);
  assert.equal(discoveryCalls, 0);
  const first = await request('/api/run', { discover: 3, consent: true });
  assert.equal(first.status, 202);
  assert.equal(peak, 3);
  assert.equal((await request('/api/run', { discover: 1, consent: true })).status, 400);
  release();
  const results = await completed(request, first.body.id);
  assert.equal(results.length, 3);
  assert.ok(results.every(outcome => outcome.status === 'scored' && outcome.result.passed));
  assert.ok(results[0].draftId);
  assert.ok(results.slice(1).every(outcome => outcome.duplicate && !outcome.draftId));
  assert.deepEqual(observedCoverage, [[], [], []]);
  const listing = `/api/suite?phone=${encodeURIComponent(phone)}`;
  const suite = (await request(listing)).body;
  assert.equal(suite.length, 1);
  const [draft] = suite;
  assert.equal(draft.state, 'draft');
  assert.deepEqual(draft.steps[0], observation);
  const more = await request('/api/run', { discover: 1, consent: true });
  const [repeated] = await completed(request, more.body.id);
  assert.equal(repeated.duplicate, true);
  assert.deepEqual(observedCoverage.at(-1), [{ goal: draft.goal, state: 'draft', ...draft.steps[1] }]);
  assert.equal((await request(listing)).body.length, 1);
  assert.equal((await request('/api/trajectory', { id: draft.id, action: 'refine', steps: [observation] })).status, 400);
  const edited = [observation, { say: 'When do you open?', expect: ['office opens', '9 a.m.'] }];
  const refined = (await request('/api/trajectory', { id: draft.id, action: 'refine', steps: edited })).body;
  assert.deepEqual(refined.steps, edited);
  assert.equal((await request('/api/trajectory', { id: draft.id, action: 'store', steps: [observation] })).status, 400);
  assert.deepEqual((await request(listing)).body, [refined]);
  const finalEdit = [observation, { say: 'When does the test office open?', expect: ['9 a.m.'] }];
  const stored = await request('/api/trajectory', { id: draft.id, action: 'store', steps: finalEdit });
  assert.equal(stored.status, 200);
  assert.equal(stored.body.state, 'stored');
  assert.deepEqual(stored.body.steps, finalEdit);
  assert.equal(replays, 0);
  assert.equal(discoveryCalls, 4);
  assert.equal((await request('/api/run', { phone: other, consent: true, replayIds: [draft.id] })).status, 400);
  const replay = await request('/api/run', { consent: true, replayIds: [draft.id] });
  assert.equal(replay.status, 202);
  const replayResult = (await completed(request, replay.body.id))[0].result;
  assert.equal(replayResult.passed, true);
  assert.equal(replayResult.transcript[0].observe, true);
  assert.equal(replayResult.transcript[1].sent, finalEdit[1].say);
  assert.deepEqual(replayResult.transcript[1].expected, finalEdit[1].expect);
  assert.equal(replays, 1);
  needsClarification = true;
  const clarification = await request('/api/run', { discover: 1, consent: true });
  const [exploratory] = await completed(request, clarification.body.id);
  assert.equal(exploratory.result.failedTurn, 2);
  assert.deepEqual(exploratory.result.transcript.map(turn => turn.passed), [undefined, false, true]);
  assert.equal(exploratory.draftId, undefined);
  assert.equal((await request(listing)).body.length, 1);
  assert.equal(discoveryCalls, 5);
  const [discard, refine] = await Promise.all([
    request('/api/trajectory', { id: draft.id, action: 'discard' }),
    request('/api/trajectory', { id: draft.id, action: 'refine', steps: edited }),
  ]);
  assert.equal(discard.body.state, 'discarded');
  assert.equal(refine.status, 400);
  assert.equal((await request(listing)).body.length, 0);
});

test('replay validates the entire selected batch before dispatch and can repair an old draft', async t => {
  const root = await mkdtemp(join(tmpdir(), 'phone-qa-replay-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const phone = '+12025550123';
  const steps = [openingObservation, { say: 'What time do you open?', expect: ['nine'] }];
  const writeTrajectory = async (state, savedSteps) => {
    const id = crypto.randomUUID();
    await writeFile(join(root, `${id}.json`), JSON.stringify({ id, state, phone, goal: 'Check hours', steps: savedSteps }));
    return id;
  };
  const valid = await writeTrajectory('stored', steps);
  const queueCall = t.mock.fn(async (_destination, _goal, trajectory) => {
    if (!trajectory) return { status: 'unexpected_discovery' };
    return { status: 'scored', result: await runConversation({ trajectory,
      exchange: async () => 'The office opens at nine.',
      choose: () => assert.fail('Replay cannot use discovery'),
    }) };
  });
  const server = await createPhoneQaServer({ port: 4174, data: pathToFileURL(root + '/'), allowed: new Set([phone]),
    queueCall, discoveryEnabled: false });
  const request = createRequester(server, phone);
  for (const malformed of [undefined, null, false, [], [openingObservation], [{ say: 'What time?', expect: [] }]]) {
    const bad = await writeTrajectory('stored', malformed);
    const response = await request('/api/run', { consent: true, replayIds: [valid, bad] });
    assert.equal(response.status, 400, JSON.stringify(malformed));
    assert.match(response.body.error, /one to five turns|scored check|expected phrases/);
    assert.equal(queueCall.mock.callCount(), 0);
    await assert.rejects(stat(join(root, 'call-hold.json')), { code: 'ENOENT' });
  }

  const draft = await writeTrajectory('draft', undefined);
  const path = join(root, `${draft}.json`);
  const original = await readFile(path, 'utf8');
  assert.equal((await request('/api/trajectory', { id: draft, action: 'store' })).status, 400);
  assert.equal(await readFile(path, 'utf8'), original);
  assert.equal((await request('/api/trajectory', { id: draft, action: 'refine', steps })).status, 200);
  const stored = await request('/api/trajectory', { id: draft, action: 'store' });
  assert.equal(stored.status, 200);
  assert.equal(stored.body.state, 'stored');
  assert.deepEqual(stored.body.steps, steps);
  const replay = await request('/api/run', { consent: true, replayIds: [valid, draft] });
  assert.equal(replay.status, 202);
  const replayed = await completed(request, replay.body.id);
  assert.deepEqual(replayed.map(row => [row.status, row.result.passed]), [['scored', true], ['scored', true]]);
  assert.deepEqual(queueCall.mock.calls.map(call => call.arguments[2]), [steps, steps]);
  await assert.rejects(stat(join(root, 'call-hold.json')), { code: 'ENOENT' });
});

test('telephony rejects malformed replay steps before creating an outbound call', async t => {
  const outbound = t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 400 }));
  const telephony = createTelephony({ account: 'AC' + '12'.repeat(16), token: 'fixture', from: '+12025550124',
    relayUrl: 'wss://fixture.invalid/relay' });
  for (const steps of [null, false, [], [openingObservation]]) {
    await assert.rejects(telephony.queueCall('+12025550123', 'Verify hours', steps), /one to five turns|scored check/);
    assert.equal(outbound.mock.callCount(), 0);
  }
});

// T2. An explicit provider rejection cannot release the job while a sibling is active.
test('mixed phone batches start discovery early and preserve siblings after a call rejection', { timeout: 3000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'phone-qa-batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const phone = '+12025550123';
  const heldReplay = Promise.withResolvers();
  const failingCallStarted = Promise.withResolvers();
  const ids = Array.from({ length: 5 }, () => crypto.randomUUID());
  const custom = { goal: 'Check opening hours', expect: ['yes'] };
  const replayCheck = { say: 'Are you open?', expect: ['yes'] };
  await Promise.all(ids.map((id, index) => writeFile(join(root, `${id}.json`), JSON.stringify({
    id, phone, goal: `Replay ${index + 1}`, state: 'stored', steps: [replayCheck],
  }))));
  for (const [destination, state] of [[phone, 'discarded'], ['+12025550122', 'stored']]) {
    const id = crypto.randomUUID();
    await writeFile(join(root, `${id}.json`), JSON.stringify({ id, phone: destination, state,
      goal: 'Out of scope', steps: [{ say: 'Exclude this question?', expect: ['yes'] }] }));
  }
  const started = [];
  const discoveryContexts = [];
  let active = 0;
  let peak = 0;
  const server = await createPhoneQaServer({ port: 4174, data: pathToFileURL(root + '/'), allowed: new Set([phone]),
    discoveryEnabled: true, queueCall: async (destination, goal, trajectory, coverage, check) => {
      assert.equal(destination, phone);
      const attempt = started.push({ goal, replay: Boolean(trajectory), check });
      peak = Math.max(peak, ++active);
      try {
        if (attempt === 2) await heldReplay.promise;
        if (attempt === 3) {
          failingCallStarted.resolve();
          return { status: 'call_creation_failed', error: 'Twilio call creation HTTP 429' };
        }
        const result = await runConversation({ goal, trajectory, coverage, exchange: async () => 'Yes.',
          choose: trajectory ? () => assert.fail('Replay cannot use discovery') :
            async ({ transcript, coverage: covered }) => {
              if (transcript.length > 1) return { finish: true };
              discoveryContexts.push(covered);
              const say = covered.some(item => item.say === 'Discovery 6?') ? 'Is the option available by phone?' : `Discovery ${attempt}?`;
              return { say, expect: ['yes'] };
            },
        });
        return { status: 'scored', result };
      } finally { active--; }
    } });
  const request = createRequester(server, phone);
  const run = await request('/api/run', { consent: true, replayIds: ids, discover: 3, check: custom });
  assert.equal(run.status, 202);
  try {
    await failingCallStarted.promise;
    assert.equal((await request(`/api/run?id=${run.body.id}`)).body.state, 'running');
    assert.equal((await request('/api/run', { consent: true, replayIds: ids })).status, 400);
    assert.deepEqual(started.map(call => call.goal), ['Replay 1', 'Replay 2', custom.goal]);
    assert.deepEqual(started[2], { goal: custom.goal, replay: false, check: { expect: custom.expect } });
  } finally { heldReplay.resolve(); }
  const results = await completed(request, run.body.id);
  const replayTitles = ids.map((_, index) => `Replay ${index + 1}`);
  assert.deepEqual(started.map(call => call.replay), [true, true, false, true, true, false, true, false]);
  assert.deepEqual(started.filter(call => call.replay).map(call => call.goal), replayTitles);
  assert.deepEqual(results.map(item => item.status), ['scored', 'scored', 'scored', 'scored', 'scored', 'call_creation_failed', 'scored', 'scored']);
  assert.deepEqual(results.map(item => item.title), [...replayTitles, ...started.filter(call => !call.replay).map(call => call.goal)]);
  assert.ok(results.slice(6).every(item => item.draftId));
  const [beforeDraft, afterDraft] = discoveryContexts;
  assert.equal(discoveryContexts.length, 2);
  assert.equal(beforeDraft.length, 1);
  assert.match(beforeDraft[0].goal, /^Replay [1-5]$/);
  assert.deepEqual(beforeDraft, [{ goal: beforeDraft[0].goal, state: 'stored', ...replayCheck }]);
  assert.deepEqual(afterDraft, [{ goal: results[6].title, state: 'draft', ...results[6].result.trajectory[1] }, ...beforeDraft]);
  assert.equal(results[7].result.trajectory[1].say, 'Is the option available by phone?');
  assert.equal(peak, 3);
  assert.equal(active, 0);
});

// T2. Exercise the same coverage bounds the job handler applies before passing context to a call.
test('phone discovery caps coverage by distinct check count and encoded bytes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'phone-qa-coverage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const small = '+12025550123';
  const large = '+12025550124';
  for (let index = 0; index < 12; index++) {
    for (const phone of [small, large]) {
      const id = crypto.randomUUID();
      const say = phone === small ? `Verify option ${index}?` : `${'問'.repeat(270)} ${index}?`;
      const step = phone === small ? { say, expect: ['yes'] } :
        { say, expect: ['昼'.repeat(80)], expectAny: ['明'.repeat(80)], reject: ['夜'.repeat(80)] };
      await writeFile(join(root, `${id}.json`), JSON.stringify({ id, phone, goal: `Coverage case ${index}`,
        state: index < 8 ? 'stored' : 'draft', steps: [step] }));
    }
  }
  const contexts = new Map();
  const server = await createPhoneQaServer({ port: 4174, data: pathToFileURL(root + '/'), allowed: new Set([small, large]),
    discoveryEnabled: true, queueCall: async (phone, _goal, trajectory, coverage) => {
      assert.equal(trajectory, undefined);
      contexts.set(phone, coverage);
      return { status: 'call_failed' };
    } });
  for (const phone of [small, large]) {
    const request = createRequester(server, phone);
    const job = await request('/api/run', { consent: true, discover: 1 });
    assert.equal(job.status, 202);
    await completed(request, job.body.id);
  }
  const smallCoverage = contexts.get(small);
  assert.equal(smallCoverage.length, 8);
  assert.ok(smallCoverage.every(item => item.state === 'stored'));
  const largeCoverage = contexts.get(large);
  assert.equal(largeCoverage.length, 3);
  assert.ok(Buffer.byteLength(JSON.stringify(largeCoverage)) <= 6000);
  assert.ok(Buffer.byteLength(JSON.stringify([...largeCoverage, largeCoverage[0]])) > 6000);
  assert.ok(largeCoverage.every(item => /^問/u.test(item.say) && !Object.hasOwn(item, 'phone') && !Object.hasOwn(item, 'id')));
});

function inMemorySocket(peer) {
  function deliver(value, done) {
    queueMicrotask(() => {
      if (!peer().destroyed) peer().push(value);
      done();
    });
  }
  const socket = new Duplex({
    allowHalfOpen: false,
    read() {},
    write(chunk, _encoding, done) { deliver(Buffer.from(chunk), done); },
    final(done) { deliver(null, done); },
    destroy(error, done) {
      if (socket.writableFinished) return done(error);
      deliver(null, () => done(error));
    },
  });
  socket.setKeepAlive = socket.setNoDelay = socket.setTimeout = () => socket;
  return socket;
}

async function connectRelay(server, signature, t) {
  const clientSocket = inMemorySocket(() => serverSocket);
  const serverSocket = inMemorySocket(() => clientSocket);
  const client = new WebSocket('ws://fixture.invalid/relay', {
    createConnection: () => clientSocket, headers: { 'x-twilio-signature': signature }, handshakeTimeout: 1000,
  });
  t.after(() => {
    client.terminate();
    clientSocket.destroy();
    serverSocket.destroy();
  });
  server.emit('connection', serverSocket);
  await once(client, 'open');
  return client;
}

// T2. Only the outbound Twilio REST request and the remote WebSocket peer are simulated.
test('the phone handler replays a stored trajectory through a signed Conversation Relay connection', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'phone-qa-relay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const phone = '+12025550123';
  const from = '+12025550124';
  const account = 'AC' + '12'.repeat(16);
  const sid = 'CA' + '34'.repeat(16);
  const token = 'synthetic-test-signing-token';
  const relayUrl = 'wss://fixture.invalid/relay';
  const id = crypto.randomUUID();
  const steps = [
    { say: 'When does the test office open?', expect: ['nine'] },
    { say: 'And when does it close?', expect: ['five'] },
  ];
  await writeFile(join(root, `${id}.json`), JSON.stringify({ id, phone, goal: 'Verify hours', state: 'stored', steps }));
  const setTimer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    const timer = setTimer(callback, delay, ...args);
    // An assertion before relay setup must not keep the process alive for the call deadline.
    return delay === 120_000 ? timer.unref() : timer;
  });
  let nonce;
  const outbound = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === `https://api.twilio.com/2010-04-01/Accounts/${account}/Calls/${sid}.json`) {
      assert.equal(options.method, 'GET');
      return Response.json({ sid, account_sid: account, status: 'completed' });
    }
    assert.equal(url, `https://api.twilio.com/2010-04-01/Accounts/${account}/Calls.json`);
    assert.equal(options.method, 'POST');
    assert.equal(options.body.get('To'), phone);
    assert.equal(options.body.get('From'), from);
    assert.equal(options.headers.authorization, 'Basic ' + Buffer.from(`${account}:${token}`).toString('base64'));
    const twiml = options.body.get('Twiml');
    assert.ok(twiml.includes(`<ConversationRelay url="${relayUrl}"`));
    nonce = twiml.match(/<Parameter name="nonce" value="([a-f0-9]{48})"\/>/)?.[1];
    assert.ok(nonce);
    return new Response(JSON.stringify({ sid }), { status: 201 });
  });
  const telephony = createTelephony({ account, token, from, relayUrl });
  const server = await createPhoneQaServer({ port: 4174, data: pathToFileURL(root + '/'), allowed: new Set([phone]),
    queueCall: telephony.queueCall, discoveryEnabled: false });
  server.on('upgrade', telephony.upgrade);
  const request = createRequester(server, phone);
  const run = await request('/api/run', { consent: true, replayIds: [id] });
  assert.equal(run.status, 202);
  assert.equal(outbound.mock.callCount(), 1);

  const signature = createHmac('sha1', token).update(relayUrl).digest('base64');
  const client = await connectRelay(server, signature, t);
  const replies = ['The office opens at nine.', 'It closes at five.'];
  const frame = () => once(client, 'message', { signal: AbortSignal.timeout(1000) })
    .then(([data]) => JSON.parse(String(data)));
  let command = frame();
  client.send(JSON.stringify({ type: 'setup', accountSid: account, callSid: sid, customParameters: { nonce } }));
  for (const [index, step] of steps.entries()) {
    assert.deepEqual(await command, { type: 'text', token: step.say, last: true, interruptible: false });
    command = frame();
    client.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Partial speech', last: false }));
    client.send(JSON.stringify({ type: 'prompt', voicePrompt: replies[index], last: true }));
  }
  assert.deepEqual(await command, { type: 'end', handoffData: '{}' });
  const closed = once(client, 'close', { signal: AbortSignal.timeout(1000) });
  client.close(1000);
  assert.equal((await closed)[0], 1000);
  const [result] = await completed(request, run.body.id);
  assert.equal(result.status, 'scored');
  assert.equal(result.callSid, sid);
  assert.equal(result.result.passed, true);
  assert.deepEqual(result.result.transcript.map(turn => turn.received), replies);
  assert.equal(result.cleanupConfirmed, true);
  assert.equal(outbound.mock.callCount(), 2);
});

test('terminal Twilio statuses unblock later replays and a late status cannot override a signed relay', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'phone-qa-terminal-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const phone = '+12025550123';
  const account = 'AC' + '12'.repeat(16);
  const token = 'synthetic-test-signing-token';
  const relayUrl = 'wss://fixture.invalid/relay';
  const callsUrl = `https://api.twilio.com/2010-04-01/Accounts/${account}/Calls`;
  const ids = Array.from({ length: 6 }, () => crypto.randomUUID());
  const steps = [{ say: 'When does the test office open?', expect: ['nine'] }];
  await Promise.all(ids.map((id, index) => writeFile(join(root, `${id}.json`), JSON.stringify({
    id, phone, state: 'stored', goal: `Hours replay ${index + 1}`, steps,
  }))));
  const setTimer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    const timer = setTimer(callback, delay, ...args);
    return delay === 120_000 ? timer.unref() : timer;
  });
  const { promise: relayLookupStarted, resolve: notifyRelayLookup } = Promise.withResolvers();
  const { promise: lateRelayStatus, resolve: releaseRelayStatus } = Promise.withResolvers();
  t.after(() => releaseRelayStatus());
  const pending = [];
  const outbound = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'POST') {
      const nonce = options.body.get('Twiml').match(/name="nonce" value="([a-f0-9]{48})"/)?.[1];
      const sid = 'CA' + (pending.length + 1).toString(16).padStart(32, '0');
      pending.push({ sid, nonce, lookups: 0 });
      return Response.json({ sid }, { status: 201 });
    }
    const index = pending.findIndex(call => url === `${callsUrl}/${call.sid}.json`);
    const call = pending[index];
    const record = { sid: call.sid, account_sid: account };
    call.lookups += 1;
    if (index === 0 && call.lookups === 1) return Response.json({ ...record, status: 'ringing' });
    if (index === 1 && call.lookups === 1) return Response.json({ ...record, status: 'failed' }, { status: 503 });
    if (index === 1 && call.lookups === 2) return Response.json({ ...record, account_sid: 'AC' + '34'.repeat(16), status: 'failed' });
    if (index === 2) {
      notifyRelayLookup(options.signal);
      await lateRelayStatus;
    }
    return Response.json({ ...record, status: ['busy', 'no-answer', 'completed', 'canceled', 'failed', 'completed'][index] });
  });
  const realtimeConnect = t.mock.fn(() => assert.fail('Stored calls cannot start a model session'));
  const telephony = createTelephony({ account, token, from: '+12025550124', relayUrl, statusPollMs: 5, realtimeConnect });
  const server = await createPhoneQaServer({ port: 4174, allowed: new Set([phone]), data: pathToFileURL(root + '/'),
    discoveryEnabled: false, queueCall: telephony.queueCall });
  server.on('upgrade', telephony.upgrade);
  const request = createRequester(server, phone);
  const run = await request('/api/run', { consent: true, replayIds: ids });
  assert.equal(run.status, 202);
  const lookupSignal = await waitForStatusLookup(relayLookupStarted);
  assert.equal(lookupSignal.aborted, false);
  assert.equal(pending.length, 3);

  const signature = createHmac('sha1', token).update(relayUrl).digest('base64');
  const client = await connectRelay(server, signature, t);
  const frame = () => once(client, 'message', { signal: AbortSignal.timeout(1000) }).then(([raw]) => JSON.parse(String(raw)));
  const first = frame();
  const { sid, nonce } = pending[2];
  client.send(JSON.stringify({ type: 'setup', accountSid: account, callSid: sid, customParameters: { nonce } }));
  assert.equal((await first).token, steps[0].say);
  assert.equal(lookupSignal.aborted, true);
  releaseRelayStatus();
  await setImmediate();
  const end = frame();
  client.send(JSON.stringify({ type: 'prompt', voicePrompt: 'It opens at nine.', last: true }));
  assert.equal((await end).type, 'end');

  const results = await completed(request, run.body.id);
  assert.deepEqual(results.map(result => [result.title, result.status, result.providerStatus, result.result?.passed]), [
    ['Hours replay 1', 'ended_before_relay', 'busy', undefined],
    ['Hours replay 2', 'ended_before_relay', 'no-answer', undefined],
    ['Hours replay 3', 'scored', 'completed', true],
    ['Hours replay 4', 'ended_before_relay', 'canceled', undefined],
    ['Hours replay 5', 'ended_before_relay', 'failed', undefined],
    ['Hours replay 6', 'ended_before_relay', 'completed', undefined],
  ]);
  assert.deepEqual(results.map(result => result.callSid), pending.map(call => call.sid));
  assert.deepEqual(pending.map(call => call.lookups), [2, 3, 2, 1, 1, 1]);
  const auth = 'Basic ' + Buffer.from(`${account}:${token}`).toString('base64');
  for (const { arguments: [url, options] } of outbound.mock.calls) {
    assert.equal(options.headers.authorization, auth);
    assert.equal(options.redirect, 'error');
    if (options.method === 'POST') assert.equal(url, `${callsUrl}.json`);
    else assert.equal(options.method, 'GET');
  }
  assert.equal(realtimeConnect.mock.callCount(), 0);
});

test('the call deadline aborts polling and handles a call answered during cancellation', { timeout: 5000 }, async t => {
  const account = 'AC' + '12'.repeat(16);
  const sid = 'CA' + '34'.repeat(16);
  const token = 'synthetic-test-signing-token';
  const callsUrl = `https://api.twilio.com/2010-04-01/Accounts/${account}/Calls`;
  const setTimer = globalThis.setTimeout;
  let expireCall;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    const timer = setTimer(callback, delay, ...args);
    if (delay !== 120_000) return timer;
    expireCall = callback;
    return timer.unref();
  });
  const { promise: lookupStarted, resolve: notifyLookup } = Promise.withResolvers();
  const statuses = [];
  let lookupCount = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === `${callsUrl}.json`) return Response.json({ sid }, { status: 201 });
    assert.equal(url, `${callsUrl}/${sid}.json`);
    assert.equal(options.headers.authorization, 'Basic ' + Buffer.from(`${account}:${token}`).toString('base64'));
    assert.equal(options.redirect, 'error');
    const record = { sid, account_sid: account };
    if (options.method === 'POST') {
      const status = options.body.get('Status');
      assert.equal(options.headers['content-type'], 'application/x-www-form-urlencoded');
      statuses.push(status);
      if (status === 'canceled') return Response.json({ message: 'Call already answered' }, { status: 400 });
      return Response.json({ ...record, status: 'completed' });
    }
    if (++lookupCount === 2) return Response.json({ ...record, status: 'in-progress' });
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      notifyLookup(options.signal);
    });
  });
  const telephony = createTelephony({ account, token, from: '+12025550124',
    relayUrl: 'wss://fixture.invalid/relay', statusPollMs: 5 });
  const result = telephony.queueCall('+12025550123', 'Verify hours');
  const signal = await waitForStatusLookup(lookupStarted);
  assert.equal(signal.aborted, false);
  await expireCall();
  assert.deepEqual(await result, { status: 'transport_timeout', callSid: sid, cleanupConfirmed: true, providerStatus: 'completed' });
  assert.equal(signal.aborted, true);
  assert.deepEqual(statuses, ['canceled', 'completed']);
  assert.equal(lookupCount, 2);
});

test('the deadline closes a connected relay and keeps its completed checks', { timeout: 5000 }, async t => {
  const account = 'AC' + '12'.repeat(16);
  const sid = 'CA' + '34'.repeat(16);
  const token = 'synthetic-test-signing-token';
  const relayUrl = 'wss://fixture.invalid/relay';
  const callsUrl = `https://api.twilio.com/2010-04-01/Accounts/${account}/Calls`;
  const steps = [{ say: 'When does the test office open?', expect: ['nine'] },
    { say: 'When does it close?', expect: ['five'] }];
  const setTimer = globalThis.setTimeout;
  let expireCall, nonce;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    const timer = setTimer(callback, delay, ...args);
    if (delay !== 120_000) return timer;
    expireCall = callback;
    return timer.unref();
  });
  const updates = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === `${callsUrl}.json`) {
      nonce = options.body.get('Twiml').match(/name="nonce" value="([a-f0-9]{48})"/)?.[1];
      return Response.json({ sid }, { status: 201 });
    }
    assert.equal(url, `${callsUrl}/${sid}.json`);
    assert.equal(options.method, 'POST');
    updates.push(options.body.get('Status'));
    return Response.json({ sid, account_sid: account, status: 'completed' });
  });
  const telephony = createTelephony({ account, token, from: '+12025550124', relayUrl });
  const server = createServer();
  server.on('upgrade', telephony.upgrade);
  const outcome = telephony.queueCall('+12025550123', 'Verify hours', steps);
  const client = await connectRelay(server, createHmac('sha1', token).update(relayUrl).digest('base64'), t);
  const frame = () => once(client, 'message', { signal: AbortSignal.timeout(1000) }).then(([raw]) => JSON.parse(String(raw)));
  const first = frame();
  client.send(JSON.stringify({ type: 'setup', accountSid: account, callSid: sid, customParameters: { nonce } }));
  assert.equal((await first).token, steps[0].say);
  const second = frame();
  client.send(JSON.stringify({ type: 'prompt', voicePrompt: 'It opens at nine.', last: true }));
  assert.equal((await second).token, steps[1].say);
  const closed = once(client, 'close', { signal: AbortSignal.timeout(1000) });
  await expireCall();
  await closed;
  assert.deepEqual(updates, ['completed']);
  assert.deepEqual(await outcome, { status: 'transport_timeout', callSid: sid, cleanupConfirmed: true, providerStatus: 'completed',
    transcript: [{ turn: 1, sent: steps[0].say, received: 'It opens at nine.', expected: ['nine'], passed: true }] });
});

test('a timed-out call releases the next batch only after Twilio confirms termination', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'phone-qa-timeout-batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const phone = '+12025550123';
  const account = 'AC' + '12'.repeat(16);
  const callsUrl = `https://api.twilio.com/2010-04-01/Accounts/${account}/Calls`;
  const ids = Array.from({ length: 4 }, () => crypto.randomUUID());
  const steps = [{ say: 'When does the test office open?', expect: ['nine'] }];
  await Promise.all(ids.map((id, index) => writeFile(join(root, `${id}.json`), JSON.stringify({
    id, phone, state: 'stored', goal: `Hours replay ${index + 1}`, steps,
  }))));
  const deadlineCallbacks = [];
  const setTimer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    const timer = setTimer(callback, delay, ...args);
    if (delay !== 120_000) return timer;
    deadlineCallbacks.push(callback);
    return timer.unref();
  });
  const telephony = createTelephony({ account, token: 'synthetic-test-signing-token', from: '+12025550124',
    relayUrl: 'wss://fixture.invalid/relay', statusPollMs: 5 });
  const server = await createPhoneQaServer({ port: 4174, allowed: new Set([phone]), data: pathToFileURL(root + '/'),
    discoveryEnabled: false, queueCall: telephony.queueCall });
  const request = createRequester(server, phone);

  let batch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === `${callsUrl}.json`) {
      const sid = 'CA' + crypto.randomUUID().replaceAll('-', '');
      batch.calls.push(sid);
      return Response.json({ sid }, { status: 201 });
    }
    const sid = batch.calls.find(id => url === `${callsUrl}/${id}.json`);
    assert.ok(sid);
    const timedOut = sid === batch.calls[0];
    if (options.method === 'POST') {
      assert.ok(timedOut);
      batch.updates++;
      assert.equal(options.body.get('Status'), 'canceled');
      batch.received.resolve();
      await batch.acknowledge.promise;
      return Response.json({ sid, account_sid: batch.confirmed ? account : 'AC' + '56'.repeat(16), status: 'canceled' });
    }
    return Response.json({ sid, account_sid: account, status: timedOut ? 'queued' : 'no-answer' });
  });
  for (const confirmed of [true, false]) {
    batch = { confirmed, calls: [], updates: 0, received: Promise.withResolvers(), acknowledge: Promise.withResolvers() };
    const acknowledge = batch.acknowledge.resolve;
    t.after(() => acknowledge());
    const run = await request('/api/run', { consent: true, replayIds: ids });
    assert.equal(run.status, 202);
    const expire = deadlineCallbacks.at(-3)();
    await batch.received.promise;
    assert.equal((await request(`/api/run?id=${run.body.id}`)).body.state, 'running');
    assert.equal(batch.calls.length, 3);
    acknowledge();
    await expire;
    const [timedOut, sibling, otherSibling, last] = await completed(request, run.body.id, confirmed ? 'completed' : 'stopped');
    assert.equal(batch.updates, 1);
    assert.equal(timedOut.status, 'transport_timeout');
    assert.equal(timedOut.cleanupConfirmed, confirmed);
    assert.equal(timedOut.providerStatus, confirmed ? 'canceled' : undefined);
    assert.equal(timedOut.callSid, batch.calls[0]);
    assert.equal(sibling.providerStatus, 'no-answer');
    assert.equal(otherSibling.providerStatus, 'no-answer');
    assert.equal(last.title, 'Hours replay 4');
    assert.equal(last.status, confirmed ? 'ended_before_relay' : 'not_started');
    assert.equal(batch.calls.length, confirmed ? 4 : 3);
    if (!confirmed) {
      const retry = await request('/api/run', { consent: true, replayIds: [ids[3]] });
      assert.equal(retry.status, 409);
      assert.equal(batch.calls.length, 3);
    }
  }
});

test('a call hold excludes a second server and survives an unresolved result', async t => {
  const root = await mkdtemp(join(tmpdir(), 'phone-qa-durable-hold-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const phone = '+12025550123';
  const id = crypto.randomUUID();
  const steps = [{ say: 'When does the test office open?', expect: ['nine'] }];
  const hold = join(root, 'call-hold.json');
  await writeFile(join(root, `${id}.json`), JSON.stringify({ id, phone, state: 'stored', goal: 'Office hours', steps }));
  const data = pathToFileURL(root + '/');
  const options = { port: 4174, data, allowed: new Set([phone]), discoveryEnabled: false };
  const runBody = { consent: true, replayIds: [id] };
  let attempts = 0;
  let startup;
  const makeServer = async queueCall => createRequester(await createPhoneQaServer({ ...options, queueCall }), phone);
  const first = await makeServer(async () => {
    attempts++;
    assert.equal((await stat(hold)).mode & 0o777, 0o600);
    return startup.promise;
  });
  const next = await makeServer(async () => { attempts++; return startup.promise; });

  startup = Promise.withResolvers();
  const [a, b] = await Promise.all([first('/api/run', runBody), next('/api/run', runBody)]);
  assert.deepEqual([a.status, b.status].sort(), [202, 409]);
  const claimed = a.status === 202 ? a : b;
  const owner = a.status === 202 ? first : next;
  startup.resolve({ status: 'ended_before_relay', providerStatus: 'no-answer' });
  await completed(owner, claimed.body.id);
  await assert.rejects(stat(hold), { code: 'ENOENT' });
  assert.equal(attempts, 1);

  startup = Promise.withResolvers();
  const uncertain = await first('/api/run', runBody);
  assert.equal(uncertain.status, 202);
  assert.equal(JSON.parse(await readFile(hold, 'utf8')).jobId, uncertain.body.id);
  startup.resolve({ status: 'call_creation_unconfirmed', cleanupConfirmed: false });
  await completed(first, uncertain.body.id, 'stopped');
  const restarted = await makeServer(async () => { attempts++; return { status: 'ended_before_relay' }; });
  assert.equal((await restarted('/api/run', runBody)).status, 409);
  assert.equal((await restarted(`/api/suite?phone=${encodeURIComponent(phone)}`)).body.length, 1);
  assert.equal(attempts, 2);

  // Simulate the operator's offline clearance after verifying the fixture call.
  await rm(hold);
  const cleared = await restarted('/api/run', runBody);
  assert.equal(cleared.status, 202);
  await completed(restarted, cleared.body.id);
  await assert.rejects(stat(hold), { code: 'ENOENT' });
  assert.equal(attempts, 3);

  const unexpected = await makeServer(async () => { throw new Error('Unexpected transport failure'); });
  const failed = await unexpected('/api/run', runBody);
  const [failure] = await completed(unexpected, failed.body.id, 'stopped');
  assert.equal(failure.status, 'call_failed');
  assert.equal(failure.cleanupConfirmed, false);
  assert.equal((await restarted('/api/run', runBody)).status, 409);
});

test('a fresh process cannot dispatch after the prior process exits at call start', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'phone-qa-crashed-hold-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const phone = '+12025550123';
  const data = pathToFileURL(root + '/');
  const script = `
    import { Readable } from 'node:stream';
    import { createPhoneQaServer } from ${JSON.stringify(new URL('../src/app.mjs', import.meta.url).href)};
    const phone = ${JSON.stringify(phone)};
    const server = await createPhoneQaServer({ port: 4174, data: new URL(${JSON.stringify(data.href)}),
      allowed: new Set([phone]), discoveryEnabled: true, queueCall: () => process.exit(73) });
    const request = Readable.from([Buffer.from(JSON.stringify({ phone, consent: true, discover: 1 }))]);
    Object.assign(request, { url: '/api/run', method: 'POST', headers: {
      host: '127.0.0.1:4174', origin: 'http://127.0.0.1:4174', 'content-type': 'application/json' } });
    server.emit('request', request, { writeHead() {}, end() {} });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: {}, stdio: 'ignore' });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  assert.deepEqual(await once(child, 'exit', { signal: AbortSignal.timeout(3000) }), [73, null]);
  const marker = JSON.parse(await readFile(join(root, 'call-hold.json'), 'utf8'));
  assert.deepEqual(Object.keys(marker).sort(), ['jobId', 'startedAt']);
  const server = await createPhoneQaServer({ port: 4174, data, allowed: new Set([phone]), discoveryEnabled: true,
    queueCall: () => assert.fail('The held call must prevent a new dispatch') });
  const request = createRequester(server, phone);
  assert.equal((await request('/api/run', { consent: true, discover: 1 })).status, 409);
});

test('an unresolved call creation stops later batches and rejects another run', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'phone-qa-create-batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const phone = '+12025550123';
  const account = 'AC' + '12'.repeat(16);
  const callsUrl = `https://api.twilio.com/2010-04-01/Accounts/${account}/Calls`;
  const ids = Array.from({ length: 4 }, () => crypto.randomUUID());
  const steps = [{ say: 'When does the test office open?', expect: ['nine'] }];
  await Promise.all(ids.map((id, i) => writeFile(join(root, `${id}.json`), JSON.stringify({
    id, phone, state: 'stored', goal: `Hours replay ${i + 1}`, steps,
  }))));
  const cases = [
    { name: 'provider rejection', confirmed: true, receipt: () => new Response(null, { status: 429 }) },
    { name: 'lost response', confirmed: false, receipt() { throw new TypeError('synthetic network failure'); } },
    { name: 'server error', confirmed: false, receipt: () => new Response(null, { status: 502 }) },
    { name: 'missing call ID', confirmed: false, receipt: () => Response.json({}, { status: 201 }) },
  ];
  for (const scenario of cases) await t.test(scenario.name, async t => {
    // Each case represents a separate workspace after operator reconciliation.
    await rm(join(root, 'call-hold.json'), { force: true });
    const created = [];
    let attempts = 0;
    t.mock.method(globalThis, 'fetch', async (url, { method }) => {
      if (url === `${callsUrl}.json`) {
        assert.equal(method, 'POST');
        if (++attempts === 1) return scenario.receipt();
        const sid = 'CA' + crypto.randomUUID().replaceAll('-', '');
        created.push(sid);
        return Response.json({ sid }, { status: 201 });
      }
      const sid = created.find(id => url === `${callsUrl}/${id}.json`);
      assert.ok(sid);
      assert.equal(method, 'GET');
      return Response.json({ sid, account_sid: account, status: 'no-answer' });
    });
    const telephony = createTelephony({ account, token: 'fixture-token', from: '+12025550124', relayUrl: 'wss://fixture.invalid/relay',
      statusPollMs: 5 });
    const server = await createPhoneQaServer({ port: 4174, allowed: new Set([phone]), data: pathToFileURL(root + '/'),
      discoveryEnabled: false, queueCall: telephony.queueCall });
    const request = createRequester(server, phone);
    const run = await request('/api/run', { consent: true, replayIds: ids });
    assert.equal(run.status, 202);
    const [first, sibling, otherSibling, last] = await completed(request, run.body.id, scenario.confirmed ? 'completed' : 'stopped');
    assert.equal(first.status, scenario.confirmed ? 'call_creation_failed' : 'call_creation_unconfirmed');
    assert.equal(sibling.providerStatus, 'no-answer');
    assert.equal(otherSibling.providerStatus, 'no-answer');
    assert.equal(last.status, scenario.confirmed ? 'ended_before_relay' : 'not_started');
    const retry = await request('/api/run', { consent: true, replayIds: [ids[3]] });
    assert.equal(retry.status, scenario.confirmed ? 202 : 409);
    if (scenario.confirmed) await completed(request, retry.body.id);
    else assert.equal(first.cleanupConfirmed, false);
    assert.equal(attempts, scenario.confirmed ? 5 : 3);
  });
});

// T2. The real batch and signed relay handlers use fictional Twilio and Realtime peers.
for (const confirmed of [true, false]) test(`an interrupted relay retains completed checks and ${confirmed ? 'releases' : 'holds'} the next batch`,
  { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'phone-qa-interrupted-relay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const phone = '+12025550123';
  const account = 'AC' + '12'.repeat(16);
  const token = 'synthetic-test-signing-token';
  const relayUrl = 'wss://fixture.invalid/relay';
  const steps = [{ say: 'When does the test office open?', expect: ['nine'] },
    { say: 'When does it close?', expect: ['five'] }];
  const callsUrl = `https://api.twilio.com/2010-04-01/Accounts/${account}/Calls`;
  const ids = Array.from({ length: 4 }, () => crypto.randomUUID());
  await Promise.all(ids.map((id, index) => writeFile(join(root, `${id}.json`), JSON.stringify({
    id, phone, state: 'stored', goal: `Hours replay ${index + 1}`, steps,
  }))));
  const setTimer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    const timer = setTimer(callback, delay, ...args);
    return delay === 120_000 ? timer.unref() : timer;
  });
  const pending = [];
  const cleanup = new EventEmitter();
  const acknowledge = Promise.withResolvers();
  const updates = [];
  t.after(acknowledge.resolve);
  t.mock.method(globalThis, 'fetch', async (url, { body, method }) => {
    if (url === `${callsUrl}.json`) {
      assert.equal(method, 'POST');
      const nonce = body.get('Twiml').match(/name="nonce" value="([a-f0-9]{48})"/)?.[1];
      assert.ok(nonce);
      const sid = 'CA' + (pending.length + 1).toString(16).padStart(32, '0');
      pending.push({ sid, nonce });
      return Response.json({ sid }, { status: 201 });
    }
    const index = pending.findIndex(({ sid }) => url === `${callsUrl}/${sid}.json`);
    assert.ok(index >= 0);
    const { sid } = pending[index];
    if (method === 'POST') {
      updates.push([sid, body.get('Status')]);
      cleanup.emit('requested');
      await acknowledge.promise;
      return Response.json({ sid, account_sid: confirmed ? account : 'AC' + '56'.repeat(16), status: 'completed' });
    }
    assert.equal(method, 'GET');
    return Response.json({ sid, account_sid: account, status: ['in-progress', 'completed'][index] ?? 'no-answer' });
  });
  const telephony = createTelephony({ account, token, from: '+12025550124', relayUrl,
    statusPollMs: 10, realtimeConnect: () => assert.fail('Stored calls cannot start a model session') });
  const server = await createPhoneQaServer({ port: 4174, allowed: new Set([phone]), data: pathToFileURL(root + '/'),
    discoveryEnabled: false, queueCall: telephony.queueCall });
  server.on('upgrade', telephony.upgrade);
  const request = createRequester(server, phone);
  const run = await request('/api/run', { consent: true, replayIds: ids });
  assert.equal(run.status, 202);
  assert.equal(pending.length, 3);
  const signature = createHmac('sha1', token).update(relayUrl).digest('base64');
  const clients = await Promise.all(pending.slice(0, 2).map(() => connectRelay(server, signature, t)));
  const frame = client => once(client, 'message', { signal: AbortSignal.timeout(1000) }).then(([raw]) => JSON.parse(String(raw)));
  const reply = (client, voicePrompt, last = true) => client.send(JSON.stringify({ type: 'prompt', voicePrompt, last }));
  await Promise.all(clients.map(async (client, index) => {
    const first = frame(client);
    const { sid, nonce } = pending[index];
    client.send(JSON.stringify({ type: 'setup', accountSid: account, callSid: sid, customParameters: { nonce } }));
    assert.equal((await first).token, steps[0].say);
  }));

  const [interrupted, sibling] = clients;
  const interruptedSecond = frame(interrupted);
  reply(interrupted, 'It opens at nine.');
  assert.equal((await interruptedSecond).token, steps[1].say);
  reply(interrupted, 'It closes at five.', false);
  const interruptedClosed = once(interrupted, 'close', { signal: AbortSignal.timeout(1000) });
  const requested = once(cleanup, 'requested', { signal: AbortSignal.timeout(1000) });
  interrupted.close(1000);
  await interruptedClosed;
  await requested;
  assert.equal((await request(`/api/run?id=${run.body.id}`)).body.state, 'running');

  const siblingSecond = frame(sibling);
  reply(sibling, 'It opens at nine.');
  assert.equal((await siblingSecond).token, steps[1].say);
  const end = frame(sibling);
  reply(sibling, 'It closes at five.');
  assert.equal((await end).type, 'end');
  const siblingClosed = once(sibling, 'close', { signal: AbortSignal.timeout(1000) });
  sibling.close(1000);
  await siblingClosed;
  assert.equal((await request(`/api/run?id=${run.body.id}`)).body.state, 'running');
  assert.equal(pending.length, 3);
  acknowledge.resolve();

  const [failed, passed, unanswered, later] = await completed(request, run.body.id, confirmed ? 'completed' : 'stopped');
  assert.equal(failed.status, 'relay_failed');
  assert.equal(failed.callSid, pending[0].sid);
  assert.equal(failed.cleanupConfirmed, confirmed);
  assert.equal(failed.providerStatus, confirmed ? 'completed' : undefined);
  assert.deepEqual(updates, [[pending[0].sid, 'completed']]);
  assert.deepEqual(failed.transcript, [{ turn: 1, sent: steps[0].say, received: 'It opens at nine.', expected: ['nine'], passed: true }]);
  assert.equal(failed.result, undefined);
  assert.equal(failed.draftId, undefined);
  assert.equal(passed.status, 'scored');
  assert.equal(passed.result.passed, true);
  assert.equal(passed.result.transcript.length, 2);
  assert.equal(unanswered.providerStatus, 'no-answer');
  assert.equal(later.status, confirmed ? 'ended_before_relay' : 'not_started');
  assert.equal(pending.length, confirmed ? 4 : 3);
  if (confirmed) {
    await assert.rejects(stat(join(root, 'call-hold.json')), { code: 'ENOENT' });
  } else {
    assert.ok((await stat(join(root, 'call-hold.json'))).isFile());
    assert.equal((await request('/api/run', { consent: true, replayIds: [ids[3]] })).status, 409);
    assert.equal(pending.length, 3);
  }
  const suite = await request(`/api/suite?phone=${encodeURIComponent(phone)}`);
  assert.deepEqual(suite.body.map(item => item.id).sort(), [...ids].sort());
});

// T2. The real batch and signed relay handlers use fictional Twilio and Realtime peers.
test('the signed relay executes custom and observation-based checks and replays both without a model', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'phone-qa-custom-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const key = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'fixture-key';
  t.after(() => {
    if (key === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = key;
  });
  const phone = '+12025550123';
  const account = 'AC' + '12'.repeat(16);
  const sid = 'CA' + '34'.repeat(16);
  const token = 'synthetic-test-signing-token';
  const relayUrl = 'wss://fixture.invalid/relay';
  const signature = createHmac('sha1', token).update(relayUrl).digest('base64');
  const created = [];
  const outbound = t.mock.method(globalThis, 'fetch', async (url, { body, method }) => {
    if (url === `https://api.twilio.com/2010-04-01/Accounts/${account}/Calls/${sid}.json`) {
      assert.equal(method, 'GET');
      return Response.json({ sid, account_sid: account, status: 'completed' });
    }
    assert.equal(url, `https://api.twilio.com/2010-04-01/Accounts/${account}/Calls.json`);
    assert.equal(body.get('To'), phone);
    const twiml = body.get('Twiml');
    assert.match(twiml, /partialPrompts="false"/);
    assert.match(twiml, /partialPromptOnHangup="false"/);
    assert.match(twiml, /reportInputDuringAgentSpeech="none"/);
    created.push(twiml.match(/name="nonce" value="([a-f0-9]{48})"/)?.[1]);
    return Response.json({ sid }, { status: 201 });
  });
  const say = 'This is an authorized QA call. When does the test office open?';
  const opening = openingObservation;
  const clarification = { say: 'Could you tell me the start time for the morning pass?', observe: true };
  const followUp = { say: 'When does the first pass begin?', expect: ['morning pass'],
    expectAny: ['begins at nine', 'starts at 9 a.m.'], reject: ['has been cancelled'] };
  const decisions = [
    { finish: true },
    { finish: false, say: 'When do you open tomorrow?' },
    { finish: false, say, expect: ['ten'], reject: ['test office'] },
    { finish: false, say: 'Which day does not open?' },
    { finish: false, say, reject: ['test office'] },
    { finish: false, ...followUp },
    { finish: false, ...clarification },
    { finish: false, ...followUp, say: 'Does the first pass start when the other pass begins at nine?' },
    { finish: false, ...followUp, say: 'Which pass has been cancelled?' },
    { finish: false, ...followUp },
    { finish: true },
    { finish: false, ...clarification },
    { finish: false, ...followUp },
    { finish: true },
  ];
  const contexts = [];
  const providerConnect = t.mock.fn((_url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer fixture-key');
    const provider = new EventEmitter();
    provider.readyState = WebSocket.OPEN;
    provider.close = provider.terminate = () => { provider.readyState = WebSocket.CLOSED; };
    const emit = value => provider.emit('message', JSON.stringify(value));
    const session = { id: 'sess_office', type: 'realtime' };
    provider.send = raw => {
      const command = JSON.parse(raw);
      if (command.type === 'session.update') {
        emit({ type: 'session.updated', session: { ...session, ...command.session } });
      } else {
        const { metadata, input, tool_choice } = command.response;
        contexts.push(JSON.parse(input[0].content[0].text));
        emit({ type: 'response.done', response: { id: `resp_${contexts.length}`, status: 'completed', metadata,
          output: [{ type: 'function_call', name: tool_choice.name, arguments: JSON.stringify(decisions.shift()) }] } });
      }
    };
    queueMicrotask(() => emit({ type: 'session.created', session }));
    return provider;
  });
  const telephony = createTelephony({ account, token, from: '+12025550124', relayUrl, realtimeConnect: providerConnect });
  const server = await createPhoneQaServer({ port: 4174, data: pathToFileURL(root + '/'), allowed: new Set([phone]),
    queueCall: telephony.queueCall, discoveryEnabled: true });
  server.on('upgrade', telephony.upgrade);
  const request = createRequester(server, phone);
  const goal = 'Confirm the test office opening time';
  const check = { goal, expect: ['nine', 'tomorrow'], reject: ['does not open'] };
  const body = { consent: true, discover: 1, check };
  for (const invalid of [{ ...body, discover: 0 }, { ...body, check: { ...check, expect: [] } },
    { ...body, check: { goal, expectAny: ['nine', 'ten'] } },
    { ...body, check: { ...check, reject: ['NINE.'] } }, { ...body, check: { ...check, reject: 'does not open' } },
    { ...body, check: { ...check, goal: ' ' } }]) {
    assert.equal((await request('/api/run', invalid)).status, 400);
  }
  assert.equal(outbound.mock.callCount(), 0);

  async function run(input, turns) {
    const job = await request('/api/run', input);
    assert.equal(job.status, 202);
    const nonce = created.at(-1);
    assert.ok(nonce);
    const client = await connectRelay(server, signature, t);
    const frames = [];
    const closed = once(client, 'close', { signal: AbortSignal.timeout(1000) });
    client.on('message', data => {
      const frame = JSON.parse(String(data));
      frames.push(frame);
      if (frame.type === 'text') {
        const reply = turns[frames.length - 1];
        if (reply?.interim) client.send(JSON.stringify({ type: 'prompt', voicePrompt: reply.interim, last: false }));
        client.send(JSON.stringify({ type: 'prompt', voicePrompt: reply?.heard, last: true }));
      }
      if (frame.type === 'end') client.close(1000);
    });
    client.send(JSON.stringify({ type: 'setup', accountSid: account, callSid: sid, customParameters: { nonce } }));
    assert.equal((await closed)[0], 1000);
    assert.deepEqual(frames.map(frame => frame.type === 'text' ? frame.token : frame.type),
      [...turns.map(turn => turn.say), 'end']);
    const [outcome] = await completed(request, job.body.id);
    assert.equal(outcome.status, 'scored');
    return outcome;
  }

  const contradictoryReply = [{ say, heard: 'The test office does not open at nine tomorrow.' }];
  const failure = await run(body, contradictoryReply);
  assert.equal(failure.result.failedTurn, 1);
  assert.deepEqual(failure.result.transcript[0].expected, check.expect);
  assert.deepEqual(failure.result.transcript[0].matchedDisallowed, check.reject);
  assert.equal(failure.draftId, undefined);
  assert.deepEqual(contexts.map(context => context.feedback?.reason), [undefined, 'invalid-turn', 'expected-phrase-in-question']);
  const passingReply = [{ say, heard: 'The test office opens at nine tomorrow.' }];
  const passing = await run(body, passingReply);
  assert.equal(passing.result.passed, true);
  assert.deepEqual(passing.result.transcript[0].matchedDisallowed, []);
  assert.ok(passing.draftId);
  assert.ok(contexts.every(context => context.goal === goal && context.remaining === 1));
  assert.deepEqual(contexts.map(context => context.requiredPhrases), Array(5).fill(check.expect));
  assert.deepEqual(contexts.map(context => context.disallowedPhrases), Array(5).fill(check.reject));
  assert.equal(contexts[4].feedback.reason, 'disallowed-phrase-in-question');
  const stored = await request('/api/trajectory', { id: passing.draftId, action: 'store',
    steps: [{ say, expect: check.expect, reject: ['  does not open  '] }] });
  assert.equal(stored.body.state, 'stored');
  assert.deepEqual(stored.body.steps, [{ say, expect: check.expect, reject: check.reject }]);
  const replay = await run({ consent: true, replayIds: [passing.draftId] }, passingReply);
  assert.deepEqual(replay.result, passing.result);
  const failedReplay = await run({ consent: true, replayIds: [passing.draftId] }, contradictoryReply);
  assert.deepEqual(failedReplay.result, failure.result);
  const filler = 'A reminder about the test address and entrance. '.repeat(50);
  const lateCorrection = `The test office opens at nine tomorrow. ${filler} Correction, it does not open.`;
  const corrected = await run({ consent: true, replayIds: [passing.draftId] }, [{ say, heard: lateCorrection }]);
  assert.equal(corrected.result.failedTurn, 1);
  assert.equal(corrected.result.transcript[0].received, lateCorrection.slice(0, 2000));
  assert.equal(corrected.result.transcript[0].receivedTruncated, true);
  assert.deepEqual(corrected.result.transcript[0].matchedDisallowed, check.reject);
  const lateAnswer = `${filler} The test office opens at nine tomorrow.`;
  const matched = await run({ consent: true, replayIds: [passing.draftId] }, [{ say, heard: lateAnswer }]);
  assert.equal(matched.result.passed, true);
  assert.equal(matched.result.transcript[0].received, lateAnswer.slice(0, 2000));
  assert.equal(matched.result.transcript[0].receivedTruncated, true);
  assert.deepEqual(matched.result.transcript[0].matchedExpected, check.expect);

  const explorationReplies = [
    { say: opening.say, interim: 'The morning pass begins at nine.', heard: 'The morning pass is available.' },
    { say: clarification.say, heard: 'The morning pass begins at nine.' },
    { say: followUp.say, heard: 'The morning pass begins at nine.' },
  ];
  const exploration = await run({ consent: true, discover: 1 }, explorationReplies);
  assert.ok(exploration.draftId);
  assert.equal(exploration.result.passed, true);
  assert.deepEqual(contexts[5].coverage, [{ goal, state: 'stored', say, expect: check.expect, reject: check.reject }]);
  assert.deepEqual(contexts[5].transcript, exploration.result.transcript.slice(0, 1));
  assert.equal(contexts[5].transcript[0].observe, true);
  assert.equal(contexts[5].transcript[0].received, explorationReplies[0].heard);
  assert.equal(contexts[6].feedback.reason, 'expected-phrase-not-observed');
  assert.deepEqual(contexts[7].transcript, exploration.result.transcript.slice(0, 2));
  assert.equal(contexts[8].feedback.reason, 'expected-phrase-in-question');
  assert.equal(contexts[9].feedback.reason, 'disallowed-phrase-in-question');
  assert.deepEqual(exploration.result.transcript[2].matchedAlternatives, [followUp.expectAny[0]]);
  const storedExploration = await request('/api/trajectory', { id: exploration.draftId, action: 'store',
    steps: [opening, clarification, { ...followUp, expectAny: ['  begins at nine  ', 'starts at 9 a.m.'] }] });
  assert.equal(storedExploration.body.state, 'stored');
  assert.deepEqual(storedExploration.body.steps, [opening, clarification, followUp]);
  const replayRequest = { consent: true, replayIds: [exploration.draftId] };
  const alteredReply = heard => [...explorationReplies.slice(0, 2), { say: followUp.say, heard }];
  const secondReplay = await run(replayRequest, alteredReply('The morning pass starts at 9 A.M.'));
  assert.equal(secondReplay.result.passed, true);
  assert.deepEqual(secondReplay.result.transcript[2].matchedAlternatives, [followUp.expectAny[1]]);
  for (const heard of ['The afternoon pass begins at nine.', 'The morning pass begins at eleven.']) {
    const failed = await run(replayRequest, alteredReply(heard));
    assert.equal(failed.result.failedTurn, 3);
    assert.equal(failed.draftId, undefined);
  }
  const cancelledPassReplies = [...explorationReplies.slice(0, 2), { say: followUp.say,
    interim: 'The morning pass begins at nine.', heard: 'The morning pass begins at nine, but it has been cancelled.' }];
  const rejectedExploration = await run({ consent: true, discover: 1 }, cancelledPassReplies);
  assert.equal(rejectedExploration.result.failedTurn, 3);
  assert.equal(rejectedExploration.draftId, undefined);
  assert.equal(contexts[11].coverage.length, 2);
  assert.ok(contexts[11].coverage.some(item => item.state === 'stored' && item.say === followUp.say &&
    JSON.stringify(item.expectAny) === JSON.stringify(followUp.expectAny)));
  assert.ok(contexts[11].coverage.every(item => ![opening.say, clarification.say].includes(item.say) && !Object.hasOwn(item, 'received')));
  assert.deepEqual(rejectedExploration.result.transcript[2].matchedAlternatives, [followUp.expectAny[0]]);
  assert.deepEqual(rejectedExploration.result.transcript[2].matchedDisallowed, followUp.reject);
  assert.equal(rejectedExploration.result.transcript[2].received, cancelledPassReplies[2].heard);
  assert.deepEqual((await run(replayRequest, cancelledPassReplies)).result, rejectedExploration.result);
  assert.equal(providerConnect.mock.callCount(), 4);
  assert.equal(created.length, 12);
  assert.equal(outbound.mock.callCount(), 24);
});

for (const confirmed of [true, false]) test(`a scored call ${confirmed ? 'releases' : 'holds'} later calls after terminal verification`,
  { timeout: 5000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'phone-qa-scored-cleanup-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const phone = '+12025550123';
    const account = 'AC' + '12'.repeat(16);
    const token = 'synthetic-test-signing-token';
    const relayUrl = 'wss://fixture.invalid/relay';
    const callsUrl = `https://api.twilio.com/2010-04-01/Accounts/${account}/Calls`;
    const ids = Array.from({ length: 4 }, () => crypto.randomUUID());
    const step = { say: 'When does the test office open?', expect: ['nine'] };
    await Promise.all(ids.map((id, index) => writeFile(join(root, `${id}.json`), JSON.stringify({
      id, phone, state: 'stored', goal: `Hours replay ${index + 1}`, steps: [step],
    }))));
    const requested = Promise.withResolvers();
    const terminal = Promise.withResolvers();
    const fourthCall = Promise.withResolvers();
    t.after(terminal.resolve);
    const calls = [];
    const updates = [];
    t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
      if (url === `${callsUrl}.json`) {
        assert.equal(method, 'POST');
        const nonce = /name="nonce" value="([a-f0-9]{48})"/.exec(body.get('Twiml'))[1];
        const sid = 'CA' + (calls.length + 1).toString(16).padStart(32, '0');
        calls.push({ sid, nonce });
        if (calls.length === 4) fourthCall.resolve();
        return Response.json({ sid }, { status: 201 });
      }
      const index = calls.findIndex(({ sid }) => url === `${callsUrl}/${sid}.json`);
      assert.ok(index >= 0);
      const { sid } = calls[index];
      if (method === 'GET') return Response.json({ sid, account_sid: account, status: index ? 'no-answer' : 'in-progress' });
      assert.equal(method, 'POST');
      updates.push([sid, body.get('Status')]);
      requested.resolve();
      await terminal.promise;
      return Response.json({ sid, account_sid: confirmed ? account : 'AC' + '34'.repeat(16), status: 'completed' });
    });
    const telephony = createTelephony({ account, token, from: '+12025550124', relayUrl, statusPollMs: 5,
      realtimeConnect: () => assert.fail('Stored calls cannot start a model session') });
    const server = await createPhoneQaServer({ port: 4174, allowed: new Set([phone]), data: pathToFileURL(root + '/'),
      discoveryEnabled: false, queueCall: telephony.queueCall });
    server.on('upgrade', telephony.upgrade);
    const request = createRequester(server, phone);
    const { status, body: run } = await request('/api/run', { consent: true, replayIds: ids });
    assert.equal(status, 202);
    const client = await connectRelay(server, createHmac('sha1', token).update(relayUrl).digest('base64'), t);
    const frame = () => once(client, 'message', { signal: AbortSignal.timeout(1000) })
      .then(([data]) => JSON.parse(String(data)));
    const first = frame();
    const { sid, nonce } = calls[0];
    client.send(JSON.stringify({ type: 'setup', accountSid: account, callSid: sid, customParameters: { nonce } }));
    assert.equal((await first).token, step.say);
    const end = frame();
    client.send(JSON.stringify({ type: 'prompt', voicePrompt: 'It opens at nine.', last: true }));
    assert.equal((await end).type, 'end');
    assert.equal(await Promise.race([requested.promise.then(() => 'cleanup'), fourthCall.promise.then(() => 'fourth call')]),
      'cleanup', 'Termination verification must precede the next batch');
    client.close(1000);
    assert.equal((await request(`/api/run?id=${run.id}`)).body.state, 'running');
    assert.equal(calls.length, 3);
    terminal.resolve();
    const [scored, , , later] = await completed(request, run.id, confirmed ? 'completed' : 'stopped');
    assert.deepEqual(updates, [[sid, 'completed']]);
    assert.equal(scored.status, 'scored');
    assert.equal(scored.result.passed, true);
    assert.equal(scored.result.transcript[0].received, 'It opens at nine.');
    assert.equal(scored.cleanupConfirmed, confirmed);
    assert.equal(later.status, confirmed ? 'ended_before_relay' : 'not_started');
    assert.equal(calls.length, confirmed ? 4 : 3);
    if (confirmed) await assert.rejects(stat(join(root, 'call-hold.json')), { code: 'ENOENT' });
    else assert.equal((await request('/api/run', { consent: true, replayIds: [ids[3]] })).status, 409);
  });

test('an early signed relay waits for the REST identity and cleans up a call after a lost receipt', { timeout: 4000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'phone-qa-early-relay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const phone = '+12025550123';
  const from = '+12025550124';
  const account = 'AC' + '12'.repeat(16);
  const sid = 'CA' + '34'.repeat(16);
  const otherSid = 'CA' + '56'.repeat(16);
  const token = 'synthetic-test-signing-token';
  const relayUrl = 'wss://fixture.invalid/relay';
  const signature = createHmac('sha1', token).update(relayUrl).digest('base64');
  const id = crypto.randomUUID();
  const steps = [{ say: 'When does the test office open?', expect: ['nine'] }];
  await writeFile(join(root, `${id}.json`), JSON.stringify({ id, phone, goal: 'Verify hours', state: 'stored', steps }));
  const callsUrl = `https://api.twilio.com/2010-04-01/Accounts/${account}/Calls`;
  let outgoing;
  let cleanupCount = 0;
  t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
    if (url === `${callsUrl}/${sid}.json`) {
      if (method === 'GET') return Response.json({ sid, account_sid: account, status: 'completed' });
      assert.equal(method, 'POST');
      assert.equal(body.get('Status'), 'completed');
      cleanupCount++;
      return Response.json({ sid, account_sid: account, status: 'completed' });
    }
    assert.equal(url, `${callsUrl}.json`);
    assert.equal(method, 'POST');
    const nonce = body.get('Twiml').match(/name="nonce" value="([a-f0-9]{48})"/)?.[1];
    assert.ok(nonce);
    outgoing.started.resolve(nonce);
    return outgoing.response.promise;
  });
  const telephony = createTelephony({ account, token, from, relayUrl,
    realtimeConnect: () => assert.fail('Replay cannot start a model session') });
  const server = await createPhoneQaServer({ port: 4174, data: pathToFileURL(root + '/'), allowed: new Set([phone]),
    queueCall: telephony.queueCall, discoveryEnabled: false });
  server.on('upgrade', telephony.upgrade);
  const request = createRequester(server, phone);
  for (const mode of ['lost', 'matched', 'mismatch']) {
    outgoing = { started: Promise.withResolvers(), response: Promise.withResolvers() };
    const run = await request('/api/run', { consent: true, replayIds: [id] });
    const nonce = await outgoing.started.promise;
    assert.equal(run.status, 202);
    const client = await connectRelay(server, signature, t);
    const frames = [];
    client.on('message', data => {
      const frame = JSON.parse(String(data));
      frames.push(frame);
      if (frame.type === 'text') client.send(JSON.stringify({ type: 'prompt', voicePrompt: 'It opens at nine.', last: true }));
      if (frame.type === 'end') client.close(1000);
    });
    const closed = once(client, 'close', { signal: AbortSignal.timeout(1000) });
    client.send(JSON.stringify({ type: 'setup', accountSid: account, callSid: sid, customParameters: { nonce } }));
    try {
      await setImmediate();
      assert.deepEqual(frames, []);
      assert.equal((await request(`/api/run?id=${run.body.id}`)).body.state, 'running');
    } finally {
      if (mode === 'lost') outgoing.response.reject(new TypeError('synthetic lost response'));
      else outgoing.response.resolve(Response.json({ sid: mode === 'matched' ? sid : otherSid }, { status: 201 }));
    }
    const [result] = await completed(request, run.body.id, mode === 'mismatch' ? 'stopped' : 'completed');
    await closed;
    if (mode === 'matched') {
      assert.equal(result.status, 'scored');
      assert.equal(result.result.passed, true);
      assert.deepEqual(frames.map(frame => frame.type), ['text', 'end']);
    } else {
      if (mode === 'lost') {
        assert.equal(result.status, 'call_creation_unconfirmed');
        assert.equal(result.cleanupConfirmed, true);
        assert.equal(result.callSid, sid);
        assert.equal(result.providerStatus, 'completed');
      } else {
        assert.equal(result.status, 'relay_identity_mismatch');
        assert.equal(result.cleanupConfirmed, false);
      }
      assert.deepEqual(frames, []);
    }
  }
  assert.equal(cleanupCount, 1);
  assert.equal((await request('/api/run', { consent: true, replayIds: [id] })).status, 409);
});
