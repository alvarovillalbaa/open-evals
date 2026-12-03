import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { openAIDecisionsModel } from '../../../../packages/adapters/src/openai-decisions.ts';
import { parseVerdict, passesScenario } from '../../../../packages/core/src/scenario-run.ts';
import { readCampaign, replayCampaign } from './archive.mjs';
import { compareReferenceLabels } from './reference-audit.mjs';

const { positionals, values } = parseArgs({ allowPositionals: true, options: { 'reference-labels': { type: 'string' } } });
const [directory, cascadePath, output] = positionals;
if (!directory || !cascadePath || !output || positionals.length !== 3) {
  throw new Error('Pass campaign directory, Jev cascade report, and a new output path');
}
const archive = await readCampaign(directory);
const cascadeText = await readFile(cascadePath, 'utf8');
const cascade = JSON.parse(cascadeText);
const decisionsAPI = cascade.provider === 'openai-decisions';
if (archive.plan.recovery || cascade.sourceJournalSha256 !== archive.fingerprints.journalSha256) {
  throw new Error('Jev cascade report must reference the exact original campaign journal');
}
if (decisionsAPI && (!isDeepStrictEqual(cascade.sourceCampaign, archive.fingerprints) ||
    cascade.requestedDecisionsModel !== openAIDecisionsModel)) {
  throw new Error('Decisions cascade report does not match its source or model');
}
const verified = new Map((await replayCampaign(archive)).map(entry => [entry.runId, entry]));
const judgeInvocations = archive.events.filter(event => event.type === 'invoked' && event.stage === 'judge');
const repetitions = new Map(archive.events.filter(event => event.type === 'judge-calibration').map(event => [event.runId, event.calibration]));
const decisions = cascade.receipts.filter(event => typeof event.escalate === 'boolean');
const byId = new Map();
const fallbackResponses = new Set();
for (const receipt of cascade.receipts) {
  if (receipt.type === 'jev-usage') byId.set(receipt.requestId, receipt);
  if (receipt.type === 'decisions-usage') {
    if (!decisionsAPI || byId.has(receipt.requestId) || !receipt.requestId || receipt.model !== openAIDecisionsModel ||
        ![receipt.inputTokens, receipt.outputTokens].every(value => Number.isSafeInteger(value) && value >= 0)) {
      throw new Error('Invalid or duplicate Decisions receipt');
    }
    byId.set(receipt.requestId, receipt);
  }
  if (receipt.type === 'provider-usage' && receipt.responseId) fallbackResponses.add(receipt.responseId);
}
if (cascade.results.length < 1 || cascade.results.length !== judgeInvocations.length || cascade.results.length !== decisions.length ||
    new Set(cascade.results.map(result => result.runId)).size !== cascade.results.length ||
    new Set(cascade.results.map(result => result.requestId)).size !== cascade.results.length ||
    new Set(decisions.map(decision => decision.requestId)).size !== decisions.length) {
  throw new Error('Incomplete or duplicate cascade evidence');
}

