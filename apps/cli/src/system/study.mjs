import { isDeepStrictEqual } from 'node:util';
import { collectSystemStudy, collectSystemStudyCheckpoint, createSystemStudyRelease, prepareSystemStudyRepeatability,
  readSystemStudyPlan, replaySystemStudyCheckpoint, SYSTEM_RELEASE_INPUT_BYTES, SYSTEM_STUDY_PLAN_BYTES,
  systemStudyInvocationLimit, systemStudyPlanFingerprint, verifySystemStudy, verifySystemStudyCalibration, verifySystemStudyCheckpoint,
  verifySystemStudyRelease } from '../../../../packages/core/src/system-run.ts';
import { executeSystemArtifact, fields, SYSTEM_ARTIFACT_BYTES, SystemWorkerError, verifyLocalCalibration } from './registry.mjs';
import { executeSystemRepeatability } from './repeatability.mjs';

export const STUDY_PLAN_BYTES = SYSTEM_STUDY_PLAN_BYTES + 1024;
export const STUDY_VERIFY_BYTES = SYSTEM_ARTIFACT_BYTES + 1024;
export const STUDY_EVIDENCE_BYTES = SYSTEM_RELEASE_INPUT_BYTES;
export { systemStudyCheckpointSchema } from '../../../../packages/core/src/system-run.ts';

export async function systemStudyEvidence(action, value, { signal, runEngine } = {}) {
  try {
    if (action === 'plan') return { studyFingerprint: systemStudyPlanFingerprint(readSystemStudyPlan(value)) };
    if (action === 'checkpoint-verify') return verifySystemStudyCheckpoint(value);
    const verify = raw => verifyLocalCalibration(raw, signal, runEngine);
    if (action === 'release') return await createSystemStudyRelease(value, verify);
    if (action === 'release-verify') return await verifySystemStudyRelease(value, verify);
    return verifySystemStudy(value);
  } catch (error) {
    if (error instanceof SystemWorkerError) throw error;
    throw new SystemWorkerError(422, 'invalid_system_study_evidence');
  }
}

function boundedStudyRecord(record) {
  if (Buffer.byteLength(JSON.stringify(record)) + 1 > SYSTEM_ARTIFACT_BYTES) {
    throw new SystemWorkerError(422, 'system_artifact_too_large');
  }
  return record;
}

async function prepareSystemStudy(registry, value, { signal, runEngine, runtimeIdentity } = {}) {
  let study;
  const keys = ['plan', 'expectedStudyFingerprint'];
  for (const key of ['calibration', 'maxSteps', 'resume']) {
    if (value && Object.hasOwn(value, key)) keys.push(key);
  }
  if (!fields(value, keys) || (Object.hasOwn(value, 'maxSteps') &&
      (!Number.isInteger(value.maxSteps) || value.maxSteps < 1 || value.maxSteps > 64))) {
    throw new SystemWorkerError(422, 'invalid_system_study_request');
  }
  try { study = readSystemStudyPlan(value.plan); }
  catch { throw new SystemWorkerError(422, 'invalid_system_study_request'); }
  const studyFingerprint = systemStudyPlanFingerprint(study);
  if (value.expectedStudyFingerprint !== studyFingerprint) {
    throw new SystemWorkerError(422, 'system_study_pin_mismatch');
  }
  const { systemId, baselineBindingFingerprint, candidateBindingFingerprint } = study;
  const baseline = registry.get(systemId, baselineBindingFingerprint);
  const candidate = registry.get(systemId, candidateBindingFingerprint);
  let invocationLimit;
  try { invocationLimit = systemStudyInvocationLimit(study, baseline, candidate); }
  catch { throw new SystemWorkerError(422, 'incompatible_system_study_bindings'); }

  let checkpoint;
  if (Object.hasOwn(value, 'resume')) {
    try {
      if (!fields(value.resume, ['record', 'expectedFingerprint'])) throw new Error('Invalid checkpoint request');
      checkpoint = replaySystemStudyCheckpoint(study, value.resume.record, value.resume.expectedFingerprint);
    } catch { throw new SystemWorkerError(422, 'invalid_system_study_checkpoint'); }
    boundedStudyRecord(checkpoint);
    if (!isDeepStrictEqual(checkpoint.sources.baseline[0].runtime, runtimeIdentity)) {
      throw new SystemWorkerError(409, 'system_study_checkpoint_runtime_mismatch');
    }
  }

  let calibration;
  try {
    calibration = await verifySystemStudyCalibration(study, baseline, candidate, value.calibration,
      raw => verifyLocalCalibration(raw, signal, runEngine));
  } catch (error) {
    if (error instanceof SystemWorkerError) throw error;
    throw new SystemWorkerError(422, 'invalid_system_study_calibration');
  }
  if (calibration?.some(check => check.decision !== 'pass')) {
    throw new SystemWorkerError(409, 'system_study_calibration_not_passed');
  }

  // Check both releases before the first call. Single runs recheck on dispatch.
  try {
    await baseline.checkDriverFiles?.(signal);
    await candidate.checkDriverFiles?.(signal);
  } catch {
    signal?.throwIfAborted();
    throw new SystemWorkerError(409, 'system_driver_files_changed');
  }
  signal?.throwIfAborted();
  const completedSteps = checkpoint?.completedSteps ?? 0;
  const totalSteps = study.cases.length + (study.repeatability?.length ?? 0);
  const stepLimit = Math.min(totalSteps, completedSteps + (value.maxSteps ?? totalSteps));
  return { study, studyFingerprint, invocationLimit, calibration, checkpoint, totalSteps, stepLimit };
}

