import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { criterionCitationSource, criterionJudgeInstructions, holisticJudgeInstructions, isCriterionJudgeProtocol,
  parseCriteriaVerdict, parseVerdict, passesScenario, readCouncilMembers, repeatJudge, scenarioJudgeEvidence,
  scenarioNavigatorInstructions, scenarioOpeningInstructions, scenarioPlannerInstructions, scenarioSimulatorView,
  scriptedOpeningIdentity, verifyCouncilRun } from './scenario-run.ts';
import { countSystemJudgments, verifySystemRun } from './system-run.ts';
import { readScenarioDecisionsJudge, recordedScenarioRuntimeSpend, scenarioRuntimeBudget,
  scenarioRuntimeId } from './scenario-runtime.mjs';
import { hasRealtimeReceipt, scenarioTargetIdentity, systemTargetReply, validateScenarioTargetConfig } from './scenario-target.mjs';
import { describeDriverFiles } from './driver-files.mjs';

const digest = input => createHash('sha256').update(input).digest('hex');
export const caseKey = (model, scenarioId) => JSON.stringify([model, scenarioId]);
export const scenarioRepeatabilitySealVersion = 3;

export function readScenarioStageModels(value) {
  const valid = model => typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(model);
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2 ||
      !Object.hasOwn(value, 'planner') || !Object.hasOwn(value, 'navigator') ||
      !valid(value.planner) || !valid(value.navigator)) throw new Error('Invalid planner or navigator model');
  return { planner: value.planner, navigator: value.navigator };
}

export function scenarioCalibrationPolicy({ calibrate, calibrationSettings }) {
  if (calibrationSettings === undefined) {
    return { attempts: calibrate ? 3 : 0, minimumAgreement: 1, maximumScoreRange: 10 };
  }
  if (calibrate !== true || !calibrationSettings || typeof calibrationSettings !== 'object' ||
      Object.keys(calibrationSettings).length !== 2 || !Object.hasOwn(calibrationSettings, 'attempts') ||
      !Object.hasOwn(calibrationSettings, 'maximumScoreStdDev')) {
    throw new Error('Set explicit repeatability settings with --calibrate');
  }
  const { attempts, maximumScoreStdDev } = calibrationSettings;
  if (!Number.isSafeInteger(attempts) || attempts < 5 || attempts > 20 ||
      !Number.isFinite(maximumScoreStdDev) || maximumScoreStdDev < 0 || maximumScoreStdDev > 50) {
    throw new Error('Choose 5–20 calibration attempts and a score standard deviation cap of 0–50');
  }
  return { attempts, minimumAgreement: 1, maximumScoreRange: 100, maximumScoreStdDev };
}

export function campaignModelInvocations({ scenarios, requested, judgeModel, stageModels, calibrate, calibrationSettings,
  council = [], externalTarget, decisionsJudge }) {
  const maxTurns = scenarios.reduce((sum, scenario) => sum + scenario.execution.max_user_turns, 0);
  const scriptedOpenings = scenarios.filter(scenario => scenario.simulator.scripted_opening !== undefined).length;
  const cases = scenarios.length * requested.length;
  const judgeCalls = cases * (1 + scenarioCalibrationPolicy({ calibrate, calibrationSettings }).attempts);
  const counts = new Map();
  const add = (model, calls) => {
    if (calls) counts.set(model, (counts.get(model) ?? 0) + calls);
  };
  add(judgeModel, judgeCalls);
  add(stageModels?.planner ?? judgeModel, cases);
  add(stageModels?.navigator ?? judgeModel, (maxTurns - scriptedOpenings) * requested.length);
  if (!externalTarget) for (const model of requested) add(model, maxTurns);
  for (const { model } of council) add(model, judgeCalls);
  if (decisionsJudge?.fallbackModel) add(decisionsJudge.fallbackModel, counts.get(decisionsJudge.model));
  return { counts, maxTurns, scriptedOpenings, maxCouncilMemberInvocations: judgeCalls * council.length };
}

export function campaignProviderModels(plan) {
  if (plan.seal?.version === 2 || plan.seal?.version === scenarioRepeatabilitySealVersion) {
    return new Set(campaignModelInvocations(plan.seal).counts.keys());
  }
  return new Set([...(plan.externalTarget ? [] : plan.targetModels), plan.judgeModel, ...(plan.council ?? []).map(member => member.model)]);
}

