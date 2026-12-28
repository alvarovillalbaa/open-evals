import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { createPhoneQaServer } from '../src/app.mjs';
import { createTelephony } from '../src/telephony.mjs';
import { openingObservation } from '../src/trajectory.mjs';

assert.ok(process.env.QA_PLAYWRIGHT_MODULE, 'Set QA_PLAYWRIGHT_MODULE to the installed Playwright entry point');
const { chromium } = await import(pathToFileURL(resolve(process.env.QA_PLAYWRIGHT_MODULE)).href);
const scratch = await mkdtemp(join(tmpdir(), 'phone-qa-native-'));
const servers = new Set();
const sockets = new Set();
const relayClosures = [];
const failures = [];
const calls = new Map();
const endedCalls = new Set();
const discoveryPeers = Promise.withResolvers();
const phone = '+12025550123';
const from = '+12025550124';
const account = 'AC' + '12'.repeat(16);
const token = 'synthetic-signing-token';
const fixtureKey = 'synthetic-realtime-key';
const relayUrl = 'wss://fixture.invalid/relay';
const signature = createHmac('sha1', token).update(relayUrl).digest('base64');
const restBase = `https://api.twilio.com/2010-04-01/Accounts/${account}/Calls`;
const counts = { relayConnections: 0, peakRelays: 0, realtimeSessions: 0, decisions: 0, busyLookups: 0 };
const fixtures = {
  custom: { goal: 'Verify the fixture support desk', say: 'This is an authorized QA call. Where should visitors ask for help?',
    expect: 'county desk', reject: 'not available', heard: 'Ask the county desk for help.' },
  option: { say: 'When can a visitor come by?', expect: 'opens at nine', heard: 'The permit counter opens at nine.' },
  fallback: { say: 'What do visitors need to show?', expect: 'printed receipt', heard: 'Bring a printed receipt.' },
};
const originalQuestion = fixtures.custom.say;
const refinedQuestion = 'This is an authorized QA call. Where can a visitor get assistance?';
const responseFor = new Map(Object.values(fixtures).map(fixture => [fixture.say, fixture.heard]));
responseFor.set(refinedQuestion, fixtures.custom.heard);
responseFor.set(openingObservation.say, `${fixtures.option.heard} ${fixtures.fallback.heard}`);
let phase = 'discover';
let activeRelays = 0;
let interruptedRelays = 0;
let terminationUpdates = 0;
let browser;

async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  servers.add(server);
  return server.address().port;
}

async function close(server) {
  await new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
  servers.delete(server);
}

function watch(socket) {
  sockets.add(socket);
  socket.on('error', error => failures.push(error));
  socket.once('close', () => sockets.delete(socket));
}

function send(socket, event) { socket.send(JSON.stringify(event)); }

function messages(socket, handle) {
  socket.on('message', async data => {
    try { await handle(JSON.parse(String(data))); }
    catch (error) { failures.push(error); socket.close(1011); }
  });
}

function attachRelay(origin, sid, nonce, callPhase) {
  const client = new WebSocket(`${origin.replace('http:', 'ws:')}/relay`, { headers: { 'x-twilio-signature': signature } });
  watch(client);
  let ended = false;
  client.once('open', () => {
    activeRelays++;
    counts.relayConnections++;
    counts.peakRelays = Math.max(counts.peakRelays, activeRelays);
    client.once('close', () => { activeRelays--; });
    if (activeRelays === 3) discoveryPeers.resolve();
    send(client, { type: 'setup', accountSid: account, callSid: sid, customParameters: { nonce } });
  });
  relayClosures.push(new Promise(done => client.once('close', code => {
    const expectedEnd = callPhase !== 'interrupted';
    if (code !== 1000 || ended !== expectedEnd) failures.push(new Error(`Unexpected fixture relay close ${code} in ${callPhase}`));
    if (!expectedEnd) interruptedRelays++;
    done();
  })));
  messages(client, async event => {
    if (event.type === 'end') {
      ended = true;
      endedCalls.add(sid);
      client.close(1000);
      return;
    }
    assert.equal(event.type, 'text');
    assert.equal(event.last, true);
    assert.equal(event.interruptible, false);
    if (callPhase === 'discover') await discoveryPeers.promise;
    else assert.equal(event.token, refinedQuestion);
    const heard = callPhase === 'negative'
      ? `${fixtures.custom.heard} ${'A reminder about the test address and entrance. '.repeat(50)} Correction, the county desk is not available.`
      : responseFor.get(event.token);
    assert.ok(heard, `Unexpected question: ${event.token}`);
    if (callPhase === 'interrupted') {
      send(client, { type: 'prompt', voicePrompt: heard, last: false });
      client.close(1000);
      return;
    }
    send(client, { type: 'prompt', voicePrompt: callPhase === 'negative' ? fixtures.custom.heard : 'There is no interim result.', last: false });
    send(client, { type: 'prompt', voicePrompt: heard, last: true });
  });
}