const rows = cascade.results.map((scored, index) => {
  const invocation = judgeInvocations[index];
  const original = verified.get(scored.runId);
  const repetition = repetitions.get(scored.runId);
  if (invocation.runId !== scored.runId || invocation.scenarioId !== scored.scenarioId || scored.status !== 'scored' ||
      original?.replay !== 'verified' || original.calibration?.replay !== 'verified') {
    throw new Error('Cascade result does not align with verified scenario and repeat evidence');
  }
  const decision = decisions[index];
  const issued = byId.get(decision.requestId);
  const { pass, fail } = decision.probabilities;
  if (!issued || decision.model !== issued.model || ![pass, fail].every(value => Number.isFinite(value) && value >= 0 && value <= 1) ||
      Math.abs(pass + fail - 1) > 1e-6 || decision.confidence !== Math.max(pass, fail) ||
      decision.threshold !== cascade.threshold || !Number.isFinite(decision.threshold) || decision.threshold <= 0.5 || decision.threshold > 1 ||
      (!decision.escalate && decision.confidence < decision.threshold)) throw new Error('Cascade decision evidence diverges');
  const verdict = parseVerdict(JSON.stringify(scored.verdict), original.transcript.length);
  if (decision.escalate ? !fallbackResponses.has(scored.requestId) : (scored.requestId !== decision.requestId ||
      scored.provider !== decision.provider || scored.model !== decision.model || verdict.passed !== (pass > fail) ||
      verdict.score !== (verdict.passed ? 100 : 0))) throw new Error('Cascade verdict does not match its recorded decision path');
  if (decisionsAPI) {
    const { selectedTurn, evidenceConfidence, passProbability } = issued;
    if (issued.type !== 'decisions-usage' || decision.provider !== 'openai-decisions' || passProbability !== pass ||
        !Number.isFinite(evidenceConfidence) || evidenceConfidence < 0 || evidenceConfidence > 1 ||
        (selectedTurn !== null && (!Number.isSafeInteger(selectedTurn) || original.transcript[selectedTurn - 1]?.role !== 'assistant'))) {
      throw new Error('Decisions predicate or citation evidence diverges');
    }
    const escalate = decision.confidence < cascade.threshold || evidenceConfidence < cascade.threshold || selectedTurn === null;
    if (escalate !== decision.escalate || (!escalate && !isDeepStrictEqual(verdict.evidenceTurns, [selectedTurn]))) {
      throw new Error('Decisions verdict does not match its cited turn or escalation rule');
    }
  }

  const scenario = archive.plan.scenarios.find(item => item.id === original.scenarioId);
  const scenarioThreshold = scenario.evaluation.threshold ?? 0;
  const repeatOutcomes = repetition.trials.map(trial => ({ score: trial.verdict.score, passed: passesScenario(trial.verdict, scenarioThreshold), requestId: trial.requestId }));
  const repeatUnanimous = repeatOutcomes.every(trial => trial.passed === repeatOutcomes[0].passed);
  const repeatStable = repetition.sameJudge && repeatUnanimous && repetition.scoreRange <= 10;
  const cascadePassed = passesScenario(verdict, scenarioThreshold);
  const reviewReasons = [];
  if (!repeatStable) reviewReasons.push('unstable-repeat-verdicts');
  if (repeatUnanimous && repeatOutcomes[0].passed !== original.passed) reviewReasons.push('original-verdict-differs-from-repeats');
  if (cascadePassed !== original.passed) reviewReasons.push('cascade-disagrees-with-original');
  return { runId: original.runId, scenarioId: original.scenarioId, targetModel: original.model, scenarioThreshold,
    original: { passed: original.passed, score: original.verdict.score, requestId: original.judgeRequestId },
    repeats: { outcomes: repeatOutcomes, scoreRange: repetition.scoreRange, stable: repeatStable },
    cascade: { passed: cascadePassed, score: verdict.score, provider: scored.provider, model: scored.model, requestId: scored.requestId,
      confidence: decision.confidence, escalated: decision.escalate }, reviewReasons };
});

const summary = { cases: rows.length, repeatStable: rows.filter(row => row.repeats.stable).length,
  cascadeAgreed: rows.filter(row => row.cascade.passed === row.original.passed).length,
  escalated: rows.filter(row => row.cascade.escalated).length, reviewRequired: rows.filter(row => row.reviewReasons.length).length };
const labelText = values['reference-labels'] === undefined ? null : await readFile(values['reference-labels'], 'utf8');
const reference = labelText === null ? null : {
  labelsSha256: createHash('sha256').update(labelText).digest('hex'),
  ...compareReferenceLabels(JSON.parse(labelText), archive.plan.scenarios, verified, rows),
};
await writeFile(output, JSON.stringify({ protocol: reference ? 'scenario-judge-audit-reference-v1' : 'scenario-judge-audit-v1', campaign: archive.fingerprints,
  cascadeSha256: createHash('sha256').update(cascadeText).digest('hex'), summary, rows,
  ...(reference ? { reference } : {}),
  interpretation: reference ? 'Reference agreement is descriptive. Cases with missing task input are excluded from agreement. There are no independent human labels.' :
    'Review flags show repeat instability or judge disagreement. There are no independent human labels in this comparison.' }, null, 2) + '\n',
{ flag: 'wx', mode: 0o600 });
console.log(JSON.stringify(reference ? { ...summary, reference: reference.summary } : summary));