export function matchesScenarioStageModel(receipt, model) {
  return receipt.model === model && typeof receipt.provider === 'string' && Boolean(receipt.provider.trim()) &&
    typeof receipt.requestId === 'string' && Boolean(receipt.requestId.trim()) &&
    receipt.requestId.length <= 512;
}

function verifyStageModelPlan(plan, seal) {
  const stageModels = readScenarioStageModels(seal.stageModels);
  if (!isDeepStrictEqual(plan.stageModels, stageModels)) throw new Error('Archived stage models differ from the campaign seal');
  const decisionsJudge = readScenarioDecisionsJudge(seal.decisionsJudge, { ...seal, stageModels });
  if (!isDeepStrictEqual(decisionsJudge, seal.decisionsJudge) || !isDeepStrictEqual(plan.decisionsJudge, decisionsJudge)) {
    throw new Error('Archived Decisions judge differs from the campaign seal');
  }
  verifyInvocationLimits(plan, seal);
}

function verifyInvocationLimits(plan, seal) {
  const { counts } = campaignModelInvocations(seal);
  const invocations = [...counts.values()].reduce((sum, count) => sum + count, 0);
  if (!Number.isSafeInteger(invocations) || invocations < 1 || plan.maxStageInvocations !== invocations) {
    throw new Error('Archived stage invocation limit differs from the campaign seal');
  }
  if (plan.runtime === 'eveRuntime') {
    const perSession = seal.eveSessionReservationMicrousd;
    const expected = Object.fromEntries([...counts].map(([model, calls]) => [model, calls * perSession]));
    const total = invocations * perSession;
    if (!Number.isSafeInteger(perSession) || perSession <= 0 || !Number.isSafeInteger(total) ||
        !isDeepStrictEqual(seal.reservationByModel, expected) || !isDeepStrictEqual(plan.reservationByModel, expected) ||
        plan.worstCaseEveMicrousd !== total) throw new Error('Archived stage reservations differ from the campaign seal');
  } else if (plan.runtime === scenarioRuntimeId) {
    const expected = scenarioRuntimeBudget(seal.runtimeCallReservations, counts);
    if (typeof seal.runtimeModuleSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(seal.runtimeModuleSha256) ||
        !isDeepStrictEqual(seal.runtimeCallReservations, expected.runtimeCallReservations) ||
        !isDeepStrictEqual(seal.reservationByModel, expected.reservationByModel) ||
        !isDeepStrictEqual(plan.reservationByModel, expected.reservationByModel) ||
        plan.worstCaseRuntimeMicrousd !== expected.worstCaseRuntimeMicrousd) {
      throw new Error('Archived provider reservations differ from the campaign seal');
    }
  } else if (seal.eveSessionReservationMicrousd !== undefined || !isDeepStrictEqual(seal.reservationByModel, {})) {
    throw new Error('Unexpected Eve reservation in a campaign seal');
  }
}

