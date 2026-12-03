import assert from 'node:assert/strict';
import test from 'node:test';
import { countSystemJudgments, projectSystemCalibrationCase, projectSystemToolTrace, readSystemPlan, runSystem,
  runSystemArtifact, systemBindingReference, verifySystemRun } from '../../packages/core/src/system-run.ts';
import { systemEvidenceJudge } from '../../packages/core/src/scenario-run.ts';
import { openAIDecisionsSystemJudge } from '../../packages/adapters/src/openai-decisions.ts';

const node = (id, kind, overrides = {}) => ({ id, kind, adapter: `${kind}-adapter`,
  provider: 'fixture-provider', model: `fixture-${kind}`, instructions: `Run ${id}`,
  dependsOn: [], reads: [], receiveInput: false, output: { type: 'string' }, ...overrides });
const plan = { schema: 'open-evals-system-plan-v1', id: 'mixed-system', concurrency: 2,
  nodes: [
    node('a', 'llm', { receiveInput: true }),
    node('b', 'agent'),
    node('c', 'agent', { dependsOn: ['a', 'b'], reads: ['a', 'b'], output: { type: 'object', required: { reply: 'string' } } }),
    node('d', 'llm', { dependsOn: ['c', 'b'], reads: ['c'] }),
  ],
  outputs: ['d'],
};
const receipt = ({ id, adapter, provider, model }, output) => ({ adapter, provider, model,
  requestId: `receipt-${id}`, output, usage: { inputTokens: 2, outputTokens: 1 } });

test('parallel LLM and agent nodes fan in before a sequential projection', { timeout: 1500 }, async () => {
  const input = { question: 'When is the office open?' };
  const blocker = Promise.withResolvers();
  const seen = [];
  const result = await runSystem(plan, input, { async invoke({ node, evidence }) {
    seen.push(node.id);
    if (node.id === 'a') {
      assert.deepEqual(evidence, { input, dependencies: [] });
      evidence.input.question = 'mutated by driver';
      await blocker.promise;
      return receipt(node, 'Nine');
    }
    if (node.id === 'b') {
      assert.deepEqual(evidence, { dependencies: [] });
      assert.deepEqual(seen, ['a', 'b']);
      blocker.resolve();
      return receipt(node, 'Five');
    }
    if (node.id === 'c') {
      assert.deepEqual(evidence, { dependencies: [{ id: 'a', output: 'Nine' }, { id: 'b', output: 'Five' }] });
      return receipt(node, { reply: 'Nine to five' });
    }
    assert.deepEqual(evidence, { dependencies: [{ id: 'c', output: { reply: 'Nine to five' } }] });
    return receipt(node, evidence.dependencies[0].output.reply);
  } });
  assert.deepEqual(seen, ['a', 'b', 'c', 'd']);
  assert.deepEqual(result.events.slice(0, 2).map(event => [event.type, event.nodeId]), [['started', 'a'], ['started', 'b']]);
  assert.deepEqual(result.outputs, [{ id: 'd', output: 'Nine to five' }]);
  assert.deepEqual(verifySystemRun(plan, input, JSON.parse(JSON.stringify(result))), result);

  const altered = structuredClone(result);
  const position = altered.events.findIndex(event => event.type === 'started' && event.nodeId === 'c');
  altered.events.splice(2, 0, ...altered.events.splice(position, 1));
  assert.throws(() => verifySystemRun(plan, input, altered), /dependencies or beyond concurrency/);
  const wrongIdentity = structuredClone(result);
  wrongIdentity.events.find(event => event.type === 'completed').receipt.model = 'unplanned-model';
  assert.throws(() => verifySystemRun(plan, input, wrongIdentity), /declared adapter/);
  assert.throws(() => verifySystemRun(plan, { question: 'Different question' }, result), /does not match replay/);
  assert.throws(() => verifySystemRun(plan, input, { ...result, outputs: [] }), /does not match replay/);
});

test('failed output blocks descendants while an independent node completes', async () => {
  const wrongOutput = structuredClone(plan);
  wrongOutput.nodes[0].output = { type: 'object', required: { start: 'number' } };
  const result = await runSystem(wrongOutput, null, { async invoke({ node }) {
    assert.ok(['a', 'b'].includes(node.id));
    return receipt(node, node.id === 'a' ? { start: 'nine' } : 'Five');
  } });
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.outputs, []);
  assert.deepEqual(result.events.filter(event => event.type !== 'started').map(({ type, nodeId, reason, unavailable }) =>
    [type, nodeId, reason ?? unavailable]), [
    ['failed', 'a', 'invalid_output'], ['completed', 'b', undefined], ['blocked', 'c', ['a']], ['blocked', 'd', ['c']],
  ]);
  assert.deepEqual(verifySystemRun(wrongOutput, null, result), result);
});

