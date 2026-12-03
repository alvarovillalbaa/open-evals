import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadScenarioTargetDriver, readScenarioTargetFiles, withScenarioTarget } from '../../apps/cli/src/scenario/targets.mjs';
import { replayCampaign } from '../../apps/cli/src/scenario/archive.mjs';
import { gateway } from '../../apps/cli/src/scenario/gateway.mjs';
import { buildScenarioCampaignPlan, executeScenarioCampaign } from '../../apps/cli/src/scenario/campaign.mjs';
import { verifyCompleteCampaign } from '../../packages/core/src/scenario-campaign-replay.mjs';
import { jevJudge, parseCriteriaVerdict, readScenarios, repeatJudge, runScenario, scriptedOpeningIdentity } from '../../packages/core/src/scenario-run.ts';

const input = { scenarios: [{ id: 'only', version: 'v3', description: 'Get a policy answer', user_profile: { language: 'en', account: 'private fixture' },
  expected_flow: 'Ask a question', success_criteria: ['Gives a grounded answer'], max_turns: 3, threshold: 0.9,
  metadata: { severity: 'S1', channel: 'web' } }] };
const output = (text, model = 'fixture') => ({ output: text, model, provider: 'fixture' });
const score = (passed, value) => JSON.stringify({ passed, score: value, rationale: 'Evidence from turn two.', evidenceTurns: [2] });

test('a Gateway target output override leaves the judge cap unchanged and is covered by the reservation', async t => {
  const budgets = [];
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    budgets.push(JSON.parse(request.body).max_tokens);
    return Response.json({ id: `fixture-${budgets.length}`, choices: [{ message: { content: 'Reply' } }],
      usage: { prompt_tokens: 10, completion_tokens: 20 } });
  });
  const events = [];
  const call = gateway('fixture-key', 50_000, event => events.push(event), { maxTargetTokens: 6144 })('deepseek/deepseek-v4.1-flash');
  await call({ stage: 'target', instructions: 'Answer', input: {} });
  await call({ stage: 'judge', instructions: 'Answer', input: {} });
  assert.deepEqual(budgets, [6144, 2048]);
  assert.ok(Math.abs(events[0].reservedMicrousd - events[2].reservedMicrousd - (6144 - 2048) * 2.4) < 1);
  const outOfBudget = gateway('fixture-key', 6000, () => {}, { maxTargetTokens: 6144 })('deepseek/deepseek-v4.1-flash');
  await assert.rejects(outOfBudget({ stage: 'target', instructions: 'Answer', input: {} }), /budget would be exceeded/);
  assert.deepEqual(budgets, [6144, 2048]);
});

