import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { stableHash } from './hash.ts';
import { replayCampaign, replayScenarioJudgeFailure, verifyCompleteCampaign } from './scenario-campaign-replay.mjs';
import { isScenarioCliImport, replayScenarioCliImport, SCENARIO_CAMPAIGN_ARTIFACT_BYTES } from './scenario-campaign-import.mjs';
export { SCENARIO_CAMPAIGN_ARTIFACT_BYTES } from './scenario-campaign-import.mjs';
import { criterionJudgeInstructions, holisticJudgeInstructions, parseVerdict, passesScenario, scenarioAdjudicatorInstructions,
  scenarioJudgeEvidence } from './scenario-run.ts';
import { scenarioCouncilHandoffType, scenarioDecisionsFallbackType, scenarioDecisionsReceiptType,
  scenarioDecisionsVerdict, scenarioEvidenceSha256 }
  from './scenario-runtime.mjs';

const standaloneSchema = 'open-evals-scenario-campaign-artifact-v1';
const executionSchema = 'open-evals-scenario-campaign-artifact-v2';
const isExecutionId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const isSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const isScenarioCampaignId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function fields(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(property => Object.hasOwn(value, property));
}

export function scenarioReference(campaignId, planSha256, concurrency) {
  if (!isScenarioCampaignId(campaignId) || !isSha(planSha256) || !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 6) {
    throw new Error('Invalid campaign identity, plan pin or concurrency');
  }
  const reference = { campaignId, planSha256, concurrency };
  return { ...reference, bindingFingerprint: hash(reference) };
}

export function readScenarioCampaignRequest(value) {
  const keys = ['campaignId', 'bindingFingerprint'];
  if (value?.executionId !== undefined) keys.push('executionId');
  if (!fields(value, keys) || !isScenarioCampaignId(value.campaignId) || !isSha(value.bindingFingerprint) ||
      (keys.length === 3 && !isExecutionId(value.executionId))) {
    throw new Error('Invalid scenario campaign request');
  }
  return { campaignId: value.campaignId, bindingFingerprint: value.bindingFingerprint,
    ...(keys.length === 3 ? { executionId: value.executionId } : {}) };
}

export async function buildScenarioCampaignArtifact(request, reference, plan, events, results) {
  const summary = await verifyCompleteCampaign(plan, results, events);
  const schema = request.executionId ? executionSchema : standaloneSchema;
  const body = { schema, request, reference, plan, events, results, summary };
  return { ...body, fingerprint: hash(body) };
}

export const isScenarioArtifact = value => value?.schema === standaloneSchema || value?.schema === executionSchema;

export async function replayScenarioCampaignArtifact(value) {
  if (!isScenarioArtifact(value) || !fields(value, ['schema', 'request', 'reference', 'plan', 'events', 'results', 'summary', 'fingerprint'])) {
    throw new Error('Invalid scenario campaign artifact');
  }
  const { fingerprint, ...body } = value;
  const request = readScenarioCampaignRequest(value.request);
  const reference = scenarioReference(request.campaignId, value.plan?.sha256, value.reference?.concurrency);
  if ((request.executionId !== undefined) !== (value.schema === executionSchema) ||
      hash(body) !== fingerprint || request.bindingFingerprint !== reference.bindingFingerprint ||
      !isDeepStrictEqual(reference, value.reference) ||
      !isDeepStrictEqual(value.summary, await verifyCompleteCampaign(value.plan, value.results, value.events))) {
    throw new Error('Scenario campaign artifact differs from replay');
  }
  return { request, reference, fingerprint, summary: value.summary };
}