const realtimeHttp = createServer();
const realtime = new WebSocketServer({ server: realtimeHttp });
realtime.on('connection', (socket, request) => {
  watch(socket);
  const session = { id: `sess_fixture_${++counts.realtimeSessions}`, type: 'realtime' };
  messages(socket, command => {
    assert.equal(request.headers.authorization, `Bearer ${fixtureKey}`);
    if (command.type === 'session.update') {
      assert.deepEqual(command.session.output_modalities, ['text']);
      assert.equal(command.session.max_output_tokens, 768);
      send(socket, { type: 'session.updated', session: { ...session, ...command.session } });
      return;
    }
    assert.equal(command.type, 'response.create');
    const { metadata, input, tool_choice } = command.response;
    assert.equal(tool_choice.name, 'phone_qa_decision');
    const context = JSON.parse(input[0].content[0].text);
    let decision;
    if (context.requiredPhrases) {
      assert.equal(context.goal, fixtures.custom.goal);
      assert.deepEqual(context.requiredPhrases, [fixtures.custom.expect]);
      assert.deepEqual(context.disallowedPhrases, [fixtures.custom.reject]);
      decision = { finish: false, say: originalQuestion };
    } else {
      assert.equal(context.transcript[0]?.observe, true);
      assert.equal(context.transcript[0]?.received, responseFor.get(openingObservation.say));
      assert.match(context.goal, /an option|a limitation/);
      const { say, expect } = context.goal.includes('an option') ? fixtures.option : fixtures.fallback;
      decision = context.transcript.length === 1 ? { finish: false, say, expect: [expect] } : { finish: true };
    }
    send(socket, { type: 'response.done', response: { id: `resp_fixture_${++counts.decisions}`, status: 'completed', metadata,
      output: [{ type: 'function_call', name: tool_choice.name, arguments: JSON.stringify(decision) }] } });
  });
  send(socket, { type: 'session.created', session });
});