export function verifyCampaignPlan(plan) {
  const { seal } = plan;
  const configuredRepeatability = seal?.version === scenarioRepeatabilitySealVersion;
  const hasStageModels = seal?.version === 2 || (configuredRepeatability && seal.stageModels !== undefined);
  if (plan.judgeProtocol !== seal?.judgeProtocol || (plan.judgeProtocol !== undefined &&
      !isCriterionJudgeProtocol(plan.judgeProtocol))) throw new Error('Archived judge protocol does not match the campaign seal');
  if (!isDeepStrictEqual(plan.council, seal?.council) || plan.maxCouncilMemberInvocations !== seal?.maxCouncilMemberInvocations ||
      (plan.council === undefined && plan.maxCouncilMemberInvocations !== undefined)) {
    throw new Error('Archived council does not match the campaign seal');
  }
  if (plan.externalTarget?.kind === 'system' && !seal?.externalTargetModuleSha256) {
    throw new Error('Archived system target requires a sealed graph and driver');
  }
  if (!isDeepStrictEqual(plan.calibrationSettings, seal?.calibrationSettings) ||
      configuredRepeatability !== (seal?.calibrationSettings !== undefined) ||
      (configuredRepeatability && seal.calibrationPolicy !== 'scenario-threshold-v1')) {
    throw new Error('Archived calibration settings differ from the campaign seal');
  }
  if ((plan.externalTarget?.driver !== undefined || seal?.externalTarget?.driver !== undefined) &&
      !seal?.externalTargetModuleSha256) {
    throw new Error('Archived target file binding requires a seal');
  }
  if (!hasStageModels && (Object.hasOwn(plan, 'stageModels') || Object.hasOwn(plan, 'decisionsJudge') ||
      (seal && (Object.hasOwn(seal, 'stageModels') || Object.hasOwn(seal, 'decisionsJudge'))))) {
    throw new Error('Independent stage models require a stage model seal');
  }
  if (plan.runtime === scenarioRuntimeId && !hasStageModels) throw new Error('A custom scenario runtime requires sealed stage models');
  if (seal === undefined) return;
  if (![1, 2, scenarioRepeatabilitySealVersion].includes(seal?.version) || digest(JSON.stringify(seal)) !== plan.sha256 ||
      !isDeepStrictEqual(plan.scenarios, seal.scenarios) ||
      !isDeepStrictEqual(plan.targetModels, seal.requested) ||
      !isDeepStrictEqual(plan.externalTarget ?? null, seal.externalTarget) ||
      plan.externalTargetModuleSha256 !== seal.externalTargetModuleSha256 ||
      plan.maxExternalNodeCalls !== seal.maxExternalNodeCalls ||
      plan.maxExternalJudgeCalls !== seal.maxExternalJudgeCalls ||
      plan.maxTargetOutput !== seal.maxTargetOutput ||
      plan.judgeModel !== seal.judgeModel || plan.judgeMode !== seal.judgeMode ||
      plan.targetInstructions !== seal.targetInstructions || plan.runtime !== seal.runtimeId ||
      plan.reservationBudgetMicrousd !== seal.reservationBudgetMicrousd) {
    throw new Error('Archived settings do not match the sealed campaign plan');
  }
  if (hasStageModels) verifyStageModelPlan(plan, seal);
  else if (configuredRepeatability) verifyInvocationLimits(plan, seal);
  if (seal.externalTargetModuleSha256 !== undefined) {
    const target = validateScenarioTargetConfig(seal.externalTarget);
    if (target.driver && (!isDeepStrictEqual(target.driver, seal.externalTarget.driver) ||
        describeDriverFiles(target.driver).fingerprint !== seal.externalTargetModuleSha256)) {
      throw new Error('Archived target file binding differs from the campaign seal');
    }
    const identity = scenarioTargetIdentity(target);
    const maxTurns = plan.scenarios.reduce((sum, scenario) => sum + scenario.execution.max_user_turns, 0);
    const maxNodeCalls = target.kind === 'system' ? maxTurns * target.plan.nodes.length : undefined;
    const maxJudgeCalls = target.kind === 'system' ? maxTurns * countSystemJudgments(target.plan) : 0;
    if (!/^[0-9a-f]{64}$/.test(seal.externalTargetModuleSha256) || !isDeepStrictEqual(plan.targetModels, [identity]) ||
        plan.maxExternalTargetTurns !== maxTurns || plan.maxExternalNodeCalls !== maxNodeCalls ||
        plan.maxExternalJudgeCalls !== (maxJudgeCalls || undefined)) {
      throw new Error('Archived target identity or turn limit does not match the sealed campaign plan');
    }
  }
  if (plan.council !== undefined) {
    const members = readCouncilMembers(plan.council);
    const invocations = members.length * plan.targetModels.length * plan.scenarios.length * (1 + scenarioCalibrationPolicy(seal).attempts);
    if (plan.maxCouncilMemberInvocations !== invocations) throw new Error('Archived council invocation limit differs from its plan');
    if (plan.runtime === 'eveRuntime' && (!isDeepStrictEqual(plan.reservationByModel, seal.reservationByModel) ||
        plan.worstCaseEveMicrousd !== Object.values(seal.reservationByModel).reduce((sum, value) => sum + value, 0))) {
      throw new Error('Archived council reservation differs from its plan');
    }
  }
}