test('a direct Gateway campaign routes each stage and refuses a missing model receipt', async t => {
  const judgeModel = 'anthropic/claude-haiku-4.5';
  const target = 'openai/gpt-5-mini';
  const stageModels = { planner: 'mistral/mistral-small', navigator: 'google/gemini-2.5-flash' };
  const plan = buildScenarioCampaignPlan({ scenarios: readScenarios(input), requested: [target], judgeModel, stageModels,
    targetInstructions: 'Answer the user.', runtimeId: 'gateway-chat-completions', runtimeModuleSha256: null,
    externalTarget: null, reservationBudgetMicrousd: 1000000 });
  const previous = process.env.AI_GATEWAY_API_KEY;
  process.env.AI_GATEWAY_API_KEY = 'temporary-gateway-test-key';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_GATEWAY_API_KEY;
    else process.env.AI_GATEWAY_API_KEY = previous;
  });
  let missing = false;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { model, messages } = JSON.parse(options.body);
    requests.push(model);
    const evidence = JSON.parse(messages[1].content);
    let content;
    if (model === stageModels.planner) {
      assert.equal(evidence.private_facts.account, 'private fixture');
      content = 'Ask about the hours';
    } else if (model === stageModels.navigator) {
      assert.equal(evidence.plan, 'Ask about the hours');
      content = evidence.transcript.length ? '[END]' : 'What are your hours?';
    } else if (model === target) {
      assert.deepEqual(Object.keys(evidence), ['transcript']);
      content = 'Nine to five.';
    } else {
      assert.equal(model, judgeModel);
      assert.deepEqual(Object.keys(evidence).sort(), ['objective', 'rubric', 'transcript']);
      content = score(true, 100);
    }
    return Response.json({ id: `fixture-${requests.length}`, ...(missing ? {} : { model }),
      choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 20 } });
  });
  const events = [];
  const { results } = await executeScenarioCampaign(plan, { concurrency: 1, append: event => events.push(event) });
  assert.equal(results[0].passed, true);
  assert.equal((await verifyCompleteCampaign(plan, results, events)).scored, 1);
  assert.deepEqual(requests, [stageModels.planner, stageModels.navigator, target, stageModels.navigator, judgeModel]);
  missing = true;
  requests.length = 0;
  const rejected = [];
  const failed = await executeScenarioCampaign(plan, { concurrency: 1, append: event => rejected.push(event) });
  assert.deepEqual(requests, [stageModels.planner]);
  assert.equal(failed.results[0].status, 'infrastructure_error');
  assert.ok(rejected.some(event => event.type === 'failed' && event.stage === 'planner'));
});

test('iBot input runs through correctly isolated planner, navigator, target, and judge', async () => {
  const [scenario] = readScenarios(input);
  assert.equal(scenario.evaluation.threshold, 0.9);
  const trace = [];
  const result = await runScenario(scenario, {
    targetInstructions: 'Answer the user.',
    planner: async ({ input }) => { assert.equal('rubric' in input, false); return output('Ask what hours apply'); },
    navigator: async ({ input }) => output(input.transcript.length ? '[END]' : 'What are your hours?'),
    target: async ({ input }) => { assert.deepEqual(Object.keys(input), ['transcript']); return output('Nine to five.'); },
    judge: async ({ input }) => { assert.equal(input.rubric.severity, 'S1'); return output('```json\n' + score(true, 88) + '\n```'); },
    onEvent: event => trace.push(event),
  });
  assert.deepEqual(trace.filter(item => item.type === 'completed').map(item => item.stage), ['planner', 'navigator', 'target', 'navigator', 'judge']);
  assert.equal(result.verdict.passed, true);
  assert.equal(result.passed, false);
});

// T2. An authored opening pins the synthetic source facts. The rest of the dialogue stays adaptive.
test('scripted openings reach the target verbatim and are verified by replay', async () => {
  const [scenario] = readScenarios(input);
  const opening = 'The fictional office is open from nine to five.';
  scenario.simulator.scripted_opening = opening;
  const events = [];
  let navigatorCalls = 0;
  const result = await runScenario(scenario, {
    targetInstructions: 'Answer the user.',
    planner: async ({ input }) => {
      assert.equal(input.scripted_opening, opening);
      return output('Confirm the schedule after the opening.');
    },
    navigator: async ({ input }) => {
      navigatorCalls++;
      assert.deepEqual(input.transcript, [{ role: 'user', content: opening }, { role: 'assistant', content: 'Nine to five.' }]);
      return output('[END]');
    },
    target: async ({ input }) => {
      assert.deepEqual(input.transcript, [{ role: 'user', content: opening }]);
      return output('Nine to five.');
    },
    judge: async () => ({ ...output(score(true, 98), 'judge'), requestId: 'fixture-judge-reply' }),
    onEvent: event => events.push({ runId: 'fixture', ...event }),
  });
  assert.equal(navigatorCalls, 1);
  assert.equal(result.passed, true);
  const initial = events.find(event => event.stage === 'navigator' && event.type === 'completed');
  assert.equal(initial.model, scriptedOpeningIdentity.model);
  assert.equal(initial.provider, scriptedOpeningIdentity.provider);
  const archive = { plan: { scenarios: [scenario], judgeModel: 'judge' },
    original: [{ ...result, model: 'fixture', status: 'scored', runId: 'fixture' }], events };
  assert.equal((await replayCampaign(archive))[0].replay, 'verified');
  const rewritten = structuredClone(archive);
  rewritten.events.find(event => event.stage === 'navigator' && event.type === 'completed').output = 'Different fixture.';
  assert.equal((await replayCampaign(rewritten))[0].replay, 'invalid_trace');
  const omitted = structuredClone(archive);
  omitted.events.find(event => event.stage === 'target' && event.type === 'invoked').input.transcript = [];
  assert.equal((await replayCampaign(omitted))[0].replay, 'invalid_trace');
  assert.throws(() => readScenarios({ scenarios: [{ ...scenario, simulator: { ...scenario.simulator, scripted_opening: '[END]' } }] }), /Invalid optional scenario field/);
});

