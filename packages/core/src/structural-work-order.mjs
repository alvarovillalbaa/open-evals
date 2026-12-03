import { isDeepStrictEqual } from 'node:util';
import { stableHash } from './hash.ts';
import { providerReceiptKey, systemProviderReceipts, verifyPromptDiagnosticEvidence } from './prompt-attribution.mjs';
import { createSystemStudyRelease, readSystemPlan, readSystemStudyPlan, systemBindingReference, systemStudyInvocationLimit,
  systemStudyPlanFingerprint } from './system-run.ts';

const planSchema = 'open-evals-structural-work-order-plan-v1';
const recordSchema = 'open-evals-structural-work-order-result-v1';
const fingerprint = value => stableHash(value, 64);

function fields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error('Invalid structural work order fields');
  }
  return value;
}

function editLink(node, from, mode) {
  const hasOrder = node.dependsOn.includes(from);
  const hasRead = node.reads.includes(from);
  const before = hasRead ? 'read' : hasOrder ? 'order' : 'absent';
  if (before === mode) throw new Error('Structural edit leaves the link unchanged');
  const dependsOn = mode === 'absent' ? node.dependsOn.filter(id => id !== from) :
    hasOrder ? node.dependsOn : [...node.dependsOn, from];
  const reads = mode !== 'read' ? node.reads.filter(id => id !== from) : [...node.reads, from];
  return { ...node, dependsOn, reads };
}

function applyEdits(baseline, edits, affected, allowsConcurrency) {
  if (!Array.isArray(edits) || edits.length < 1 || edits.length > 8) throw new Error('Provide one to eight structural edits');
  const seen = new Set();
  const nodes = new Map(baseline.nodes.map(node => [node.id, node]));
  let concurrency = baseline.concurrency;
  const operations = edits.map(edit => {
    if (edit?.kind === 'set_concurrency') {
      const { kind, value } = fields(edit, ['kind', 'value']);
      if (!allowsConcurrency || seen.has(kind) || !Number.isSafeInteger(value) || value < 1 || value > 8 || value === concurrency) {
        throw new Error('Concurrency edit requires an observed scheduling failure and a new worker limit');
      }
      seen.add(kind);
      concurrency = value;
      return { kind, value };
    }
    const { kind, from, to, mode } = fields(edit, ['kind', 'from', 'to', 'mode']);
    const pair = JSON.stringify([from, to]);
    if (kind !== 'set_link' || from === to || !nodes.has(from) || !affected.has(to) ||
        !['absent', 'order', 'read'].includes(mode) || seen.has(pair)) {
      throw new Error('Link edit must target a node implicated by the approved diagnosis');
    }
    seen.add(pair);
    nodes.set(to, editLink(nodes.get(to), from, mode));
    return { kind, from, to, mode };
  });
  return { edits: operations, plan: readSystemPlan({ ...baseline, concurrency, nodes: [...nodes.values()] }) };
}

function prepare(raw) {
  const { diagnostic, structuralCheckIds, edits, minimumRepairedCases, maximumInvocations } =
    fields(raw, ['diagnostic', 'structuralCheckIds', 'edits', 'minimumRepairedCases', 'maximumInvocations']);
  const { plan: diagnosis, artifacts, report } = verifyPromptDiagnosticEvidence(diagnostic);
  const structural = new Map(report.failures.filter(failure => failure.status === 'failed' && failure.disposition === 'structural_review')
    .map(failure => [failure.checkId, failure]));
  if (report.decision !== 'review_required' ||
      report.failures.some(failure => failure.disposition && failure.disposition !== 'structural_review') ||
      !Array.isArray(structuralCheckIds) || structuralCheckIds.length < 1 ||
      new Set(structuralCheckIds).size !== structuralCheckIds.length || !structuralCheckIds.every(id => structural.has(id))) {
    throw new Error('Work order requires sealed structural failures with no pending safety or evaluator review');
  }
  const baseline = artifacts[0];
  const checks = structuralCheckIds.map(id => structural.get(id));
  const affected = new Set(checks.flatMap(check => [...check.nodeIds, ...check.upstreamNodeIds]));
  const scheduled = new Set(checks.filter(check => check.kind === 'parallel_overlap').flatMap(check => check.nodeIds));
  if (scheduled.size) {
    const nodes = new Map(baseline.plan.nodes.map(node => [node.id, node]));
    for (const node of scheduled) for (const parent of nodes.get(node).dependsOn) scheduled.add(parent);
    for (const node of scheduled) affected.add(node);
  }
  const changed = applyEdits(baseline.plan, edits, affected, scheduled.size > 0);
  const { driverSha256, judgeSha256, bindingFingerprint } = baseline.reference;
  const candidate = { plan: changed.plan, reference: systemBindingReference(changed.plan, driverSha256, judgeSha256) };
  const cases = artifacts.map(({ request: { caseId, input } }) => ({ caseId, input }));
  const selected = new Set(checks.flatMap(check => check.cases.map(row => row.caseId)));
  if (!Number.isSafeInteger(minimumRepairedCases) || minimumRepairedCases < 1 || minimumRepairedCases > selected.size) {
    throw new Error('Invalid structural repair minimum');
  }
  const study = readSystemStudyPlan({ schema: 'open-evals-system-study-plan-v1', systemId: diagnosis.systemId,
    baselineBindingFingerprint: bindingFingerprint, candidateBindingFingerprint: candidate.reference.bindingFingerprint,
    absoluteThreshold: 0, maximumRegression: 0, maximumInvocations, cases });
  const invocationLimit = systemStudyInvocationLimit(study, baseline, candidate);
  const plan = { schema: planSchema, diagnosisFingerprint: report.fingerprint, structuralCheckIds: [...structuralCheckIds].sort(),
    edits: changed.edits, minimumRepairedCases, studyFingerprint: systemStudyPlanFingerprint(study), invocationLimit };
  return { plan, planFingerprint: fingerprint(plan), candidate, study, artifacts, baseline, diagnosis };
}

