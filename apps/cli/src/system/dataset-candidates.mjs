import { projectSystemCheckedOutput, replaySystemArtifact } from '../../../../packages/core/src/system-run.ts';
import { fields, SystemWorkerError } from './registry.mjs';

const sha256 = /^[a-f0-9]{64}$/;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const matches = (expression, value) => typeof value === 'string' && expression.test(value);

export function projectSystemCandidateRows(value) {
  const sourceFields = ['kind', 'expected_binding_fingerprint', 'output_id', 'members'];
  if (!fields(value, ['source', 'target_slug', 'evaluator']) ||
      (!fields(value.source, sourceFields) && !fields(value.source, [...sourceFields, 'output_path']))) {
    throw new SystemWorkerError(422, 'invalid_system_candidate_source');
  }
  const { source, target_slug: systemId, evaluator } = value;
  const { expected_binding_fingerprint: binding, output_id: outputId, output_path: outputPath = [], members } = source;
  if (source.kind !== 'system' || !matches(sha256, binding) || !matches(identifier, systemId) ||
      !matches(identifier, outputId) || !matches(identifier, evaluator) ||
      !Array.isArray(members) || !members.length || members.length > 100) {
    throw new SystemWorkerError(422, 'invalid_system_candidate_source');
  }

  const caseIds = new Set();
  const inputHashes = new Set();
  const fingerprints = new Set();
  const rows = [];
  for (const member of members) {
    if (!fields(member, ['artifact', 'expected_fingerprint']) || !matches(sha256, member.expected_fingerprint)) {
      throw new SystemWorkerError(422, 'system_candidate_archive_pin_required');
    }
    let artifact;
    try {
      artifact = replaySystemArtifact(member.artifact);
    } catch {
      throw new SystemWorkerError(422, 'invalid_system_candidate_archive');
    }
    const { reference, request, run, fingerprint } = artifact;
    if (fingerprint !== member.expected_fingerprint || reference.bindingFingerprint !== binding ||
        reference.systemId !== systemId) {
      throw new SystemWorkerError(422, 'system_candidate_archive_pin_mismatch');
    }
    if (caseIds.has(request.caseId) || inputHashes.has(run.inputHash) || fingerprints.has(fingerprint)) {
      throw new SystemWorkerError(422, 'duplicate_system_candidate_case');
    }
    caseIds.add(request.caseId);
    inputHashes.add(run.inputHash);
    fingerprints.add(fingerprint);
    let output;
    try {
      output = projectSystemCheckedOutput(artifact, outputId, evaluator, outputPath);
    } catch (error) {
      throw new SystemWorkerError(422, error.message);
    }
    const evaluation = run.evaluation;
    const check = evaluation?.checks.find(item => item.id === evaluator);
    const conclusive = evaluation && !evaluation.checks.some(item =>
      item.severity === 'required' && item.status === 'unavailable');
    if (run.status !== 'completed' || !conclusive || !check || check.status === 'unavailable' || output === undefined) continue;
    const passed = check.status === 'passed';
    const judgment = run.judgments?.find(item => item.checkId === evaluator);
    const score = check.kind === 'semantic' ? judgment?.receipt?.score : passed ? 100 : 0;
    if (typeof score !== 'number') continue;
    rows.push({
      row_id: request.caseId, input: request.input, output, source_fingerprint: fingerprint,
      passed: evaluation.passed && passed, evaluator_passed: passed, score,
    });
  }
  return { binding_fingerprint: binding, output_id: outputId,
    ...(outputPath.length ? { output_path: outputPath } : {}),
    member_fingerprints: [...fingerprints].sort(), rows };
}