export function verifyCampaignCases(plan, original, events, hasResults) {
  const planned = new Set(plan.targetModels.flatMap(model => plan.scenarios.map(scenario => caseKey(model, scenario.id))));
  const started = new Map();
  for (const event of events) {
    if (event.type !== 'case-started') continue;
    const key = caseKey(event.model, event.scenarioId);
    if (typeof event.runId !== 'string' || !event.runId || started.has(event.runId) || !planned.has(key)) {
      throw new Error('Archived case start does not match the sealed campaign plan');
    }
    started.set(event.runId, key);
  }
  const seen = new Set();
  for (const entry of original) {
    const key = caseKey(entry.model, entry.scenarioId);
    if (started.get(entry.runId) !== key || seen.has(key)) throw new Error('Archived result does not match a unique case start');
    seen.add(key);
  }
  if (hasResults && seen.size !== planned.size) throw new Error('Archived results do not cover the sealed campaign plan');
}

export function requireUndispatchedGraphCases(plan, events, pendingCases) {
  if (plan.externalTarget?.kind !== 'system' || !pendingCases.size) return;
  const previousRuns = new Set(events.filter(event => event.type === 'case-started' &&
    pendingCases.has(caseKey(event.model, event.scenarioId))).map(event => event.runId));
  if (events.some(event => event.type === 'invoked' && event.stage === 'target' && previousRuns.has(event.runId))) {
    throw new Error('A pending case already invoked its graph target and requires review');
  }
}

export function replayCampaign({ plan, original, events }, { verifyJudgeFailure = false } = {}) {
  const byRun = new Map();
  for (const event of events) {
    if (!event.runId) continue;
    if (!byRun.has(event.runId)) byRun.set(event.runId, []);
    byRun.get(event.runId).push(event);
  }
  return Promise.all(original.map(entry => replayCase(plan, entry, byRun.get(entry.runId) ?? [], verifyJudgeFailure)));
}

export async function replayScenarioJudgeFailure(plan, entry, events) {
  const replay = await replayCase(plan, entry, events.filter(event => event.runId === entry.runId), true);
  if (replay.replay !== 'verified_judge_failure') throw new Error('The campaign case has no verified judge failure');
  return replay.evidence;
}

export async function verifiedRecoveryCases(archive, planned, strictCalibration = false) {
  const runIds = new Set();
  const original = new Map(archive.original.map(entry => [entry.runId, entry]));
  const cases = new Map();
  for (const result of await replayCampaign(archive)) {
    const key = caseKey(result.model, result.scenarioId);
    if (!planned.has(key) || cases.has(key) || !result.runId || runIds.has(result.runId)) {
      throw new Error('Recovery archive contains an invalid or duplicate case');
    }
    cases.set(key, null);
    runIds.add(result.runId);
    if (result.replay !== 'verified') {
      if (result.status === 'scored') throw new Error('Recovery could not verify an archived score');
      continue;
    }
    if ((archive.plan.council || archive.plan.calibrationSettings || strictCalibration) && result.calibration?.replay === 'invalid_trace') {
      throw new Error(archive.plan.council ? 'Recovery could not verify an archived council calibration'
        : 'Recovery could not verify an archived judge calibration');
    }
    const scenarioHash = digest(JSON.stringify(planned.get(key)));
    const targetPromptHash = digest(JSON.stringify(archive.plan.targetInstructions));
    if (result.scenarioHash !== scenarioHash || result.targetPromptHash !== targetPromptHash) {
      throw new Error('Archived scenario or prompt hash differs from the sealed plan');
    }
    const recorded = original.get(result.runId);
    if (recorded.status === 'scored' && (recorded.passed !== result.passed ||
        !isDeepStrictEqual(recorded.verdict, result.verdict) || !isDeepStrictEqual(recorded.transcript, result.transcript))) {
      throw new Error('Recorded score differs from its replay');
    }
    const { replay, originalStatus, judgeRequestId, calibration, council, ...scored } = result;
    cases.set(key, scored);
  }
  return cases;
}

export function campaignSpend(plan, events) {
  const spend = plan.runtime === scenarioRuntimeId ? recordedScenarioRuntimeSpend(plan, events)
    : recordedSpend(events, plan.runtime, campaignProviderModels(plan));
  const reservedMicrousd = [...spend.values()].reduce((sum, value) => sum + value, 0);
  if (!Number.isSafeInteger(reservedMicrousd) || reservedMicrousd > plan.reservationBudgetMicrousd ||
      (plan.runtime === 'eveRuntime' && [...spend].some(([model, value]) => value > plan.seal.reservationByModel[model]))) {
    throw new Error('Campaign receipts exceed the sealed reservation');
  }
  return { spend, reservedMicrousd };
}

