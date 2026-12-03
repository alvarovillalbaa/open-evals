import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { improvementBinding, readImprovementRequest, replayImprovementArtifact, runImprovementArtifact,
  replayImprovementSelection } from './improvement-evidence.mjs';

const planSchema = 'open-evals-improvement-study-plan-v1';
const multiPlanSchema = 'open-evals-improvement-study-plan-v2';
const recordSchema = 'open-evals-improvement-study-v1';
const multiRecordSchema = 'open-evals-improvement-study-v2';
const checkpointSchema = 'open-evals-improvement-study-checkpoint-v1';
const multiCheckpointSchema = 'open-evals-improvement-study-checkpoint-v2';
const progressSchema = 'open-evals-improvement-study-holdout-prefix-v1';
const pairedArms = ['control', 'treatment'];
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const multiArm = plan => plan?.schema === multiPlanSchema;

function fields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length ||
      keys.some(name => !Object.hasOwn(value, name))) throw new Error('Invalid improvement study fields');
  return value;
}

export const improvementStudyEntries = plan => multiArm(plan)
  ? Object.entries(plan.arms) : pairedArms.map(arm => [arm, plan[arm]]);

export function readImprovementStudyPlan(value) {
  const multi = multiArm(value);
  const plan = fields(value, ['schema', ...(multi ? ['arms'] : pairedArms), 'maximumInvocations', 'maximumBudgetMicrousd']);
  if (multi && (!plan.arms || typeof plan.arms !== 'object' || Array.isArray(plan.arms) || !Object.hasOwn(plan.arms, 'control') ||
      Object.keys(plan.arms).length < 2 || Object.keys(plan.arms).length > 6 ||
      Object.keys(plan.arms).some(arm => !/^[a-z][a-z0-9-]{0,31}$/.test(arm)))) {
    throw new Error('A multi-arm improvement study requires control and up to five named alternatives');
  }
  const entries = improvementStudyEntries(plan).map(([arm, request]) => [
    arm, readImprovementRequest(fields(request, ['campaignId', 'bindingFingerprint'])),
  ]);
  if ((!multi && plan.schema !== planSchema) ||
      new Set(entries.map(([, request]) => request.bindingFingerprint)).size !== entries.length ||
      !Number.isSafeInteger(plan.maximumInvocations) || plan.maximumInvocations < 2 || plan.maximumInvocations > 512 ||
      !Number.isSafeInteger(plan.maximumBudgetMicrousd) || plan.maximumBudgetMicrousd < 2 || plan.maximumBudgetMicrousd > 24_000_000) {
    throw new Error('An improvement study requires distinct bindings and bounded limits');
  }
  const arms = Object.fromEntries(entries);
  const canonicalArms = multi ? Object.fromEntries(Object.keys(arms).sort().map(arm => [arm, arms[arm]])) : arms;
  return { schema: plan.schema, ...(multi ? { arms: canonicalArms } : canonicalArms),
    maximumInvocations: plan.maximumInvocations, maximumBudgetMicrousd: plan.maximumBudgetMicrousd };
}

export const improvementStudyPlanFingerprint = plan => hash(readImprovementStudyPlan(plan));