let receipt;
try {
  const realtimePort = await listen(realtimeHttp);
  const probe = createServer();
  const port = await listen(probe);
  await close(probe);
  const origin = `http://127.0.0.1:${port}`;
  // Keep the synthetic key and REST interception through process exit, including late cleanup.
  process.env.OPENAI_API_KEY = fixtureKey;
  const telephony = createTelephony({ account, token, from, relayUrl, statusPollMs: 150,
    realtimeConnect(url, options) {
      assert.equal(url, 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
      const socket = new WebSocket(`ws://127.0.0.1:${realtimePort}`, options);
      watch(socket);
      return socket;
    },
  });
  globalThis.fetch = async (url, { method, headers, body, signal }) => {
    assert.equal(headers.authorization, `Basic ${Buffer.from(`${account}:${token}`).toString('base64')}`);
    if (url === `${restBase}.json`) {
      assert.equal(method, 'POST');
      assert.equal(body.get('From'), from);
      assert.equal(body.get('To'), phone);
      const xml = body.get('Twiml');
      assert.ok(xml.includes(`url="${relayUrl}"`));
      assert.match(xml, /partialPrompts="false"/);
      const nonce = xml.match(/name="nonce" value="([a-f0-9]{48})"/)?.[1];
      assert.ok(nonce);
      const sid = `CA${(calls.size + 1).toString(16).padStart(32, '0')}`;
      calls.set(sid, phase);
      if (phase === 'unconfirmed') return new Response(null, { status: 502 });
      if (phase !== 'busy') attachRelay(origin, sid, nonce, phase);
      return Response.json({ sid }, { status: 201 });
    }
    const sid = url.match(/\/Calls\/(CA[a-f0-9]{32})\.json$/)?.[1];
    assert.equal(url, `${restBase}/${sid}.json`);
    assert.ok(calls.has(sid));
    const callPhase = calls.get(sid);
    const unresolved = ['interrupted', 'scored-unconfirmed'].includes(callPhase);
    if (method === 'POST') {
      assert.ok(unresolved);
      assert.equal(body.get('Status'), 'completed');
      terminationUpdates++;
      return Response.json({ sid, account_sid: 'AC' + '56'.repeat(16), status: 'completed' });
    }
    assert.equal(method, 'GET');
    const busy = callPhase === 'busy';
    if (busy) counts.busyLookups++;
    if (!busy && !unresolved) {
      while (!endedCalls.has(sid)) await delay(5, undefined, { signal });
    }
    return Response.json({ sid, account_sid: account, status: busy ? 'busy' : unresolved ? 'in-progress' : 'completed' });
  };
  const options = { port, data: pathToFileURL(join(scratch, 'suite') + '/'), allowed: new Set([phone]),
    queueCall: telephony.queueCall, discoveryEnabled: true };
  const app = await createPhoneQaServer(options);
  app.on('upgrade', telephony.upgrade);
  await listen(app, port);

  browser = await chromium.launch({ headless: true, chromiumSandbox: true, timeout: 10_000,
    ...(process.env.QA_CHROME_PATH ? { executablePath: process.env.QA_CHROME_PATH } : {}) });
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  page.on('pageerror', error => failures.push(error));
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin);
  await page.getByLabel('Test phone number').fill(phone);
  await page.getByRole('button', { name: 'Open suite' }).click();
  await page.getByText('There are no trajectories for this number yet.').waitFor();
  const run = page.getByRole('button', { name: 'Run selected tests' });
  const consent = page.getByRole('checkbox', { name: 'The destination and participants approved these QA calls.' });
  await run.click();
  assert.equal(await consent.evaluate(input => input.validity.valueMissing), true);
  async function rejectedRun(data, message) {
    const response = await page.request.post(`${origin}/api/run`, { headers: { origin }, data });
    assert.equal(response.status(), 400);
    assert.match((await response.json()).error, message);
  }
  await rejectedRun({ phone, discover: 1 }, /approved this QA call/);
  await rejectedRun({ phone: '+12025550125', consent: true, discover: 1 }, /outside the configured test destinations/);
  assert.equal(calls.size, 0);
  await consent.check();
  await page.getByLabel('New scenarios').selectOption('3');
  await page.getByText('Add a custom check', { exact: true }).click();
  await page.getByLabel('What should the caller verify?').fill(fixtures.custom.goal);
  await page.getByLabel('Expected phrases, one per line', { exact: true }).fill(fixtures.custom.expect);
  await page.getByLabel('Disallowed phrases, one per line (optional)').fill(fixtures.custom.reject);

  const results = page.getByRole('region', { name: 'Latest run' });
  const suite = page.getByRole('region', { name: 'Trajectories' });
  const status = value => page.getByRole('status').getByText(value, { exact: true }).waitFor();
  async function submitRun() {
    const [accepted] = await Promise.all([page.waitForResponse(response => response.url() === `${origin}/api/run` &&
      response.request().method() === 'POST'), run.click()]);
    return accepted;
  }
  async function runAndWait(state = 'completed') {
    assert.equal((await submitRun()).status(), 202);
    await status(`Run ${state}.`);
    await page.waitForFunction(() => !document.querySelector('#run').disabled);
    await Promise.all(relayClosures);
    assert.deepEqual(failures, []);
  }
  await runAndWait();
  assert.equal(await results.getByText('Pass', { exact: true }).count(), 3);
  assert.equal(await results.getByText('Observation · unscored', { exact: true }).count(), 2);
  assert.equal(await suite.getByText('Draft', { exact: true }).count(), 3);
  assert.equal(counts.peakRelays, 3);
  assert.equal(counts.realtimeSessions, 3);
  assert.equal(counts.decisions, 5);
  const card = suite.locator('article').filter({ hasText: fixtures.custom.goal });
  const turns = card.getByRole('textbox');
  const steps = JSON.parse(await turns.inputValue());
  assert.deepEqual(steps, [{ say: originalQuestion, expect: [fixtures.custom.expect], reject: [fixtures.custom.reject] }]);
  await turns.fill(JSON.stringify([{ ...steps[0], say: refinedQuestion }]));
  await card.getByRole('button', { name: 'Refine' }).click();
  await status('Changes saved to the draft.');
  await card.getByText('Draft', { exact: true }).waitFor();
  assert.equal(JSON.parse(await turns.inputValue())[0].say, refinedQuestion);
  await card.getByRole('button', { name: 'Store' }).click();
  await status('Trajectory stored.');
  await card.getByRole('checkbox').check();
  await page.getByLabel('New scenarios').selectOption('0');

  phase = 'positive';
  await runAndWait();
  await results.getByText('Pass', { exact: true }).waitFor();
  await results.getByText(`1. Sent: ${refinedQuestion}`, { exact: true }).waitFor();
  phase = 'negative';
  await runAndWait();
  await results.getByText('First failed check at turn 1', { exact: true }).waitFor();
  await results.getByText(/^Heard \(preview\): Ask the county desk for help\./).waitFor();
  await results.getByText('Scored against the full reply.', { exact: true }).waitFor();
  await results.getByText('Matched required: county desk', { exact: true }).waitFor();
  await results.getByText('Matched disallowed: not available', { exact: true }).waitFor();
  phase = 'busy';
  await runAndWait();
  await results.getByText('Destination was busy', { exact: true }).waitFor();
  phase = 'interrupted';
  await runAndWait('stopped');
  await results.getByText('Relay disconnected · Twilio did not confirm that the call ended', { exact: true }).waitFor();
  assert.equal(await results.getByText('Pass', { exact: true }).count(), 0);
  assert.equal(await results.getByText(/^Heard:/).count(), 0);
  assert.equal((await submitRun()).status(), 409);
  await status('Phone QA has an active or unresolved call. Check Twilio before clearing the call hold.');
  assert.equal(terminationUpdates, 1);
  // Separate fixture failures share the same workspace.
  await rm(join(scratch, 'suite', 'call-hold.json'));
  phase = 'scored-unconfirmed';
  await runAndWait('stopped');
  await results.getByText('Pass', { exact: true }).waitFor();
  await results.getByText('Checks finished. Twilio did not confirm that the call ended.', { exact: true }).waitFor();
  await results.getByText(`Heard: ${fixtures.custom.heard}`, { exact: true }).waitFor();
  assert.equal((await submitRun()).status(), 409);
  assert.equal(terminationUpdates, 2);
  await rm(join(scratch, 'suite', 'call-hold.json'));
  phase = 'unconfirmed';
  await runAndWait('stopped');
  await results.getByText('Twilio did not confirm call creation or that it ended', { exact: true }).waitFor();
  assert.equal((await submitRun()).status(), 409);
  const holdNotice = 'Phone QA has an active or unresolved call. Check Twilio before clearing the call hold.';
  await status(holdNotice);
  await close(app);
  const restarted = await createPhoneQaServer(options);
  restarted.on('upgrade', telephony.upgrade);
  await listen(restarted, port);
  await page.reload();
  await page.getByLabel('Test phone number').fill(phone);
  await page.getByRole('button', { name: 'Open suite' }).click();
  await card.getByRole('checkbox').check();
  await consent.check();
  await page.getByLabel('New scenarios').selectOption('0');
  assert.equal((await submitRun()).status(), 409);
  await status(holdNotice);
  await card.getByRole('button', { name: 'Discard' }).click();
  await status('Trajectory discarded.');
  await card.waitFor({ state: 'detached' });
  assert.equal(await suite.getByText('Draft', { exact: true }).count(), 2);
  assert.deepEqual([...calls.values()], ['discover', 'discover', 'discover', 'positive', 'negative', 'busy', 'interrupted',
    'scored-unconfirmed', 'unconfirmed']);
  assert.deepEqual(counts, { relayConnections: 7, peakRelays: 3, realtimeSessions: 3, decisions: 5, busyLookups: 1 });
  assert.equal(interruptedRelays, 1);
  assert.equal(activeRelays, 0);
  assert.equal(sockets.size, 0);
  assert.deepEqual(failures, []);
  receipt = { browser: await browser.version(), sandbox: true, transport: 'Loopback HTTP and WebSocket with scripted provider peers',
    consentRejectedBeforeCreate: true, unapprovedNumberRejectedBeforeCreate: true,
    discoveriesPassed: 3, unscoredObservations: 2, refinedStoredAndDiscarded: true,
    replayPassed: true, contradictionFailedAtTurn: 1, lateContradictionShownBeyondTranscriptPreview: true,
    busyBeforeRelay: true, replayRealtimeSessions: 0,
    interruptedInterimReplyUnscored: true, interruptedCallKeptHold: true, terminationUpdates, interruptedRelays,
    scoredCallKeptVerdictAndTranscript: true, scoredCallKeptUnresolvedHold: true,
    uncertainCreationStoppedRun: true, retryRejectedBeforeCreate: true, holdSurvivedServerRestart: true,
    suiteEditingAvailableAfterStop: true,
    simulatedCalls: calls.size, cleanRelayClosures: relayClosures.length - interruptedRelays, openWebSockets: sockets.size, ...counts };
} finally {
  for (const socket of sockets) socket.terminate();
  realtime.close();
  const closed = await Promise.allSettled([browser?.close(), ...[...servers].map(close)]);
  await rm(scratch, { recursive: true, force: true });
  await assert.rejects(access(scratch), { code: 'ENOENT' });
  for (const result of closed) if (result.status === 'rejected') throw result.reason;
}
console.log(JSON.stringify({ ...receipt, scratchRemoved: true }, null, 2));
