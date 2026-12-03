import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { isCriterionJudgeProtocol, readCouncilMembers, readScenarios } from '../../../../packages/core/src/scenario-run.ts';
import { buildScenarioCampaignPlan, executeScenarioCampaign } from '../scenario/campaign.mjs';
import { scenarioComparisonOperations } from '../../../../packages/core/src/scenario-campaign-comparison.mjs';
import { buildScenarioCampaignArtifact, isScenarioArtifact, isScenarioCampaignId as isId, projectScenarioCalibrationCase, projectScenarioCalibrationReview,
  projectScenarioFailureCase, projectScenarioFailures, readScenarioCampaignRequest, replayPinnedScenarioArchive,
  replayScenarioCampaignArtifact, SCENARIO_CAMPAIGN_ARTIFACT_BYTES, scenarioReference }
  from '../../../../packages/core/src/scenario-campaign-artifact.mjs';
import { fingerprintScenarioCliArchive, fingerprintScenarioCliRecovery, importScenarioCliArchive, importScenarioCliRecovery,
  isScenarioCliImport, SCENARIO_CAMPAIGN_MAX_ATTEMPTS }
  from '../../../../packages/core/src/scenario-campaign-import.mjs';
import { gatewayModels } from '../scenario/gateway.mjs';
import { loadScenarioTargetDriver, readScenarioTargetFiles, scenarioTargetIdentity, validateScenarioTargetConfig } from '../scenario/targets.mjs';
import { verifyCampaignPlan } from '../../../../packages/core/src/scenario-campaign-replay.mjs';
import { scenarioRuntimeId } from '../../../../packages/core/src/scenario-runtime.mjs';
import { SystemWorkerError, fields, parseSystemJson, readDriverFileBinding, readFileBytes, reserveDriverImports } from './registry.mjs';

export { isScenarioArtifact, isScenarioCliImport };
export const SCENARIO_ARCHIVE_REQUEST_BYTES = SCENARIO_CAMPAIGN_ARTIFACT_BYTES + 1024;

const digest = value => createHash('sha256').update(value).digest('hex');
const hash = value => digest(JSON.stringify(value));
const key = (campaignId, fingerprint) => JSON.stringify([campaignId, fingerprint]);

