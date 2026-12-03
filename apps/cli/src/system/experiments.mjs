import { analyzeMultiArmExperiment, analyzePromptExperiment, prepareMultiArmExperiment, prepareMultiArmExperimentAssignment, prepareMultiArmStudyExperiment,
  preparePromptExperiment, preparePromptExperimentAssignment, sealMultiArmExperimentCohort, sealPromptExperimentCohort,
  PROMPT_EXPERIMENT_SOURCE_REQUEST_BYTES, verifyMultiArmExperiment, verifyPromptExperiment }
  from '../../../../packages/core/src/prompt-experiment.mjs';
import { prepareImprovementContinuation, PROMPT_IMPROVEMENT_CONTINUATION_BYTES }
  from '../../../../packages/core/src/prompt-improvement-continuation.mjs';
import { preparePromptExperimentSystemInstrument, preparePromptExperimentSystemOutcome, verifyPromptExperimentSystemEvidence }
  from '../../../../packages/core/src/prompt-experiment-system.mjs';
import { prepareQualifiedPromptExperiment, verifyQualifiedPromptExperiment } from '../../../../packages/core/src/qualified-prompt-experiment.mjs';
import { preparePromptCampaignExperiment, prepareStructuralGraphExperiment, verifyPromptCampaignExperiment, verifyStructuralGraphExperiment }
  from '../../../../packages/core/src/prompt-campaign-experiment.mjs';
import { GRAPH_CONTINUATION_BYTES, prepareGraphExperimentContinuation, verifyGraphContinuationDiagnosis }
  from '../../../../packages/core/src/prompt-graph-continuation.mjs';
import { PROMPT_ATTRIBUTION_EVIDENCE_BYTES, PROMPT_ATTRIBUTION_QUALIFICATION_BYTES } from '../../../../packages/core/src/prompt-attribution.mjs';
import { SYSTEM_ARTIFACT_BYTES, SystemWorkerError, parseSystemJson, runSystemEngine, verifyLocalCalibration } from './registry.mjs';
import { STUDY_EVIDENCE_BYTES } from './study.mjs';

const campaignLaunchBytes = PROMPT_ATTRIBUTION_EVIDENCE_BYTES + 2 * SYSTEM_ARTIFACT_BYTES + STUDY_EVIDENCE_BYTES + 1024 * 1024;
const graphGymEvidenceBytes = 48_000_000; // GYM_GRAPH_GATE_BYTES in the engine.
export const isGraphContinuation = operation => ['graph-continue', 'graph-diagnosis-verify'].includes(operation);

export function experimentInputBytes(operation) {
  if (operation === 'multi-arm-plan') return 1024 * 1024;
  if (operation === 'continue') return PROMPT_IMPROVEMENT_CONTINUATION_BYTES;
  if (isGraphContinuation(operation)) return GRAPH_CONTINUATION_BYTES;
  if (operation === 'qualified-plan') return PROMPT_ATTRIBUTION_QUALIFICATION_BYTES;
  if (operation === 'qualified-verify') return PROMPT_ATTRIBUTION_QUALIFICATION_BYTES + SYSTEM_ARTIFACT_BYTES;
  if (['campaign-plan', 'structural-plan'].includes(operation)) return campaignLaunchBytes;
  if (['campaign-verify', 'structural-verify'].includes(operation)) return campaignLaunchBytes + SYSTEM_ARTIFACT_BYTES;
  // Preparation can carry a full study plus two JSON-escaped compiled prompts.
  return ['plan', 'multi-arm-study-plan'].includes(operation) ? PROMPT_EXPERIMENT_SOURCE_REQUEST_BYTES : SYSTEM_ARTIFACT_BYTES;
}

export const experimentOperations = {
  plan: preparePromptExperiment, assign: preparePromptExperimentAssignment,
  seal: sealPromptExperimentCohort, analyze: analyzePromptExperiment, verify: verifyPromptExperiment,
  'multi-arm-plan': prepareMultiArmExperiment,
  'multi-arm-study-plan': prepareMultiArmStudyExperiment,
  'multi-arm-assign': prepareMultiArmExperimentAssignment,
  'multi-arm-seal': sealMultiArmExperimentCohort,
  'multi-arm-analyze': analyzeMultiArmExperiment,
  'multi-arm-verify': verifyMultiArmExperiment,
  continue: prepareImprovementContinuation,
  'system-instrument': preparePromptExperimentSystemInstrument,
  'system-outcome': preparePromptExperimentSystemOutcome,
  'system-verify': verifyPromptExperimentSystemEvidence,
  'qualified-plan': prepareQualifiedPromptExperiment,
  'qualified-verify': verifyQualifiedPromptExperiment,
  'campaign-plan': preparePromptCampaignExperiment,
  'campaign-verify': verifyPromptCampaignExperiment,
  'structural-plan': prepareStructuralGraphExperiment,
  'structural-verify': verifyStructuralGraphExperiment,
  'graph-continue': prepareGraphExperimentContinuation,
  'graph-diagnosis-verify': verifyGraphContinuationDiagnosis,
};

export async function executeExperimentOperation(operation, value, { signal, runEngine = runSystemEngine, gym } = {}) {
  try {
    const verifyCalibration = raw => verifyLocalCalibration(raw, signal, runEngine);
    const execute = experimentOperations[operation];
    if (!isGraphContinuation(operation)) return await execute(value, verifyCalibration);
    return await execute(value, verifyCalibration, async evidence => {
      if (!gym) throw new SystemWorkerError(503, 'system_graph_gym_verifier_unconfigured');
      if (Buffer.byteLength(evidence) > graphGymEvidenceBytes) {
        throw new SystemWorkerError(413, 'system_graph_gym_evidence_too_large');
      }
      const { error, output } = await runEngine(
        ['gym-graph-gate-verify', '-', '--gym-registry', gym.registry, '--system-verifier', gym.systemVerifier],
        evidence, { timeout: 90_000, maxBuffer: 8192, signal });
      if (error) throw new SystemWorkerError(error.code === 2 ? 422 : 503, 'system_graph_gym_replay_failed');
      return parseSystemJson(output);
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof SystemWorkerError) throw error;
    throw new SystemWorkerError(422, `invalid_prompt_experiment_${operation}`);
  }
}