test('rejects cycles, undeclared reads, and repeated provider response IDs', async () => {
  const invalid = structuredClone(plan);
  invalid.nodes[0].dependsOn = ['d'];
  assert.throws(() => readSystemPlan(invalid), /cycle/);
  invalid.nodes[0].reads = ['b'];
  assert.throws(() => readSystemPlan(invalid), /only declared dependencies/);
  const result = await runSystem(plan, null, { async invoke({ node }) {
    return { ...receipt(node, 'Nine'), requestId: 'repeated' };
  } });
  assert.equal(result.status, 'failed');
  assert.equal(result.events.find(event => event.type === 'failed').reason, 'invalid_output');
});

test('cancellation stops new calls and returns even when the driver is still pending', { timeout: 1500 }, async () => {
  const controller = new AbortController();
  const began = Promise.withResolvers();
  const calls = [];
  const pending = runSystem({ ...plan, concurrency: 1 }, null, { signal: controller.signal, async invoke({ node }) {
    calls.push(node.id);
    began.resolve();
    return new Promise(() => {});
  } });
  await began.promise;
  controller.abort(new Error('Stopped by caller'));
  await assert.rejects(pending, /Stopped by caller/);
  assert.deepEqual(calls, ['a']);
});

test('system checks keep missing evidence, wrong values and actual invocation overlap distinct', async () => {
  const output = (node, path = []) => ({ kind: 'node_output', node, path });
  const handoff = (from, to, path = []) => ({ kind: 'handoff', from, to, path });
  const checked = { ...plan, schema: 'open-evals-system-plan-v2',
    nodes: [
      node('a', 'llm', { output: { type: 'object' } }),
      node('b', 'agent'),
      node('c', 'agent', { dependsOn: ['a', 'b'], reads: ['a'], output: { type: 'object' } }),
    ],
    outputs: ['c'],
    checks: [
      { id: 'null-value', kind: 'equals', severity: 'required', source: output('a', ['rows', 0]), expected: null },
      { id: 'transport-value', kind: 'same_value', severity: 'required', source: handoff('a', 'c', ['rows', 1]),
        reference: output('c', ['forwarded']) },
      { id: 'must-be-parallel', kind: 'parallel_overlap', severity: 'required', nodes: ['a', 'b'] },
      { id: 'missing-property', kind: 'equals', severity: 'diagnostic', source: output('a', ['missing']), expected: null },
    ],
  };
  const invoke = async ({ node }) => receipt(node, { a: { rows: [null, 40] }, b: 'metadata', c: { forwarded: 40 } }[node.id]);
  const input = { query: 'Check the handoff' };
  const passing = await runSystem(checked, input, { invoke });
  assert.equal(passing.schema, 'open-evals-system-run-v2');
  assert.equal(passing.evaluation.passed, true);
  assert.deepEqual(passing.evaluation.checks.map(check => check.status), ['passed', 'passed', 'passed', 'failed']);
  const sourceCompleted = passing.events.findIndex(event => event.nodeId === 'a' && event.type === 'completed') + 1;
  const targetStarted = passing.events.findIndex(event => event.nodeId === 'c' && event.type === 'started') + 1;
  const targetCompleted = passing.events.findIndex(event => event.nodeId === 'c' && event.type === 'completed') + 1;
  assert.deepEqual(passing.evaluation.checks[1].eventIndices, [sourceCompleted, targetStarted, targetCompleted]);
  assert.deepEqual(verifySystemRun(checked, input, JSON.parse(JSON.stringify(passing))), passing);

  const sequential = await runSystem({ ...checked, concurrency: 1 }, input, { invoke });
  assert.equal(sequential.status, 'completed');
  assert.equal(sequential.evaluation.passed, false);
  assert.equal(sequential.evaluation.checks[2].status, 'failed');
  const unavailable = await runSystem(checked, input, { async invoke(args) {
    if (args.node.id === 'a') throw new Error('Fixture stopped');
    return invoke(args);
  } });
  assert.equal(unavailable.status, 'failed');
  assert.equal(unavailable.evaluation.passed, false);
  assert.deepEqual(unavailable.evaluation.checks.map(check => check.status), Array(4).fill('unavailable'));
  assert.deepEqual(verifySystemRun(checked, input, unavailable), unavailable);

  const invalid = structuredClone(checked);
  invalid.checks[1].source.from = 'b';
  assert.throws(() => readSystemPlan(invalid), /needs a declared handoff/);
  assert.throws(() => readSystemPlan({ ...checked, schema: 'open-evals-system-plan-v1' }), /Invalid system plan/);
  assert.throws(() => verifySystemRun(checked, input, { ...passing, evaluation: sequential.evaluation }), /does not match replay/);
});

