import { isDeepStrictEqual } from 'node:util';
import { stableHash } from '../../../../packages/core/src/hash.ts';
import { readSystemArtifactRequest, replaySystemArtifact } from '../../../../packages/core/src/system-run.ts';
import { executeSystemArtifact, fields, SYSTEM_ARTIFACT_BYTES, SYSTEM_REQUEST_BYTES, SystemWorkerError } from './registry.mjs';

export const TRIAGE_RUN_BYTES = SYSTEM_REQUEST_BYTES + 1024;
const schema = 'open-evals-snapshot-triage-plan-v1';
const windowedSchema = 'open-evals-snapshot-triage-plan-v2';
const recordSchema = 'open-evals-snapshot-triage-record-v1';
const caseFields = ['case_id', 'content_sha256', 'messages', 'user_turn_count'];
const decisions = ['include', 'exclude', 'review'];
const reasons = ['representative', 'off_scope', 'incomplete', 'ambiguous'];
const sha = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const bad = code => new SystemWorkerError(422, 'snapshot_triage_' + code);

function validMessageWindow(entry) {
  const window = entry.message_window;
  if (!fields(window, ['start', 'end', 'source_message_count'])) return false;
  const { start, end, source_message_count: sourceCount } = window;
  return [start, end, sourceCount].every(Number.isSafeInteger) &&
    start >= 0 && end <= sourceCount && end - start === entry.messages.length &&
    entry.messages[0].role === 'user';
}

function sealedPlan(plan, expected) {
  if (!fields(plan, ['schema', 'candidate_report_fingerprint', 'snapshot_fingerprint', 'binding', 'scope', 'cases', 'fingerprint']) ||
      ![schema, windowedSchema].includes(plan.schema) || !sha(expected) ||
      !sha(plan.candidate_report_fingerprint) || !sha(plan.snapshot_fingerprint) ||
      !fields(plan.binding, ['systemId', 'bindingFingerprint']) || !['any', 'multi_turn'].includes(plan.scope) ||
      !Array.isArray(plan.cases) || !plan.cases.length || plan.cases.length > 16 ||
      Buffer.byteLength(JSON.stringify(plan)) > SYSTEM_REQUEST_BYTES) throw bad('plan_invalid');
  const { fingerprint, ...body } = plan;
  if (fingerprint !== expected || stableHash(body, 64) !== expected) throw bad('plan_pin_mismatch');
  const windowed = plan.schema === windowedSchema;
  const expectedCaseFields = windowed ? [...caseFields, 'message_window'] : caseFields;
  const requests = plan.cases.map(entry => {
    if (!fields(entry, expectedCaseFields) || !sha(entry.content_sha256) ||
        !Array.isArray(entry.messages) || entry.messages.length < 2 ||
        entry.messages.some(message => !fields(message, ['role', 'content']) ||
          !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string' || !message.content.trim())) throw bad('case_invalid');
    const turns = entry.messages.filter(message => message.role === 'user').length;
    if (entry.messages.at(-1).role !== 'assistant' ||
        (windowed ? !validMessageWindow(entry) : entry.messages.at(-2).role !== 'user') ||
        entry.user_turn_count !== turns || plan.scope === 'multi_turn' && turns < 2) throw bad('case_invalid');
    try {
      return readSystemArtifactRequest({ ...plan.binding, caseId: entry.case_id,
        input: { messages: entry.messages, userTurnCount: turns } });
    } catch { throw bad('case_invalid'); }
  });
  const ids = requests.map(request => request.caseId);
  if (new Set(ids).size !== ids.length || !isDeepStrictEqual(ids, ids.toSorted())) throw bad('case_invalid');
  return requests;
}

function classifier(plan) {
  const [node] = plan.nodes;
  if (plan.nodes.length !== 1 || plan.outputs.length !== 1 || plan.outputs[0] !== node.id ||
      plan.checks?.length || node.kind !== 'llm' || !node.receiveInput || node.toolEvidence ||
      node.output.type !== 'object' || !fields(node.output.required, ['decision', 'reason']) ||
      node.output.required.decision !== 'string' || node.output.required.reason !== 'string') {
    throw bad('classifier_contract_invalid');
  }
}

function recommendation(value, request, receipts) {
  let artifact;
  try { artifact = replaySystemArtifact(value); }
  catch { throw bad('receipt_invalid'); }
  classifier(artifact.plan);
  if (!isDeepStrictEqual(artifact.request, request) || artifact.run.status !== 'completed') throw bad('receipt_mismatch');
  const [output] = artifact.run.outputs;
  if (!fields(output?.output, ['decision', 'reason']) || !decisions.includes(output.output.decision) ||
      !reasons.includes(output.output.reason)) throw bad('recommendation_invalid');
  const receipt = artifact.run.events.find(event => event.type === 'completed').receipt;
  if (receipts.has(receipt.requestId)) throw bad('receipt_reused');
  receipts.add(receipt.requestId);
  return { case_id: request.caseId, ...output.output, artifact_fingerprint: artifact.fingerprint };
}

function report(plan, artifacts, recommendations) {
  const body = { schema: recordSchema, plan, artifacts, recommendations };
  const record = { ...body, fingerprint: stableHash(body, 64) };
  if (Buffer.byteLength(JSON.stringify(record)) + 1 > SYSTEM_ARTIFACT_BYTES) throw bad('record_too_large');
  return record;
}

export function readProductionTriageRequest(value) {
  if (!fields(value, ['plan', 'expectedPlanFingerprint'])) throw bad('request_invalid');
  return sealedPlan(value.plan, value.expectedPlanFingerprint);
}

export async function executeProductionTriage(registry, value, options) {
  const requests = readProductionTriageRequest(value);
  classifier(registry.get(value.plan.binding.systemId, value.plan.binding.bindingFingerprint).plan);
  const artifacts = [];
  const recommendations = [];
  const receipts = new Set();
  let evidenceBytes = 0;
  for (const request of requests) {
    options.signal?.throwIfAborted();
    const artifact = await executeSystemArtifact(registry, request, options);
    evidenceBytes += Buffer.byteLength(JSON.stringify(artifact));
    if (evidenceBytes > SYSTEM_ARTIFACT_BYTES) throw bad('record_too_large');
    recommendations.push(recommendation(artifact, request, receipts));
    artifacts.push(artifact);
  }
  return report(value.plan, artifacts, recommendations);
}

export function verifyProductionTriage(value) {
  if (!fields(value, ['record', 'expectedPlanFingerprint', 'expectedRecordFingerprint']) || !sha(value.expectedRecordFingerprint)) {
    throw bad('verification_invalid');
  }
  const { record } = value;
  if (!fields(record, ['schema', 'plan', 'artifacts', 'recommendations', 'fingerprint']) ||
      record.schema !== recordSchema || record.fingerprint !== value.expectedRecordFingerprint) throw bad('record_pin_mismatch');
  const requests = sealedPlan(record.plan, value.expectedPlanFingerprint);
  if (!Array.isArray(record.artifacts) || record.artifacts.length !== requests.length) throw bad('receipt_coverage_mismatch');
  const receipts = new Set();
  const recommendations = requests.map((request, index) => recommendation(record.artifacts[index], request, receipts));
  const checked = report(record.plan, record.artifacts, recommendations);
  if (!isDeepStrictEqual(record, checked)) throw bad('replay_mismatch');
  return { verified: true, planFingerprint: record.plan.fingerprint, fingerprint: record.fingerprint,
    reviewedCases: recommendations.length };
}
