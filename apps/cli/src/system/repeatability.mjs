import { isDeepStrictEqual } from 'node:util';
import {
  collectSystemRepeatability, prepareSystemRepeatability, replaySystemRepeatability, systemRepeatabilityTrial,
  collectSystemRepeatabilityCohort, prepareSystemRepeatabilityCohort, verifySystemRepeatabilityCohort,
} from '../../../../packages/core/src/system-run.ts';
import { fields, SystemWorkerError } from './registry.mjs';

export const REPEATABILITY_OPERATIONS = ['plan', 'run', 'verify', 'cohort-plan', 'cohort-collect', 'cohort-verify'];
const invalid = code => new SystemWorkerError(422, 'system_repeatability_' + code);

function prepare(plan, source) {
  try { return prepareSystemRepeatability(plan, source); }
  catch { throw invalid('source_or_plan_invalid'); }
}

function replay(prepared, record) {
  try { return replaySystemRepeatability(prepared, record); }
  catch { throw invalid('record_invalid'); }
}

function requirePlanPin(prepared, provided) {
  if (provided !== prepared.planFingerprint) throw invalid('plan_pin_mismatch');
}

export function systemRepeatabilityEvidence(operation, value) {
  if (operation.startsWith('cohort-')) {
    try {
      if (operation === 'cohort-plan' && fields(value, ['plan'])) {
        return prepareSystemRepeatabilityCohort(value.plan);
      }
      if (operation === 'cohort-collect' && fields(value, ['plan', 'sources', 'expectedPlanFingerprint'])) {
        return collectSystemRepeatabilityCohort(value.plan, value.sources, value.expectedPlanFingerprint);
      }
      if (operation === 'cohort-verify' && fields(value, ['record', 'sources', 'expectedPlanFingerprint', 'expectedRecordFingerprint'])) {
        return verifySystemRepeatabilityCohort(value.record, value.sources, value.expectedPlanFingerprint, value.expectedRecordFingerprint);
      }
    } catch { throw invalid('cohort_evidence_invalid'); }
    throw invalid('cohort_request_invalid');
  }
  if (operation === 'plan') {
    if (!fields(value, ['plan', 'source'])) throw invalid('request_invalid');
    const { planFingerprint, evidenceFingerprint } = prepare(value.plan, value.source);
    return { planFingerprint, evidenceFingerprint };
  }
  if (!fields(value, ['record', 'source', 'expectedPlanFingerprint'])) throw invalid('request_invalid');
  const prepared = prepare(value.record?.plan, value.source);
  requirePlanPin(prepared, value.expectedPlanFingerprint);
  const { fingerprint, status, decision } = replay(prepared, value.record);
  return { verified: true, planFingerprint: prepared.planFingerprint, fingerprint, status, decision };
}

export async function executeSystemRepeatability(registry, value, { signal, invoke }) {
  const keys = ['plan', 'source', 'expectedPlanFingerprint'];
  if (value && Object.hasOwn(value, 'maxTrials')) keys.push('maxTrials');
  if (value && Object.hasOwn(value, 'resume')) keys.push('resume');
  if (!fields(value, keys) || Object.hasOwn(value, 'maxTrials') &&
      (!Number.isInteger(value.maxTrials) || value.maxTrials < 1 || value.maxTrials > 20)) throw invalid('request_invalid');
  const prepared = prepare(value.plan, value.source);
  requirePlanPin(prepared, value.expectedPlanFingerprint);
  let trials = [];
  if (Object.hasOwn(value, 'resume')) {
    const resume = value.resume;
    if (!fields(resume, ['record', 'expectedFingerprint']) || resume.record?.fingerprint !== resume.expectedFingerprint) {
      throw invalid('checkpoint_pin_mismatch');
    }
    const previous = replay(prepared, resume.record);
    if (previous.status === 'completed') return previous;
    trials = [...previous.trials];
  }
  const { systemId, bindingFingerprint } = prepared.reference;
  const binding = registry.get(systemId, bindingFingerprint);
  const driver = prepared.target.kind === 'node_output' ? binding.driver : binding.judge;
  if (!driver || !isDeepStrictEqual(binding.reference, prepared.reference)) throw invalid('binding_invalid');
  try { await binding.checkDriverFiles?.(signal); }
  catch {
    signal.throwIfAborted();
    throw new SystemWorkerError(409, 'system_driver_files_changed');
  }

  let stop;
  const interrupted = new Promise(resolve => { stop = resolve; });
  signal.addEventListener('abort', stop, { once: true });
  try {
    const limit = Math.min(prepared.plan.trials, trials.length + (value.maxTrials ?? 20));
    while (trials.length < limit) {
      signal.throwIfAborted();
      const request = { ...structuredClone(prepared.target.request), signal };
      let receipt;
      try { receipt = await Promise.race([invoke ? invoke(driver, request) : driver(request), interrupted]); }
      catch {
        signal.throwIfAborted();
        trials.push({ outcome: 'unavailable', reason: 'invocation_error' });
        continue;
      }
      signal.throwIfAborted();
      try { trials.push(systemRepeatabilityTrial(prepared, receipt)); }
      catch { trials.push({ outcome: 'unavailable', reason: 'invalid_receipt' }); }
    }
    return collectSystemRepeatability(prepared, trials);
  } finally { signal.removeEventListener('abort', stop); }
}