test('tool evidence gates scoped arguments, count and order while withholding unapproved data', async () => {
  const toolEvidence = { argumentPaths: [{ tool: 'lookup', paths: [['scope', 'reference'], ['flags', 1]] }] };
  const checked = { schema: 'open-evals-system-plan-v3', id: 'tool-system', concurrency: 1,
    nodes: [node('prepare', 'llm', { output: { type: 'object' } }),
      node('inspect', 'agent', { dependsOn: ['prepare'], reads: ['prepare'], toolEvidence })],
    outputs: ['inspect'],
    checks: [
      { id: 'carry-reference', kind: 'same_value', severity: 'required',
        source: { kind: 'tool_argument', node: 'inspect', tool: 'lookup', occurrence: 1, path: ['scope', 'reference'] },
        reference: { kind: 'handoff', from: 'prepare', to: 'inspect', path: ['reference'] } },
      { id: 'flag', kind: 'equals', severity: 'required',
        source: { kind: 'tool_argument', node: 'inspect', tool: 'lookup', occurrence: 1, path: ['flags', 1] }, expected: null },
      { id: 'avoid-write', kind: 'tool_count', severity: 'required', node: 'inspect', tool: 'fixture-write', minimum: 0, maximum: 0 },
      { id: 'enough-calls', kind: 'tool_count', severity: 'required', node: 'inspect', minimum: 2, maximum: 4 },
      { id: 'must-order', kind: 'tool_sequence', severity: 'required', node: 'inspect', tools: ['lookup', 'review'], mode: 'subsequence' },
      { id: 'exact-order', kind: 'tool_sequence', severity: 'diagnostic', node: 'inspect', tools: ['lookup', 'review'], mode: 'exact' },
    ],
  };
  const rawCalls = [
    { id: 'call-1', tool: 'lookup', arguments: { scope: { reference: 'fixture-40', secret: 'never archived' }, flags: [true, null] } },
    { id: 'call-2', tool: 'explain-fixture', arguments: { hidden: 'never archived' } },
    { id: 'call-3', tool: 'review' },
  ];
  async function execute(raw) {
    return runSystem(checked, null, { async invoke({ node }) {
      if (node.id === 'prepare') return receipt(node, { reference: 'fixture-40' });
      const trace = raw ? projectSystemToolTrace(node, raw) : undefined;
      return { ...receipt(node, 'Fixture reviewed'), ...(trace ? { toolTrace: trace } : {}) };
    } });
  }
  const run = await execute({ complete: true, calls: rawCalls });
  assert.equal(run.schema, 'open-evals-system-run-v3');
  assert.equal(run.evaluation.passed, true);
  assert.deepEqual(run.evaluation.checks.map(check => check.status), ['passed', 'passed', 'passed', 'passed', 'passed', 'failed']);
  const nodeResult = run.events.find(event => event.type === 'completed' && event.nodeId === 'inspect');
  assert.deepEqual(nodeResult.receipt.toolTrace.calls[0].arguments,
    [{ path: ['scope', 'reference'], value: 'fixture-40' }, { path: ['flags', 1], value: null }]);
  assert.deepEqual(nodeResult.receipt.toolTrace.calls[1].arguments, []);
  assert.doesNotMatch(JSON.stringify(run), /never archived/);
  assert.deepEqual(verifySystemRun(checked, null, JSON.parse(JSON.stringify(run))), run);

  const empty = await execute({ complete: true, calls: [] });
  assert.equal(empty.evaluation.checks[2].status, 'passed');
  assert.equal(empty.evaluation.checks[0].status, 'failed');
  for (const missing of [undefined, { complete: false, calls: rawCalls }]) {
    const partial = await execute(missing);
    assert.equal(partial.status, 'completed');
    assert.equal(partial.evaluation.passed, false);
    assert.deepEqual(partial.evaluation.checks.map(check => check.status), Array(6).fill('unavailable'));
  }
  const wrong = structuredClone(rawCalls);
  wrong[0].arguments.scope.reference = 'fixture-99';
  wrong.splice(1, 0, { id: 'call-4', tool: 'fixture-write' });
  const failed = await execute({ complete: true, calls: wrong.reverse() });
  assert.equal(failed.evaluation.passed, false);
  assert.deepEqual(failed.evaluation.checks.map(check => check.status), ['failed', 'passed', 'failed', 'passed', 'failed', 'failed']);

  const tampered = structuredClone(run);
  const trace = tampered.events.find(event => event.type === 'completed' && event.nodeId === 'inspect').receipt.toolTrace;
  trace.calls[0].arguments.push({ path: ['scope', 'secret'], value: 'bad projection' });
  assert.throws(() => verifySystemRun(checked, null, tampered), /tool argument evidence/i);
  const invalidReceipt = await runSystem(checked, null, { async invoke({ node }) {
    return node.id === 'prepare' ? receipt(node, { reference: 'fixture-40' }) :
      { ...receipt(node, 'Fixture reviewed'), toolTrace: trace };
  } });
  assert.equal(invalidReceipt.status, 'failed');
  assert.ok(invalidReceipt.events.some(event => event.nodeId === 'inspect' && event.reason === 'invalid_output'));
  assert.doesNotMatch(JSON.stringify(invalidReceipt), /bad projection/);
  const invalid = structuredClone(checked);
  invalid.checks[0].source.path = ['scope', 'secret'];
  assert.throws(() => readSystemPlan(invalid), /declared path/);
  assert.throws(() => readSystemPlan({ ...checked, schema: 'open-evals-system-plan-v2' }), /Invalid system contract fields/);
  assert.throws(() => projectSystemToolTrace(readSystemPlan(checked).nodes[1], { complete: true, calls: [rawCalls[0], rawCalls[0]] }),
    /Duplicate tool call ID/);
});

