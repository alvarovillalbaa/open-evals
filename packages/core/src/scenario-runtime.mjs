import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseVerdict, scenarioCouncilVotes, scriptedOpeningIdentity, verifyScenarioCouncilVotes } from './scenario-run.ts';

export const scenarioRuntimeId = 'scenarioRuntime';
export const scenarioReservationType = 'scenario-runtime-reservation';
export const agentTranscriptJudgeMode = 'agent-inspects-transcript';
export const scenarioDecisionsReceiptType = 'scenario-decisions-receipt';
export const scenarioDecisionsFallbackType = 'scenario-decisions-fallback';
export const scenarioCouncilHandoffType = 'scenario-council-handoff';

export const scenarioEvidenceSha256 = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function readScenarioDecisionsJudge(value, { runtimeId, stageModels, requested, externalTarget, judgeModel, council = [], judgeProtocol }) {
  if (value === undefined) return undefined;
  const validModel = model => typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(model);
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['model', 'minimumConfidence', 'fallbackModel', 'fallbackProvider'].includes(key)) ||
      !validModel(value.model) || (Object.hasOwn(value, 'fallbackModel') &&
        (!validModel(value.fallbackModel) || value.fallbackModel === value.model)) ||
      (Object.hasOwn(value, 'fallbackProvider') && (!validModel(value.fallbackProvider) || !value.fallbackModel)) ||
      !Number.isFinite(value.minimumConfidence) || value.minimumConfidence <= 0.5 || value.minimumConfidence > 1 ||
      runtimeId !== scenarioRuntimeId) {
    throw new Error('Invalid Decisions scenario judge settings');
  }
  if ([...Object.values(stageModels), ...(externalTarget ? [] : requested)].includes(value.model)) {
    throw new Error('Decisions is available only for scenario judging');
  }
  if (![judgeModel, ...council.map(member => member.model)].includes(value.model)) return undefined;
  if (judgeProtocol) throw new Error('Decisions scenario judgments require a holistic rubric');
  return { model: value.model, minimumConfidence: value.minimumConfidence,
    ...(value.fallbackModel === undefined ? {} : { fallbackModel: value.fallbackModel }),
    ...(value.fallbackProvider === undefined ? {} : { fallbackProvider: value.fallbackProvider }) };
}

export function scenarioDecisionsVerdict(receipt, policy, transcript) {
  const fields = ['type', 'requestId', 'model', 'inputTokens', 'outputTokens', 'passProbability', 'evidenceConfidence', 'selectedTurn'];
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) ||
      Object.keys(receipt).length !== fields.length || !fields.every(field => Object.hasOwn(receipt, field)) ||
      receipt.type !== 'decisions-usage' || receipt.model !== policy.model ||
      typeof receipt.requestId !== 'string' || !receipt.requestId.trim() || receipt.requestId.length > 512 ||
      ![receipt.inputTokens, receipt.outputTokens].every(count => Number.isSafeInteger(count) && count >= 0) ||
      ![receipt.passProbability, receipt.evidenceConfidence].every(value => Number.isFinite(value) && value >= 0 && value <= 1) ||
      !Array.isArray(transcript) || (receipt.selectedTurn !== null &&
        (!Number.isSafeInteger(receipt.selectedTurn) || transcript[receipt.selectedTurn - 1]?.role !== 'assistant'))) {
    throw new Error('Invalid scenario Decisions receipt');
  }
  const confidence = Math.max(receipt.passProbability, 1 - receipt.passProbability);
  if (confidence < policy.minimumConfidence || receipt.evidenceConfidence < policy.minimumConfidence || receipt.selectedTurn === null) {
    return null;
  }
  const passed = receipt.passProbability > 0.5;
  return { passed, score: passed ? 100 : 0,
    rationale: `OpenAI Decisions selected ${passed ? 'pass' : 'fail'} with confidence ${confidence.toFixed(3)}.`,
    evidenceTurns: [receipt.selectedTurn] };
}