async function readEntry(entry, directory) {
  if (!fields(entry, ['campaignId', 'plan', 'runtime', 'concurrency']) || typeof entry.plan !== 'string' || !entry.plan.trim()) {
    throw new Error('Use a sealed plan file, runtime module or null, and concurrency per scenario campaign');
  }
  const plan = parseSystemJson(await readFileBytes(resolve(directory, entry.plan), 512 * 1024));
  const reference = scenarioReference(entry.campaignId, plan?.sha256, entry.concurrency);
  const seal = plan.seal;
  verifyCampaignPlan(plan);
  if (!seal || !isId(seal.judgeModel) ||
      !Array.isArray(seal.requested) || !seal.requested.length || !seal.requested.every(isId) ||
      new Set(seal.requested).size !== seal.requested.length || typeof seal.calibrate !== 'boolean' ||
      typeof seal.targetInstructions !== 'string' || !seal.targetInstructions.trim() ||
      !Number.isSafeInteger(seal.reservationBudgetMicrousd) || seal.reservationBudgetMicrousd < 1 ||
      (seal.judgeProtocol !== undefined && !isCriterionJudgeProtocol(seal.judgeProtocol))) {
    throw new Error('Invalid sealed scenario campaign settings');
  }
  const scenarios = readScenarios({ scenarios: seal.scenarios });
  const council = seal.council === undefined ? [] : readCouncilMembers(seal.council);
  const externalTarget = seal.externalTarget === null ? null : validateScenarioTargetConfig(seal.externalTarget);
  if (externalTarget && !isDeepStrictEqual(seal.requested, [scenarioTargetIdentity(externalTarget)])) {
    throw new Error('External target must match the single sealed target identity');
  }
  const targetFiles = externalTarget
    ? await readScenarioTargetFiles(externalTarget, directory, seal.externalTargetModuleSha256) : undefined;
  const { runtimeId, maxTargetOutput } = seal;
  let runtime, runtimeFiles;
  if (runtimeId === 'gateway-chat-completions') {
    const modelTargets = externalTarget ? [] : seal.requested;
    if (entry.runtime !== null || seal.runtimeModuleSha256 !== null ||
        ![...modelTargets, seal.judgeModel, ...Object.values(seal.stageModels ?? {}), ...council.map(member => member.model)]
          .every(model => gatewayModels.has(model))) {
      throw new Error('Gateway campaigns require registered Gateway model IDs');
    }
  } else {
    if (!['openaiRuntime', 'eveRuntime', scenarioRuntimeId].includes(runtimeId)) throw new Error('Unsupported scenario campaign runtime');
    const descriptor = typeof entry.runtime === 'string'
      ? { module: entry.runtime, sha256: seal.runtimeModuleSha256 } : entry.runtime;
    runtimeFiles = await readDriverFileBinding(directory, descriptor, entry.campaignId);
    if (runtimeFiles.fingerprint !== seal.runtimeModuleSha256) {
      throw new Error('Scenario runtime file binding differs from the sealed plan');
    }
    reserveDriverImports([runtimeFiles]);
    runtime = await import(pathToFileURL(runtimeFiles.module).href);
    if (typeof runtime[runtimeId] !== 'function') throw new Error(`Export ${runtimeId} from the pinned scenario module`);
  }
  if (maxTargetOutput !== undefined && (externalTarget || runtime || !Number.isSafeInteger(maxTargetOutput) ||
      maxTargetOutput < 1 || maxTargetOutput > 8192)) throw new Error('Invalid direct Gateway target output cap');
  const compiled = buildScenarioCampaignPlan({ ...seal, scenarios, externalTarget, council,
    eveSessionReservationMicrousd: runtime?.eveSessionReservationMicrousd, runtimeCallReservations: runtime?.scenarioCallReservations,
    runtimeJudgeMode: runtime?.scenarioJudgeMode, runtimeDecisionsJudge: runtime?.scenarioDecisionsJudge });
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(compiled)), plan) || compiled.maxStageInvocations > 256 ||
      (compiled.maxExternalNodeCalls ?? 0) + (compiled.maxExternalJudgeCalls ?? 0) > 256 ||
      (compiled.worstCaseRuntimeMicrousd ?? compiled.worstCaseEveMicrousd ?? 0) > compiled.reservationBudgetMicrousd) {
    throw new Error('Scenario plan differs from its compiled or bounded settings');
  }
  return { plan, reference, runtimeFiles, targetFiles, createRuntime: runtime?.[runtimeId],
    targetDriver: targetFiles ? await loadScenarioTargetDriver(externalTarget, targetFiles) : undefined };
}

export async function loadScenarioRegistry(path) {
  const manifest = parseSystemJson(await readFileBytes(path, 1024 * 1024));
  if (!fields(manifest, ['schema', 'campaigns']) || manifest.schema !== 'open-evals-scenario-registry-v1' ||
      !Array.isArray(manifest.campaigns) || manifest.campaigns.length < 1 || manifest.campaigns.length > 32) {
    throw new Error('Provide an open-evals-scenario-registry-v1 manifest with 1–32 campaigns');
  }
  const campaigns = new Map();
  for (const entry of manifest.campaigns) {
    const loaded = await readEntry(entry, dirname(path));
    const { campaignId, bindingFingerprint } = loaded.reference;
    const id = key(campaignId, bindingFingerprint);
    if (campaigns.has(id)) throw new Error('Duplicate scenario campaign binding');
    campaigns.set(id, loaded);
  }
  return {
    list: () => [...campaigns.values()].map(({ reference }) => ({ ...reference })),
    get(request) {
      const campaign = campaigns.get(key(request.campaignId, request.bindingFingerprint));
      if (!campaign) throw new SystemWorkerError(409, 'scenario_campaign_not_registered');
      return campaign;
    },
  };
}