const semanticJudge = { adapter: 'fixture-judge', provider: 'fixture-provider', model: 'fixture-qualitative' };
const semanticPlan = { schema: 'open-evals-system-plan-v4', id: 'semantic-system', concurrency: 1,
  nodes: [node('prepare', 'llm', { output: { type: 'object' }, receiveInput: true }),
    node('draft', 'agent', { dependsOn: ['prepare'], reads: ['prepare'] })], outputs: ['draft'],
  checks: [{ id: 'uses-reference', kind: 'semantic', severity: 'required', rubric: 'Does the draft name the given street?',
    judge: semanticJudge, minimumScore: 80, evidence: [
      { id: 'expected', source: { kind: 'handoff', from: 'prepare', to: 'draft', path: ['street'] } },
      { id: 'answer', source: { kind: 'node_output', node: 'draft', path: [] } },
    ] }],
};
const semanticInput = { privateCaseField: 'not passed to the judge' };
const candidate = async ({ node }) => receipt(node, node.id === 'prepare'
  ? { street: 'Main Street', privateBranchField: 'not passed to the judge' } : 'Take Main Street to the office.');
const judgeVerdict = (overrides = {}) => ({ ...semanticJudge, requestId: 'judge-receipt', score: 90,
  rationale: 'The answer names the given street.', citations: [{ evidenceId: 'answer', quote: 'Main Street' }], ...overrides });
const councilPlan = { ...semanticPlan, schema: 'open-evals-system-plan-v5', concurrency: 2, checks: [
  { ...semanticPlan.checks[0], council: [
    { ...semanticJudge, id: 'first', model: 'judge-first' },
    { ...semanticJudge, id: 'second', model: 'judge-second' },
  ] },
] };

const decisionsJudge = { adapter: 'fixture-decisions', provider: 'openai-decisions', model: 'fixture-decision-model',
  minimumConfidence: 0.9 };
const decisionsPlan = { ...semanticPlan, schema: 'open-evals-system-plan-v6', checks: [
  { ...semanticPlan.checks[0], judge: decisionsJudge },
] };

test('Decisions grades scoped evidence from a pinned observation and abstains on uncertain or missing support', async () => {
  for (const [probability, confidence, choice, expected] of [
    [0.9, 0.9, 'evidence_1', 'passed'],
    [0.1, 0.9, 'evidence_2', 'failed'],
    [0.55, 0.99, 'evidence_1', 'unavailable'],
    [0.99, 0.79, 'evidence_1', 'unavailable'],
    [0.99, 0.99, 'no_supported_finding', 'unavailable'],
    [0.99, 0.99, 'undeclared', 'invalid'],
  ]) {
    const calls = [];
    const judge = openAIDecisionsSystemJudge({ adapter: decisionsJudge.adapter, key: 'fixture-key', async transport(url, options) {
      const body = JSON.parse(options.body);
      calls.push({ url, options, body });
      return Response.json({ model: body.model, answers: [
        { name: 'all_criteria_met', type: 'predicate', probability },
        { name: 'supporting_evidence', type: 'choice', choice, confidence },
      ], usage: { input_tokens: 16, output_tokens: 2 } }, { headers: { 'x-request-id': 'decision-observation' } });
    } });
    const result = await runSystem(decisionsPlan, semanticInput, { invoke: candidate, judge });
    assert.equal(calls.length, 1);
    const [{ url, options, body }] = calls;
    assert.equal(url, 'https://api.openai.com/v1/decisions');
    assert.equal(options.redirect, 'error');
    assert.equal(body.model, decisionsJudge.model);
    const projected = JSON.parse(body.input);
    assert.deepEqual(Object.keys(projected), ['rubric', 'evidence']);
    assert.deepEqual(projected.evidence.map(source => source.choice), ['evidence_1', 'evidence_2']);
    assert.doesNotMatch(body.input, /privateCaseField/);
    const [judgment] = result.judgments;
    assert.equal(result.evaluation.checks[0].status, expected === 'invalid' ? 'unavailable' : expected);
    assert.deepEqual(verifySystemRun(decisionsPlan, semanticInput, JSON.parse(JSON.stringify(result))), result);
    if (expected === 'invalid') {
      assert.equal(judgment.reason, 'judge_error');
      assert.equal(judgment.receipt, undefined);
      continue;
    }
    assert.equal(judgment.receipt.requestId, 'decision-observation');
    assert.deepEqual(judgment.receipt.usage, { inputTokens: 16, outputTokens: 2 });
    assert.deepEqual(judgment.receipt.decision, { passProbability: probability, evidenceConfidence: confidence,
      selectedEvidenceId: projected.evidence.find(source => source.choice === choice)?.id ?? null });
    if (expected === 'unavailable') {
      assert.equal(judgment.reason, 'decision_abstained');
      assert.equal(judgment.receipt.score, undefined);
    } else {
      assert.equal(judgment.receipt.score, expected === 'passed' ? 100 : 0);
      const forged = structuredClone(result);
      forged.judgments[0].receipt.score = 99;
      assert.throws(() => verifySystemRun(decisionsPlan, semanticInput, forged), /receipt evidence differs/);
    }
  }
});

