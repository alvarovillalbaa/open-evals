import { isDeepStrictEqual } from 'node:util';
import { stableHash } from '../../../../packages/core/src/hash.ts';
import { artifactReceiptKeys, collectSystemRejudge, prepareSystemRejudge, replaySystemArtifact }
  from '../../../../packages/core/src/system-run.ts';
import { fields, parseSystemJson, runSystemEngine, SYSTEM_RELEASE_INPUT_BYTES, SystemWorkerError } from './registry.mjs';

export const REJUDGE_COHORT_OPERATIONS = ['plan', 'collect', 'verify'];
export const REJUDGE_COHORT_BYTES = SYSTEM_RELEASE_INPUT_BYTES;
const pairedProtocolByPlan = new Map([
  ['open-evals-system-rejudge-cohort-plan-v1', 'open-evals-paired-calibration-protocol-v1'],
  ['open-evals-system-rejudge-cohort-plan-v2', 'open-evals-paired-calibration-protocol-v2'],
]);
const recordSchema = 'open-evals-system-rejudge-cohort-v1';
const digest = value => stableHash(value, 64);
const isPin = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const invalid = code => new SystemWorkerError(422, 'system_rejudge_cohort_' + code);

function reserveReceipts(artifact, receipts) {
  for (const receipt of artifactReceiptKeys(artifact)) {
    if (receipts.has(receipt)) throw invalid('receipt_reused');
    receipts.add(receipt);
  }
}

function prepare(plan, sources, binding, registry) {
  if (!fields(plan, ['schema', 'check', 'threshold', 'checkId', 'candidate', 'sourceFingerprints']) ||
      !pairedProtocolByPlan.has(plan.schema) ||
      !['labels', 'stability'].includes(plan.check) || typeof plan.threshold !== 'number' ||
      !Number.isFinite(plan.threshold) || plan.threshold < 0 || plan.threshold > 100 ||
      !Array.isArray(sources) || sources.length < 2 || sources.length > 32 ||
      !Array.isArray(plan.sourceFingerprints) || plan.sourceFingerprints.length !== sources.length ||
      !fields(plan.candidate, ['systemId', 'bindingFingerprint'])) throw invalid('plan_invalid');
  const { candidate, checkId } = plan;
  const caseIds = new Set(), scopePins = new Set(), receipts = new Set();
  let originalBinding;
  const cases = sources.map((source, index) => {
    const sourceFingerprint = plan.sourceFingerprints[index];
    const rejudgePlan = { schema: 'open-evals-system-rejudge-plan-v1', sourceFingerprint, checkId, candidate };
    let prepared;
    try { prepared = prepareSystemRejudge(rejudgePlan, source, binding); }
    catch { throw invalid('source_or_plan_invalid'); }
    const { reference } = prepared.source;
    registry?.get(reference.systemId, reference.bindingFingerprint);
    originalBinding ??= reference.bindingFingerprint;
    const { caseId, input } = prepared.request;
    const evidence = digest(input);
    if (originalBinding !== reference.bindingFingerprint || caseIds.has(caseId) || scopePins.has(evidence)) {
      throw invalid('cohort_inconsistent');
    }
    reserveReceipts(prepared.source, receipts);
    caseIds.add(caseId);
    scopePins.add(evidence);
    return prepared;
  });
  const slots = cases.map(({ plan, planFingerprint, evidenceFingerprint, request }) =>
    ({ caseId: request.caseId, plan, planFingerprint, evidenceFingerprint }));
  const instruments = { baseline: digest([originalBinding, checkId]), candidate: digest([candidate.bindingFingerprint, checkId]) };
  const protocol = { schema: pairedProtocolByPlan.get(plan.schema), check: plan.check, threshold: plan.threshold || 0,
    dataset_sha256: digest(slots.map(({ caseId, evidenceFingerprint }) => ({ caseId, evidenceFingerprint }))),
    rows: Object.fromEntries(slots.map(slot => [slot.caseId, slot.evidenceFingerprint])), instruments,
    runs: [{ baseline: 'original-graph', candidate: 'judge-only-regrade' }] };
  return { cases, slots, receipts, protocol };
}