export function prepareStructuralWorkOrder(raw) {
  const { plan, planFingerprint, candidate, study } = prepare(raw);
  return { plan, planFingerprint, candidate, study };
}

export function prepareStructuralWorkOrderRun(raw) {
  const { draft, expectedPlanFingerprint } = fields(raw, ['draft', 'expectedPlanFingerprint']);
  const prepared = prepare(draft);
  if (expectedPlanFingerprint !== prepared.planFingerprint) throw new Error('Structural work order approval pin mismatch');
  return prepared;
}

function requiredOutcomes(artifact) {
  return artifact.run.evaluation?.checks.filter(check => check.severity === 'required').map(({ id, status }) => [id, status]) ?? [];
}

export async function collectStructuralWorkOrder(prepared, study) {
  const { plan, planFingerprint, artifacts } = prepared;
  const release = await createSystemStudyRelease({ record: study, expectedStudyFingerprint: plan.studyFingerprint,
    expectedRecordFingerprint: study?.fingerprint });
  const targets = new Set(plan.structuralCheckIds);
  const receipts = new Set(artifacts.flatMap(({ run }) => Array.from(systemProviderReceipts(run), providerReceiptKey)));
  let reused = false, drift = false;
  const repaired = [];
  for (const [index, { caseId }] of study.study.cases.entries()) {
    const before = study.sources.baseline[index], after = study.sources.candidate[index];
    const beforeChecks = requiredOutcomes(before), afterChecks = new Map(requiredOutcomes(after));
    if (!isDeepStrictEqual(beforeChecks, requiredOutcomes(artifacts[index]))) drift = true;
    for (const [checkId, status] of beforeChecks) {
      if (targets.has(checkId) && status === 'failed' && afterChecks.get(checkId) === 'passed') repaired.push({ caseId, checkId });
    }
    for (const { run } of [before, after]) {
      for (const receipt of systemProviderReceipts(run)) {
        const key = providerReceiptKey(receipt);
        if (receipts.has(key)) reused = true;
        receipts.add(key);
      }
    }
  }
  const reasons = [
    ...(release.decision === 'fail' ? ['structural_release_check_failed'] : []),
    ...(drift ? ['structural_baseline_drift'] : []),
    ...(reused ? ['structural_receipt_reused'] : []),
    ...(new Set(repaired.map(row => row.caseId)).size < plan.minimumRepairedCases ? ['insufficient_structural_repairs'] : []),
  ];
  const body = { schema: recordSchema, plan, planFingerprint, study, release, repaired, reasons, decision: reasons.length ? 'fail' : 'pass' };
  return { ...body, fingerprint: fingerprint(body) };
}

export async function replayStructuralWorkOrderEvidence(raw) {
  const { draft, expectedPlanFingerprint, record, expectedRecordFingerprint } =
    fields(raw, ['draft', 'expectedPlanFingerprint', 'record', 'expectedRecordFingerprint']);
  const prepared = prepareStructuralWorkOrderRun({ draft, expectedPlanFingerprint });
  const reconstructed = await collectStructuralWorkOrder(prepared, record?.study);
  if (expectedRecordFingerprint !== reconstructed.fingerprint || !isDeepStrictEqual(record, reconstructed)) {
    throw new Error('Structural work order differs from replay');
  }
  return { prepared, record: reconstructed };
}

export async function verifyStructuralWorkOrder(raw) {
  const { record } = await replayStructuralWorkOrderEvidence(raw);
  return { verified: true, fingerprint: record.fingerprint, planFingerprint: record.planFingerprint, decision: record.decision };
}
