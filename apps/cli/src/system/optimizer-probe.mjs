import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { replayImprovementArtifact, runImprovementArtifact } from '../../../../packages/core/src/improvement-evidence.mjs';
import { improvementStudyPlanFingerprint, verifyImprovementStudy, verifyImprovementStudyCheckpoint, verifyImprovementStudyStep }
  from '../../../../packages/core/src/improvement-study.mjs';
import { gradeStructuredFields } from '../../../../packages/core/src/improvement-plan.mjs';
import { analyzePromptExperiment, preparePromptExperiment, preparePromptExperimentAssignment, sealPromptExperimentCohort, verifyPromptExperiment }
  from '../../../../packages/core/src/prompt-experiment.mjs';
import { prepareImprovementContinuation } from '../../../../packages/core/src/prompt-improvement-continuation.mjs';
import { loadImprovementRegistry } from './improvement.mjs';

const studyRoot = '/v1/prompt-improvement/studies';
const experimentRoot = '/v1/prompt-experiments';
export const optimizerProbeInventoryPath = '/v1/prompt-improvement/plans';
export const optimizerProbeRoutes = [
  ...['select', 'step', 'collect', 'verify'].map(operation => `${studyRoot}/${operation}`),
  ...['plan', 'seal', 'analyze', 'verify', 'continue'].map(operation => `${experimentRoot}/${operation}`),
];
const registryPath = new URL('../../examples/optimizer-probe/registry.json', import.meta.url);
const invalid = stage => new Error(`worker_optimizer_probe_${stage}_invalid`);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const pin = ({ campaignId, bindingFingerprint }) => ({ campaignId, bindingFingerprint });

async function probeStudy(post, registry, references) {
  const [control, beam] = references;
  const plan = { schema: 'open-evals-improvement-study-plan-v2', arms: { control: pin(control), beam: pin(beam) },
    maximumInvocations: control.maxCalls + beam.maxCalls,
    maximumBudgetMicrousd: control.budgetMicrousd + beam.budgetMicrousd };
  const expectedStudyFingerprint = improvementStudyPlanFingerprint(plan);
  const checkpoint = await post(`${studyRoot}/select`, 'optimizer_probe_selection', { plan, expectedStudyFingerprint });
  const frozen = { checkpoint, expectedStudyFingerprint, expectedCheckpointFingerprint: checkpoint?.fingerprint };
  const arms = {};
  const holdoutCalls = { beam: 2, control: 1 };
  try {
    await verifyImprovementStudyCheckpoint(frozen);
    for (const [arm, reference] of Object.entries({ beam, control })) {
      const registered = registry.get(reference.campaignId, reference.bindingFingerprint);
      if (!isDeepStrictEqual(checkpoint.sources[arm].reference, reference) ||
          !isDeepStrictEqual(checkpoint.sources[arm].plan, registered.plan)) throw invalid('selection');
    }
  } catch { throw invalid('selection'); }
  for (const [arm, count] of Object.entries(holdoutCalls)) {
    let progress = null;
    for (let index = 0; index < count; index++) {
      const input = { ...frozen, arm, progress, expectedProgressFingerprint: progress?.fingerprint ?? null };
      if (progress) {
        const wrong = (progress.fingerprint[0] === '0' ? '1' : '0') + progress.fingerprint.slice(1);
        const rejected = await post(`${studyRoot}/step`, 'optimizer_probe_wrong_progress',
          { ...input, expectedProgressFingerprint: wrong }, 422);
        if (!isDeepStrictEqual(rejected, { error: 'invalid_improvement_holdout_progress' })) throw invalid('wrong_progress');
      }
      const step = await post(`${studyRoot}/step`, 'optimizer_probe_step', input);
      try { await verifyImprovementStudyStep(checkpoint, arm, progress, step); }
      catch { throw invalid('step'); }
      if (index === count - 1 && step.status === 'complete') {
        arms[arm] = { artifact: step.artifact, expectedFingerprint: step.artifact.fingerprint };
      } else if (index < count - 1 && step.status === 'pending') progress = step.progress;
      else throw invalid('step');
    }
  }
  const record = await post(`${studyRoot}/collect`, 'optimizer_probe_collection', { ...frozen, arms });
  const verification = { ...frozen, record };
  let proof;
  try {
    proof = await verifyImprovementStudy(verification);
    if (proof.decision !== 'winner' || record.report.winner !== 'beam' ||
        !isDeepStrictEqual(record.sources, { beam: arms.beam.artifact, control: arms.control.artifact })) throw invalid('collection');
  } catch { throw invalid('collection'); }
  const replay = await post(`${studyRoot}/verify`, 'optimizer_probe_study_replay', verification);
  if (!isDeepStrictEqual(replay, proof)) throw invalid('study_replay');
  return { study: { record, expectedStudyFingerprint, expectedRecordFingerprint: record.fingerprint },
    checkpointFingerprint: checkpoint.fingerprint, holdoutCalls };
}