async function pairedEngine(command, input, { signal, runEngine = runSystemEngine } = {}) {
  const { error, output } = await runEngine([command, '-'], JSON.stringify(input),
    { timeout: 15_000, maxBuffer: 1024 * 1024, signal });
  if (error && (error.code !== 3 || command !== 'calibration-pair-run')) {
    throw new SystemWorkerError(error.code === 2 ? 422 : 503, 'system_rejudge_cohort_engine_failed');
  }
  const invalidResponse = () => new SystemWorkerError(503, 'system_rejudge_cohort_engine_response_invalid');
  let result;
  try { result = parseSystemJson(output); } catch { throw invalidResponse(); }
  if (!isPin(result?.fingerprint)) throw invalidResponse();
  if (command === 'calibration-pair-plan') {
    if (!isDeepStrictEqual(result.protocol, input)) throw invalidResponse();
  } else if (result.schema !== 'open-evals-paired-calibration-v1' ||
      !['pass', 'fail'].includes(result.decision) || !isDeepStrictEqual(result.input, input)) {
    throw invalidResponse();
  }
  return result;
}

export async function executeSystemRejudgeCohort(operation, value, registry, options) {
  const keys = operation === 'plan' ? ['plan', 'sources'] : operation === 'collect'
    ? ['plan', 'sources', 'results', 'expectedPlanFingerprint']
    : ['record', 'sources', 'results', 'expectedPlanFingerprint', 'expectedFingerprint'];
  if (!fields(value, keys)) throw invalid('request_invalid');
  const plan = operation === 'verify' ? value.record?.plan : value.plan;
  if (!fields(plan?.candidate, ['systemId', 'bindingFingerprint'])) throw invalid('plan_invalid');
  const { candidate } = plan;
  let binding = registry?.get(candidate.systemId, candidate.bindingFingerprint);
  if (operation !== 'plan' && (!Array.isArray(value.results) || value.results.length !== value.sources?.length)) {
    throw invalid('results_invalid');
  }
  if (!binding) {
    if (operation === 'plan') throw invalid('registry_required');
    try { binding = replaySystemArtifact(value.results[0].record.candidate); }
    catch { throw invalid('candidate_invalid'); }
  }
  const { cases, slots, protocol, receipts } = prepare(plan, value.sources, binding, registry);
  const paired = await pairedEngine('calibration-pair-plan', protocol, options);
  const approval = { plan, slots, pairedProtocolFingerprint: paired.fingerprint,
    maximumInvocations: cases.reduce((sum, item) => sum + item.maximumInvocations, 0) };
  const planFingerprint = digest(approval);
  if (operation === 'plan') return { ...approval, planFingerprint };
  if (planFingerprint !== value.expectedPlanFingerprint) throw invalid('plan_pin_mismatch');

  const rows = cases.map((prepared, index) => {
    const submission = value.results[index];
    if (!fields(submission, ['record', 'expectedFingerprint']) || !isPin(submission.expectedFingerprint) ||
        submission.record?.fingerprint !== submission.expectedFingerprint) throw invalid('record_pin_mismatch');
    let record;
    try { record = collectSystemRejudge(prepared, submission.record.candidate); }
    catch { throw invalid('record_invalid'); }
    if (!isDeepStrictEqual(record, submission.record)) throw invalid('record_invalid');
    reserveReceipts(record.candidate, receipts);
    return { caseId: prepared.request.caseId, evidenceFingerprint: prepared.evidenceFingerprint,
      fingerprint: record.fingerprint, original: record.original, candidate: record.candidateCheck };
  });
  const unavailable = rows.filter(row => row.original.score === null || row.candidate.score === null).map(row => row.caseId);
  const arm = (side, key, fingerprint) => ({ id: paired.protocol.runs[0][side], source_sha256: fingerprint,
    instrument_sha256: protocol.instruments[side], rows: Object.fromEntries(rows.map(row => [row.caseId,
      { evidence_sha256: row.evidenceFingerprint, value: plan.check === 'labels' ? (row[key].status === 'passed' ? 'pass' : 'fail') : row[key].score }])) });
  const comparison = unavailable.length ? null : await pairedEngine('calibration-pair-run', {
    protocol: paired.protocol, protocol_fingerprint: paired.fingerprint, pairs: [{
      baseline: arm('baseline', 'original', digest(plan.sourceFingerprints)),
      candidate: arm('candidate', 'candidate', digest(rows.map(row => row.fingerprint))),
    }],
  }, options);
  const body = { schema: recordSchema, plan, planFingerprint, pairedProtocolFingerprint: paired.fingerprint,
    rows, unavailable, comparison, decision: comparison?.decision ?? 'inconclusive' };
  const record = { ...body, fingerprint: digest(body) };
  if (operation === 'collect') return record;
  if (record.fingerprint !== value.expectedFingerprint || !isDeepStrictEqual(record, value.record)) throw invalid('report_invalid');
  return { verified: true, planFingerprint, fingerprint: record.fingerprint, decision: record.decision };
}