test('Decisions can adjudicate a council using original evidence and normalized vote summaries', async () => {
  const plan = { ...councilPlan, schema: 'open-evals-system-plan-v6', checks: [
    { ...councilPlan.checks[0], judge: decisionsJudge },
  ] };
  let projected;
  const adjudicate = openAIDecisionsSystemJudge({ adapter: decisionsJudge.adapter, key: 'fixture-key', async transport(url, options) {
    const { model, input } = JSON.parse(options.body);
    projected = JSON.parse(input);
    return Response.json({ model, answers: [
      { name: 'all_criteria_met', type: 'predicate', probability: 0.9 },
      { name: 'supporting_evidence', type: 'choice', confidence: 0.9, choice: 'evidence_1' },
    ], usage: { input_tokens: 20, output_tokens: 2 } }, { headers: { 'x-request-id': 'adjudication-observation' } });
  } });
  const result = await runSystem(plan, semanticInput, { invoke: candidate, async judge(request) {
    if (request.judge.provider === 'openai-decisions') return adjudicate(request);
    return judgeVerdict({ model: request.judge.model, requestId: request.council.memberId,
      score: request.council.memberId === 'first' ? 90 : 10 });
  } });
  assert.equal(countSystemJudgments(readSystemPlan(plan)), 3);
  assert.deepEqual(projected.councilVotes.map(vote => [vote.memberId, vote.score]), [['first', 90], ['second', 10]]);
  assert.equal(result.evaluation.passed, true);
  assert.equal(result.judgments[0].receipt.decision.passProbability, 0.9);
  assert.deepEqual(verifySystemRun(plan, semanticInput, result), result);
});

test('version 6 pins Decisions confidence and requires a positive score for a Decisions gate', () => {
  const check = decisionsPlan.checks[0];
  for (const [schema, changed] of [
    ['open-evals-system-plan-v4', check],
    [decisionsPlan.schema, { ...check, minimumScore: 0 }],
    ...[undefined, 0.5, 1.01].map(minimumConfidence => [decisionsPlan.schema, { ...check,
      judge: { ...check.judge, minimumConfidence } }]),
    [decisionsPlan.schema, { ...check, judge: { ...check.judge, provider: 'fixture-provider' } }],
  ]) {
    assert.throws(() => readSystemPlan({ ...decisionsPlan, schema, checks: [changed] }));
  }
});

test('the planned fallback runs only after a valid Decisions abstention', async () => {
  const plan = readSystemPlan({ ...decisionsPlan, schema: 'open-evals-system-plan-v8', checks: [
    { ...decisionsPlan.checks[0], fallbackJudge: semanticJudge },
  ] });
  const binding = systemBindingReference(plan, 'a'.repeat(64));
  assert.equal(countSystemJudgments(plan), 2);
  for (const kind of ['abstention', 'confident-pass', 'confident-fail', 'refusal', 'invalid-evidence', 'wrong-model']) {
    const calls = [];
    const primary = openAIDecisionsSystemJudge({ adapter: decisionsJudge.adapter, key: 'fixture-key', async transport(_url, options) {
      const { model, input } = JSON.parse(options.body);
      assert.doesNotMatch(input, /privateCaseField|privateBranchField/);
      const predicate = { name: 'all_criteria_met', type: 'predicate',
        probability: kind === 'confident-pass' ? 0.99 : kind === 'confident-fail' ? 0.01 : 0.55 };
      return Response.json({ model: kind === 'wrong-model' ? 'unexpected' : model, answers: [
        kind === 'refusal' ? { name: predicate.name, type: 'refusal' } : predicate,
        { name: 'supporting_evidence', type: 'choice', confidence: 0.99,
          choice: kind === 'invalid-evidence' ? 'undeclared' : 'evidence_2' },
      ], usage: { input_tokens: 16, output_tokens: 2 } }, { headers: { 'x-request-id': 'primary' } });
    } });
    const artifact = await runSystemArtifact(plan, binding.driverSha256, {
      systemId: binding.systemId, bindingFingerprint: binding.bindingFingerprint, caseId: kind, input: semanticInput,
    }, { invoke: candidate, async judge(request) {
      calls.push(request);
      return request.judge.provider === decisionsJudge.provider ? primary(request) : judgeVerdict();
    } });
    const { run: result, fingerprint } = artifact;
    const selection = { fingerprint, checkId: plan.checks[0].id, group: 'fixture' };
    const primaryStage = projectSystemCalibrationCase(artifact, { ...selection, stage: { kind: 'primary' } });
    const fallbackStage = projectSystemCalibrationCase(artifact, { ...selection, stage: { kind: 'fallback' } });
    const [outcome] = result.judgments;
    assert.equal(result.schema, 'open-evals-system-run-v8');
    assert.deepEqual(verifySystemRun(plan, semanticInput, result), result);
    if (kind === 'abstention') {
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[1], { ...calls[0], judge: semanticJudge });
      assert.equal(outcome.receipt.provider, semanticJudge.provider);
      assert.equal(outcome.fallback.primaryReceipt.decision.passProbability, 0.55);
      assert.deepEqual(outcome.fallback.primaryReceipt.usage, { inputTokens: 16, outputTokens: 2 });
      assert.equal(result.evaluation.passed, true);
      assert.equal(primaryStage.observation.score, null);
      assert.equal(fallbackStage.observation.score, 1);
      const missing = structuredClone(result);
      delete missing.judgments[0].fallback;
      assert.throws(() => verifySystemRun(plan, semanticInput, missing));
      const forged = structuredClone(result);
      forged.judgments[0].fallback.primaryReceipt.decision.passProbability = 0.99;
      assert.throws(() => verifySystemRun(plan, semanticInput, forged), /verified primary abstention/);
      const changed = structuredClone(result);
      changed.judgments[0].fallback.handoffHash = '0'.repeat(64);
      assert.throws(() => verifySystemRun(plan, semanticInput, changed), /receipt evidence differs/);
    } else {
      assert.equal(calls.length, 1, kind);
      assert.equal(outcome.fallback, undefined);
      assert.equal(result.evaluation.passed, kind === 'confident-pass');
      assert.equal(fallbackStage.observation, null);
      if (kind === 'confident-pass' || kind === 'confident-fail') {
        assert.equal(primaryStage.observation.score, Number(kind === 'confident-pass'));
      }
    }
  }
});