function terminalStageFailure(events, entry, scenarioHash, targetPromptHash) {
  const last = events.at(-1);
  if (last?.type !== 'failed' || !['planner', 'navigator', 'target', 'judge'].includes(last.stage) ||
      events.length % 2 !== 0 || events[0].stage !== 'planner') return null;
  if (events.some((event, index) => event.sequence !== index + 1 || event.scenarioId !== entry.scenarioId ||
      event.scenarioHash !== scenarioHash || event.targetPromptHash !== targetPromptHash)) return null;
  for (let index = 0; index < events.length; index += 2) {
    const invoked = events[index];
    const response = events[index + 1];
    if (invoked.type !== 'invoked' || response.stage !== invoked.stage ||
        (response !== last && response.type !== 'completed')) return null;
  }
  return last;
}

export async function replayPinnedScenarioArchive(artifact, fingerprint) {
  if (!isSha(fingerprint) || artifact?.fingerprint !== fingerprint ||
      Buffer.byteLength(JSON.stringify(artifact)) + 1 > SCENARIO_CAMPAIGN_ARTIFACT_BYTES) {
    throw new Error('Scenario archive differs from its retained fingerprint or exceeds the artifact limit');
  }
  if (isScenarioCliImport(artifact)) return replayScenarioCliImport(artifact);
  await replayScenarioCampaignArtifact(artifact);
  return artifact;
}

async function scenarioFailures({ plan, events, results }) {
  const finalIds = new Set(results.map(item => item.runId));
  const scenarioHashes = new Map(plan.scenarios.map(scenario => [scenario.id, hash(scenario)]));
  const targetPromptHash = hash(plan.targetInstructions);
  const attempts = new Map();
  const prior = [];
  for (const event of events) {
    if (event.type === 'case-started' && !finalIds.has(event.runId)) {
      prior.push({ runId: event.runId, model: event.model, scenarioId: event.scenarioId, status: 'infrastructure_error' });
    }
    if (!event.runId || event.type === 'case-started' || event.type === 'judge-calibration') continue;
    if (!attempts.has(event.runId)) attempts.set(event.runId, []);
    attempts.get(event.runId).push(event);
  }
  const original = [...results.filter(item => item.status === 'infrastructure_error'), ...prior];
  const failures = results.filter(item => item.status === 'scored' && !item.passed).map(item =>
    ({ runId: item.runId, kind: 'scored_failure', score: item.verdict.score, superseded: false }));
  for (const entry of await replayCampaign({ plan, original, events })) {
    const superseded = !finalIds.has(entry.runId);
    const marker = terminalStageFailure(attempts.get(entry.runId) ?? [], entry,
      scenarioHashes.get(entry.scenarioId), targetPromptHash);
    if (entry.replay === 'verified_failure' && marker?.stage === 'target') {
      failures.push({ runId: entry.runId, kind: 'system_target_failure', stage: 'target', sequence: marker.sequence,
        systemRunFingerprint: entry.systemRunFingerprint, superseded });
    } else if (marker && !Object.hasOwn(marker, 'systemRun')) {
      failures.push({ runId: entry.runId, kind: 'stage_failure', stage: marker.stage, sequence: marker.sequence, superseded });
    } else if (entry.replay === 'invalid_verdict') {
      failures.push({ runId: entry.runId, kind: 'invalid_judge_verdict', stage: 'judge', superseded });
    } else if (!superseded) {
      failures.push({ runId: entry.runId, kind: 'unattributed_failure', superseded: false });
    }
  }
  failures.sort((left, right) => left.runId === right.runId ? 0 : left.runId < right.runId ? -1 : 1);
  return failures;
}

export async function projectScenarioFailures({ artifact, fingerprint }) {
  const archive = await replayPinnedScenarioArchive(artifact, fingerprint);
  const failures = await scenarioFailures(archive);
  const body = { schema: 'open-evals-scenario-campaign-failures-v1', sourceFingerprint: fingerprint, failures };
  return { ...body, fingerprint: hash(body) };
}

