import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseJsonWithUniqueKeys } from './strict-json.ts';
import { caseKey, requireUndispatchedGraphCases, verifiedRecoveryCases, verifyCampaignCases, verifyCampaignPlan, verifyCampaignReservation,
  verifyCompleteCampaign } from './scenario-campaign-replay.mjs';

const importSchema = 'open-evals-scenario-campaign-import-v1';
const pinSchema = 'open-evals-scenario-campaign-source-pin-v1';
const recoverySchema = 'open-evals-scenario-campaign-import-v2';
const recoveryPinSchema = 'open-evals-scenario-campaign-source-pin-v2';
const files = ['plan', 'journal', 'results'];
const isSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const digest = value => createHash('sha256').update(value).digest('hex');
export const SCENARIO_CAMPAIGN_ARTIFACT_BYTES = 12 * 1024 * 1024;
export const SCENARIO_CAMPAIGN_MAX_ATTEMPTS = 32;

function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new Error('Invalid scenario CLI archive fields');
  }
  return value;
}

export function fingerprintScenarioCliArchive(value) {
  const sources = exact(value, files);
  let bytes = 0;
  const pin = { schema: pinSchema };
  for (const name of files) {
    if (typeof sources[name] !== 'string' || !sources[name].trim() || !sources[name].isWellFormed()) {
      throw new Error('Scenario CLI archive requires three nonempty UTF-8 files');
    }
    bytes += Buffer.byteLength(sources[name]);
    if (bytes > SCENARIO_CAMPAIGN_ARTIFACT_BYTES) throw new Error('Scenario CLI archive exceeds the source limit');
    pin[name + 'Sha256'] = digest(sources[name]);
  }
  return pin;
}

function parseAttempt(sources) {
  return {
    plan: parseJsonWithUniqueKeys(sources.plan),
    hasResults: sources.results !== null,
    results: sources.results === null ? null : parseJsonWithUniqueKeys(sources.results),
    events: sources.journal.trim().split('\n').filter(line => line.trim()).map(parseJsonWithUniqueKeys),
  };
}

function readSources(pin, sources) {
  exact(pin, ['schema', 'planSha256', 'journalSha256', 'resultsSha256']);
  if (pin.schema !== pinSchema || [pin.planSha256, pin.journalSha256, pin.resultsSha256].some(value => !isSha(value)) ||
      !isDeepStrictEqual(fingerprintScenarioCliArchive(sources), pin)) {
    throw new Error('Scenario CLI archive differs from the retained source pin');
  }
  return parseAttempt(sources);
}

export const isScenarioCliImport = value => value?.schema === importSchema || value?.schema === recoverySchema;

function sealImport(schema, pin, sources, summary) {
  const body = { schema, pin, sources, summary };
  const artifact = { ...body, fingerprint: digest(JSON.stringify(body)) };
  if (Buffer.byteLength(JSON.stringify(artifact)) + 1 > SCENARIO_CAMPAIGN_ARTIFACT_BYTES) {
    throw new Error('Imported scenario artifact exceeds the portable artifact limit');
  }
  return artifact;
}

export async function importScenarioCliArchive(pin, sources) {
  const { plan, results, events } = readSources(pin, sources);
  return sealImport(importSchema, pin, sources, await verifyCompleteCampaign(plan, results, events));
}

export function fingerprintScenarioCliRecovery(attempts) {
  if (!Array.isArray(attempts) || attempts.length < 2 || attempts.length > SCENARIO_CAMPAIGN_MAX_ATTEMPTS) {
    throw new Error('Invalid number of scenario recovery attempts');
  }
  let bytes = 0;
  function fingerprint(value, allowEmpty = false) {
    if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || !value.isWellFormed()) {
      throw new Error('Invalid scenario recovery source text');
    }
    bytes += Buffer.byteLength(value);
    if (bytes > SCENARIO_CAMPAIGN_ARTIFACT_BYTES) throw new Error('Scenario lineage exceeds the source limit');
    return digest(value);
  }
  return { schema: recoveryPinSchema, attempts: attempts.map(value => {
    const attempt = exact(value, files);
    return { planFileSha256: fingerprint(attempt.plan), journalSha256: fingerprint(attempt.journal, true),
      resultFileSha256: attempt.results === null ? null : fingerprint(attempt.results) };
  }) };
}

function attemptStarts(events, verified) {
  const active = new Map();
  for (const event of events) {
    if (event.type !== 'case-started') continue;
    const key = caseKey(event.model, event.scenarioId);
    if (active.has(key) || verified.get(key)) throw new Error('Recovery repeated an active or verified case');
    active.set(key, { runId: event.runId, model: event.model, scenarioId: event.scenarioId, status: 'infrastructure_error' });
  }
  return active;
}

