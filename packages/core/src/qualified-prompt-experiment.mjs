import { isDeepStrictEqual } from 'node:util';
import { stableHash } from './hash.ts';
import { preparePromptExperiment, verifyPromptExperiment } from './prompt-experiment.mjs';
import { preparePromptExperimentSystemInstrument, verifyPromptExperimentSystemEvidence } from './prompt-experiment-system.mjs';
import { providerReceiptKey, systemProviderReceipts, textInputPins, verifyPromptAttributionQualification } from './prompt-attribution.mjs';

export const QUALIFIED_PROMPT_EXPERIMENT_WORKSPACE_BYTES = 24 * 1024 * 1024;

const fingerprint = value => stableHash(value, 64);
const seal = body => ({ ...body, fingerprint: fingerprint(body) });
const launchSchema = 'open-evals-qualified-prompt-ab-launch-v1';
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function fields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error('Invalid qualified graph experiment fields');
  }
  return value;
}

export async function prepareQualifiedPromptExperiment(raw) {
  const { qualification, definitionId, baselineVersionId, candidateVersionId, design, criticalCheckIds } =
    fields(raw, ['qualification', 'definitionId', 'baselineVersionId', 'candidateVersionId', 'design', 'criticalCheckIds']);
  const verified = await verifyPromptAttributionQualification(qualification);
  if (verified.decision !== 'pass' || qualification.report.schema !== 'open-evals-prompt-attribution-qualification-v2') {
    throw new Error('A qualified graph experiment requires a passing optimizer-backed qualification');
  }
  const { input } = qualification;
  const { nodeId: promptNodeId } = input.attribution.report.route;
  const { reviewChecks } = input.attribution.plan;
  if (!Array.isArray(criticalCheckIds) || !reviewChecks.every(({ checkId }) => criticalCheckIds.includes(checkId))) {
    throw new Error('Experiment critical checks must include every check reserved for review');
  }
  const window = fields(design, ['id', 'startsAt', 'assignmentEndsAt', 'outcomeEndsAt', 'candidateWeightBps',
    'minUnitsPerArm', 'minQualityDeltaBps', 'alphaBps', 'maxCostIncreaseBps', 'maxLatencyIncreaseBps']);
  const { baseline, candidate } = input.study.record.sources;
  const { systemId, baselineBindingFingerprint, candidateBindingFingerprint } = input.study.record.study;
  const { driverSha256, judgeSha256 } = baseline[0].reference;
  const { evaluatorFingerprint } = preparePromptExperimentSystemInstrument({ systemPlan: baseline[0].plan,
    driverSha256, ...(judgeSha256 === undefined ? {} : { judgeSha256 }), promptNodeId, criticalCheckIds });
  const instructions = sources => sources[0].plan.nodes.find(node => node.id === promptNodeId).instructions;
  const plan = await preparePromptExperiment({ study: input.optimizerStudy, definitionId,
    baseline: { versionId: baselineVersionId, compiledText: instructions(baseline) },
    candidate: { versionId: candidateVersionId, compiledText: instructions(candidate) },
    design: { ...window, evaluatorFingerprint, outcomeEvidence: { kind: 'system', promptNodeId, criticalCheckIds } },
  });
  return seal({ schema: launchSchema, qualificationFingerprint: verified.fingerprint,
    graph: { systemId, baselineBindingFingerprint, candidateBindingFingerprint }, plan });
}

export function readQualifiedPromptExperimentProof(raw) {
  const value = fields(raw, ['preparation', 'expectedLaunchFingerprint']);
  if (!sha(value.expectedLaunchFingerprint)) throw new Error('Invalid qualified launch fingerprint');
  return value;
}

export async function replayQualifiedPromptExperimentLaunch(raw) {
  const { preparation, expectedLaunchFingerprint } = readQualifiedPromptExperimentProof(raw);
  const { plan, ...launch } = await prepareQualifiedPromptExperiment(preparation);
  if (launch.fingerprint !== expectedLaunchFingerprint) throw new Error('Qualified launch differs from its retained fingerprint');
  return { plan, launch, study: preparation.qualification.input.optimizerStudy };
}

