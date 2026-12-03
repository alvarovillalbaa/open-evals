import { isDeepStrictEqual } from 'node:util';
import { stableHash } from './hash.ts';
import { isScenarioCampaignId as isId, replayPinnedScenarioArchive, SCENARIO_CAMPAIGN_ARTIFACT_BYTES }
  from './scenario-campaign-artifact.mjs';
import { readSystemPlan } from './system-run.ts';

export const SCENARIO_TRAJECTORY_PLAN_BYTES = 32 * 1024;
export const SCENARIO_TRAJECTORY_REPLAY_BYTES = SCENARIO_CAMPAIGN_ARTIFACT_BYTES + 2 * SCENARIO_TRAJECTORY_PLAN_BYTES;
const MAX_TURNS = 20;
const MAX_NODE_CALLS = MAX_TURNS * 64;
const MAX_SCOPED_CALLS = 32 * MAX_NODE_CALLS;
const planSchema = 'open-evals-scenario-trajectory-plan-v1';
const replyPlanSchema = 'open-evals-scenario-trajectory-plan-v2';
const isSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isInteger = (value, minimum, maximum) => Number.isSafeInteger(value) && value >= minimum && value <= maximum;
const isScalar = value => value === null || typeof value === 'boolean' || Number.isFinite(value) ||
  (typeof value === 'string' && Buffer.byteLength(value) <= 2048);
const isReplyCheck = check => check?.kind === 'target_reply_count' || check?.kind === 'target_reply_sequence';
const isReplyLiteral = value => typeof value === 'string' && Boolean(value.trim()) && Buffer.byteLength(value) <= 2048;
const schemaForChecks = checks => checks.some(isReplyCheck) ? replyPlanSchema : planSchema;