export function scenarioDecisionsReply(receipt, policy, transcript, fallback) {
  const primary = scenarioDecisionsVerdict(receipt, policy, transcript);
  if (!primary && fallback === undefined) return null;
  let verdict = primary;
  if (fallback !== undefined) {
    if (primary || !policy.fallbackModel || fallback?.model !== policy.fallbackModel ||
        (policy.fallbackProvider !== undefined && fallback?.provider !== policy.fallbackProvider) ||
        Object.keys(fallback).length !== 6 ||
        typeof fallback.provider !== 'string' || !fallback.provider.trim() ||
        typeof fallback.requestId !== 'string' || !fallback.requestId.trim() || fallback.requestId.length > 512 ||
        typeof fallback.output !== 'string' || fallback.output.length > 32_000 ||
        ![fallback.inputTokens, fallback.outputTokens].every(count => Number.isSafeInteger(count) && count >= 0)) {
      throw new Error('Invalid or unexpected scenario Decisions fallback');
    }
    verdict = parseVerdict(fallback.output, transcript.length);
  }
  const inputTokens = receipt.inputTokens + (fallback?.inputTokens ?? 0);
  const outputTokens = receipt.outputTokens + (fallback?.outputTokens ?? 0);
  if (![inputTokens, outputTokens].every(Number.isSafeInteger)) throw new Error('Scenario Decisions usage overflow');
  return { output: JSON.stringify(verdict), provider: policy.fallbackModel ? 'open-evals-decisions-cascade' : 'openai-decisions',
    model: policy.model, requestId: receipt.requestId, inputTokens, outputTokens };
}

export function scenarioRuntimeBudget(value, counts) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('The scenario runtime must declare scenarioCallReservations');
  }
  const rates = [];
  const totals = [];
  let worstCaseRuntimeMicrousd = 0;
  for (const [model, calls] of counts) {
    const rate = Object.hasOwn(value, model) ? value[model] : undefined;
    if (!Number.isSafeInteger(rate) || rate < 1) throw new Error(`Missing or invalid scenario reservation for ${model}`);
    const total = rate * calls;
    worstCaseRuntimeMicrousd += total;
    if (!Number.isSafeInteger(worstCaseRuntimeMicrousd)) throw new Error('Scenario runtime reservation exceeds the supported budget');
    rates.push([model, rate]);
    totals.push([model, total]);
  }
  return { runtimeCallReservations: Object.fromEntries(rates), reservationByModel: Object.fromEntries(totals), worstCaseRuntimeMicrousd };
}