export function readQualifiedPromptExperimentLaunch(raw, plan, expected) {
  const { schema, graph, qualificationFingerprint, fingerprint: pin } =
    fields(raw, ['schema', 'graph', 'qualificationFingerprint', 'fingerprint']);
  const { systemId, baselineBindingFingerprint, candidateBindingFingerprint } =
    fields(graph, ['systemId', 'baselineBindingFingerprint', 'candidateBindingFingerprint']);
  if (schema !== launchSchema || !plan.source.study || !plan.design.outcomeEvidence ||
      typeof systemId !== 'string' || !systemId || !sha(qualificationFingerprint) ||
      !sha(baselineBindingFingerprint) || !sha(candidateBindingFingerprint) || baselineBindingFingerprint === candidateBindingFingerprint ||
      !sha(pin) || pin !== expected || pin !== fingerprint({ schema, graph, qualificationFingerprint, plan })) {
    throw new Error('Invalid qualified prompt experiment launch');
  }
  return raw;
}

export function qualifiedPromptExperimentReceipt(launch, report) {
  return seal({ schema: 'open-evals-qualified-prompt-ab-verification-v1', verified: true, decision: report.decision,
    launchFingerprint: launch.fingerprint, planFingerprint: report.cohort.plan.fingerprint,
    qualificationFingerprint: launch.qualificationFingerprint, reportFingerprint: report.fingerprint,
    verifiedGraphOutcomes: report.outcomes.length });
}

function priorEvidence(input) {
  const { diagnosticCases, protectedHoldout } = input.attribution.plan;
  const ids = new Set([...diagnosticCases, ...protectedHoldout].map(row => row.caseId));
  const inputPins = new Set([...diagnosticCases, ...protectedHoldout].map(row => row.inputFingerprint));
  const optimizerResponses = new Set();
  const receipts = new Set();
  for (const arm of Object.values(input.optimizerStudy.record.sources)) {
    for (const row of Object.values(arm.plan.datasets).flat()) {
      ids.add(row.id);
      for (const pin of textInputPins(row.input)) inputPins.add(pin);
    }
    for (const event of arm.accounting) if (event.type === 'provider-usage') optimizerResponses.add(event.responseId);
  }
  const studies = [...Object.values(input.attribution.studies), input.study];
  for (const { record } of studies) {
    for (const arm of Object.values(record.sources)) {
      for (const { run, request } of arm) {
        if (typeof request.input === 'string') for (const pin of textInputPins(request.input)) inputPins.add(pin);
        for (const receipt of systemProviderReceipts(run)) receipts.add(providerReceiptKey(receipt));
      }
    }
  }
  return { ids, inputPins, receipts, optimizerResponses };
}

export async function verifyQualifiedPromptExperiment(raw) {
  const { preparation, expectedLaunchFingerprint, report, reportFingerprint, sources } =
    fields(raw, ['preparation', 'expectedLaunchFingerprint', 'report', 'reportFingerprint', 'sources']);
  const { launch, plan } = await replayQualifiedPromptExperimentLaunch({ preparation, expectedLaunchFingerprint });
  if (!isDeepStrictEqual(report?.cohort?.plan, plan)) {
    throw new Error('A/B report differs from the qualified experiment launch');
  }
  const { promptNodeId, criticalCheckIds } = plan.design.outcomeEvidence;
  if (Array.isArray(report.outcomes) && report.outcomes.length === 0) {
    const verified = verifyPromptExperiment(report);
    if (verified.fingerprint !== reportFingerprint || !Array.isArray(sources) || sources.length !== 0) {
      throw new Error('Unmeasured qualified report differs from its retained evidence');
    }
    return qualifiedPromptExperimentReceipt(launch, report);
  }
  verifyPromptExperimentSystemEvidence({ report, reportFingerprint, promptNodeId, criticalCheckIds, sources });
  const { ids, inputPins, receipts, optimizerResponses } = priorEvidence(preparation.qualification.input);
  const arms = new Map(report.cohort.exposures.map(({ requestId, arm }) => [requestId, arm]));
  for (const { artifact: { request, run, reference } } of sources) {
    const binding = arms.get(request.caseId) === 'baseline' ? launch.graph.baselineBindingFingerprint : launch.graph.candidateBindingFingerprint;
    const pins = typeof request.input === 'string' ? textInputPins(request.input) : [fingerprint(request.input)];
    if (reference.bindingFingerprint !== binding || ids.has(request.caseId) || pins.some(pin => inputPins.has(pin))) {
      throw new Error('Experiment used the wrong graph binding or a prior case');
    }
    for (const receipt of systemProviderReceipts(run)) {
      const key = providerReceiptKey(receipt);
      if (receipts.has(key) || optimizerResponses.has(receipt.requestId)) throw new Error('Experiment reuses a provider response');
      receipts.add(key);
    }
  }
  return qualifiedPromptExperimentReceipt(launch, report);
}
