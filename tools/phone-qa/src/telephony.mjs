import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { CallCreationUnconfirmed, readCallStatus, runRelaySocket, startCall, updateCallStatus, verifyRelaySignature } from './transports.mjs';
import { normalizeTrajectory } from './trajectory.mjs';

const terminalStatuses = new Set(['busy', 'canceled', 'completed', 'failed', 'no-answer']);

export function createTelephony({ account, token, from, relayUrl, realtimeConnect, statusPollMs = 4000 }) {
  const calls = new Map();
  const relay = new WebSocketServer({ noServer: true, maxPayload: 64_000 });

  async function watchCallStatus(call) {
    const { signal } = call.statusController;
    while (!signal.aborted) {
      await delay(statusPollMs, undefined, { signal, ref: false }).catch(() => {});
      if (signal.aborted) return;
      const providerStatus = await readCallStatus({ account, token, sid: call.sid, signal }).catch(() => undefined);
      if (signal.aborted) return;
      if (providerStatus) call.providerStatus = providerStatus;
      if (terminalStatuses.has(providerStatus)) {
        call.settle({ status: 'ended_before_relay', callSid: call.sid, providerStatus });
      }
    }
  }

  async function endUnsettledCall(call, sid, { readFirst } = {}) {
    const signal = AbortSignal.timeout(6000);
    const target = { account, token, sid, signal };
    if (readFirst) {
      const observed = await readCallStatus(target).catch(() => undefined);
      if (terminalStatuses.has(observed)) return observed;
      if (signal.aborted) return undefined;
    }
    const status = call.socket || call.providerStatus === 'in-progress' ? 'completed' : 'canceled';
    const updated = await updateCallStatus({ ...target, status }).catch(() => undefined);
    if (terminalStatuses.has(updated)) return updated;
    if (signal.aborted) return undefined;
    // A queued or ringing call can be answered while the cancellation is in flight.
    const observed = await readCallStatus(target).catch(() => undefined);
    if (terminalStatuses.has(observed)) return observed;
    if (status === 'canceled' && observed === 'in-progress' && !signal.aborted) {
      return updateCallStatus({ ...target, status: 'completed' }).catch(() => undefined);
    }
  }

  async function queueCall(phone, goal, trajectory, coverage, check) {
    const steps = trajectory === undefined ? undefined : normalizeTrajectory(trajectory);
    const nonce = randomBytes(24).toString('hex');
    const transcript = [];
    let complete;
    const result = new Promise(resolve => { complete = resolve; });
    function detach() {
      if (!calls.delete(nonce)) return false;
      clearTimeout(timer);
      call.statusController.abort();
      return true;
    }
    function finish(outcome) {
      if (outcome.status !== 'scored' && transcript.length) outcome = { ...outcome, transcript: transcript.slice() };
      complete(outcome);
    }
    function settle(outcome) {
      if (detach()) finish(outcome);
    }
    async function finishWithCleanup(outcome, sid) {
      const providerStatus = sid ? await endUnsettledCall(call, sid, { readFirst: outcome.status === 'scored' }) : undefined;
      const cleanupConfirmed = terminalStatuses.has(providerStatus);
      finish({ ...outcome, cleanupConfirmed, ...(sid ? { callSid: sid } : {}),
        ...(cleanupConfirmed ? { providerStatus } : {}) });
    }
    async function failRelay(error) {
      if (!detach()) return;
      call.socket.close(1000);
      await finishWithCleanup({ status: 'relay_failed', error: error.message }, call.sid);
    }
    async function scoreRelay(result) {
      if (!detach()) return;
      await finishWithCleanup({ status: 'scored', result }, call.sid);
    }
    const timer = setTimeout(async () => {
      if (!detach()) return;
      call.socket?.terminate();
      const sid = await creation.catch(() => call.sid);
      await finishWithCleanup({ status: 'transport_timeout' }, sid);
    }, 120_000);
    const call = { goal, trajectory: steps, coverage, check, transcript, settle, failRelay, scoreRelay, socket: null, sid: null, ready: null,
      statusController: new AbortController() };
    const creation = Promise.resolve().then(() => startCall({ account, token, from, to: phone, relayUrl, nonce }));
    call.ready = creation.then(sid => {
      if (calls.get(nonce) !== call) return false;
      if (call.sid && sid !== call.sid) {
        settle({ status: 'relay_identity_mismatch', cleanupConfirmed: false });
        call.socket?.terminate();
        return false;
      }
      call.sid = sid;
      if (!call.socket) void watchCallStatus(call);
      return true;
    }, async error => {
      if (!detach()) return false;
      call.socket?.terminate();
      if (error instanceof CallCreationUnconfirmed || call.sid) {
        await finishWithCleanup({ status: 'call_creation_unconfirmed', error: error.message }, call.sid);
      } else {
        finish({ status: 'call_creation_failed', error: error.message });
      }
      return false;
    });
    calls.set(nonce, call);
    return result;
  }

  function upgrade(request, socket, head) {
    if (request.url !== '/relay' || !calls.size || relay.clients.size >= 6) return socket.destroy();
    if (!verifyRelaySignature(request.headers['x-twilio-signature'], relayUrl, token)) return socket.destroy();
    relay.handleUpgrade(request, socket, head, client => {
      const timer = setTimeout(() => client.terminate(), 4500);
      client.on('error', () => {});
      client.once('message', async data => {
        clearTimeout(timer);
        let setup;
        try { setup = JSON.parse(String(data)); } catch { return client.terminate(); }
        const call = setup?.type === 'setup' && calls.get(setup.customParameters?.nonce);
        if (!call || call.socket || !/^CA[a-f0-9]{32}$/i.test(setup.callSid ?? '') || setup.accountSid !== account ||
            (call.sid && call.sid !== setup.callSid)) return client.terminate();
        call.sid = setup.callSid;
        call.socket = client;
        call.statusController.abort();
        if (!await call.ready || calls.get(setup.customParameters.nonce) !== call) return;
        let result;
        try { result = await runRelaySocket(client, call, { connect: realtimeConnect }); }
        catch (error) { return call.failRelay(error); }
        await call.scoreRelay(result);
      });
    });
  }

  return { queueCall, upgrade };
}