async function probeExperiment(post, study, runtime) {
  const qualified = study.record.sources.beam;
  const baseline = { versionId: 'probe-baseline', compiledText: qualified.result.holdoutBaseline.prompt };
  const candidate = { versionId: 'probe-candidate', compiledText: qualified.result.holdoutCandidate.prompt };
  const expected = { value: 1 };
  const design = { id: 'worker-optimizer-ab-probe', startsAt: '2026-01-01T00:00:00.000Z',
    assignmentEndsAt: '2026-01-02T00:00:00.000Z', outcomeEndsAt: '2026-01-03T00:00:00.000Z', candidateWeightBps: 5000,
    evaluatorFingerprint: hash({ driverSha256: runtime.reference.driverSha256, expected }),
    minUnitsPerArm: 8, minQualityDeltaBps: 0, alphaBps: 500, maxCostIncreaseBps: 0, maxLatencyIncreaseBps: 0 };
  const draft = { study, definitionId: 'probe-prompt', baseline, candidate, design };
  const plan = await post(`${experimentRoot}/plan`, 'optimizer_probe_ab_plan', draft);
  if (!isDeepStrictEqual(plan, await preparePromptExperiment(draft))) throw invalid('ab_plan');

  const counts = { baseline: 0, candidate: 0 };
  const exposures = [], outcomes = [];
  const maximumExposures = 256;
  const grading = runtime.openaiRuntime({ model: runtime.reference.model, budgetMicrousd: maximumExposures, append: async () => {} });
  const signal = AbortSignal.timeout(5000);
  for (let index = 0; index < maximumExposures && Math.min(counts.baseline, counts.candidate) < design.minUnitsPerArm; index++) {
    const requestId = `probe-exposure-${index}`;
    const exposure = preparePromptExperimentAssignment({ plan, planFingerprint: plan.fingerprint,
      assignmentUnitId: `probe-unit-${index}`, assignedAt: design.startsAt });
    counts[exposure.arm]++;
    exposures.push({ requestId, ...exposure });
    const input = `request: synthetic live sample ${index}`;
    const instructions = exposure.arm === 'candidate' ? candidate.compiledText : baseline.compiledText;
    const before = grading.liabilityMicrousd;
    const { text: output, requestId: responseId } = await grading.call({ role: 'candidate', instructions, input, signal,
      maxOutputTokens: runtime.plan.tokenCaps.candidate });
    outcomes.push({ requestId, recordedAt: exposure.assignedAt, promptSha256: exposure.promptSha256,
      evaluatorFingerprint: design.evaluatorFingerprint, evidenceFingerprint: hash({ requestId, responseId, input, output }),
      passed: gradeStructuredFields(output, { expected }).passed, criticalFailure: false,
      costMicrousd: grading.liabilityMicrousd - before, latencyMs: 1 });
  }
  if (Math.min(counts.baseline, counts.candidate) < design.minUnitsPerArm) throw invalid('ab_assignment');
  const seal = { plan, planFingerprint: plan.fingerprint, sealedAt: design.assignmentEndsAt, exposures };
  const cohort = await post(`${experimentRoot}/seal`, 'optimizer_probe_ab_cohort', seal);
  if (!isDeepStrictEqual(cohort, sealPromptExperimentCohort(seal))) throw invalid('ab_cohort');
  const analyze = { cohort, cohortFingerprint: cohort.fingerprint, analyzedAt: design.outcomeEndsAt, outcomes };
  const report = await post(`${experimentRoot}/analyze`, 'optimizer_probe_ab_report', analyze);
  if (!isDeepStrictEqual(report, analyzePromptExperiment(analyze)) || report.decision !== 'candidate_eligible' ||
      report.baseline.meanQuality !== 0 || report.candidate.meanQuality !== 1) throw invalid('ab_report');
  const proof = verifyPromptExperiment(report);
  const replay = await post(`${experimentRoot}/verify`, 'optimizer_probe_ab_replay', report);
  if (!isDeepStrictEqual(replay, proof)) throw invalid('ab_replay');

  const next = { history: [{ study, report, reportFingerprint: report.fingerprint }],
    campaignId: 'open-evals-optimizer-probe-successor', driverSha256: runtime.reference.driverSha256,
    plan: { ...runtime.plan, prompts: { baseline: candidate.compiledText, ruleEdits: [' Add a routing hint.'] },
      datasets: Object.fromEntries(['train', 'validation', 'holdout'].map(split =>
        [split, [{ id: `next-${split}`, input: `follow-up: ${split}`, expected, critical: false }]])) } };
  const successor = await post(`${experimentRoot}/continue`, 'optimizer_probe_continuation', next);
  const expectedSuccessor = await prepareImprovementContinuation(next);
  if (!isDeepStrictEqual(successor, expectedSuccessor)) throw invalid('continuation');
  const successorRun = await runImprovementArtifact({ ...successor, openaiRuntime: runtime.openaiRuntime }, pin(successor.reference));
  const qualifiedRun = await replayImprovementArtifact(successorRun);
  if (!qualifiedRun.improved ||
      successorRun.result.holdoutCandidate.prompt !== candidate.compiledText + ' Add a routing hint.') throw invalid('successor');
  return { experimentPlanFingerprint: plan.fingerprint, reportFingerprint: report.fingerprint, decision: proof.decision, exposures: counts,
    successorBindingFingerprint: successor.reference.bindingFingerprint,
    successorRunFingerprint: successorRun.fingerprint };
}

export async function probeSystemOptimizer(post, get) {
  const registry = await loadImprovementRegistry(fileURLToPath(registryPath));
  const references = registry.list();
  const inventory = await get(optimizerProbeInventoryPath, 'optimizer_probe_registry');
  if (!Array.isArray(inventory?.campaigns) || references.some(reference =>
    !inventory.campaigns.some(actual => isDeepStrictEqual(actual, reference)))) throw invalid('registry');
  const { study, checkpointFingerprint, holdoutCalls } = await probeStudy(post, registry, references);
  const beam = study.record.sources.beam.reference;
  const continuation = await probeExperiment(post, study, registry.get(beam.campaignId, beam.bindingFingerprint));
  return { verified: true, studyFingerprint: study.expectedStudyFingerprint, checkpointFingerprint,
    studyRecordFingerprint: study.expectedRecordFingerprint, winner: study.record.report.winner, holdoutCalls, ...continuation };
}