function failedTargetTranscript(plan, scenario, events) {
  const transcript = [];
  const scenarioHash = hash(scenario);
  const targetPromptHash = hash(plan.targetInstructions);
  if (events.some((event, index) => event.sequence !== index + 1 || event.scenarioId !== scenario.id ||
      event.scenarioHash !== scenarioHash || event.targetPromptHash !== targetPromptHash)) {
    throw new Error('Failed case journal differs from the pinned scenario');
  }
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    if (event.stage !== 'target') continue;
    const navigator = events[index - 1];
    if (event.type !== 'invoked' || transcript.length >= 2 * scenario.execution.max_user_turns ||
        navigator?.stage !== 'navigator' || navigator.type !== 'completed' ||
        typeof navigator.output !== 'string' || !navigator.output.trim() || navigator.output.length > 32_000 ||
        navigator.output.trim() === '[END]' || event.instructions !== plan.targetInstructions) {
      throw new Error('Failed target invocation cannot be reconstructed');
    }
    transcript.push({ role: 'user', content: navigator.output });
    if (!isDeepStrictEqual(event.input, { transcript })) throw new Error('Failed target transcript differs from its invocation');
    const reply = events[index + 1];
    if (!reply || (reply.stage === 'target' && reply.type === 'failed' && index + 2 === events.length)) break;
    if (reply.stage !== 'target' || reply.type !== 'completed' || typeof reply.output !== 'string' ||
        !reply.output.trim() || reply.output.length > 32_000) {
      throw new Error('Failed case has no matching target receipt');
    }
    transcript.push({ role: 'assistant', content: reply.output });
    index++;
  }
  return transcript;
}

export async function projectScenarioFailureCase({ artifact, fingerprint, runId }) {
  if (!isScenarioCampaignId(runId)) throw new Error('Invalid scenario failure case identifier');
  const archive = await replayPinnedScenarioArchive(artifact, fingerprint);
  if (!(await scenarioFailures(archive)).some(entry => entry.runId === runId)) {
    throw new Error('Scenario failure case is unavailable');
  }
  const { plan, events, results } = archive;
  const started = events.find(event => event.runId === runId && event.type === 'case-started');
  const scenario = plan.scenarios.find(item => item.id === started?.scenarioId);
  if (!scenario) throw new Error('Scenario failure case has no pinned objective');
  const original = results.find(entry => entry.runId === runId);
  const transcript = original?.status === 'scored' ? original.transcript : failedTargetTranscript(plan, scenario,
    events.filter(event => event.runId === runId && event.type !== 'case-started' && event.type !== 'judge-calibration'));
  const { objective, rubric, transcript: evidence } = scenarioJudgeEvidence(scenario, transcript, plan.judgeProtocol);
  const review = {
    id: `scenario-failure:${hash([fingerprint, runId])}`,
    evidence: { input: objective, output: evidence, rubric: JSON.stringify(rubric) },
  };
  if (Buffer.byteLength(JSON.stringify(review)) > 1_048_576) throw new Error('Failure case exceeds the review input limit');
  return review;
}

export function scenarioCalibrationIdentity(fingerprint, runId, memberId, stage) {
  return { id: `scenario:${hash([fingerprint, runId])}`,
    source_sha256: hash({ fingerprint, runId, memberId, ...(stage ? { stage: readScenarioCalibrationStage(stage) } : {}) }) };
}

export function scenarioCalibrationInstrument(plan, scenario, { provider, model }, panel, { memberId = null, policy = false, stage } = {}) {
  const { judgeProtocol } = plan;
  const { objective, rubric } = scenarioJudgeEvidence(scenario, [], judgeProtocol);
  const instructions = judgeProtocol ? criterionJudgeInstructions[judgeProtocol] : holisticJudgeInstructions;
  const decisions = plan.seal.decisionsJudge;
  const usesDecisions = decisions && (stage || model === decisions.model || panel.some(member => member.model === decisions.model));
  const promptSha256 = hash({
    runtime: plan.runtime, runtimeModuleSha256: plan.seal.runtimeModuleSha256,
    provider, model, viewProtocol: judgeProtocol ?? null, memberId, panel, objective, rubric,
    ...(usesDecisions ? { decisionsJudge: decisions } : {}),
    instructions: memberId !== null ? holisticJudgeInstructions : panel.length ? scenarioAdjudicatorInstructions(instructions) : instructions,
    ...(policy ? { policy: 'scenario-judge-verdict-v1', minimumScore: scenario.evaluation.threshold ?? 0 } : {}),
    ...(stage ? { stage: readScenarioCalibrationStage(stage), minimumScore: scenario.evaluation.threshold ?? 0 } : {}),
  });
  return { provider, model, prompt_sha256: promptSha256 };
}

