import { createHash } from 'node:crypto';
import { councilJudge, criteriaJudgeProtocol, criterionCitationSource, repeatJudge, runScenario } from '../../../../packages/core/src/scenario-run.ts';
import { countSystemJudgments } from '../../../../packages/core/src/system-run.ts';
import { campaignModelInvocations, campaignProviderModels, matchesScenarioStageModel, readScenarioStageModels,
  scenarioCalibrationPolicy, scenarioCalibrationReceiptsMatch, scenarioRepeatabilitySealVersion }
  from '../../../../packages/core/src/scenario-campaign-replay.mjs';
import { agentTranscriptJudgeMode, readScenarioDecisionsJudge, scenarioCouncilHandoffType,
  scenarioDecisionsFallbackType, scenarioDecisionsReceiptType, scenarioDecisionsReply,
  scenarioEvidenceSha256, scenarioReservationType, scenarioRuntimeBudget, scenarioRuntimeId } from '../../../../packages/core/src/scenario-runtime.mjs';
import { caseKey } from './archive.mjs';
import { gateway } from './gateway.mjs';
import { loadScenarioTargetDriver, readScenarioTargetFiles, withScenarioTarget } from './targets.mjs';

export function buildScenarioCampaignPlan({ scenarios, requested, judgeModel, stageModels, targetInstructions, runtimeId,
  runtimeModuleSha256, externalTarget, externalTargetModuleSha256, maxTargetOutput, calibrate = false, calibrationSettings,
  judgeProtocol, council = [], reservationBudgetMicrousd, eveSessionReservationMicrousd, runtimeCallReservations,
  runtimeJudgeMode, runtimeDecisionsJudge }) {
  const customRuntime = runtimeId === scenarioRuntimeId;
  if (runtimeJudgeMode !== undefined && (!customRuntime || runtimeJudgeMode !== agentTranscriptJudgeMode)) {
    throw new Error('Unknown scenario runtime judge mode');
  }
  const roles = stageModels ?? (customRuntime ? { planner: judgeModel, navigator: judgeModel } : undefined);
  const independent = roles === undefined ? undefined : readScenarioStageModels(roles);
  const decisionsJudge = readScenarioDecisionsJudge(runtimeDecisionsJudge,
    { runtimeId, stageModels: independent, requested, judgeModel, council, externalTarget, judgeProtocol });
  const { counts, maxTurns, scriptedOpenings, maxCouncilMemberInvocations } = campaignModelInvocations({
    scenarios, requested, judgeModel, stageModels: independent, calibrate, calibrationSettings, council, externalTarget, decisionsJudge,
  });
  const judgeMode = runtimeId === 'openaiRuntime' || runtimeJudgeMode === agentTranscriptJudgeMode
    ? agentTranscriptJudgeMode : 'inline-evidence';
  const maxExternalJudgeCalls = externalTarget?.kind === 'system' ? maxTurns * countSystemJudgments(externalTarget.plan) : 0;
  const systemNodeLimit = externalTarget?.kind === 'system'
    ? { maxExternalNodeCalls: maxTurns * externalTarget.plan.nodes.length, ...(maxExternalJudgeCalls ? { maxExternalJudgeCalls } : {}) }
    : {};
  const councilPlan = council.length ? { council, maxCouncilMemberInvocations } : {};
  const runtimeBudget = customRuntime ? scenarioRuntimeBudget(runtimeCallReservations, counts) : undefined;
  let reservationByModel = {};
  if (runtimeId === 'eveRuntime') {
    const perSession = eveSessionReservationMicrousd;
    if (!Number.isSafeInteger(perSession) || perSession <= 0) throw new Error('The Eve runtime must declare a per-session reservation');
    reservationByModel = Object.fromEntries([...counts].map(([model, calls]) => [model, calls * perSession]));
  }
  if (runtimeBudget) reservationByModel = runtimeBudget.reservationByModel;
  const worstCaseEveMicrousd = Object.values(reservationByModel).reduce((sum, amount) => sum + amount, 0);
  const rolePlan = independent ? { stageModels: independent } : {};
  const calibrationPlan = calibrationSettings === undefined ? {} : { calibrationSettings };
  const version = calibrationSettings ? scenarioRepeatabilitySealVersion : independent ? 2 : 1;
  const seal = { version, scenarios, requested, judgeModel, ...rolePlan, targetInstructions,
    runtimeId, runtimeModuleSha256, judgeMode, externalTarget,
    ...(decisionsJudge ? { decisionsJudge } : {}),
    ...(runtimeBudget ? { runtimeCallReservations: runtimeBudget.runtimeCallReservations } : {}),
    ...((independent || calibrationSettings) && runtimeId === 'eveRuntime' ? { eveSessionReservationMicrousd } : {}),
    ...(externalTarget ? { externalTargetModuleSha256, ...systemNodeLimit } : {}),
    ...(maxTargetOutput === undefined ? {} : { maxTargetOutput }),
    calibrate: calibrate ?? false, ...(calibrate ? { calibrationPolicy: 'scenario-threshold-v1' } : {}),
    ...calibrationPlan,
    ...(judgeProtocol ? { judgeProtocol } : {}),
    ...councilPlan,
    reservationBudgetMicrousd, reservationByModel };
  const sha256 = createHash('sha256').update(JSON.stringify(seal)).digest('hex');
  const summary = { sha256, scenarioIds: scenarios.map(scenario => scenario.id), targetModels: requested, judgeModel, ...rolePlan,
    runtime: runtimeId, judgeMode, maxStageInvocations: [...counts.values()].reduce((sum, count) => sum + count, 0),
    reservationBudgetMicrousd, ...councilPlan, ...calibrationPlan,
    ...(decisionsJudge ? { decisionsJudge } : {}),
    ...(externalTarget ? { externalTargetModuleSha256, maxExternalTargetTurns: maxTurns, ...systemNodeLimit } : {}),
    ...(maxTargetOutput === undefined ? {} : { maxTargetOutput }),
    ...(judgeProtocol ? { judgeProtocol } : {}),
    ...(scriptedOpenings ? { scriptedOpenings: scriptedOpenings * requested.length } : {}),
    ...(runtimeId === 'eveRuntime' ? { reservationByModel, worstCaseEveMicrousd } : {}),
    ...(runtimeBudget ? { reservationByModel, worstCaseRuntimeMicrousd: runtimeBudget.worstCaseRuntimeMicrousd } : {}) };
  return { ...summary, seal, scenarios, targetInstructions, ...(externalTarget ? { externalTarget } : {}) };
}

