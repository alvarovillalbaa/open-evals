import { collectSystemRejudge, prepareSystemRejudge, verifySystemRejudge }
  from '../../../../packages/core/src/system-run.ts';
import { executeSystemArtifact, fields, SYSTEM_ARTIFACT_BYTES, SystemWorkerError } from './registry.mjs';

export const REJUDGE_OPERATIONS = ['plan', 'run', 'verify'];
export const REJUDGE_RECORD_BYTES = SYSTEM_ARTIFACT_BYTES + 4096;
export const rejudgeInputBytes = operation => operation === 'verify'
  ? SYSTEM_ARTIFACT_BYTES + REJUDGE_RECORD_BYTES + 4096 : SYSTEM_ARTIFACT_BYTES + 4096;
const invalid = code => new SystemWorkerError(422, 'system_rejudge_' + code);

function prepare(value, registry) {
  const source = value.source?.reference;
  const candidate = value.plan?.candidate;
  if (!fields(candidate, ['systemId', 'bindingFingerprint']) || !source) throw invalid('request_invalid');
  registry.get(source.systemId, source.bindingFingerprint);
  const binding = registry.get(candidate.systemId, candidate.bindingFingerprint);
  try { return prepareSystemRejudge(value.plan, value.source, binding); }
  catch { throw invalid('source_or_plan_invalid'); }
}

export async function executeSystemRejudge(operation, value, registry, options) {
  if (operation === 'verify') {
    if (!fields(value, ['source', 'record', 'expectedPlanFingerprint', 'expectedFingerprint'])) throw invalid('request_invalid');
    let result;
    try { result = verifySystemRejudge(value.record, value.source, value.expectedPlanFingerprint, value.expectedFingerprint); }
    catch { throw invalid('record_invalid'); }
    if (registry) {
      for (const artifact of [value.source, value.record.candidate]) {
        registry.get(artifact.reference.systemId, artifact.reference.bindingFingerprint);
      }
    }
    return result;
  }
  if (!fields(value, ['plan', 'source', ...(operation === 'run' ? ['expectedPlanFingerprint'] : [])])) {
    throw invalid('request_invalid');
  }
  const prepared = prepare(value, registry);
  const { plan, planFingerprint, evidenceFingerprint, maximumInvocations } = prepared;
  if (operation === 'plan') return { plan, planFingerprint, evidenceFingerprint, maximumInvocations };
  if (value.expectedPlanFingerprint !== planFingerprint) throw invalid('plan_pin_mismatch');
  const candidate = await executeSystemArtifact(registry, prepared.request, options);
  try { return collectSystemRejudge(prepared, candidate); }
  catch { throw invalid('candidate_invalid'); }
}