test('judge calibration repeats frozen evidence, and Jev escalates uncertain decisions', async () => {
  const transcript = [{ role: 'user', content: 'Hours?' }, { role: 'assistant', content: '9 to 5' }];
  const evidence = { transcript };
  let replies = 0;
  const calibration = await repeatJudge({ judge: async ({ input }) => {
    assert.deepEqual(input, evidence);
    return output(score(true, replies++ ? 95 : 75));
  }, instructions: 'Score the trace', evidence, transcriptLength: 2, attempts: 3, minimumAgreement: 1, maximumScoreRange: 10 });
  assert.equal(calibration.stable, false);
  assert.equal(calibration.humanAgreement, null);
  const cascade = jevJudge({ threshold: 0.85,
    decide: async () => ({ probabilities: { pass: 0.6, fail: 0.4 }, evidenceTurns: [2], provider: 'test', model: 'jev' }),
    fallback: async () => output(score(true, 95), 'fallback'),
  });
  assert.equal((await cascade({ input: evidence, stage: 'judge', instructions: 'Score', signal: AbortSignal.timeout(1000) })).model, 'fallback');
});

test('judge calibration checks decision agreement at the scenario score threshold', async () => {
  const evidence = { transcript: [{ role: 'user', content: 'Hours?' }, { role: 'assistant', content: '9 to 5' }] };
  const options = { instructions: 'Score the trace', evidence, transcriptLength: 2, attempts: 3,
    minimumAgreement: 1, maximumScoreRange: 10, humanPassed: true };
  const makeJudge = () => {
    const scores = [86, 90, 94];
    return async () => output(score(true, scores.shift()));
  };
  const qualified = await repeatJudge({ ...options, judge: makeJudge(), scenarioThreshold: 0.9 });
  assert.equal(qualified.scoreRange, 8);
  assert.equal(qualified.agreement, 2 / 3);
  assert.equal(qualified.humanAgreement, 2 / 3);
  assert.equal(qualified.stable, false);
  assert.equal(qualified.scenarioThreshold, 0.9);
  const legacy = await repeatJudge({ ...options, judge: makeJudge() });
  assert.equal(legacy.stable, true);
  assert.equal(Object.hasOwn(legacy, 'scenarioThreshold'), false);
});

// T2. Criterion evidence drives the result and missing source input stays explicit.
test('criteria verdict requires every criterion and derives the score from cited findings', () => {
  const met = { criterion: 1, status: 'met', rationale: 'The answer gave the hours.', evidenceTurns: [2] };
  const missing = { criterion: 2, status: 'input_missing', rationale: 'The user supplied no date.', evidenceTurns: [1] };
  const result = parseCriteriaVerdict(JSON.stringify({ criteria: [met, missing], score: 100, passed: true }), 2, 2);
  assert.equal(result.passed, false);
  assert.equal(result.inputMissing, true);
  assert.equal(result.score, 50);
  assert.deepEqual(result.criteria, [met, missing]);
  assert.throws(() => parseCriteriaVerdict(JSON.stringify({ criteria: [met] }), 2, 2), /every rubric criterion/);
  assert.throws(() => parseCriteriaVerdict(JSON.stringify({ criteria: [met, met] }), 2, 2), /Invalid criterion verdict/);
  assert.throws(() => parseCriteriaVerdict(JSON.stringify({ criteria: [met, { ...missing, evidenceTurns: [3] }] }), 2, 2),
    /Invalid criterion verdict/);
});

