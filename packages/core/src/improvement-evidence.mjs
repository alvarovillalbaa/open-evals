import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { improvementCallCeiling, validateImprovementPlan } from './improvement-plan.mjs';
import { runImprovement } from './improvement-run.mjs';

const portableSchema = 'open-evals-improvement-artifact-v1';
const executionSchema = 'open-evals-improvement-artifact-v2';
const selectionSchema = 'open-evals-improvement-selection-v1';
const executionSelectionSchema = 'open-evals-improvement-selection-v2';
export const isImprovementArtifact = value => [portableSchema, executionSchema].includes(value?.schema);
const isExecutionId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isCampaign = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(value);
const isReceiptId = value => typeof value === 'string' && /^[!-~]{1,200}$/.test(value);
const fits = (value, maximum) => Buffer.byteLength(JSON.stringify(value)) <= maximum;

export function improvementBinding(campaignId, plan, driverSha256) {
  if (!isCampaign(campaignId) || !isSha(driverSha256) || ![6, 7, 8, 9, 10, 11, 12, 13, 14, 15].includes(plan?.version) || !fits(plan, 512 * 1024)) {
    throw new Error('Provide a campaign ID, runtime pin, and bounded improvement plan from versions 6–15');
  }
  validateImprovementPlan(plan);
  const maxCalls = improvementCallCeiling(plan);
  if (maxCalls > 256) throw new Error('An improvement campaign can make at most 256 logical calls');
  const reference = { campaignId, driverSha256, planSha256: hash(plan), model: plan.model,
    budgetMicrousd: plan.budgetMicrousd, maxCalls };
  return { ...reference, bindingFingerprint: hash(reference) };
}