test('an abstaining adjudicator hands the same council votes to its fallback and budgets the invocation', async () => {
  const check = { ...councilPlan.checks[0], judge: decisionsJudge, fallbackJudge: semanticJudge };
  const plan = { ...councilPlan, schema: 'open-evals-system-plan-v8', checks: [check] };
  const adjudication = [];
  const run = await runSystem(plan, semanticInput, { invoke: candidate, async judge(request) {
    if (request.council.phase === 'member') return judgeVerdict({ model: request.judge.model, requestId: request.council.memberId });
    adjudication.push(request);
    if (request.judge.provider === 'openai-decisions') {
      const { minimumConfidence, ...identity } = request.judge;
      return { ...identity, requestId: 'adjudicator', decision: { passProbability: 0.6, evidenceConfidence: 0.8,
        selectedEvidenceId: 'answer' }, usage: { inputTokens: 10, outputTokens: 1 } };
    }
    return judgeVerdict({ score: 60 });
  } });
  assert.equal(countSystemJudgments(readSystemPlan(plan)), 4);
  assert.equal(run.evaluation.passed, false);
  assert.deepEqual(adjudication[1], { ...adjudication[0], judge: semanticJudge });
  assert.deepEqual(adjudication[1].council.votes.map(vote => vote.memberId), ['first', 'second']);
  assert.deepEqual(verifySystemRun(plan, semanticInput, run), run);
  assert.throws(() => readSystemPlan({ ...plan, schema: councilPlan.schema }));
  assert.throws(() => readSystemPlan({ ...plan, checks: [{ ...check, judge: semanticJudge }] }), /requires a Decisions primary/);
  const council = [...check.council, { ...semanticJudge, id: 'third' }];
  assert.throws(() => readSystemPlan({ ...plan, concurrency: 3,
    checks: Array.from({ length: 8 }, (_, index) => ({ ...check, id: 'check-' + index, council })) }), /at most 32 judge calls/);
});

test('semantic checks evaluate scoped evidence, preserve response provenance, and replay the archived grade', async () => {
  const judge = systemEvidenceJudge(semanticJudge.adapter, model => async ({ input, stage }) => {
    assert.equal(stage, 'judge');
    assert.equal(model, semanticJudge.model);
    assert.deepEqual(input, { rubric: semanticPlan.checks[0].rubric, evidence: [
      { id: 'expected', value: 'Main Street' }, { id: 'answer', value: 'Take Main Street to the office.' },
    ] });
    const { score, rationale, citations } = judgeVerdict();
    input.evidence[0].value = 'local mutation';
    return { provider: semanticJudge.provider, model, requestId: 'judge-receipt', output: JSON.stringify({ score, rationale, citations }),
      inputTokens: 24, outputTokens: 8 };
  });
  const result = await runSystem(semanticPlan, semanticInput, { invoke: candidate, judge });
  assert.equal(result.schema, 'open-evals-system-run-v4');
  assert.equal(result.evaluation.passed, true);
  assert.equal(result.judgments[0].receipt.model, semanticJudge.model);
  assert.deepEqual(result.judgments[0].receipt.usage, { inputTokens: 24, outputTokens: 8 });
  assert.deepEqual(result.evaluation.checks[0].eventIndices, [2, 3, 4]);
  assert.deepEqual(verifySystemRun(semanticPlan, semanticInput, JSON.parse(JSON.stringify(result))), result);

  const low = await runSystem(semanticPlan, semanticInput, { invoke: candidate, judge: async () => judgeVerdict({ score: 79 }) });
  assert.equal(low.status, 'completed');
  assert.equal(low.evaluation.checks[0].status, 'failed');
  assert.deepEqual(low.outputs, result.outputs);

  const forged = structuredClone(result);
  forged.judgments[0].receipt.citations[0].quote = 'invented phrase';
  assert.throws(() => verifySystemRun(semanticPlan, semanticInput, forged), /citation is outside/);
  const changedScope = structuredClone(semanticPlan);
  changedScope.checks[0].evidence[0].source.path = ['privateBranchField'];
  assert.throws(() => verifySystemRun(changedScope, semanticInput, result), /differs from replay/);
});