export async function executeScenarioCampaign(plan, { createRuntime, targetDriver, prior, concurrency, append, signal, begin }) {
  const { scenarios, requested, judgeModel, stageModels, targetInstructions, runtimeId, externalTarget, maxTargetOutput,
    calibrationSettings, judgeProtocol, judgeMode, decisionsJudge, council = [], reservationByModel, runtimeCallReservations } = plan.seal;
  const repeatability = scenarioCalibrationPolicy(plan.seal);
  const customRuntime = runtimeId === scenarioRuntimeId;
  if (customRuntime && (!createRuntime || plan.worstCaseRuntimeMicrousd > plan.reservationBudgetMicrousd)) {
    throw new Error('Custom scenario runtime is missing or exceeds the campaign budget');
  }
  const providerModels = campaignProviderModels(plan);
  const work = requested.flatMap(model => scenarios.map(scenario => ({ model, scenario })));
  const results = work.map(({ model, scenario }) => prior?.cases.get(caseKey(model, scenario.id)) ?? null);
  const reused = results.filter(Boolean).length;
  const previousSpend = prior?.spendByModel ?? new Map();
  const previouslyCommittedMicrousd = [...previousSpend.values()].reduce((total, amount) => total + amount, 0);
  let committed = previouslyCommittedMicrousd;
  const remainingMicrousd = plan.reservationBudgetMicrousd - previouslyCommittedMicrousd;
  if (remainingMicrousd < 0 || (remainingMicrousd === 0 && reused < work.length)) throw new Error('Previous reservations exhausted the campaign budget');
  const key = process.env.AI_GATEWAY_API_KEY;
  if (reused < work.length && !createRuntime && !key) throw new Error('Set AI_GATEWAY_API_KEY for the credited Gateway team');
  if (externalTarget?.kind === 'openai-realtime' && !process.env.OPENAI_API_KEY) {
    throw new Error('Set OPENAI_API_KEY for the external Realtime target');
  }
  if (externalTarget && !targetDriver) {
    const files = await readScenarioTargetFiles(externalTarget, process.cwd(), plan.seal.externalTargetModuleSha256);
    targetDriver = await loadScenarioTargetDriver(externalTarget, files);
  }
  signal?.throwIfAborted();
  await begin?.();
  const instances = Object.create(null);
  const budgetByModel = Math.floor(plan.reservationBudgetMicrousd / providerModels.size);
  function runtimeForModel(model) {
    const modelBudget = Object.hasOwn(reservationByModel, model) ? reservationByModel[model] : budgetByModel;
    const availableForModel = modelBudget - (previousSpend.get(model) ?? 0);
    return instances[model] ??= createRuntime(customRuntime ? { model } : { model, budgetMicrousd: availableForModel, append });
  }
  const runtimeCandidate = createRuntime ? (model, caseRunId, fallbackOf, judgeRole) => async ({ stage, instructions, input, signal }) => {
    const fallbackLink = fallbackOf === undefined ? {} : { fallbackOf };
    const roleLink = judgeRole === undefined ? {} : { judgeRole };
    let fallbackRuntime;
    if (fallbackOf !== undefined && decisionsJudge.fallbackProvider !== undefined) {
      signal.throwIfAborted();
      fallbackRuntime = runtimeForModel(model);
      if (fallbackRuntime.identity?.provider !== decisionsJudge.fallbackProvider || fallbackRuntime.identity?.model !== model) {
        throw new Error('Decisions fallback runtime differs from the approved provider or model');
      }
    }
    let reservationMicrousd;
    if (customRuntime) {
      reservationMicrousd = runtimeCallReservations[model];
      if (!Number.isSafeInteger(reservationMicrousd) || reservationMicrousd < 1 ||
          committed + reservationMicrousd > plan.reservationBudgetMicrousd) {
        throw new Error('Custom scenario runtime would exceed the campaign budget');
      }
      signal.throwIfAborted();
      committed += reservationMicrousd;
      await append({ type: scenarioReservationType, caseRunId, stage, model, reserveMicrousd: reservationMicrousd, ...fallbackLink, ...roleLink });
      signal.throwIfAborted();
    }
    const runtime = fallbackRuntime ?? runtimeForModel(model);
    const useDecisions = decisionsJudge?.model === model;
    const trace = !useDecisions && judgeMode === agentTranscriptJudgeMode && stage === 'judge' && Array.isArray(input.transcript)
      ? input.transcript : null;
    let accessed = false;
    const tools = trace ? [{ name: 'inspect_transcript', description: 'Return the ordered transcript entries for direct evidence review.',
      invoke: async () => {
        signal.throwIfAborted();
        accessed = true;
        await append({ type: 'judge-evidence-read', model, traceSha256: scenarioEvidenceSha256(trace), turns: trace.length,
          ...(customRuntime ? { caseRunId, ...fallbackLink } : {}) });
        return judgeProtocol && judgeProtocol !== criteriaJudgeProtocol
          ? structuredClone(trace)
          : trace.map((message, index) => ({ ...message, turn: index + 1 }));
      } }] : [];
    const payload = trace ? { objective: input.objective, rubric: input.rubric,
      ...(input.councilVotes ? { councilVotes: input.councilVotes } : {}) } : input;
    const prompt = trace ? `${instructions}\nCall inspect_transcript to read the evidence before you judge it.` : instructions;
    const result = await runtime.call({ role: stage, instructions: prompt, input: payload, tools, signal,
      ...(customRuntime ? { reservationMicrousd } : {}) });
    signal.throwIfAborted();
    if (useDecisions) {
      if (runtime.identity.provider !== 'openai-decisions' || runtime.identity.model !== model) {
        throw new Error('Decisions scenario identity differs from the campaign');
      }
      const receipt = result.decisions;
      const primary = scenarioDecisionsReply(receipt, decisionsJudge, input.transcript);
      const evidenceSha256 = scenarioEvidenceSha256(input);
      await append({ type: scenarioDecisionsReceiptType, caseRunId,
        evidenceSha256, receipt, ...roleLink });
      if (primary) return primary;
      if (!decisionsJudge.fallbackModel) throw new Error('Decisions abstained or did not meet the confidence threshold');
      const fallback = await runtimeCandidate(decisionsJudge.fallbackModel, caseRunId, receipt.requestId)({ stage, instructions, input, signal });
      signal.throwIfAborted();
      const reply = scenarioDecisionsReply(receipt, decisionsJudge, input.transcript, fallback);
      await append({ type: scenarioDecisionsFallbackType, caseRunId, fallbackOf: receipt.requestId, evidenceSha256, reply: fallback });
      return reply;
    }
    if (result.decisions !== undefined) throw new Error('Unexpected Decisions receipt for another scenario judge');
    if (trace && !accessed) throw new Error('Agent Judge did not read the evidence tool');
    const usage = Array.isArray(result.usage) ? result.usage : [];
    if (fallbackOf !== undefined && !usage.length) throw new Error('Decisions fallback requires token usage evidence');
    if (customRuntime && result.usage !== undefined && (!Array.isArray(result.usage) ||
        usage.some(item => ![item?.inputTokens, item?.outputTokens].every(count => Number.isSafeInteger(count) && count >= 0)))) {
      throw new Error('Invalid custom scenario runtime token usage');
    }
    return { output: result.text, provider: runtime.identity.provider,
      model: stageModels ? result.model ?? runtime.identity.model : model, requestId: result.requestId,
      inputTokens: usage.reduce((sum, item) => sum + item.inputTokens, 0), outputTokens: usage.reduce((sum, item) => sum + item.outputTokens, 0) };
  } : gateway(key, remainingMicrousd, event => append({ type: 'provider-usage', ...event }),
    { maxTargetTokens: maxTargetOutput, requireModelReceipt: Boolean(stageModels) });
  function candidate(model, runId, judgeRole) {
    const call = runtimeCandidate(model, runId, undefined, judgeRole);
    if (!stageModels) return call;
    return async request => {
      const result = await call(request);
      if (!matchesScenarioStageModel(result, model)) throw new Error(`Invalid ${request.stage} model receipt`);
      return result;
    };
  }
  function caseJudge(runId) {
    if (!council.length) return candidate(judgeModel, runId);
    const seen = new Set();
    let firstJudgment = Boolean(decisionsJudge);
    const pinned = (model, role) => async request => {
      const invoke = candidate(model, runId, firstJudgment && decisionsJudge?.model === model ? role : undefined);
      const reply = await invoke(request);
      const { provider, requestId, inputTokens, outputTokens } = reply;
      const key = JSON.stringify([provider, requestId]);
      if (reply.model !== model || typeof provider !== 'string' || !provider.trim() ||
          typeof requestId !== 'string' || !requestId.trim() || requestId.length > 512 || seen.has(key) ||
          [inputTokens, outputTokens].some(count => count !== undefined && (!Number.isSafeInteger(count) || count < 0))) {
        throw new Error('Invalid or duplicate council provider receipt');
      }
      seen.add(key);
      return reply;
    };
    const judge = councilJudge({ members: council.map(({ id, model }) => ({ id, judge: pinned(model, id) })),
      adjudicator: pinned(judgeModel, null),
      onVotes: async votes => {
        if (firstJudgment) await append({ type: scenarioCouncilHandoffType, caseRunId: runId, votes });
      } });
    return async request => {
      try { return await judge(request); }
      finally { firstJudgment = false; }
    };
  }
  let next = 0;
  const worker = async () => {
    while (next < work.length) {
      signal?.throwIfAborted();
      const index = next++;
      if (results[index]) continue;
      const { model, scenario } = work[index];
      const runId = crypto.randomUUID();
      await append({ type: 'case-started', runId, scenarioId: scenario.id, model });
      let result;
      try {
        let judgeCall, judgeReceipt;
        const judge = caseJudge(runId);
        const runTarget = target => runScenario(scenario, {
          planner: candidate(stageModels?.planner ?? judgeModel, runId), navigator: candidate(stageModels?.navigator ?? judgeModel, runId), target, judge,
          targetInstructions, judgeProtocol, signal, onEvent: event => {
            if (event.type === 'invoked' && event.stage === 'judge') judgeCall = event;
            if (event.type === 'completed' && event.stage === 'judge') judgeReceipt = event;
            return append({ runId, ...event });
          },
        });
        result = externalTarget ? await withScenarioTarget(externalTarget, targetInstructions, runTarget, targetDriver)
          : await runTarget(candidate(model, runId));
        results[index] = { runId, model, status: 'scored', ...result };
        if (repeatability.attempts && judgeCall) {
          try {
            const calibration = await repeatJudge({ judge, instructions: judgeCall.instructions, evidence: judgeCall.input, signal,
              transcriptLength: result.transcript.length, ...repeatability,
              scenarioThreshold: scenario.evaluation.threshold ?? 0,
              criterionCount: judgeProtocol ? scenario.evaluation.success_criteria.length : undefined,
              citationSource: criterionCitationSource(judgeProtocol, result.transcript) });
            if (calibrationSettings && !scenarioCalibrationReceiptsMatch(calibration.trials, judgeReceipt, repeatability.attempts, true)) {
              throw new Error('Calibration samples must have independent receipts from the same judge');
            }
            await append({ runId, type: 'judge-calibration', status: 'completed', calibration });
          } catch {
            await append({ runId, type: 'judge-calibration', status: 'infrastructure_error' });
          }
        }
      } catch {
        results[index] = { runId, model, scenarioId: scenario.id, status: 'infrastructure_error' };
      }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: concurrency }, worker));
  for (const result of settled) if (result.status === 'rejected') throw result.reason;
  signal?.throwIfAborted();
  return { results, reused, previouslyCommittedMicrousd };
}