export function verifyCampaignReservation(plan, events) {
  return campaignSpend(plan, events).reservedMicrousd;
}

export async function verifyCompleteCampaign(plan, original, events) {
  if (!plan?.seal || plan.recovery || !Array.isArray(original) || !Array.isArray(events) ||
      original.some(item => !['scored', 'infrastructure_error'].includes(item?.status)) ||
      events.filter(event => event?.type === 'case-started').length !== original.length ||
      (!plan.seal.calibrate && events.some(event => event?.type === 'judge-calibration'))) {
    throw new Error('Provide one complete campaign archive');
  }
  verifyCampaignPlan(plan);
  verifyCampaignCases(plan, original, events, true);
  const reservedMicrousd = verifyCampaignReservation(plan, events);
  const replay = await replayCampaign({ plan, original, events });
  for (const [index, item] of replay.entries()) {
    const entry = original[index];
    const { replay, originalStatus, judgeRequestId, calibration, council, ...score } = item;
    const expected = replay === 'verified' ? score
      : { runId: entry.runId, model: entry.model, scenarioId: entry.scenarioId, status: 'infrastructure_error' };
    if (!isDeepStrictEqual(entry, expected) || calibration?.replay === 'invalid_trace' ||
        (plan.calibrationSettings && entry.status === 'scored' &&
          calibration?.replay !== 'verified' && calibration?.originalStatus !== 'infrastructure_error')) {
      throw new Error('Campaign judgment differs from replay');
    }
  }
  return { planned: original.length, scored: original.filter(item => item.status === 'scored').length, reservedMicrousd };
}

export function recordedSpend(events, runtime, models) {
  const direct = runtime === 'gateway-chat-completions';
  const reservations = new Map();
  const totals = new Map();
  const validMoney = value => Number.isSafeInteger(value) && value >= 0;
  function credit(model, amount) {
    const total = (totals.get(model) ?? 0) + amount;
    if (!models.has(model) || !validMoney(total)) throw new Error('Invalid model or cumulative reservation in recovery journal');
    totals.set(model, total);
  }
  for (const entry of events) {
    if (runtime === 'eveRuntime') {
      if (entry.type === 'eve-reservation') {
        if (!validMoney(entry.reserveMicrousd) || !entry.reserveMicrousd) throw new Error('Invalid Eve reservation in recovery journal');
        credit(entry.model, entry.reserveMicrousd);
      }
      continue;
    }
    const starts = direct ? entry.type === 'provider-usage' && Object.hasOwn(entry, 'reservedMicrousd') : entry.type === 'provider-reservation';
    const reconciles = entry.type === 'provider-usage' && Object.hasOwn(entry, 'estimatedMicrousd');
    if (!starts && !reconciles) continue;
    const id = direct ? entry.callId : entry.id;
    const amount = starts ? (direct ? entry.reservedMicrousd : entry.amount) : entry.estimatedMicrousd;
    if (typeof id !== 'string' || !id || !validMoney(amount)) throw new Error('Invalid provider accounting in recovery journal');
    if (starts) {
      if (!amount || reservations.has(id)) throw new Error('Duplicate or empty provider reservation');
      reservations.set(id, { model: entry.model, amount, settled: false });
      credit(entry.model, amount);
    } else {
      const reservation = reservations.get(id);
      if (!reservation || reservation.settled) throw new Error('Missing or duplicate provider reconciliation');
      reservation.settled = true;
      credit(reservation.model, amount - reservation.amount);
    }
  }
  return totals;
}

