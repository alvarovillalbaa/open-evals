import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { stableHash } from '../../../../packages/core/src/hash.ts';
import { checkScenarioStudyEvidenceSize, prepareScenarioStudyEmbeddingInputs, replayScenarioStudySources,
  scenarioStudyBounds, sealScenarioStudyPlan, SCENARIO_STUDY_RECORD_BYTES, SCENARIO_STUDY_RECORD_SCHEMA }
  from '../../../../packages/core/src/scenario-study.mjs';
import { checkScenarioMetricEvidence, scenarioMetricEvidenceIds, scenarioStudyArms as arms }
  from '../../../../packages/core/src/scenario-study-metrics.mjs';
import { fields, SystemWorkerError } from './registry.mjs';
import { checkScenarioBindingFiles, executeScenarioArtifact, verifyScenarioArtifact } from './scenarios.mjs';
import { studyCalibrationTargets, verifyStudyCalibration } from './scenario-study-calibration.mjs';
import { checkStudyMetricImplementations, scoreStudyMetricGates } from './scenario-study-metrics.mjs';

export { SCENARIO_STUDY_PLAN_BYTES, SCENARIO_STUDY_RUN_BYTES, SCENARIO_STUDY_RECORD_BYTES, SCENARIO_STUDY_VERIFY_BYTES,
  SCENARIO_STUDY_EMBEDDING_INPUTS_BYTES }
  from '../../../../packages/core/src/scenario-study.mjs';
export const SCENARIO_STUDY_OPERATIONS = ['plan', 'run', 'collect', 'verify', 'embedding-inputs'];

async function collect(sealed, sources, { calibration: calibrationEvidence, metricEvidence }, options) {
  const { plan } = sealed;
  const { bounds, comparison, ...cohort } = await replayScenarioStudySources(plan, sources);
  const targets = studyCalibrationTargets(plan.calibration, sources.baseline.plan);
  const calibration = await verifyStudyCalibration(targets, calibrationEvidence, options, sources);
  const metricReport = plan.metricGates && await scoreStudyMetricGates(plan, sources, metricEvidence, options);
  const passed = comparison.decision === 'pass' && (metricReport?.gates.every(gate => gate.outcome === 'pass') ?? true);
  const body = { schema: SCENARIO_STUDY_RECORD_SCHEMA, ...sealed, bounds, sources, comparison, decision: passed ? 'pass' : 'fail',
    ...(calibration ? { calibration } : {}), ...(metricReport ? { metricReport } : {}) };
  const record = { ...body, fingerprint: stableHash(body, 64) };
  if (Buffer.byteLength(JSON.stringify(record)) + 1 > SCENARIO_STUDY_RECORD_BYTES) {
    throw new SystemWorkerError(422, 'scenario_study_artifact_too_large');
  }
  return { record, ...cohort };
}

function studyRequest(value, plan, keys) {
  if (plan.calibration && Object.hasOwn(value, 'calibration')) keys.push('calibration');
  if (plan.metricGates && Object.hasOwn(value, 'metricEvidence')) keys.push('metricEvidence');
  if (!fields(value, keys)) throw new Error('Invalid scenario study request');
  checkScenarioMetricEvidence(plan, value.metricEvidence);
  checkScenarioStudyEvidenceSize(value.calibration, value.metricEvidence);
}

async function verify(value, options) {
  const sealed = sealScenarioStudyPlan(value.record?.plan);
  const bindingTarget = Object.hasOwn(value, 'expectedTarget');
  studyRequest(value, sealed.plan, ['record', 'expectedPlanFingerprint', 'expectedRecordFingerprint',
    ...(bindingTarget ? ['expectedTarget'] : [])]);
  const target = sealed.plan.baseline.campaignId;
  if (bindingTarget && value.expectedTarget !== target) {
    throw new SystemWorkerError(422, 'scenario_study_target_mismatch');
  }
  if (sealed.planFingerprint !== value.expectedPlanFingerprint ||
      value.record.fingerprint !== value.expectedRecordFingerprint) throw new Error();
  const { record: replayed, caseIds, sourceFingerprints } = await collect(sealed, value.record.sources, value, options);
  if (!isDeepStrictEqual(replayed, value.record)) throw new Error();
  const receipt = { verified: true, planFingerprint: replayed.planFingerprint, fingerprint: replayed.fingerprint,
    decision: replayed.decision };
  return bindingTarget ? { ...receipt, target, caseIds,
    sourceFingerprints: [...new Set([...sourceFingerprints, replayed.fingerprint, replayed.comparison.fingerprint])].sort() } : receipt;
}