export async function preflightSystemStudy(registry, value, options) {
  const { study, studyFingerprint, invocationLimit, calibration, checkpoint, totalSteps, stepLimit } =
    await prepareSystemStudy(registry, value, options);
  return {
    schema: 'open-evals-system-study-preflight-v1',
    studyFingerprint,
    systemId: study.systemId,
    baselineBindingFingerprint: study.baselineBindingFingerprint,
    candidateBindingFingerprint: study.candidateBindingFingerprint,
    caseCount: study.cases.length,
    invocationLimit,
    maximumInvocations: study.maximumInvocations,
    calibration: calibration ?? [],
    ...(checkpoint || Object.hasOwn(value, 'maxSteps') ? {
      totalSteps, completedSteps: checkpoint?.completedSteps ?? 0,
      newSteps: stepLimit - (checkpoint?.completedSteps ?? 0),
    } : {}),
    ...(options?.runtimeIdentity ? { runtimeIdentity: options.runtimeIdentity } : {}),
  };
}

export async function executeSystemStudy(registry, value, options) {
  const { study, checkpoint, totalSteps, stepLimit } = await prepareSystemStudy(registry, value, options);
  const { systemId, baselineBindingFingerprint, candidateBindingFingerprint } = study;
  const bindings = { baseline: baselineBindingFingerprint, candidate: candidateBindingFingerprint };
  const sources = checkpoint?.sources ?? { baseline: [], candidate: [] };
  const repeatability = study.repeatability ? Object.assign(Object.create(null), checkpoint?.repeatability) : undefined;
  let sourceBytes = 0;
  function countEvidence(evidence) {
    sourceBytes += Buffer.byteLength(JSON.stringify(evidence));
    if (sourceBytes >= SYSTEM_ARTIFACT_BYTES) throw new SystemWorkerError(422, 'system_artifact_too_large');
  }
  for (const archived of [...sources.baseline, ...sources.candidate, ...Object.values(repeatability ?? {})]) countEvidence(archived);
  const pairLimit = Math.min(stepLimit, study.cases.length);
  for (let index = sources.baseline.length; index < pairLimit; index++) {
    const entry = study.cases[index];
    const order = index % 2 === 0 ? ['baseline', 'candidate'] : ['candidate', 'baseline'];
    for (const arm of order) {
      options.signal?.throwIfAborted();
      const artifact = await executeSystemArtifact(registry, { systemId, bindingFingerprint: bindings[arm], ...entry }, options);
      countEvidence(artifact);
      sources[arm].push(artifact);
    }
  }
  if (repeatability && stepLimit > study.cases.length) {
    const candidates = new Map(sources.candidate.map(artifact => [artifact.request.caseId, artifact]));
    for (const rule of study.repeatability.slice(Object.keys(repeatability).length, stepLimit - study.cases.length)) {
      options.signal?.throwIfAborted();
      const source = candidates.get(rule.caseId);
      const prepared = prepareSystemStudyRepeatability(rule, source);
      const measured = prepared ? await executeSystemRepeatability(registry, {
        plan: prepared.plan, source, expectedPlanFingerprint: prepared.planFingerprint,
      }, options) : null;
      countEvidence(measured);
      repeatability[rule.id] = measured;
    }
  }
  return boundedStudyRecord(stepLimit < totalSteps ? collectSystemStudyCheckpoint(study, sources, repeatability)
    : collectSystemStudy(study, sources, repeatability));
}