export async function checkScenarioBindingFiles({ runtimeFiles, targetFiles }, signal) {
  try { await runtimeFiles?.verify(signal); }
  catch {
    signal?.throwIfAborted();
    throw new SystemWorkerError(409, 'scenario_runtime_files_changed');
  }
  try { await targetFiles?.verify(signal); }
  catch {
    signal?.throwIfAborted();
    throw new SystemWorkerError(409, 'scenario_target_files_changed');
  }
}

async function captureCampaign(binding, request, signal) {
  await checkScenarioBindingFiles(binding, signal);
  const { reference, createRuntime, targetDriver } = binding;
  const plan = structuredClone(binding.plan);
  const events = [];
  const limit = new AbortController();
  const runSignal = signal ? AbortSignal.any([signal, limit.signal]) : limit.signal;
  let bytes = 0;
  const { results } = await executeScenarioCampaign(plan, { createRuntime, targetDriver, signal: runSignal,
    concurrency: reference.concurrency, append(event) {
      runSignal.throwIfAborted();
      const encoded = JSON.stringify(event);
      bytes += Buffer.byteLength(encoded) + 1;
      if (bytes > 8 * 1024 * 1024) {
        limit.abort(new SystemWorkerError(422, 'scenario_campaign_journal_too_large'));
        runSignal.throwIfAborted();
      }
      events.push(JSON.parse(encoded));
    },
  });
  const artifact = await buildScenarioCampaignArtifact(request, reference, plan, events, results);
  if (Buffer.byteLength(JSON.stringify(artifact)) + 1 > SCENARIO_CAMPAIGN_ARTIFACT_BYTES) {
    throw new SystemWorkerError(422, 'scenario_campaign_artifact_too_large');
  }
  return artifact;
}

export async function executeScenarioArtifact(registry, raw, { signal, invoke } = {}) {
  let request;
  try { request = readScenarioCampaignRequest(raw); }
  catch { throw new SystemWorkerError(422, 'invalid_scenario_campaign_request'); }
  const binding = registry.get(request);
  signal?.throwIfAborted();
  const run = ({ signal }) => captureCampaign(binding, request, signal);
  if (!signal) return run({ signal });
  const { promise, reject } = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) abort();
    return await Promise.race([promise, invoke ? invoke(run, { signal }) : run({ signal })]);
  } finally { signal.removeEventListener('abort', abort); }
}

export async function executeScenarioComparison(operation, value) {
  try { return await scenarioComparisonOperations[operation](value); }
  catch { throw new SystemWorkerError(422, 'invalid_scenario_campaign_comparison'); }
}

export async function verifyScenarioArtifact(value, registry) {
  let verified;
  try { verified = await replayScenarioCampaignArtifact(value); }
  catch { throw new SystemWorkerError(422, 'invalid_scenario_campaign_artifact'); }
  const { request, fingerprint, summary } = verified;
  checkRegisteredPlan(registry, request, value.plan);
  return { verified: true, fingerprint, bindingFingerprint: request.bindingFingerprint, ...summary };
}

export async function readScenarioCliArchive(directory, pinFile) {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const pin = pinFile ? parseSystemJson(await readFileBytes(pinFile, 12 * 1024)) : undefined;
    const visited = new Set();
    const attempts = [];
    let remaining = SCENARIO_CAMPAIGN_ARTIFACT_BYTES;
    let root = await realpath(directory);
    async function read(name, optional = false) {
      try {
        const bytes = await readFileBytes(resolve(root, name), remaining);
        remaining -= bytes.length;
        return decoder.decode(bytes);
      } catch (error) {
        if (optional && error.code === 'ENOENT') return null;
        throw error;
      }
    }
    for (;;) {
      if (visited.has(root) || visited.size >= SCENARIO_CAMPAIGN_MAX_ATTEMPTS) throw new Error('Invalid scenario recovery lineage');
      visited.add(root);
      const plan = await read('plan.json');
      if (pinFile) {
        const approved = Array.isArray(pin?.attempts) ? pin.attempts.at(-1 - attempts.length)?.planFileSha256 :
          attempts.length === 0 ? pin?.planSha256 : undefined;
        if (digest(plan) !== approved) throw new Error('Scenario recovery plan differs from its retained pin');
      }
      const config = parseSystemJson(Buffer.from(plan));
      attempts.push({ plan, journal: await read('events.jsonl'), results: await read('results.json', true) });
      if (!Object.hasOwn(config, 'recovery')) break;
      const parent = config.recovery?.source;
      if (typeof parent !== 'string' || !parent.trim() || parent.includes('\0')) throw new Error('Invalid scenario recovery source');
      root = await realpath(resolve(root, parent));
    }
    if (attempts.length === 1) {
      return pinFile ? await importScenarioCliArchive(pin, attempts[0]) : fingerprintScenarioCliArchive(attempts[0]);
    }
    attempts.reverse();
    return pinFile ? await importScenarioCliRecovery(pin, attempts) : fingerprintScenarioCliRecovery(attempts);
  } catch {
    throw new SystemWorkerError(422, 'invalid_scenario_cli_archive');
  }
}