export function readScenarioCalibrationStage(value) {
  const fallback = value?.kind === 'fallback';
  const member = value?.memberId !== undefined;
  if (!fields(value, ['kind', ...(member ? ['memberId'] : []), ...(fallback ? ['provider'] : [])]) ||
      (!fallback && value.kind !== 'primary') || (member && !isScenarioCampaignId(value.memberId)) ||
      (fallback && !isScenarioCampaignId(value.provider))) throw new Error('Invalid scenario calibration stage');
  return { kind: value.kind, ...(member ? { memberId: value.memberId } : {}), ...(fallback ? { provider: value.provider } : {}) };
}

export function scenarioStageJudge(plan, stage) {
  const policy = plan.seal.decisionsJudge;
  const model = stage.memberId === undefined ? plan.judgeModel : plan.council?.find(member => member.id === stage.memberId)?.model;
  if (!policy || model !== policy.model || (stage.kind === 'fallback' && !policy.fallbackModel)) {
    throw new Error('Selected role has no declared Decisions stage');
  }
  if (stage.kind === 'fallback' && policy.fallbackProvider !== undefined && stage.provider !== policy.fallbackProvider) {
    throw new Error('Selected fallback differs from the approved provider');
  }
  return stage.kind === 'fallback'
    ? { provider: stage.provider, model: policy.fallbackModel } : { provider: 'openai-decisions', model };
}

export function observeScenarioCalibrationStage(plan, stage, scenario, transcript, completed, events) {
  const selected = stage.memberId === undefined ? completed : completed.council?.votes.find(vote => vote.memberId === stage.memberId);
  if (!selected || selected.model !== plan.seal.decisionsJudge.model) throw new Error('Missing Decisions judgment for selected role');
  const primary = events.find(event => event.type === scenarioDecisionsReceiptType &&
    event.caseRunId === completed.runId && event.receipt.requestId === selected.requestId);
  if (!primary) throw new Error('Missing archived Decisions receipt');
  return observeDecisionsReceipt(plan, stage, scenario, transcript, primary, events);
}

function observeFailedDecisionsStage(plan, stage, scenario, runId, projected, events) {
  const receipts = events.filter(event => event.caseRunId === runId && event.type === scenarioDecisionsReceiptType);
  if (receipts.some(event => event.judgeRole !== undefined)) {
    const primary = receipts.find(event => event.judgeRole === (stage.memberId ?? null));
    return primary ? observeDecisionsReceipt(plan, stage, scenario, projected.transcript, primary, events) : null;
  }
  const evidenceSha256 = scenarioEvidenceSha256(projected);
  if (!plan.council && receipts.some(event => event.evidenceSha256 !== evidenceSha256)) {
    throw new Error('Archived Decisions receipt differs from the pinned judge evidence');
  }
  // Older failed council journals do not map a receipt to a voter ID. Voters with the same
  // Decisions model receive identical evidence, while the adjudicator receives the votes as well.
  if (plan.council?.filter(member => member.model === plan.seal.decisionsJudge.model).length > 1) return null;
  const matching = receipts.filter(event => event.evidenceSha256 === evidenceSha256);
  if (matching.length > 1) throw new Error('Multiple Decisions receipts match the failed judge stage');
  return matching.length ? observeDecisionsReceipt(plan, stage, scenario, projected.transcript, matching[0], events) : null;
}