function fields(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function readImprovementRequest(value) {
  const keys = ['campaignId', 'bindingFingerprint'];
  if (value?.executionId !== undefined) keys.push('executionId');
  if (!fields(value, keys) || (keys.length === 3 && !isExecutionId(value.executionId)) ||
      !isCampaign(value.campaignId) || !isSha(value.bindingFingerprint)) {
    throw new Error('Invalid improvement request');
  }
  return { campaignId: value.campaignId, bindingFingerprint: value.bindingFingerprint,
    ...(keys.length === 3 ? { executionId: value.executionId } : {}) };
}

function createLedger(reference) {
  const { model, budgetMicrousd, maxCalls } = reference;
  const events = [];
  const reservations = new Map();
  const responses = new Set();
  let liability = 0;
  return {
    events,
    get liability() { return liability; },
    record(event) {
      const { type, id, liability: reported } = event;
      if (events.length >= maxCalls * 8 || event.model !== model || !isReceiptId(id)) {
        throw new Error('Invalid improvement budget receipt');
      }
      if (type === 'provider-reservation') {
        const { amount } = event;
        if (!Number.isSafeInteger(amount) || amount <= 0 || reservations.has(id) ||
            liability + amount !== reported || reported > budgetMicrousd) {
          throw new Error('Invalid improvement budget reservation');
        }
        reservations.set(id, amount);
        events.push({ type, id, model, amount, liability: reported });
      } else {
        const amount = reservations.get(id);
        const { responseId, estimatedMicrousd } = event;
        if (type !== 'provider-usage' || !amount || !isReceiptId(responseId) || responses.has(responseId) ||
            !Number.isSafeInteger(estimatedMicrousd) || estimatedMicrousd < 0 ||
            liability - amount + estimatedMicrousd !== reported || reported > budgetMicrousd) {
          throw new Error('Invalid improvement usage receipt');
        }
        reservations.set(id, null);
        responses.add(responseId);
        events.push({ type, id, model, responseId, estimatedMicrousd, liability: reported });
      }
      liability = reported;
    },
    confirm(calls) {
      const ids = new Set(calls.map(call => call.requestId));
      if (ids.size !== calls.length || [...ids].some(id => !responses.has(id)) ||
          [...reservations.values()].some(amount => amount !== null)) {
        throw new Error('Improvement run has incomplete provider evidence');
      }
    },
  };
}

function callKey({ role, instructions, input, maxOutputTokens }) {
  return hash({ role, instructions, input, maxOutputTokens });
}

function readReply({ text, requestId }) {
  if (typeof text !== 'string' || !fits(text, 8 * 1024) || !isReceiptId(requestId)) {
    throw new Error('Invalid or oversized improvement response');
  }
  return { text, requestId };
}

function readCallReceipt(call) {
  if (!fields(call, ['callSha256', 'text', 'requestId']) || !isSha(call.callSha256)) {
    throw new Error('Invalid improvement call receipt');
  }
  return readReply(call);
}

export class ImprovementHoldoutPrefixError extends Error {}

async function abortable(work, signal) {
  const { promise, reject } = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) abort();
    return await Promise.race([work, promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export async function runImprovementArtifact({ plan, reference, openaiRuntime, gepaEngine, tpeEngine, smacEngine }, request,
  { signal, invoke, beforeHoldout, selectionOnly = false, retainedSelection, holdoutPrefix, replayHoldoutPrefix = false } = {}) {
  const retained = retainedSelection ? readImprovementEvidence(retainedSelection, { selectionOnly: true }) : null;
  if (retained && (selectionOnly || !isDeepStrictEqual(reference, retained.reference) ||
      !isDeepStrictEqual(request.executionId ? request : null, retained.request))) {
    throw new Error('Improvement selection differs from the execution binding');
  }
  const ledger = createLedger(reference);
  for (const event of retainedSelection?.accounting ?? []) ledger.record(event);
  const selectionLiability = ledger.liability;
  const selectionAccountingCount = ledger.events.length;
  const calls = [...(retainedSelection?.calls ?? [])];
  const selectionCallCount = calls.length;
  let holdoutOffset = 0;
  if (holdoutPrefix) {
    try {
      if (!retained || !Array.isArray(holdoutPrefix.calls) || !Array.isArray(holdoutPrefix.accounting) ||
          holdoutPrefix.calls.length > 2 * plan.datasets.holdout.length ||
          selectionCallCount + holdoutPrefix.calls.length > reference.maxCalls ||
          selectionAccountingCount + holdoutPrefix.accounting.length > reference.maxCalls * 8) {
        throw new Error('Invalid holdout prefix size');
      }
      holdoutPrefix.calls.forEach(readCallReceipt);
      for (const event of holdoutPrefix.accounting) ledger.record(event);
      if (!isDeepStrictEqual(holdoutPrefix.accounting, ledger.events.slice(selectionAccountingCount))) {
        throw new Error('Holdout accounting fields differ');
      }
      calls.push(...holdoutPrefix.calls);
      ledger.confirm(calls);
    } catch (error) {
      throw new ImprovementHoldoutPrefixError('Invalid retained holdout receipts', { cause: error });
    }
  }
  const priorLiability = ledger.liability;
  const pause = Symbol('holdout step complete');
  const priorCallCount = calls.length;
  let replaying = Boolean(retained);
  let runtime;
  const result = await runImprovement(plan, {
    signal, selectionOnly, priorLiability, append: async () => {}, gepaEngine, tpeEngine, smacEngine,
    gepaTrace: retained ? retainedSelection.result?.gepa?.trace ?? null : undefined,
    tpeTrace: retained ? retainedSelection.result?.tpe?.trace ?? null : undefined,
    smacTrace: retained ? retainedSelection.result?.smac?.trace ?? null : undefined,
    async beforeHoldout(selected) {
      if (retained) {
        retained.confirmConsumed();
        if (!isDeepStrictEqual({ ...selected, liabilityMicrousd: selectionLiability }, retainedSelection.result)) {
          throw new Error('Improvement selection differs from replay');
        }
      }
      replaying = false;
      await beforeHoldout?.();
    },
    runtime: {
      get liabilityMicrousd() { return runtime?.liabilityMicrousd ?? 0; },
      async call(args) {
        if (replaying) return retained.reply(args);
        if (holdoutPrefix) {
          if (holdoutOffset < holdoutPrefix.calls.length) {
            const receipt = holdoutPrefix.calls[holdoutOffset++];
            if (receipt.callSha256 !== callKey(args)) {
              throw new ImprovementHoldoutPrefixError('Retained reply does not match the next holdout call');
            }
            return readReply(receipt);
          }
          if (replayHoldoutPrefix || calls.length > priorCallCount) throw pause;
        }
        if (calls.length >= reference.maxCalls) throw new Error('Improvement call limit exceeded');
        if (!runtime) {
          const remaining = plan.budgetMicrousd - priorLiability;
          if (remaining <= 0) throw new Error('Improvement holdout budget is exhausted');
          runtime = openaiRuntime({ model: plan.model, budgetMicrousd: remaining, async append(event) {
            if (event.type !== 'provider-reservation' && event.type !== 'provider-usage') return;
            const id = holdoutPrefix ? ['holdout-step', holdoutOffset, event.id] : ['holdout', event.id];
            ledger.record(retained ? { ...event, id: hash(id), liability: priorLiability + event.liability } : event);
          } });
        }
        const receipt = { callSha256: callKey(args) };
        calls.push(receipt);
        const providerCall = { ...args, input: structuredClone(args.input) };
        const work = invoke ? invoke(value => runtime.call(value), providerCall) : runtime.call(providerCall);
        const output = readReply(await abortable(work, args.signal));
        Object.assign(receipt, output);
        return output;
      },
    },
  }).catch(error => {
    if (error === pause) return null;
    throw error;
  });
  ledger.confirm(calls);
  if (holdoutPrefix && holdoutOffset !== holdoutPrefix.calls.length) {
    throw new ImprovementHoldoutPrefixError('Retained holdout evidence has unused replies');
  }
  if (result === null) {
    if ((runtime?.liabilityMicrousd ?? 0) + priorLiability !== ledger.liability) throw new Error('Holdout liability does not match receipts');
    return { calls: calls.slice(selectionCallCount), accounting: ledger.events.slice(selectionAccountingCount) };
  }
  if (result.liabilityMicrousd !== ledger.liability) throw new Error('Improvement liability does not match receipts');
  const schema = selectionOnly
    ? (request.executionId ? executionSelectionSchema : selectionSchema)
    : (request.executionId ? executionSchema : portableSchema);
  const record = { schema, ...(request.executionId ? { request } : {}), reference, plan, calls, accounting: ledger.events, result };
  return { ...record, fingerprint: hash(record) };
}

function readImprovementEvidence(artifact, { selectionOnly = false } = {}) {
  const keys = ['schema', 'reference', 'plan', 'calls', 'accounting', 'result', 'fingerprint'];
  const execution = artifact?.schema === executionSchema || artifact?.schema === executionSelectionSchema;
  if (execution) keys.push('request');
  if (!(selectionOnly ? [selectionSchema, executionSelectionSchema].includes(artifact?.schema) : isImprovementArtifact(artifact)) ||
      !fields(artifact, keys)) throw new Error('Invalid improvement artifact shape');
  const { fingerprint, ...record } = artifact;
  if (fingerprint !== hash(record)) throw new Error('Improvement artifact fingerprint differs');
  const reference = improvementBinding(record.reference.campaignId, record.plan, record.reference.driverSha256);
  const request = execution ? readImprovementRequest(record.request) : null;
  if (request && (!request.executionId || request.campaignId !== reference.campaignId ||
      request.bindingFingerprint !== reference.bindingFingerprint)) throw new Error('Improvement execution binding differs');
  if (!isDeepStrictEqual(record.reference, reference) || !Array.isArray(record.calls) ||
      record.calls.length > reference.maxCalls || !Array.isArray(record.accounting) ||
      record.accounting.length > reference.maxCalls * 8) throw new Error('Invalid improvement binding or receipts');
  const ledger = createLedger(reference);
  for (const event of record.accounting) ledger.record(event);
  if (!isDeepStrictEqual(ledger.events, record.accounting)) throw new Error('Accounting receipt fields differ');
  const byRequest = new Map();
  for (const call of record.calls) {
    const reply = readCallReceipt(call);
    if (!byRequest.has(call.callSha256)) byRequest.set(call.callSha256, []);
    byRequest.get(call.callSha256).push(reply);
  }
  ledger.confirm(record.calls);
  return {
    reference, request, fingerprint, liability: ledger.liability,
    reply(args) {
      const receipt = byRequest.get(callKey(args))?.shift();
      if (!receipt) throw new Error('Improvement evidence lacks a response for this call');
      return receipt;
    },
    confirmConsumed() {
      if ([...byRequest.values()].some(queue => queue.length)) throw new Error('Improvement evidence has unused responses');
    },
  };
}

async function replayEvidence(artifact, selectionOnly) {
  const evidence = readImprovementEvidence(artifact, { selectionOnly });
  const result = await runImprovement(artifact.plan, { selectionOnly, append: async () => {},
    gepaTrace: artifact.result?.gepa?.trace ?? null, tpeTrace: artifact.result?.tpe?.trace ?? null,
    smacTrace: artifact.result?.smac?.trace ?? null, runtime: {
    liabilityMicrousd: evidence.liability,
    call: evidence.reply,
  } });
  evidence.confirmConsumed();
  if (!isDeepStrictEqual(result, artifact.result)) throw new Error('Improvement result differs from replay');
  const { reference, request, fingerprint } = evidence;
  return { reference, request, improved: result.improved, fingerprint };
}

export const replayImprovementArtifact = artifact => replayEvidence(artifact, false);
export const replayImprovementSelection = selection => replayEvidence(selection, true);