async function readRecovery(pin, sources) {
  if (!isDeepStrictEqual(pin, fingerprintScenarioCliRecovery(sources))) {
    throw new Error('Scenario lineage differs from the retained source pin');
  }
  const attempts = sources.map(parseAttempt);
  const plan = attempts[0].plan;
  if (!plan?.seal || Object.hasOwn(plan, 'recovery') || !attempts.at(-1).hasResults) {
    throw new Error('Scenario lineage requires a sealed root and final results');
  }
  verifyCampaignPlan(plan);
  const planned = new Map(plan.targetModels.flatMap(model => plan.scenarios.map(scenario => [caseKey(model, scenario.id), scenario])));
  const events = [];
  let verified = new Map();
  let previous = [];
  let reused = 0;
  let reservedMicrousd = 0;
  for (const [index, attempt] of attempts.entries()) {
    if (index) {
      const { recovery, ...resolved } = attempt.plan;
      const { source, ...parent } = exact(recovery, ['source', 'planFileSha256', 'resultFileSha256', 'journalSha256']);
      if (typeof source !== 'string' || !source.trim() || source.includes('\0') ||
          !isDeepStrictEqual(parent, pin.attempts[index - 1]) || !isDeepStrictEqual(plan, resolved)) {
        throw new Error('Scenario recovery plan or parent receipt differs');
      }
    }
    const starts = attemptStarts(attempt.events, verified);
    requireUndispatchedGraphCases(plan, events, new Set(starts.keys()));
    const runIds = new Set([...starts.values()].map(row => row.runId));
    if (attempt.events.some(event => Object.hasOwn(event, 'runId') && !runIds.has(event.runId))) {
      throw new Error('Scenario recovery journal references another attempt');
    }
    for (const event of attempt.events) events.push(event);
    if (!plan.seal.calibrate && attempt.events.some(event => event.type === 'judge-calibration')) {
      throw new Error('Unexpected calibration in a recovered attempt');
    }
    const finalized = attempt.hasResults;
    const original = finalized ? attempt.results :
      [...previous.filter(row => !starts.has(caseKey(row.model, row.scenarioId))), ...starts.values()];
    if (!Array.isArray(original) || original.some(row => !['scored', 'infrastructure_error'].includes(row?.status))) {
      throw new Error('Invalid scenario recovery results');
    }
    verifyCampaignCases(plan, original, events, finalized);
    reservedMicrousd = verifyCampaignReservation(plan, events);
    reused = 0;
    if (finalized) {
      for (const row of original) {
        const key = caseKey(row.model, row.scenarioId);
        if (starts.get(key)?.runId === row.runId) continue;
        if (!isDeepStrictEqual(verified.get(key), row)) throw new Error('Recovered score differs from its verified predecessor');
        reused++;
      }
    }
    verified = await verifiedRecoveryCases({ plan, original, events }, planned, true);
    if (finalized && original.some(row => {
      const scored = verified.get(caseKey(row.model, row.scenarioId));
      return row.status === 'scored' ? !isDeepStrictEqual(scored, row) : Boolean(scored);
    })) throw new Error('Recorded recovered judgment differs from replay');
    previous = original;
  }
  const summary = { planned: previous.length, scored: previous.filter(row => row.status === 'scored').length,
    reservedMicrousd, attempts: attempts.length, reused };
  return { plan, results: previous, events, summary };
}

export async function importScenarioCliRecovery(pin, sources) {
  const { summary } = await readRecovery(pin, sources);
  return sealImport(recoverySchema, pin, sources, summary);
}

export async function replayScenarioCliImport(value) {
  const { fingerprint, ...body } = exact(value, ['schema', 'pin', 'sources', 'summary', 'fingerprint']);
  if (!isScenarioCliImport(body) || !isSha(fingerprint) ||
      Buffer.byteLength(JSON.stringify(value)) > SCENARIO_CAMPAIGN_ARTIFACT_BYTES ||
      digest(JSON.stringify(body)) !== fingerprint) throw new Error('Invalid imported scenario artifact fingerprint');
  const source = body.schema === recoverySchema ? await readRecovery(body.pin, body.sources) : readSources(body.pin, body.sources);
  const summary = source.summary ?? await verifyCompleteCampaign(source.plan, source.results, source.events);
  if (!isDeepStrictEqual(summary, body.summary)) throw new Error('Imported scenario summary differs from replay');
  return { plan: source.plan, results: source.results, events: source.events, pin: body.pin, fingerprint, summary };
}