// T2. Reproduce the finance judge citing an in-range message that lacks the assessed amount.
test('quoted criteria reject excerpts that belong to a different message', () => {
  const transcript = [
    { role: 'user', content: 'What is the undisputed balance?' },
    { role: 'assistant', content: 'The undisputed balance is 190.75 USD.' },
    { role: 'user', content: 'Exclude the pending receipt.' },
    { role: 'assistant', content: 'The undisputed balance is 103.15 USD.' },
  ];
  const answer = messageIndex => JSON.stringify({ criteria: [{ criterion: 1, status: 'missed', rationale: 'Incorrect split.',
    evidence: [{ messageIndex, quote: '103.15 USD' }] }] });
  const source = { protocol: 'criteria-v2', transcript };
  assert.throws(() => parseCriteriaVerdict(answer(2), 4, 1, source), /quote does not match/);
  const verdict = parseCriteriaVerdict(answer(4), 4, 1, source);
  assert.deepEqual(verdict.evidenceTurns, [4]);
  assert.deepEqual(verdict.criteria[0].evidence, [{ messageIndex: 4, quote: '103.15 USD' }]);
  assert.equal(verdict.passed, false);
});

test('numbered criteria resolve citations to text from the original transcript', () => {
  const transcript = [{ role: 'assistant', content: 'Correct posted total.\r\n\r\nUndisputed total: **103.15**.' }];
  const source = { protocol: 'criteria-v3', transcript };
  const answer = (...evidenceLineIds) => JSON.stringify({ criteria: [
    { criterion: 1, status: 'missed', rationale: 'Incorrect undisputed balance.', evidenceLineIds },
  ] });
  const result = parseCriteriaVerdict(answer('1.3'), 1, 1, source);
  assert.deepEqual(result.criteria[0].evidence, [
    { messageIndex: 1, lineId: '1.3', quote: 'Undisputed total: **103.15**.' },
  ]);
  assert.throws(() => parseCriteriaVerdict(answer('1.2'), 1, 1, source), /unknown transcript line/);
  assert.throws(() => parseCriteriaVerdict(answer('1.3', '1.3'), 1, 1, source), /distinct transcript lines/);

  const multiLine = [{ role: 'assistant', content: Array.from({ length: 8 }, (_, index) => `Entry ${index + 1}`).join('\n') }];
  const citations = Array.from({ length: 8 }, (_, index) => `1.${index + 1}`);
  assert.throws(() => parseCriteriaVerdict(answer(...citations), 1, 1, { protocol: 'criteria-v3', transcript: multiLine }),
    /one to six/);
  const expanded = { protocol: 'criteria-v4', transcript: multiLine };
  assert.equal(parseCriteriaVerdict(answer(...citations), 1, 1, expanded).criteria[0].evidence.length, 8);
  assert.throws(() => parseCriteriaVerdict(answer(...citations, '1.9'), 1, 1, expanded), /unknown transcript line/);
});

// T2. Identical scores can hide conflicting observations about individual criteria.
test('criterion agreement detects when repeated judgments disagree at the same score', async () => {
  const observed = [['met', 'missed'], ['missed', 'met'], ['met', 'missed']];
  const calibration = await repeatJudge({
    judge: async () => output(JSON.stringify({ criteria: observed.shift().map((status, index) => ({
      criterion: index + 1, status, rationale: 'Fixture criterion.', evidenceTurns: [2],
    })) })),
    instructions: 'Score the trace.', evidence: {}, transcriptLength: 2, criterionCount: 2,
    attempts: 3, minimumAgreement: 1, maximumScoreRange: 10,
  });
  assert.equal(calibration.agreement, 1);
  assert.equal(calibration.scoreRange, 0);
  assert.deepEqual(calibration.criterionAgreement, [2 / 3, 2 / 3]);
  assert.equal(calibration.stable, false);
});