function fields(value, required, optional = []) {
  return value && typeof value === 'object' && !Array.isArray(value) && required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

function validCheck(check) {
  const base = ['id', 'severity', 'kind'];
  if (!isId(check?.id) || !['required', 'diagnostic'].includes(check.severity)) return false;
  if (isReplyCheck(check)) {
    if (!['contains', 'equals'].includes(check.match)) return false;
    return check.kind === 'target_reply_count'
      ? fields(check, [...base, 'match', 'text', 'minimum', 'maximum']) && isReplyLiteral(check.text) &&
        isInteger(check.minimum, 0, MAX_TURNS) && isInteger(check.maximum, check.minimum, MAX_TURNS)
      : fields(check, [...base, 'match', 'texts']) && Array.isArray(check.texts) &&
        isInteger(check.texts.length, 1, MAX_TURNS) && Array.from(check.texts).every(isReplyLiteral);
  }
  if (check.kind === 'tool_count') {
    return fields(check, [...base, 'minimum', 'maximum'], ['nodeId', 'tool']) &&
      (!Object.hasOwn(check, 'nodeId') || isId(check.nodeId)) && (!Object.hasOwn(check, 'tool') || isId(check.tool)) &&
      isInteger(check.minimum, 0, MAX_SCOPED_CALLS) && isInteger(check.maximum, check.minimum, MAX_SCOPED_CALLS);
  }
  if (!isId(check.nodeId)) return false;
  if (check.kind === 'tool_sequence') {
    return fields(check, [...base, 'nodeId', 'tools', 'mode']) && ['exact', 'subsequence'].includes(check.mode) &&
      Array.isArray(check.tools) && check.tools.length <= MAX_NODE_CALLS && Array.from(check.tools).every(isId) &&
      (check.mode === 'exact' || check.tools.length > 0);
  }
  return check.kind === 'tool_argument_equals' && fields(check, [...base, 'nodeId', 'tool', 'occurrence', 'path', 'expected']) &&
    isId(check.tool) && isInteger(check.occurrence, 1, MAX_NODE_CALLS) && isScalar(check.expected) &&
    Array.isArray(check.path) && isInteger(check.path.length, 1, 16) && Array.from(check.path).every(part =>
      (typeof part === 'string' && part.length <= 128) || isInteger(part, 0, Number.MAX_SAFE_INTEGER));
}

export function validateScenarioTrajectoryPolicy(span, checks) {
  if (!fields(span, ['firstTurn', 'lastTurn'], ['rootNodeId', 'includeDescendants']) ||
      !isInteger(span.firstTurn, 1, MAX_TURNS) || !isInteger(span.lastTurn, span.firstTurn, MAX_TURNS) ||
      (Object.hasOwn(span, 'rootNodeId') && !isId(span.rootNodeId)) ||
      (Object.hasOwn(span, 'includeDescendants') && (!span.rootNodeId || typeof span.includeDescendants !== 'boolean')) ||
      !Array.isArray(checks) || !isInteger(checks.length, 1, 64) || !Array.from(checks).every(validCheck) ||
      (span.rootNodeId && checks.every(isReplyCheck)) ||
      !checks.some(check => check.severity === 'required') || new Set(checks.map(check => check.id)).size !== checks.length ||
      Buffer.byteLength(JSON.stringify({ span, checks })) > SCENARIO_TRAJECTORY_PLAN_BYTES) {
    throw new Error('Invalid scenario trajectory plan');
  }
}

export function sealScenarioTrajectoryPlan(plan) {
  if (!fields(plan, ['schema', 'sourceFingerprint', 'runId', 'span', 'checks']) ||
      ![planSchema, replyPlanSchema].includes(plan.schema) || !isSha(plan.sourceFingerprint) || !isId(plan.runId) ||
      Buffer.byteLength(JSON.stringify(plan)) > SCENARIO_TRAJECTORY_PLAN_BYTES) {
    throw new Error('Invalid scenario trajectory plan');
  }
  validateScenarioTrajectoryPolicy(plan.span, plan.checks);
  if (plan.schema === planSchema && plan.checks.some(isReplyCheck)) {
    throw new Error('Target reply checks require trajectory plan version 2');
  }
  return { plan, planFingerprint: stableHash(plan, 64) };
}

export class UnavailableTrajectory extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function scopedNodes(nodes, span) {
  if (!span.rootNodeId) return nodes;
  if (!nodes.some(node => node.id === span.rootNodeId)) {
    throw new UnavailableTrajectory('scope_not_recorded', 'Unknown trajectory root node');
  }
  const included = new Set([span.rootNodeId]);
  if (span.includeDescendants) {
    while (true) {
      const before = included.size;
      for (const node of nodes) if (node.dependsOn.some(parent => included.has(parent))) included.add(node.id);
      if (before === included.size) break;
    }
  }
  return nodes.filter(node => included.has(node.id));
}

function sameArgumentPath(left, right) {
  // JSON fingerprints spell both signs of zero as 0. Keep path equality in step with the fingerprint.
  return left.length === right.length && left.every((segment, index) => segment === right[index]);
}

function checkScope(check, nodes) {
  const node = check.nodeId ? nodes.find(node => node.id === check.nodeId) : undefined;
  if (check.nodeId && !node) {
    throw new UnavailableTrajectory('scope_not_recorded', 'Trajectory check is outside its node scope');
  }
  if (check.kind === 'tool_argument_equals') {
    const paths = node.toolEvidence?.argumentPaths.find(entry => entry.tool === check.tool)?.paths ?? [];
    if (!paths.some(path => sameArgumentPath(path, check.path))) {
      throw new UnavailableTrajectory('scope_not_recorded', 'Trajectory tool argument path is outside the recorded projection');
    }
  }
}

function toolCheck(check, evidence) {
  const traces = evidence.flatMap(turn => check.nodeId ? [turn.get(check.nodeId)] : [...turn.values()]);
  if (traces.some(trace => !trace?.complete)) return { status: 'unavailable' };
  const calls = traces.flatMap(trace => trace.calls).filter(call => !check.tool || call.tool === check.tool);
  let passed;
  if (check.kind === 'tool_count') {
    passed = calls.length >= check.minimum && calls.length <= check.maximum;
  } else if (check.kind === 'tool_argument_equals') {
    const argument = calls[check.occurrence - 1]?.arguments.find(entry => sameArgumentPath(entry.path, check.path));
    passed = argument !== undefined && isDeepStrictEqual(argument.value, check.expected === 0 ? 0 : check.expected);
  } else if (check.mode === 'exact') {
    passed = isDeepStrictEqual(calls.map(call => call.tool), check.tools);
  } else {
    passed = sequenceMatches(calls, check.tools, (call, tool) => call.tool === tool);
  }
  return { status: passed ? 'passed' : 'failed', ...(check.kind === 'tool_count' ? { observedCount: calls.length } : {}) };
}

function sequenceMatches(observed, required, matches) {
  let next = 0;
  for (const item of observed) {
    if (matches(item, required[next])) {
      next++;
      if (next === required.length) return true;
    }
  }
  return false;
}

function replyCheck(check, selected) {
  const replies = selected.map(event => event.output);
  if (replies.some(reply => typeof reply !== 'string')) return { status: 'unavailable' };
  const matches = check.match === 'equals' ? (reply, literal) => reply === literal : (reply, literal) => reply.includes(literal);
  if (check.kind === 'target_reply_sequence') {
    return { status: sequenceMatches(replies, check.texts, matches) ? 'passed' : 'failed' };
  }
  const observedCount = replies.filter(reply => matches(reply, check.text)).length;
  return { observedCount, status: observedCount >= check.minimum && observedCount <= check.maximum ? 'passed' : 'failed' };
}

function trajectoryNodes(plan) {
  const target = plan.externalTarget;
  return target?.kind === 'system' ? readSystemPlan(target.plan).nodes : undefined;
}

function toolNodes(campaign, checks) {
  if (checks.every(isReplyCheck)) return [];
  const graph = trajectoryNodes(campaign);
  if (!graph) {
    throw new UnavailableTrajectory('target_without_graph', 'Trajectory needs a scored system campaign case');
  }
  return graph;
}

const isTargetReceipt = event => event.stage === 'target' && event.type === 'completed';
const turnReference = (event, turn) => ({ turn, targetSequence: event.sequence,
  ...(event.systemRun ? { graphFingerprint: event.systemRun.fingerprint } : {}) });

export async function inspectScenarioTrajectory(artifact) {
  const archive = await replayPinnedScenarioArchive(artifact, artifact?.fingerprint);
  const nodes = trajectoryNodes(archive.plan);
  const cases = archive.results.filter(result => result.status === 'scored').map(({ runId, scenarioId }) =>
    ({ runId, scenarioId, turns: [] }));
  const byId = new Map(cases.map(entry => [entry.runId, entry.turns]));
  for (const event of archive.events) {
    const turns = byId.get(event.runId);
    if (!turns || !isTargetReceipt(event)) continue;
    turns.push({ ...turnReference(event, turns.length + 1),
      completeToolTraceNodeIds: (event.systemRun?.events ?? []).filter(nodeEvent =>
        nodeEvent.type === 'completed' && nodeEvent.receipt.toolTrace?.complete).map(nodeEvent => nodeEvent.nodeId) });
  }
  return { schema: nodes ? 'open-evals-scenario-trajectory-cases-v1' : 'open-evals-scenario-trajectory-cases-v2',
    sourceFingerprint: archive.fingerprint, cases,
    nodes: (nodes ?? []).map(({ id, dependsOn, toolEvidence }) => ({ id, dependsOn, toolEvidence: toolEvidence ?? null })) };
}

function requireScoredCase(archive, runId) {
  if (!archive.results.some(item => item.runId === runId && item.status === 'scored')) {
    throw new UnavailableTrajectory('unscored_case', 'Trajectory needs a scored campaign case');
  }
}

function selectTargetTurns(archive, runId, { firstTurn, lastTurn }) {
  const turns = archive.events.filter(event => event.runId === runId && isTargetReceipt(event));
  if (turns.length < lastTurn) {
    throw new UnavailableTrajectory('span_not_recorded', 'Trajectory span exceeds the recorded target turns');
  }
  return turns.slice(firstTurn - 1, lastTurn);
}

export function isScenarioReplySpan(span) {
  return fields(span, ['firstTurn', 'lastTurn']) &&
    isInteger(span.firstTurn, 1, MAX_TURNS) && isInteger(span.lastTurn, span.firstTurn, MAX_TURNS);
}

export function projectVerifiedScenarioReplies(archive, runId, span) {
  requireScoredCase(archive, runId);
  const turns = selectTargetTurns(archive, runId, span);
  return {
    output: turns.map(event => event.output).join('\n\n'),
    turns: turns.map((event, index) => turnReference(event, span.firstTurn + index)),
  };
}

function selectTrajectory(archive, plan) {
  const graph = toolNodes(archive.plan, plan.checks);
  requireScoredCase(archive, plan.runId);
  const nodes = scopedNodes(graph, plan.span);
  const selected = selectTargetTurns(archive, plan.runId, plan.span);
  for (const check of plan.checks) checkScope(check, nodes);
  return { nodes, selected };
}

export function plannedScenarioTrajectoryNodeIds(campaign, scenario, { span, checks }) {
  if (span.lastTurn > scenario.execution.max_user_turns) {
    throw new Error('Trajectory span exceeds the planned target turns');
  }
  // Registered campaigns allocate UUID run IDs. Include their envelope in the plan's byte limit.
  sealScenarioTrajectoryPlan({ schema: schemaForChecks(checks), sourceFingerprint: '0'.repeat(64),
    runId: '00000000-0000-4000-8000-000000000000', span, checks });
  const nodes = scopedNodes(toolNodes(campaign, checks), span);
  for (const check of checks.filter(check => !isReplyCheck(check))) {
    checkScope(check, nodes);
    if (check.severity === 'required' && nodes.some(node => (!check.nodeId || check.nodeId === node.id) && !node.toolEvidence)) {
      throw new Error('Required trajectory check needs a declared tool evidence policy');
    }
  }
  return nodes.map(node => node.id).sort();
}

async function readTrajectorySelection(artifact, plan) {
  if (artifact?.fingerprint !== plan.sourceFingerprint) throw new Error('Trajectory plan or source differs from its retained fingerprint');
  return selectTrajectory(await replayPinnedScenarioArchive(artifact, plan.sourceFingerprint), plan);
}

export async function prepareScenarioTrajectoryPlan(artifact, value) {
  const pinned = sealScenarioTrajectoryPlan(value);
  await readTrajectorySelection(artifact, pinned.plan);
  return pinned;
}

export async function evaluateScenarioTrajectory(value) {
  if (!fields(value, ['artifact', 'plan', 'planFingerprint'])) throw new Error('Invalid trajectory evaluation request');
  const { artifact, plan, planFingerprint } = value;
  if (sealScenarioTrajectoryPlan(plan).planFingerprint !== planFingerprint) {
    throw new Error('Trajectory plan or source differs from its retained fingerprint');
  }
  return trajectoryReport(plan, planFingerprint, await readTrajectorySelection(artifact, plan));
}

// The comparison replays each archive before projecting any of its trajectory evidence.
export function projectVerifiedScenarioTrajectory(archive, runId, { span, checks }) {
  const { plan, planFingerprint } = sealScenarioTrajectoryPlan({
    schema: schemaForChecks(checks), sourceFingerprint: archive.fingerprint, runId, span, checks,
  });
  try {
    return { status: 'observed', report: trajectoryReport(plan, planFingerprint, selectTrajectory(archive, plan)) };
  } catch (error) {
    if (!(error instanceof UnavailableTrajectory)) throw error;
    return { status: 'unavailable', code: error.code };
  }
}

function trajectoryReport(plan, planFingerprint, { nodes, selected }) {
  const evidence = nodes.length ? selected.map(({ systemRun }) => {
    const receipts = new Map(systemRun.events.filter(event => event.type === 'completed').map(event => [event.nodeId, event.receipt]));
    return new Map(nodes.map(({ id }) => [id, receipts.get(id)?.toolTrace]));
  }) : [];
  const checks = plan.checks.map(check => ({ id: check.id, kind: check.kind, severity: check.severity,
    ...(isReplyCheck(check) ? replyCheck(check, selected) : toolCheck(check, evidence)) }));
  const body = {
    schema: plan.schema === planSchema ? 'open-evals-scenario-trajectory-report-v1' : 'open-evals-scenario-trajectory-report-v2',
    sourceFingerprint: plan.sourceFingerprint, planFingerprint, runId: plan.runId,
    nodeIds: nodes.map(node => node.id),
    turns: selected.map((event, index) => turnReference(event, plan.span.firstTurn + index)),
    checks, decision: checks.every(check => check.severity === 'diagnostic' || check.status === 'passed') ? 'pass' : 'fail',
  };
  return { ...body, fingerprint: stableHash(body, 64) };
}

export async function verifyScenarioTrajectory(value) {
  if (!fields(value, ['artifact', 'plan', 'planFingerprint', 'report'])) throw new Error('Invalid trajectory verification request');
  const { report, ...source } = value;
  const expected = await evaluateScenarioTrajectory(source);
  if (!isDeepStrictEqual(report, expected)) throw new Error('Trajectory report differs from replay');
  return { verified: true, fingerprint: expected.fingerprint, decision: expected.decision };
}

export async function projectScenarioMetricInputs(value) {
  if (!fields(value, ['schema', 'sources']) || value.schema !== 'open-evals-scenario-metric-inputs-request-v1' ||
      !Array.isArray(value.sources) || !isInteger(value.sources.length, 1, 100)) {
    throw new Error('Invalid scenario metric inputs request');
  }
  const sources = new Set();
  const rows = new Map();
  for (const source of value.sources) {
    if (!fields(source, ['artifact', 'expectedFingerprint', 'cases']) || !isSha(source.expectedFingerprint) ||
        sources.has(source.expectedFingerprint) || !Array.isArray(source.cases) ||
        !isInteger(source.cases.length, 1, 100 - rows.size)) {
      throw new Error('Invalid scenario metric source');
    }
    const { artifact, expectedFingerprint, cases } = source;
    sources.add(expectedFingerprint);
    const archive = await replayPinnedScenarioArchive(artifact, expectedFingerprint);
    for (const item of cases) {
      if (!fields(item, ['rowId', 'runId', 'span']) || !isId(item.rowId) || !isId(item.runId) ||
          rows.has(item.rowId) || !isScenarioReplySpan(item.span)) {
        throw new Error('Invalid scenario metric row');
      }
      const { rowId, runId, span } = item;
      const { output, turns } = projectVerifiedScenarioReplies(archive, runId, span);
      rows.set(rowId, {
        output: { rowId, output },
        evidence: { rowId, sourceFingerprint: expectedFingerprint, runId, turns },
      });
    }
  }
  const ordered = [...rows.keys()].sort().map(rowId => rows.get(rowId));
  const body = { schema: 'open-evals-scenario-metric-inputs-v1',
    outputs: ordered.map(row => row.output), evidence: ordered.map(row => row.evidence) };
  if (Buffer.byteLength(JSON.stringify(body)) > 1_048_576) throw new Error('Scenario metric projection exceeds the input limit');
  return { ...body, fingerprint: stableHash(body, 64) };
}

export const scenarioTrajectoryOperations = {
  plan: sealScenarioTrajectoryPlan,
  evaluate: evaluateScenarioTrajectory,
  verify: verifyScenarioTrajectory,
  'metric-inputs': projectScenarioMetricInputs,
};