export function improvementStudyArmExecutionId(executionId, studyFingerprint, arm) {
  const hex = hash(['open-evals-improvement-study-arm-execution-v1', executionId, studyFingerprint, arm]);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function improvementStudyStepExecutionId(executionId, arm, index) {
  return improvementStudyArmExecutionId(executionId, 'holdout-step', [arm, index]);
}

function splitPolicy({ version: _version, search, selection, reflection, ...fixed }) {
  const policy = { algorithm: search?.algorithm ?? 'hill-climb', selection, reflection };
  if (search?.algorithm === 'genetic') Object.assign(policy, { population: search.population, offspring: search.offspring, seed: search.seed });
  if (search?.algorithm === 'beam') Object.assign(policy, { width: search.width });
  if (search?.algorithm === 'pareto-reflection') Object.assign(policy, { parents: search.parents, seed: search.seed });
  if (search?.algorithm === 'gepa') Object.assign(policy, {
    engineVersion: search.engineVersion, maxMetricCalls: search.maxMetricCalls, seed: search.seed,
  });
  if (['tpe', 'smac'].includes(search?.algorithm)) Object.assign(policy, { engineVersion: search.engineVersion, seed: search.seed });
  return { fixed, policy };
}

export function bindImprovementStudy(plan, bindings) {
  const entries = improvementStudyEntries(plan);
  const references = entries.map(([arm, request]) => {
    const binding = bindings[arm];
    const { campaignId, driverSha256 } = binding.reference;
    const expected = improvementBinding(campaignId, binding.plan, driverSha256);
    if (!isDeepStrictEqual(expected, binding.reference) || campaignId !== request.campaignId ||
        expected.bindingFingerprint !== request.bindingFingerprint) throw new Error('Improvement study arm differs from its binding');
    if (binding.plan.search?.algorithm === 'fixed-component') {
      throw new Error('A fixed component campaign has external search costs and cannot enter a search policy study');
    }
    return expected;
  });
  const arms = entries.map(([arm]) => splitPolicy(bindings[arm].plan));
  if (references.some(ref => ref.driverSha256 !== references[0].driverSha256) ||
      arms.some(arm => !isDeepStrictEqual(arm.fixed, arms[0].fixed)) ||
      new Set(arms.map(({ policy }) => hash(policy))).size !== arms.length) {
    throw new Error('Improvement study bindings must differ only in their search policies');
  }
  const invocations = references.reduce((sum, ref) => sum + ref.maxCalls, 0);
  const budgetMicrousd = references.reduce((sum, ref) => sum + ref.budgetMicrousd, 0);
  if (invocations > plan.maximumInvocations || budgetMicrousd > plan.maximumBudgetMicrousd) {
    throw new Error('Improvement study exceeds its combined limits');
  }
  return { invocations, budgetMicrousd, policies: Object.fromEntries(entries.map(([arm], index) => [arm, arms[index].policy])) };
}

function summarize(artifact, policy) {
  return {
    policy,
    baselinePasses: artifact.result.holdoutBaseline.passes,
    candidatePasses: artifact.result.holdoutCandidate.passes,
    qualified: artifact.result.improved,
    logicalCalls: artifact.calls.length,
    liabilityMicrousd: artifact.result.liabilityMicrousd,
  };
}

function pairedReport(control, treatment, limits) {
  const rows = control.plan.datasets.holdout.map(({ id, critical }, index) => ({
    id, critical,
    controlBaseline: control.result.holdoutBaseline.evaluations[index].passed,
    treatmentBaseline: treatment.result.holdoutBaseline.evaluations[index].passed,
    controlCandidate: control.result.holdoutCandidate.evaluations[index].passed,
    treatmentCandidate: treatment.result.holdoutCandidate.evaluations[index].passed,
  }));
  const baselineDisagreements = rows.filter(row => row.controlBaseline !== row.treatmentBaseline).map(row => row.id);
  const left = summarize(control, limits.policies.control);
  const right = summarize(treatment, limits.policies.treatment);
  let decision = 'no_qualified_arm';
  if (baselineDisagreements.length) decision = 'inconclusive';
  else if (left.qualified && right.qualified) {
    decision = left.candidatePasses === right.candidatePasses ? 'tie'
      : left.candidatePasses > right.candidatePasses ? 'control' : 'treatment';
  } else if (left.qualified || right.qualified) decision = left.qualified ? 'control' : 'treatment';
  return { decision, holdoutCases: rows.length, baselineDisagreements,
    controlOnlyPasses: rows.filter(row => row.controlCandidate && !row.treatmentCandidate).length,
    treatmentOnlyPasses: rows.filter(row => !row.controlCandidate && row.treatmentCandidate).length,
    control: left, treatment: right, rows };
}

function multiReport(sources, limits) {
  const entries = Object.entries(sources);
  const rows = sources.control.plan.datasets.holdout.map(({ id, critical }, index) => ({
    id, critical, arms: Object.fromEntries(entries.map(([arm, { result }]) => [arm, {
      baseline: result.holdoutBaseline.evaluations[index].passed,
      candidate: result.holdoutCandidate.evaluations[index].passed,
    }])),
  }));
  const baselineDisagreements = rows.filter(({ arms }) => Object.values(arms).some(value => value.baseline !== arms.control.baseline))
    .map(({ id }) => id);
  const summaries = entries.map(([arm, artifact]) => [arm, summarize(artifact, limits.policies[arm])]);
  const qualified = summaries.filter(([, summary]) => summary.qualified);
  const best = Math.max(...qualified.map(([, summary]) => summary.candidatePasses));
  const leaders = baselineDisagreements.length ? [] : qualified.filter(([, summary]) => summary.candidatePasses === best)
    .map(([arm]) => arm);
  const decision = baselineDisagreements.length ? 'inconclusive'
    : leaders.length === 0 ? 'no_qualified_arm' : leaders.length === 1 ? 'winner' : 'tie';
  return { decision, winner: leaders.length === 1 ? leaders[0] : null, leaders, holdoutCases: rows.length,
    baselineDisagreements, arms: Object.fromEntries(summaries), rows };
}

export function improvementStudyHasWinner(record) {
  return record.schema === multiRecordSchema ? record.report.decision === 'winner' : pairedArms.includes(record.report.decision);
}

function checkDistinctResponses(sources) {
  const responses = new Map();
  for (const [arm, artifact] of Object.entries(sources)) {
    for (const event of artifact.accounting) {
      if (event.type !== 'provider-usage') continue;
      if (responses.has(event.responseId) && responses.get(event.responseId) !== arm) {
        throw new Error('Improvement study reuses a provider response across arms');
      }
      responses.set(event.responseId, arm);
    }
  }
}

function orderedSources(plan, rawSources) {
  const arms = improvementStudyEntries(plan).map(([arm]) => arm);
  fields(rawSources, arms);
  return Object.fromEntries(arms.map(arm => [arm, rawSources[arm]]));
}

export async function freezeImprovementStudy(value, rawSources) {
  const plan = readImprovementStudyPlan(value);
  const sources = orderedSources(plan, rawSources);
  const limits = bindImprovementStudy(plan, sources);
  await Promise.all(Object.values(sources).map(artifact => replayImprovementSelection(artifact)));
  checkDistinctResponses(sources);
  const body = { schema: multiArm(plan) ? multiCheckpointSchema : checkpointSchema, plan, studyFingerprint: hash(plan), limits, sources };
  return { ...body, fingerprint: hash(body) };
}

export async function verifyImprovementStudyCheckpoint({ checkpoint, expectedStudyFingerprint, expectedCheckpointFingerprint }) {
  if (checkpoint?.schema !== (multiArm(checkpoint?.plan) ? multiCheckpointSchema : checkpointSchema) || typeof expectedStudyFingerprint !== 'string' ||
      typeof expectedCheckpointFingerprint !== 'string' || checkpoint.studyFingerprint !== expectedStudyFingerprint ||
      checkpoint.fingerprint !== expectedCheckpointFingerprint) throw new Error('Improvement study checkpoint differs from its retained pins');
  const replayed = await freezeImprovementStudy(checkpoint.plan, checkpoint.sources);
  if (!isDeepStrictEqual(checkpoint, replayed)) throw new Error('Improvement study checkpoint differs from replay');
  return replayed;
}

export function sealImprovementHoldoutProgress(checkpointFingerprint, arm, { calls, accounting }) {
  const body = { schema: progressSchema, checkpointFingerprint, arm, calls, accounting };
  return { ...body, fingerprint: hash(body) };
}

export function readImprovementHoldoutProgress(value, expectedFingerprint, checkpointFingerprint, arm) {
  if (value === null && expectedFingerprint === null) return { calls: [], accounting: [] };
  const { calls, accounting } = fields(value, ['schema', 'checkpointFingerprint', 'arm', 'calls', 'accounting', 'fingerprint']);
  if (!Array.isArray(calls) || calls.length === 0 || !Array.isArray(accounting) ||
      value.fingerprint !== expectedFingerprint ||
      !isDeepStrictEqual(value, sealImprovementHoldoutProgress(checkpointFingerprint, arm, { calls, accounting }))) {
    throw new Error('Improvement holdout progress differs from its retained pin');
  }
  return { calls, accounting };
}

export async function collectImprovementStudy(value, rawSources) {
  const plan = readImprovementStudyPlan(value);
  const sources = orderedSources(plan, rawSources);
  const limits = bindImprovementStudy(plan, sources);
  await Promise.all(Object.values(sources).map(artifact => replayImprovementArtifact(artifact)));
  checkDistinctResponses(sources);
  const body = { schema: multiArm(plan) ? multiRecordSchema : recordSchema, plan, studyFingerprint: hash(plan), limits, sources,
    report: multiArm(plan) ? multiReport(sources, limits) : pairedReport(sources.control, sources.treatment, limits) };
  return { ...body, fingerprint: hash(body) };
}

function verifyArmSelectionPrefix(selected, { calls, accounting, result, request }) {
  const { holdoutBaseline, holdoutCandidate, improved, liabilityMicrousd, ...selection } = result;
  const { liabilityMicrousd: _prior, ...frozen } = selected.result;
  if (!isDeepStrictEqual(request, selected.request) ||
      !isDeepStrictEqual(calls.slice(0, selected.calls.length), selected.calls) ||
      !isDeepStrictEqual(accounting.slice(0, selected.accounting.length), selected.accounting) ||
      !isDeepStrictEqual(selection, frozen)) {
    throw new Error('Improvement study report does not continue from the retained selections');
  }
}

function verifyStudySelectionPrefix(checkpoint, record) {
  for (const [arm, selected] of Object.entries(checkpoint.sources)) {
    verifyArmSelectionPrefix(selected, record.sources[arm]);
  }
}

export async function verifyImprovementStudyStep(checkpoint, arm, previous, value) {
  const selected = checkpoint.sources[arm];
  const prefix = readImprovementHoldoutProgress(previous, previous?.fingerprint ?? null, checkpoint.fingerprint, arm);
  const pending = value?.status === 'pending';
  if (!pending && value?.status !== 'complete') throw new Error('Invalid holdout step result');
  fields(value, ['status', pending ? 'progress' : 'artifact']);
  let receipts;
  if (pending) {
    receipts = readImprovementHoldoutProgress(value.progress, value.progress.fingerprint, checkpoint.fingerprint, arm);
  } else {
    await replayImprovementArtifact(value.artifact);
    verifyArmSelectionPrefix(selected, value.artifact);
    receipts = { calls: value.artifact.calls.slice(selected.calls.length), accounting: value.artifact.accounting.slice(selected.accounting.length) };
  }
  if (receipts.calls.length !== prefix.calls.length + 1 ||
      !isDeepStrictEqual(receipts.calls.slice(0, prefix.calls.length), prefix.calls) ||
      !isDeepStrictEqual(receipts.accounting.slice(0, prefix.accounting.length), prefix.accounting)) {
    throw new Error('Holdout step must extend the retained evidence by one call');
  }
  if (!pending) return;
  const request = selected.request ?? { campaignId: selected.reference.campaignId, bindingFingerprint: selected.reference.bindingFingerprint };
  const replayed = await runImprovementArtifact({ plan: selected.plan, reference: selected.reference }, request,
    { retainedSelection: selected, holdoutPrefix: receipts, replayHoldoutPrefix: true });
  if (!isDeepStrictEqual(replayed, receipts)) throw new Error('Pending holdout result already completes the arm');
}

export async function collectQualifiedImprovementStudy(value) {
  const { arms } = fields(value, ['checkpoint', 'expectedStudyFingerprint', 'expectedCheckpointFingerprint', 'arms']);
  const checkpoint = await verifyImprovementStudyCheckpoint(value);
  const sources = Object.fromEntries(Object.entries(orderedSources(checkpoint.plan, arms)).map(([arm, receipt]) => {
    const { artifact, expectedFingerprint } = fields(receipt, ['artifact', 'expectedFingerprint']);
    if (typeof expectedFingerprint !== 'string' || artifact?.fingerprint !== expectedFingerprint) {
      throw new Error('Qualified study arm differs from its retained pin');
    }
    return [arm, artifact];
  }));
  const record = await collectImprovementStudy(checkpoint.plan, sources);
  verifyStudySelectionPrefix(checkpoint, record);
  return record;
}

export async function verifyImprovementStudy(value) {
  const staged = Boolean(value && Object.hasOwn(value, 'checkpoint'));
  const { record, expectedStudyFingerprint } = fields(value, [
    'record', 'expectedStudyFingerprint', ...(staged ? ['checkpoint', 'expectedCheckpointFingerprint'] : []),
  ]);
  const studyFingerprint = improvementStudyPlanFingerprint(record?.plan);
  if (expectedStudyFingerprint !== studyFingerprint || record.studyFingerprint !== studyFingerprint) {
    throw new Error('Improvement study differs from its retained pin');
  }
  const replayed = await collectImprovementStudy(record.plan, record.sources);
  if (!isDeepStrictEqual(record, replayed)) throw new Error('Improvement study differs from replay');
  const result = { verified: true, studyFingerprint, fingerprint: replayed.fingerprint, decision: replayed.report.decision };
  if (!staged) return result;
  const checkpoint = await verifyImprovementStudyCheckpoint(value);
  verifyStudySelectionPrefix(checkpoint, replayed);
  return { ...result, checkpointFingerprint: checkpoint.fingerprint };
}

export async function replayPinnedImprovementStudy(value) {
  const { record: source, expectedStudyFingerprint: studyFingerprint, expectedRecordFingerprint: recordFingerprint } =
    fields(value, ['record', 'expectedStudyFingerprint', 'expectedRecordFingerprint']);
  const record = structuredClone(source);
  if (record?.fingerprint !== recordFingerprint) throw new Error('Optimizer study report differs from the retained fingerprint');
  await verifyImprovementStudy({ record, expectedStudyFingerprint: studyFingerprint });
  return record;
}

export async function replayQualifiedImprovementStudy(value) {
  const record = await replayPinnedImprovementStudy(value);
  if (!improvementStudyHasWinner(record)) throw new Error('An optimizer study must name a unique qualified arm');
  const winner = record.report.winner ?? record.report.decision;
  return { artifact: record.sources[winner], study: { studyFingerprint: record.studyFingerprint, recordFingerprint: record.fingerprint, winner } };
}