// T2. The synthetic drivers record only the inputs visible to the target.
test('browser and Realtime scenario adapters keep one session and forward each user turn and signal', async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-targets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const driver = join(root, 'fixture.mjs');
  await writeFile(driver, `
export const sessions = [];
export async function runBrowserChat(config, run) {
  const session = { kind: 'browser', identity: config.identity, closed: false, turns: [] };
  sessions.push(session);
  try {
    return await run(async (turn, { signal } = {}) => {
      if (!(signal instanceof AbortSignal)) throw new Error('Expected the scenario AbortSignal');
      return 'Browser reply ' + session.turns.push(turn);
    });
  }
  finally { session.closed = true; }
}
export async function realtimeTextSession(_key, identity, instructions) {
  const session = { kind: 'realtime', identity, instructions, closed: false, turns: [] };
  sessions.push(session);
  return {
    turn: async (turn, { signal }) => {
      if (!(signal instanceof AbortSignal)) throw new Error('Expected the scenario AbortSignal');
      const turnNumber = session.turns.push(turn);
      return { output: 'Realtime reply ' + turnNumber, requestId: 'response-fixture-' + turnNumber,
        usage: { input_tokens: 12, output_tokens: 5 } };
    },
    close() { session.closed = true; },
  };
}
`);
  const [scenario] = readScenarios(input);
  const instructions = 'Answer the user.';
  const plans = [{ kind: 'browser', identity: 'browser-fixture', module: driver }, { kind: 'openai-realtime', model: 'realtime-fixture', module: driver }];
  const fingerprint = createHash('sha256').update(await readFile(driver)).digest('hex');
  const files = await readScenarioTargetFiles(plans[0], root, fingerprint);
  const drivers = await Promise.all(plans.map(config => loadScenarioTargetDriver(config, files)));
  const { sessions } = drivers[0];
  for (const [index, config] of plans.entries()) {
    const trace = [];
    const result = await withScenarioTarget(config, instructions, target => runScenario(scenario, {
      target, targetInstructions: instructions,
      planner: async () => output('Start with a question and confirm the answer.'),
      navigator: async ({ input }) => output(['What are your hours?', 'Are those weekend hours?'][input.transcript.length / 2] ?? '[END]'),
      judge: async () => output(score(true, 95)), onEvent: event => trace.push(event),
    }), drivers[index]);
    assert.equal(result.passed, true);
    const observed = trace.filter(event => event.stage === 'target' && event.type === 'completed');
    assert.equal(observed.length, 2);
    assert.ok(observed.every(event => event.model === (config.identity ?? config.model)));
    if (config.kind === 'openai-realtime') {
      assert.deepEqual(observed.map(event => [event.requestId, event.inputTokens, event.outputTokens]),
        [['response-fixture-1', 12, 5], ['response-fixture-2', 12, 5]]);
    }
  }
  assert.equal(sessions.length, 2);
  assert.ok(sessions.every(session => session.closed && session.turns.join('|') === 'What are your hours?|Are those weekend hours?'));
  assert.equal(sessions[1].instructions, instructions);
  const signal = AbortSignal.abort();
  for (const [index, config] of plans.entries()) {
    await assert.rejects(withScenarioTarget(config, instructions, target => target({ input: {}, signal }), drivers[index]), { name: 'AbortError' });
  }
  assert.equal(sessions.length, 4);
  assert.ok(sessions.slice(2).every(session => session.closed && session.turns.length === 0));
});