function observeDecisionsReceipt(plan, stage, scenario, transcript, primary, events) {
  const judge = scenarioStageJudge(plan, stage);
  if (stage.kind === 'primary') {
    const verdict = scenarioDecisionsVerdict(primary.receipt, plan.seal.decisionsJudge, transcript);
    return scenarioStageObservation(judge.provider, primary.receipt.requestId, verdict, scenario);
  }
  const fallback = events.find(event => event.type === scenarioDecisionsFallbackType &&
    event.caseRunId === primary.caseRunId && event.fallbackOf === primary.receipt.requestId);
  if (!fallback) return null;
  const { provider, model, requestId, output } = fallback.reply;
  if (provider !== judge.provider || model !== judge.model) throw new Error('Archived fallback differs from the selected judge');
  return scenarioStageObservation(provider, requestId, parseVerdict(output, transcript.length), scenario);
}

function scenarioStageObservation(provider, requestId, verdict, scenario) {
  return { request_id: `receipt:${hash([provider, requestId])}`,
    score: !verdict || verdict.inputMissing ? null : Number(passesScenario(verdict, scenario.evaluation.threshold)) };
}

function requireScenarioJudgeReceipt({ provider, model, requestId }) {
  if (!isScenarioCampaignId(provider) || !isScenarioCampaignId(model) ||
      typeof requestId !== 'string' || !requestId.trim() || requestId.length > 512) {
    throw new Error('Scenario calibration requires an identified judge receipt');
  }
}

async function scenarioCalibrationEvidence(archive, entry, scenario) {
  const { plan, events } = archive;
  const { judgeProtocol } = plan;
  if (entry.status !== 'scored') return { projected: await replayScenarioJudgeFailure(plan, entry, events) };
  const projected = scenarioJudgeEvidence(scenario, entry.transcript, judgeProtocol);
  const instructions = judgeProtocol ? criterionJudgeInstructions[judgeProtocol] : holisticJudgeInstructions;
  const stages = events.filter(event => event.runId === entry.runId && event.stage === 'judge' &&
    (event.type === 'invoked' || event.type === 'completed'));
  const [invoked, completed] = stages;
  if (stages.length !== 2 || invoked.type !== 'invoked' || completed.type !== 'completed' ||
      invoked.instructions !== instructions || !isDeepStrictEqual(invoked.input, projected)) {
    throw new Error('The archived judge did not receive the planned evidence');
  }
  return { projected, completed };
}

function calibrationReviewEvidence({ objective, rubric, transcript }) {
  return { input: objective, output: transcript, rubric: JSON.stringify(rubric) };
}

// The caller has already replayed and authenticated the archive.
export async function scenarioCalibrationEvidencePins({ plan, results, events }) {
  const pins = new Set();
  const scenarios = new Map(plan.scenarios.map(scenario => [scenario.id, scenario]));
  for (const result of results) {
    if (result.status !== 'scored') continue;
    const evidence = scenarioJudgeEvidence(scenarios.get(result.scenarioId), result.transcript, plan.judgeProtocol);
    // The blind-review digest covers fixed ASCII field names, text and integer transcript positions.
    pins.add(stableHash(calibrationReviewEvidence(evidence), 64));
  }
  if (plan.seal.decisionsJudge) {
    const failedJudges = new Set(events.filter(event => event.type === 'failed' && event.stage === 'judge').map(event => event.runId));
    const original = results.filter(result => result.status !== 'scored' && failedJudges.has(result.runId));
    if (original.length) {
      for (const result of await replayCampaign({ plan, original, events }, { verifyJudgeFailure: true })) {
        if (result.replay === 'verified_judge_failure') pins.add(stableHash(calibrationReviewEvidence(result.evidence), 64));
      }
    }
  }
  return pins;
}