export function recordedScenarioRuntimeSpend(plan, events) {
  const { seal } = plan;
  const decisionsJudge = seal.decisionsJudge;
  const requireEvidenceRead = seal.judgeMode === agentTranscriptJudgeMode;
  const totals = new Map();
  const runs = new Map();
  const requestIds = new Set();
  const fallbackRequests = new Set();
  const ordinaryJudgments = new Set();
  const judgeModels = new Set([seal.judgeModel, ...(seal.council ?? []).map(member => member.model)]);
  const decisionsVoters = new Set((seal.council ?? []).filter(member => member.model === decisionsJudge?.model).map(member => member.id));
  function judgeEvidence(run, votes) {
    return votes ? { ...run.judgeInput, councilVotes: scenarioCouncilVotes(votes) } : run.judgeInput;
  }
  function consume(run, reply, vote = false) {
    const { model } = reply;
    const available = run.reservations.get(model) ?? 0;
    if (!available) throw new Error('Scenario response has no matching runtime reservation');
    run.reservations.set(model, available - 1);
    if (run.stage !== 'judge') return;
    if (decisionsJudge?.model === model) {
      const observed = run.decisions.get(reply.requestId);
      const receipt = observed?.receipt;
      const fallback = run.fallbacks.get(reply.requestId);
      const expected = receipt && scenarioDecisionsReply(receipt, decisionsJudge, run.transcript?.messages, fallback?.reply);
      const evidence = judgeEvidence(run, vote ? undefined : run.councilVotes ?? reply.council?.votes);
      if (!expected || reply.provider !== expected.provider || reply.inputTokens !== expected.inputTokens ||
          reply.outputTokens !== expected.outputTokens ||
          (run.decisionsRoles.size && (observed.judgeRole !== (vote ? reply.memberId : null) ||
            run.decisionsRoles.get(observed.judgeRole) !== reply.requestId)) ||
          observed.evidenceSha256 !== scenarioEvidenceSha256(evidence) ||
          !isDeepStrictEqual(vote ? reply.verdict : JSON.parse(reply.output), JSON.parse(expected.output))) {
        throw new Error('Scenario judgment differs from its Decisions receipt');
      }
      run.decisions.delete(reply.requestId);
      run.fallbacks.delete(reply.requestId);
    } else {
      if (decisionsJudge?.fallbackModel) {
        const key = JSON.stringify([reply.provider, reply.requestId]);
        if (fallbackRequests.has(key)) throw new Error('Scenario judgment reused a Decisions fallback receipt');
        ordinaryJudgments.add(key);
      }
      if (requireEvidenceRead) {
        const reads = run.reads.get(model) ?? 0;
        if (!reads) throw new Error('Scenario judgment has no matching transcript read');
        run.reads.set(model, reads - 1);
      }
    }
  }
  function consumeJudgment(run, judgment) {
    if (run.councilVotes) {
      if (!isDeepStrictEqual(judgment.council?.votes, run.councilVotes)) {
        throw new Error('Scenario council judgment differs from its handoff');
      }
      consume(run, judgment);
      return;
    }
    if (run.decisionsRoles.size) throw new Error('Scenario council judgment is missing its handoff');
    consume(run, judgment);
    for (const vote of judgment.council?.votes ?? []) consume(run, vote, true);
  }
  function checkConsumed(run) {
    if ([...run.reservations.values()].some(Boolean) || run.fallbacks.size) {
      throw new Error('Unexpected reservation for a completed scenario stage');
    }
  }
  for (const event of events) {
    if (event.type === 'case-started') {
      runs.set(event.runId, { targetModel: event.model, stage: null, canCalibrate: false,
        reservations: new Map(), reads: new Map(), decisions: new Map(), fallbacks: new Map(),
        decisionsRoles: new Map(), councilVotes: null, transcript: null, judgeInput: null });
      continue;
    }
    const evidenceRead = event.type === 'judge-evidence-read';
    const decisionIssued = event.type === scenarioDecisionsReceiptType;
    const fallbackIssued = event.type === scenarioDecisionsFallbackType;
    const councilHandoff = event.type === scenarioCouncilHandoffType;
    const run = runs.get(event.type === scenarioReservationType || evidenceRead || decisionIssued || fallbackIssued || councilHandoff
      ? event.caseRunId : event.runId);
    if (event.type === scenarioReservationType) {
      const { stage, model, reserveMicrousd, fallbackOf, judgeRole } = event;
      const declared = Object.hasOwn(seal.runtimeCallReservations, model) ? seal.runtimeCallReservations[model] : undefined;
      const original = fallbackOf === undefined ? undefined : run?.decisions.get(fallbackOf);
      const allowed = fallbackOf !== undefined
        ? stage === 'judge' && model === decisionsJudge?.fallbackModel && original && !run.fallbacks.has(fallbackOf) &&
          scenarioDecisionsVerdict(original.receipt, decisionsJudge, run.transcript.messages) === null
        : stage === 'judge' ? judgeModels.has(model)
        : stage === 'target' ? !seal.externalTarget && model === run?.targetModel
          : (stage === 'planner' || stage === 'navigator') && model === seal.stageModels[stage];
      if (!run || !allowed || run.stage !== stage || reserveMicrousd !== declared || declared === undefined) {
        throw new Error('Invalid scenario runtime reservation');
      }
      if (judgeRole !== undefined) {
        const belongsToCouncil = judgeRole === null
          ? run.councilVotes && seal.judgeModel === model
          : !run.councilVotes && decisionsVoters.has(judgeRole);
        if (stage !== 'judge' || model !== decisionsJudge?.model || fallbackOf !== undefined ||
            run.canCalibrate || !belongsToCouncil || run.decisionsRoles.has(judgeRole)) {
          throw new Error('Invalid Decisions council role reservation');
        }
        run.decisionsRoles.set(judgeRole, null);
      }
      const total = (totals.get(model) ?? 0) + declared;
      if (!Number.isSafeInteger(total)) throw new Error('Scenario runtime reservation overflow');
      totals.set(model, total);
      if (fallbackOf === undefined) run.reservations.set(model, (run.reservations.get(model) ?? 0) + 1);
      else run.fallbacks.set(fallbackOf, { read: false });
    } else if (decisionIssued) {
      const { receipt, judgeRole } = event;
      if (!decisionsJudge || run?.stage !== 'judge' || !run.transcript ||
          typeof event.evidenceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(event.evidenceSha256) ||
          run.decisions.size >= (run.reservations.get(decisionsJudge.model) ?? 0)) {
        throw new Error('Unexpected scenario Decisions receipt');
      }
      scenarioDecisionsVerdict(receipt, decisionsJudge, run.transcript.messages);
      if (judgeRole !== undefined || run.decisionsRoles.size || run.councilVotes) {
        const evidence = judgeEvidence(run, judgeRole === null ? run.councilVotes : undefined);
        if (run.decisionsRoles.get(judgeRole) !== null || event.evidenceSha256 !== scenarioEvidenceSha256(evidence)) {
          throw new Error('Decisions receipt differs from its reserved council role or evidence');
        }
        run.decisionsRoles.set(judgeRole, receipt.requestId);
      }
      if (requestIds.has(receipt.requestId)) throw new Error('Duplicate scenario Decisions request ID');
      requestIds.add(receipt.requestId);
      run.decisions.set(receipt.requestId, event);
    } else if (councilHandoff) {
      if (!decisionsJudge || !seal.council || run?.stage !== 'judge' || !run.transcript || run.canCalibrate ||
          run.councilVotes || Object.keys(event).length !== 3 ||
          [...decisionsVoters].some(member => !run.decisionsRoles.has(member))) {
        throw new Error('Invalid scenario council handoff');
      }
      const votes = verifyScenarioCouncilVotes(event.votes, run.transcript.turns, seal.council);
      for (const vote of votes) consume(run, vote, true);
      checkConsumed(run);
      run.councilVotes = votes;
    } else if (fallbackIssued) {
      const fallback = run?.fallbacks.get(event.fallbackOf);
      const original = run?.decisions.get(event.fallbackOf);
      if (run?.stage !== 'judge' || !fallback || !original || fallback.reply ||
          event.evidenceSha256 !== original.evidenceSha256 || (requireEvidenceRead && !fallback.read) ||
          event.reply === undefined) throw new Error('Unexpected scenario Decisions fallback response');
      scenarioDecisionsReply(original.receipt, decisionsJudge, run.transcript.messages, event.reply);
      const key = JSON.stringify([event.reply.provider, event.reply.requestId]);
      if (fallbackRequests.has(key) || ordinaryJudgments.has(key)) throw new Error('Duplicate scenario Decisions fallback request ID');
      fallbackRequests.add(key);
      fallback.reply = event.reply;
    } else if (evidenceRead) {
      const reads = run?.reads.get(event.model) ?? 0;
      const fallback = event.fallbackOf === undefined ? undefined : run?.fallbacks.get(event.fallbackOf);
      if (!requireEvidenceRead || decisionsJudge?.model === event.model || run?.stage !== 'judge' || !run.transcript ||
          event.traceSha256 !== run.transcript.sha256 || event.turns !== run.transcript.turns ||
          (event.fallbackOf === undefined ? reads >= (run.reservations.get(event.model) ?? 0)
            : !fallback || fallback.read || event.model !== decisionsJudge.fallbackModel)) {
        throw new Error('Invalid scenario transcript read');
      }
      if (fallback) fallback.read = true;
      else run.reads.set(event.model, reads + 1);
    } else if (run && event.type === 'invoked') {
      run.stage = event.stage;
      run.reservations.clear();
      run.reads.clear();
      run.decisions.clear();
      run.fallbacks.clear();
      run.decisionsRoles.clear();
      run.councilVotes = null;
      run.transcript = null;
      run.judgeInput = null;
      if ((requireEvidenceRead || decisionsJudge) && event.stage === 'judge' && Array.isArray(event.input?.transcript)) {
        const { transcript } = event.input;
        run.transcript = { sha256: scenarioEvidenceSha256(transcript), turns: transcript.length, messages: transcript };
        run.judgeInput = event.input;
      }
    } else if (run && (event.type === 'completed' || event.type === 'failed')) {
      const { stage } = event;
      if (event.type === 'completed') {
        const authored = stage === 'navigator' && event.provider === scriptedOpeningIdentity.provider &&
          event.model === scriptedOpeningIdentity.model;
        if (!authored && !(stage === 'target' && seal.externalTarget)) consumeJudgment(run, event);
        checkConsumed(run);
      }
      run.canCalibrate = stage === 'judge' && event.type === 'completed' && seal.calibrate;
      run.stage = run.canCalibrate ? 'judge' : null;
      run.reservations.clear();
      run.reads.clear();
      run.decisions.clear();
      run.fallbacks.clear();
      run.decisionsRoles.clear();
      run.councilVotes = null;
    } else if (run && event.type === 'judge-calibration') {
      if (!run.canCalibrate) throw new Error('Unexpected scenario runtime calibration');
      if (event.status === 'completed') {
        for (const trial of event.calibration.trials) consumeJudgment(run, trial);
        checkConsumed(run);
      }
      run.stage = null;
      run.canCalibrate = false;
      run.fallbacks.clear();
    }
  }
  return totals;
}