async function replayJournaledArm(bytes, registry, request) {
  const artifact = JSON.parse(bytes);
  if (!isDeepStrictEqual(artifact.request, request)) {
    throw new SystemWorkerError(422, 'scenario_study_arm_request_mismatch');
  }
  await verifyScenarioArtifact(artifact, registry);
  return artifact;
}

async function prepareJournaledArms(journal, registry, plan, options) {
  const run = {};
  for (const arm of arms) {
    options.signal?.throwIfAborted();
    const request = plan[arm];
    const key = createHash('sha256').update(request.executionId).digest('hex');
    const entry = journal.operation(key, Buffer.from(JSON.stringify(request)));
    const bytes = await entry.read();
    const saved = bytes === undefined ? undefined : await replayJournaledArm(bytes, registry, request);
    run[arm] = async () => saved ?? replayJournaledArm(
      await entry.dispatch(() => executeScenarioArtifact(registry, request, options)), registry, request);
  }
  return arm => run[arm]();
}

export async function executeScenarioStudy(operation, value, registry, { armJournal, ...options } = {}) {
  let sealed, baseline, candidate, bounds;
  try {
    if (operation === 'verify') return await verify(value, options);
    if (operation === 'embedding-inputs') {
      if (!fields(value, ['plan', 'expectedPlanFingerprint', 'expectedSourceFingerprints', 'sources'])) {
        throw new Error('Invalid scenario study embedding request');
      }
      const { sources, ...request } = value;
      return await prepareScenarioStudyEmbeddingInputs(request, sources);
    }
    const running = operation === 'run', collecting = operation === 'collect';
    sealed = sealScenarioStudyPlan(operation === 'plan' ? value : value?.plan);
    if (running && scenarioMetricEvidenceIds(sealed.plan).length) {
      throw new SystemWorkerError(409, 'scenario_study_semantic_receipts_require_collection');
    }
    if (running || collecting) {
      studyRequest(value, sealed.plan, ['plan', 'expectedPlanFingerprint', ...(collecting ? ['sources'] : [])]);
      if (value.expectedPlanFingerprint !== sealed.planFingerprint) {
        throw new SystemWorkerError(422, 'scenario_study_plan_pin_mismatch');
      }
    }
    if (collecting) return (await collect(sealed, value.sources, value, options)).record;
    baseline = registry.get(sealed.plan.baseline);
    candidate = registry.get(sealed.plan.candidate);
    bounds = scenarioStudyBounds(sealed.plan, baseline.plan, candidate.plan);
    if (sealed.plan.metricGates) await checkStudyMetricImplementations(sealed.plan.metricGates, options);
    const targets = studyCalibrationTargets(sealed.plan.calibration, baseline.plan);
    if (running) await verifyStudyCalibration(targets, value.calibration, options);
  } catch (error) {
    if (error instanceof SystemWorkerError) throw error;
    throw new SystemWorkerError(422, 'invalid_scenario_study_evidence');
  }
  await checkScenarioBindingFiles(baseline, options.signal);
  await checkScenarioBindingFiles(candidate, options.signal);
  if (operation === 'plan') return { ...sealed, bounds };

  const executeArm = armJournal
    ? await prepareJournaledArms(armJournal, registry, sealed.plan, options)
    : arm => executeScenarioArtifact(registry, sealed.plan[arm], options);
  const sources = {};
  for (const arm of arms) {
    options.signal?.throwIfAborted();
    sources[arm] = await executeArm(arm);
  }
  try { return (await collect(sealed, sources, value, options)).record; }
  catch (error) {
    if (error instanceof SystemWorkerError) throw error;
    throw new SystemWorkerError(422, 'invalid_scenario_study_evidence');
  }
}