export async function verifyScenarioCliArtifact(value, expectedFingerprint = value?.fingerprint) {
  try {
    if (!isScenarioCliImport(value)) throw new Error('Use an imported CLI campaign');
    const { fingerprint, pin, summary } = await replayPinnedScenarioArchive(value, expectedFingerprint);
    return { verified: true, fingerprint, pin, ...summary };
  } catch { throw new SystemWorkerError(422, 'invalid_scenario_cli_artifact'); }
}

export function verifyScenarioCliArchiveRequest(value) {
  if (!fields(value, ['artifact', 'fingerprint'])) {
    throw new SystemWorkerError(422, 'invalid_scenario_cli_archive_request');
  }
  return verifyScenarioCliArtifact(value.artifact, value.fingerprint);
}

export function checkRegisteredPlan(registry, request, plan) {
  if (registry && !isDeepStrictEqual(registry.get(request).plan, plan)) {
    throw new SystemWorkerError(422, 'scenario_campaign_plan_not_registered');
  }
}

export async function projectScenarioFailureReport(value, registry, { reviewCase = false } = {}) {
  const keys = reviewCase ? ['artifact', 'fingerprint', 'runId'] : ['artifact', 'fingerprint'];
  if (!fields(value, keys)) {
    throw new SystemWorkerError(422, 'invalid_scenario_failure_request');
  }
  let report;
  try { report = await (reviewCase ? projectScenarioFailureCase : projectScenarioFailures)(value); }
  catch { throw new SystemWorkerError(422, 'invalid_scenario_failure_source'); }
  if (!isScenarioCliImport(value.artifact)) checkRegisteredPlan(registry, value.artifact.request, value.artifact.plan);
  return report;
}

export async function projectScenarioCalibration(value, registry) {
  const keys = ['artifact', 'fingerprint', 'runId', 'group'];
  if (value && Object.hasOwn(value, 'memberId')) keys.push('memberId');
  if (value && Object.hasOwn(value, 'policy')) keys.push('policy');
  if (value && Object.hasOwn(value, 'stage')) keys.push('stage');
  if (!fields(value, keys) || (keys.includes('memberId') && !isId(value.memberId)) ||
      (keys.includes('policy') && (value.policy !== true || keys.includes('memberId'))) ||
      (keys.includes('stage') && (keys.includes('memberId') || keys.includes('policy')))) {
    throw new SystemWorkerError(422, 'invalid_scenario_calibration_request');
  }
  if (registry && isScenarioCliImport(value.artifact)) {
    throw new SystemWorkerError(422, 'scenario_calibration_requires_registered_archive');
  }
  let result;
  try { result = await projectScenarioCalibrationCase(value.artifact, value); }
  catch { throw new SystemWorkerError(422, 'invalid_scenario_calibration_source'); }
  checkRegisteredPlan(registry, value.artifact.request, value.artifact.plan);
  return result;
}

export async function projectScenarioBlindReview(value) {
  if (!fields(value, ['artifact', 'fingerprint', 'runId'])) {
    throw new SystemWorkerError(422, 'invalid_scenario_calibration_review_request');
  }
  try { return await projectScenarioCalibrationReview(value.artifact, value); }
  catch { throw new SystemWorkerError(422, 'invalid_scenario_calibration_review_source'); }
}