export async function projectScenarioCalibrationReview(artifact, { fingerprint, runId }) {
  if (!isScenarioCampaignId(runId)) throw new Error('Invalid scenario calibration case identifier');
  const archive = await replayPinnedScenarioArchive(artifact, fingerprint);
  const entry = archive.results.find(result => result.runId === runId);
  if (!entry) throw new Error('Scenario calibration case is unavailable');
  const scenario = archive.plan.scenarios.find(item => item.id === entry.scenarioId);
  const { projected, completed } = await scenarioCalibrationEvidence(archive, entry, scenario);
  if (completed) requireScenarioJudgeReceipt(completed);
  const { id } = scenarioCalibrationIdentity(fingerprint, runId, null);
  const review = { id, evidence: calibrationReviewEvidence(projected) };
  if (Buffer.byteLength(JSON.stringify(review)) > 1_048_576) throw new Error('Scenario review case exceeds the calibration input limit');
  return review;
}

export async function projectScenarioCalibrationCase(artifact, { fingerprint, runId, group, memberId = null, policy = false, stage: rawStage }) {
  const stage = rawStage === undefined ? undefined : readScenarioCalibrationStage(rawStage);
  if (!isSha(fingerprint) || artifact?.fingerprint !== fingerprint || !isScenarioCampaignId(runId) ||
      !isScenarioCampaignId(group) || typeof policy !== 'boolean' ||
      (memberId !== null && (policy || !isScenarioCampaignId(memberId))) || (stage && (policy || memberId !== null))) {
    throw new Error('Invalid scenario calibration selection or archive pin');
  }
  const archive = await replayPinnedScenarioArchive(artifact, fingerprint);
  const entry = archive.results.find(result => result.runId === runId);
  if (!entry || (entry.status !== 'scored' && !stage)) throw new Error('The campaign case has no recorded grade');
  const plan = archive.plan;
  const scenario = plan.scenarios.find(item => item.id === entry.scenarioId);
  const judge = stage && scenarioStageJudge(plan, stage);
  const { projected, completed } = await scenarioCalibrationEvidence(archive, entry, scenario);
  const projectedMember = stage?.memberId ?? memberId;
  const votes = completed?.council?.votes ?? archive.events.find(event =>
    event.type === scenarioCouncilHandoffType && event.caseRunId === runId)?.votes;
  if (!completed && plan.council && projectedMember === null && !votes) {
    throw new Error('The archived judge failure has no verified council handoff');
  }
  const vote = projectedMember === null ? undefined : completed?.council?.votes.find(item => item.memberId === projectedMember);
  if (completed && projectedMember !== null && !vote) throw new Error('Unknown archived council member');
  const selected = vote ?? completed;
  if (selected) requireScenarioJudgeReceipt(selected);
  const { provider, model, requestId } = selected ?? {};
  const verdict = vote?.verdict ?? entry.verdict;
  const panel = projectedMember === null && votes ? votes.map(({ memberId, provider, model }) => ({ memberId, provider, model })) : [];
  const { id, source_sha256 } = scenarioCalibrationIdentity(fingerprint, runId, projectedMember, stage);
  const observation = !stage ? { request_id: `receipt:${hash([provider, requestId])}`, score: verdict.inputMissing ? null :
    policy ? Number(passesScenario(verdict, scenario.evaluation.threshold)) : verdict.score / 100 }
    : completed ? observeScenarioCalibrationStage(plan, stage, scenario, projected.transcript, completed, archive.events)
    : observeFailedDecisionsStage(plan, stage, scenario, runId, projected, archive.events);
  const result = {
    schema: 'open-evals-scenario-calibration-case-v1',
    id,
    group,
    source_sha256,
    instrument: scenarioCalibrationInstrument(plan, scenario, judge ?? { provider, model }, panel,
      { memberId: projectedMember, policy, stage }),
    evidence: calibrationReviewEvidence(projected),
    observation,
  };
  if (Buffer.byteLength(JSON.stringify(result)) > 1_048_576) throw new Error('Scenario review case exceeds the calibration input limit');
  return result;
}