test('unavailable evidence, malformed judge receipts, and cancellation are distinct', async () => {
  await assert.rejects(runSystem(semanticPlan, semanticInput, { invoke: async () => assert.fail('Started an unconfigured graph') }),
    /Register a system evidence judge/);
  const missing = structuredClone(semanticPlan);
  missing.checks[0].evidence[0].source.path = ['absent'];
  let judgeCalls = 0;
  const empty = await runSystem(missing, semanticInput, { invoke: candidate, judge: async () => { judgeCalls++; return judgeVerdict(); } });
  assert.equal(judgeCalls, 0);
  assert.deepEqual(empty.judgments, [{ checkId: 'uses-reference', status: 'unavailable', reason: 'evidence_unavailable' }]);
  assert.equal(empty.evaluation.passed, false);
  for (const invalid of [judgeVerdict({ citations: [{ evidenceId: 'outside', quote: 'Main Street' }] }),
    judgeVerdict({ model: 'wrong-model' }), judgeVerdict({ requestId: 'receipt-prepare' })]) {
    const failed = await runSystem(semanticPlan, semanticInput, { invoke: candidate, judge: async () => invalid });
    assert.equal(failed.judgments[0].reason, 'invalid_receipt');
    assert.equal(failed.evaluation.passed, false);
    assert.deepEqual(verifySystemRun(semanticPlan, semanticInput, failed), failed);
  }
  const transportFailed = await runSystem(semanticPlan, semanticInput, { invoke: candidate, async judge() {
    throw new Error('Private provider error');
  } });
  assert.equal(transportFailed.judgments[0].reason, 'judge_error');
  assert.doesNotMatch(JSON.stringify(transportFailed), /Private provider error/);

  const controller = new AbortController();
  const running = Promise.withResolvers();
  const cancelled = runSystem(semanticPlan, semanticInput, { invoke: candidate, signal: controller.signal,
    async judge() { running.resolve(); return new Promise(() => {}); } });
  await running.promise;
  controller.abort(new Error('Cancelled during judgment'));
  await assert.rejects(cancelled, /Cancelled during judgment/);
});

test('system council overlaps member calls and replays only the adjudicator grade', { timeout: 5000 }, async () => {
  assert.equal(countSystemJudgments(readSystemPlan(councilPlan)), 3);
  const votesStarted = Promise.withResolvers();
  const firstSettles = Promise.withResolvers();
  const secondSettles = Promise.withResolvers();
  const calls = [];
  const judge = systemEvidenceJudge(semanticJudge.adapter, model => async ({ input, instructions }) => {
    calls.push(model);
    assert.deepEqual(input.evidence, [
      { id: 'expected', value: 'Main Street' }, { id: 'answer', value: 'Take Main Street to the office.' },
    ]);
    if (model === 'judge-first' || model === 'judge-second') {
      assert.equal(Object.hasOwn(input, 'councilVotes'), false);
      if (calls.length === 2) votesStarted.resolve();
      await (model === 'judge-first' ? firstSettles.promise : secondSettles.promise);
    } else {
      assert.deepEqual(input.councilVotes.map(({ memberId, score }) => [memberId, score]), [['first', 90], ['second', 90]]);
      assert.match(instructions, /Cite only the original evidence/);
      assert.doesNotMatch(JSON.stringify(input), /fixture-judge-|privateBranchField|privateCaseField/);
    }
    const { score, rationale, citations } = judgeVerdict({ score: model === semanticJudge.model ? 60 : 90 });
    return { provider: semanticJudge.provider, model, requestId: 'fixture-' + model,
      output: JSON.stringify({ score, rationale, citations }) };
  });
  const started = runSystem(councilPlan, semanticInput, { invoke: candidate, judge });
  await votesStarted.promise;
  assert.deepEqual(calls, ['judge-first', 'judge-second']);
  secondSettles.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  firstSettles.resolve();
  const result = await started;
  assert.equal(result.schema, 'open-evals-system-run-v5');
  assert.equal(result.evaluation.checks[0].status, 'failed');
  assert.equal(result.judgments[0].receipt.score, 60);
  assert.deepEqual(result.judgments[0].council.votes.map(vote => vote.memberId), ['first', 'second']);
  assert.deepEqual(verifySystemRun(councilPlan, semanticInput, JSON.parse(JSON.stringify(result))), result);
  const forged = structuredClone(result);
  forged.judgments[0].council.votes[0].receipt.score--;
  assert.throws(() => verifySystemRun(councilPlan, semanticInput, forged), /differs from replay/);
  const voteOnlyCitation = structuredClone(result);
  voteOnlyCitation.judgments[0].receipt.citations[0].quote = judgeVerdict().rationale;
  assert.throws(() => verifySystemRun(councilPlan, semanticInput, voteOnlyCitation), /citation is outside/);
});