async function replayCase(plan, entry, recorded, verifyJudgeFailure = false) {
  const calibration = recorded.filter(event => event.type === 'judge-calibration');
  const run = recorded.filter(event => event.type !== 'judge-calibration' && event.type !== 'case-started');
  const scenario = plan.scenarios.find(item => item.id === entry.scenarioId);
  if (!scenario || (plan.council && calibration.length && !plan.seal.calibrate) ||
      !run.length || run.some((event, index) => event.sequence !== index + 1 || event.scenarioId !== scenario.id)) {
    return { ...entry, replay: 'invalid_trace' };
  }
  if (plan.seal) {
    const scenarioHash = digest(JSON.stringify(scenario));
    const targetPromptHash = digest(JSON.stringify(plan.targetInstructions));
    if (run.some(event => event.scenarioHash !== scenarioHash || event.targetPromptHash !== targetPromptHash)) {
      return { ...entry, replay: 'invalid_trace' };
    }
  }
  const systemTarget = plan.externalTarget?.kind === 'system' ? plan.externalTarget : null;
  const stages = [];
  for (let index = 0; index < run.length; index += 2) {
    const [invoked, completed] = run.slice(index, index + 2);
    const terminalSystemFailure = systemTarget && completed?.type === 'failed' && completed.stage === 'target' &&
      completed.systemRun && index + 2 === run.length;
    const terminalJudgeFailure = verifyJudgeFailure && plan.seal?.decisionsJudge && completed?.type === 'failed' &&
      completed.stage === 'judge' && index + 2 === run.length;
    if (invoked.type !== 'invoked' || (completed?.type !== 'completed' && !terminalSystemFailure && !terminalJudgeFailure) ||
        completed.stage !== invoked.stage ||
        completed.scenarioHash !== run[0].scenarioHash || completed.targetPromptHash !== run[0].targetPromptHash) {
      return { ...entry, replay: 'incomplete_trace' };
    }
    if (completed.systemRun !== undefined && (!systemTarget || completed.stage !== 'target')) {
      return { ...entry, replay: 'invalid_trace' };
    }
    if (completed.council !== undefined && (!plan.council || completed.stage !== 'judge')) {
      return { ...entry, replay: 'invalid_trace' };
    }
    stages.push({ invoked, completed });
  }
  const terminal = stages.at(-1);
  const failedTarget = terminal?.completed.type === 'failed' && terminal.completed.stage === 'target';
  if (stages[0]?.invoked.stage !== 'planner' || (!failedTarget && terminal?.invoked.stage !== 'judge')) {
    return { ...entry, replay: 'incomplete_trace' };
  }
  const planner = stages[0];
  const simulator = plan.stageModels ? scenarioSimulatorView(scenario) : null;
  if (plan.stageModels &&
      (!matchesScenarioStageModel(planner.completed, plan.stageModels.planner) ||
        planner.invoked.instructions !== scenarioPlannerInstructions || !isDeepStrictEqual(planner.invoked.input, simulator))) {
    return { ...entry, replay: 'invalid_trace' };
  }
  const transcript = [];
  const systemEvaluations = [];
  const targetResponseIds = new Set();
  let expected = 'navigator';
  const scriptedOpening = scenario.simulator.scripted_opening;
  for (const [index, { invoked, completed }] of stages.slice(1, failedTarget ? undefined : -1).entries()) {
    if (completed.stage !== expected) return { ...entry, replay: 'invalid_trace' };
    const fromFixture = completed.provider === scriptedOpeningIdentity.provider && completed.model === scriptedOpeningIdentity.model;
    const pinned = index === 0 && scriptedOpening !== undefined;
    if (fromFixture !== pinned || (pinned && (completed.output !== scriptedOpening || invoked.input?.message !== scriptedOpening || completed.requestId !== undefined)) ||
        ((plan.seal || (scriptedOpening && completed.stage === 'target')) && !pinned &&
          !isDeepStrictEqual(invoked.input?.transcript, transcript))) {
      return { ...entry, replay: 'invalid_trace' };
    }
    if (plan.stageModels) {
      if (completed.stage === 'target') {
        if (invoked.instructions !== plan.targetInstructions || !isDeepStrictEqual(invoked.input, { transcript }) ||
            (!plan.externalTarget && !matchesScenarioStageModel(completed, entry.model))) {
          return { ...entry, replay: 'invalid_trace' };
        }
      } else if (pinned) {
        if (invoked.instructions !== scenarioOpeningInstructions || !isDeepStrictEqual(invoked.input, { message: scriptedOpening })) {
          return { ...entry, replay: 'invalid_trace' };
        }
      } else if (invoked.instructions !== scenarioNavigatorInstructions ||
          !matchesScenarioStageModel(completed, plan.stageModels.navigator) ||
          !isDeepStrictEqual(invoked.input, { simulator, plan: planner.completed.output, transcript,
            turnsRemaining: scenario.execution.max_user_turns - transcript.length / 2 })) {
        return { ...entry, replay: 'invalid_trace' };
      }
    }
    if (completed.stage === 'target' && plan.externalTargetModuleSha256) {
      if (systemTarget) {
        if (invoked.instructions !== plan.targetInstructions || !isDeepStrictEqual(invoked.input, { transcript }) ||
            transcript.length > 2 * scenario.execution.max_user_turns) return { ...entry, replay: 'invalid_trace' };
        try {
          const systemRun = verifySystemRun(systemTarget.plan, invoked.input, completed.systemRun);
          if (systemRun.evaluation) systemEvaluations.push(systemRun.evaluation);
          let reply;
          try { reply = systemTargetReply(systemTarget, systemRun); } catch { /* The trace can prove a failed turn. */ }
          if (failedTarget && completed === terminal.completed && !reply && entry.status === 'infrastructure_error' && !calibration.length) {
            return { ...entry, replay: 'verified_failure', systemRunFingerprint: systemRun.fingerprint,
              ...(systemEvaluations.length ? { systemEvaluations } : {}) };
          }
          if (completed.type !== 'completed' || !reply || completed.model !== entry.model ||
              Object.entries(reply).some(([key, value]) => completed[key] !== value)) {
            return { ...entry, replay: 'invalid_trace' };
          }
        } catch {
          return { ...entry, replay: 'invalid_trace' };
        }
      } else {
        const realtime = plan.externalTarget.kind === 'openai-realtime';
        if (completed.model !== entry.model || completed.provider !== (realtime ? 'openai-realtime' : 'playwright') ||
            (realtime && (!hasRealtimeReceipt(completed) || targetResponseIds.has(completed.requestId)))) {
          return { ...entry, replay: 'invalid_trace' };
        }
        if (realtime) targetResponseIds.add(completed.requestId);
      }
    }
    if (completed.stage === 'navigator' && completed.output.trim() === '[END]') {
      if (index !== stages.length - 3) return { ...entry, replay: 'invalid_trace' };
      break;
    }
    transcript.push({ role: completed.stage === 'navigator' ? 'user' : 'assistant', content: completed.output });
    expected = expected === 'navigator' ? 'target' : 'navigator';
  }
  if (failedTarget) return { ...entry, replay: 'invalid_trace' };
  const judge = terminal;
  const { judgeProtocol } = plan;
  const judgeEvidence = scenarioJudgeEvidence(scenario, transcript, judgeProtocol);
  if (!transcript.length || expected !== 'navigator' || transcript.length > 2 * scenario.execution.max_user_turns ||
      JSON.stringify(judgeEvidence.transcript) !== JSON.stringify(judge.invoked.input?.transcript)) {
    return { ...entry, replay: 'invalid_trace' };
  }
  const criterionCount = judgeProtocol ? scenario.evaluation.success_criteria.length : undefined;
  if ((judgeProtocol || plan.council || plan.stageModels) &&
      (judge.invoked.instructions !== (judgeProtocol ? criterionJudgeInstructions[judgeProtocol] : holisticJudgeInstructions) ||
      !isDeepStrictEqual(judge.invoked.input, judgeEvidence))) {
    return { ...entry, replay: 'invalid_trace' };
  }
  if (judge.completed.type === 'failed') {
    if (entry.status === 'infrastructure_error' && !calibration.length &&
        judge.invoked.instructions === (judgeProtocol ? criterionJudgeInstructions[judgeProtocol] : holisticJudgeInstructions) &&
        isDeepStrictEqual(judge.invoked.input, judgeEvidence)) {
      return { ...entry, replay: 'verified_judge_failure', evidence: judgeEvidence };
    }
    return { ...entry, replay: 'invalid_trace' };
  }
  if (judge.completed.model !== plan.judgeModel || !judge.completed.requestId ||
      (plan.stageModels && !matchesScenarioStageModel(judge.completed, plan.judgeModel))) {
    return { ...entry, replay: 'invalid_trace' };
  }
  const citationSource = criterionCitationSource(judgeProtocol, transcript);
  const councilReceipts = new Set();
  let council;
  if (plan.council) {
    try {
      council = verifyCouncilRun(judge.completed.council, judge.invoked, judge.completed, plan.council, councilReceipts);
    } catch { return { ...entry, replay: 'invalid_trace' }; }
  }
  try {
    const verdict = criterionCount === undefined ? parseVerdict(judge.completed.output, transcript.length) :
      parseCriteriaVerdict(judge.completed.output, transcript.length, criterionCount, citationSource);
    const passed = passesScenario(verdict, scenario.evaluation.threshold) && systemEvaluations.every(item => item.passed);
    if (plan.seal && entry.status === 'scored' && (entry.passed !== passed ||
        !isDeepStrictEqual(entry.verdict, verdict) || !isDeepStrictEqual(entry.transcript, transcript) ||
        !isDeepStrictEqual(entry.systemEvaluations, systemEvaluations.length ? systemEvaluations : undefined))) {
      return { ...entry, replay: 'invalid_trace' };
    }
    const scenarioThreshold = plan.seal?.calibrationPolicy === 'scenario-threshold-v1' ? scenario.evaluation.threshold ?? 0 : undefined;
    const repeatability = scenarioCalibrationPolicy(plan.seal ?? { calibrate: true });
    const calibrationReplay = (plan.council || plan.calibrationSettings) && plan.seal.calibrate && !calibration.length ? { replay: 'incomplete' } :
      await replayCalibration(calibration, judge, repeatability, transcript.length, scenarioThreshold,
        criterionCount, citationSource, plan.council, councilReceipts);
    return { runId: entry.runId, model: entry.model, scenarioId: entry.scenarioId, status: 'scored', replay: 'verified',
      scenarioHash: run[0].scenarioHash, targetPromptHash: run[0].targetPromptHash, transcript, verdict,
      passed, ...(systemEvaluations.length ? { systemEvaluations } : {}),
      originalStatus: entry.status, judgeRequestId: judge.completed.requestId,
      ...(council ? { council } : {}), ...(calibrationReplay ? { calibration: calibrationReplay } : {}) };
  } catch {
    return { ...entry, replay: 'invalid_verdict' };
  }
}

export function scenarioCalibrationReceiptsMatch(trials, initial, attempts, distinctFromInitial) {
  return Array.isArray(trials) && trials.length === attempts && !trials.some(trial =>
    !trial || trial.model !== initial.model || trial.provider !== initial.provider || !trial.requestId ||
    (distinctFromInitial && trial.requestId === initial.requestId)) &&
    new Set(trials.map(trial => trial.requestId)).size === attempts;
}

async function replayCalibration(records, judge, repeatability, transcriptLength, scenarioThreshold, criterionCount, citationSource, council, receipts) {
  if (!records.length) return null;
  if (records.length !== 1) return { replay: 'invalid_trace' };
  const [record] = records;
  if (record.status !== 'completed') {
    if (repeatability.maximumScoreStdDev !== undefined && (record.status !== 'infrastructure_error' || record.calibration !== undefined)) {
      return { replay: 'invalid_trace' };
    }
    return { replay: 'incomplete', originalStatus: record.status };
  }
  const reference = record.calibration;
  if (!repeatability.attempts || !scenarioCalibrationReceiptsMatch(reference?.trials, judge.completed, repeatability.attempts,
    repeatability.maximumScoreStdDev !== undefined || criterionCount !== undefined)) return { replay: 'invalid_trace' };
  try {
    for (const trial of reference.trials) {
      if (council) verifyCouncilRun(trial.council, judge.invoked, trial, council, receipts);
      else if (trial.council !== undefined) return { replay: 'invalid_trace' };
    }
    let index = 0;
    const observed = await repeatJudge({ judge: async () => reference.trials[index++], instructions: judge.invoked.instructions,
      evidence: judge.invoked.input, transcriptLength, ...repeatability,
      scenarioThreshold, criterionCount, citationSource });
    if (!isDeepStrictEqual(observed, reference)) return { replay: 'invalid_trace' };
    return { replay: 'verified', stable: observed.stable, agreement: observed.agreement, scoreRange: observed.scoreRange,
      variance: observed.variance, humanAgreement: observed.humanAgreement,
      ...(observed.scoreStdDev === undefined ? {} : { scoreStdDev: observed.scoreStdDev, maximumScoreStdDev: observed.maximumScoreStdDev }),
      ...(scenarioThreshold === undefined ? {} : { scenarioThreshold }),
      ...(criterionCount === undefined ? {} : {
        inputMissingTrials: observed.inputMissingTrials, criterionAgreement: observed.criterionAgreement,
      }) };
  } catch { return { replay: 'invalid_trace' }; }
}