test('system council refuses a missing or reused member receipt and preserves the valid votes', async () => {
  assert.throws(() => readSystemPlan({ ...councilPlan, schema: 'open-evals-system-plan-v4' }), /contract fields/);
  assert.throws(() => readSystemPlan({ ...councilPlan, concurrency: 1 }), /concurrency/);
  assert.throws(() => readSystemPlan({ ...councilPlan, concurrency: 8, checks: Array.from({ length: 4 }, (_, index) => ({
    ...councilPlan.checks[0], id: 'repeated-' + index, council: Array.from({ length: 8 }, (_, item) => ({
      ...semanticJudge, id: 'voice-' + item,
    })),
  })) }), /at most 32 judge calls/);
  for (const failure of ['judge_error', 'invalid_receipt']) {
    const result = await runSystem(councilPlan, semanticInput, { invoke: candidate, async judge({ judge, council }) {
      assert.equal(council.phase, 'member');
      if (failure === 'judge_error' && council.memberId === 'second') throw new Error('private provider error');
      return judgeVerdict({ ...judge, requestId: 'reused' });
    } });
    assert.equal(result.evaluation.checks[0].status, 'unavailable');
    assert.equal(result.judgments[0].reason, 'council_unavailable');
    assert.equal(result.judgments[0].council.votes[0].status, 'scored');
    assert.deepEqual(result.judgments[0].council.votes[1], { memberId: 'second', status: 'unavailable', reason: failure });
    assert.equal(Object.hasOwn(result.judgments[0].council, 'handoffHash'), false);
    assert.deepEqual(verifySystemRun(councilPlan, semanticInput, result), result);
  }
});

test('the scenario judge adapter passes the quorum and validated votes to an adjudicator', async () => {
  const check = councilPlan.checks[0];
  const plan = { ...councilPlan, schema: 'open-evals-system-plan-v7', concurrency: 3, checks: [{
    ...check, councilQuorum: 2, council: [...check.council, { id: 'uncertain', ...decisionsJudge }],
  }] };
  const adapter = systemEvidenceJudge(semanticJudge.adapter, model => async ({ input, instructions }) => {
    if (model === semanticJudge.model) {
      assert.deepEqual(input.councilQuorum, { minimumScored: 2, abstainedMemberIds: ['uncertain'] });
      assert.deepEqual(input.councilVotes.map(vote => vote.memberId), ['first', 'second']);
      assert.match(instructions, /abstentions carry no verdict/);
    } else {
      assert.equal(input.councilQuorum, undefined);
      assert.equal(input.councilVotes, undefined);
    }
    const { score, rationale, citations } = judgeVerdict();
    return { provider: semanticJudge.provider, model, requestId: 'quorum-fixture-' + model,
      output: JSON.stringify({ score, rationale, citations }) };
  });
  const result = await runSystem(plan, semanticInput, { invoke: candidate, judge: request =>
    request.judge.provider === 'openai-decisions' ? Promise.resolve({
      adapter: decisionsJudge.adapter, provider: decisionsJudge.provider, model: decisionsJudge.model,
      requestId: 'fixture-uncertain', usage: { inputTokens: 5, outputTokens: 1 },
      decision: { passProbability: 0.6, evidenceConfidence: 0.99, selectedEvidenceId: 'answer' },
    }) : adapter(request) });
  assert.equal(result.evaluation.passed, true);
  assert.equal(result.judgments[0].council.votes[2].reason, 'decision_abstained');
  assert.deepEqual(verifySystemRun(plan, semanticInput, result), result);
});

test('cancelling the graph during council voting prevents adjudication', { timeout: 5000 }, async () => {
  const controller = new AbortController();
  const both = Promise.withResolvers();
  const models = [];
  const result = runSystem(councilPlan, semanticInput, { invoke: candidate, signal: controller.signal,
    async judge({ judge }) {
      models.push(judge.model);
      if (models.length === 2) both.resolve();
      return new Promise(() => {});
    } });
  await both.promise;
  controller.abort(new Error('Cancelled during council votes'));
  await assert.rejects(result, /Cancelled during council votes/);
  assert.deepEqual(models, ['judge-first', 'judge-second']);
});
