import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openAIDecisionsDecider } from '../../packages/adapters/src/openai-decisions.ts';
import { jevJudge, parseVerdict } from '../../packages/core/src/scenario-run.ts';

const exec = promisify(execFile);
const fromRepo = path => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const cli = fromRepo('apps/cli/bin/open-evals.mjs');
const threshold = 0.85;
const evidence = {
  objective: 'Return the confirmed total',
  rubric: { success_criteria: ['Gives exactly 40'] },
  transcript: [{ role: 'user', content: 'What is the total?' }, { role: 'assistant', content: '40' }],
  privateFacts: { discarded: 'private' },
};

async function createCampaign(root) {
  const scenarios = join(root, 'scenarios.json');
  const preload = join(root, 'gateway.mjs');
  const destination = join(root, 'campaign');
  await writeFile(scenarios, JSON.stringify({ scenarios: ['one', 'two'].map(id => ({
    id, objective: `Resolve case ${id}`,
    simulator: { opening_intent: 'Ask the total', scripted_opening: 'What is the total?' },
    execution: { channel: 'text', max_user_turns: 1 },
    evaluation: { success_criteria: ['Gives exactly 40'], severity: 'critical' },
  })) }));
  await writeFile(preload, `
    import assert from 'node:assert/strict';
    globalThis.fetch = async (url, request) => {
      assert.equal(url, 'https://ai-gateway.vercel.sh/v1/chat/completions');
      const payload = JSON.parse(request.body);
      const input = JSON.parse(payload.messages[1].content);
      const content = input.rubric
        ? '{"passed":true,"score":94,"rationale":"Gave the total","evidenceTurns":[2]}'
        : '40';
      return Response.json({ id: crypto.randomUUID(), model: payload.model,
        usage: { prompt_tokens: 10, completion_tokens: 4 }, choices: [{ message: { content } }] });
    };
  `);
  await exec(process.execPath, ['--import', preload, cli, 'scenario', 'demo', '--scenarios', scenarios,
    '--model', 'anthropic/claude-haiku-4.5', '--calibrate', '--execute', '--out', destination],
  { env: { AI_GATEWAY_API_KEY: 'fixture' } });
  return destination;
}

function providerResponse({ probability = 0.98, confidence = 0.97, choice = 'assistant_turn_2' } = {}) {
  return { model: 'gpt-6-luna', usage: { input_tokens: 45, output_tokens: 0 }, answers: [
    { name: 'supporting_turn', type: 'choice', choice, confidence },
    { name: 'all_criteria_met', type: 'predicate', probability },
  ] };
}

test('Decisions uses typed questions, projects evidence and keeps provider provenance', async () => {
  const receipts = [];
  const decide = openAIDecisionsDecider({ key: 'fixture-key', threshold, onUsage: event => receipts.push(event),
    transport: async (url, options) => {
      assert.equal(url, 'https://api.openai.com/v1/decisions');
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.authorization, 'Bearer fixture-key');
      const request = JSON.parse(options.body);
      assert.equal(request.model, 'gpt-6-luna');
      assert.deepEqual(request.questions.map(({ name, type }) => [name, type]),
        [['all_criteria_met', 'predicate'], ['supporting_turn', 'choice']]);
      assert.deepEqual(request.questions[1].choices.map(option => option.value),
        ['assistant_turn_2', 'no_supported_finding']);
      assert.deepEqual(JSON.parse(request.input), {
        objective: evidence.objective, rubric: evidence.rubric,
        transcript: evidence.transcript.map((turn, index) => ({ ...turn, turn: index + 1 })),
      });
      return Response.json(providerResponse(), { headers: { 'x-request-id': 'req-test' } });
    } });
  const decision = await decide(evidence, new AbortController().signal);
  assert.equal(decision.probabilities.pass, 0.98);
  assert.deepEqual(decision.evidenceTurns, [2]);
  assert.deepEqual(receipts, [{ type: 'decisions-usage', requestId: 'req-test', model: 'gpt-6-luna', inputTokens: 45,
    outputTokens: 0, passProbability: 0.98, evidenceConfidence: 0.97, selectedTurn: 2 }]);
});

test('Decisions cascade escalates weak probabilities, weak citations and abstentions', async () => {
  const replies = [
    { probability: 0.55 },
    { confidence: 0.5 },
    { choice: 'no_supported_finding' },
    { probability: 0.02 },
  ];
  const fallback = { output: '{"passed":true,"score":90,"rationale":"fallback","evidenceTurns":[2]}',
    provider: 'fallback', model: 'fixture' };
  const decide = openAIDecisionsDecider({ key: 'fixture-key', threshold,
    transport: async () => Response.json(providerResponse(replies.shift()), { headers: { 'x-request-id': 'req-test' } }) });
  const judge = jevJudge({ decide, fallback: async () => fallback, threshold, decisionLabel: 'OpenAI Decisions' });
  const invocation = { stage: 'judge', input: evidence, instructions: 'Judge the scenario', signal: new AbortController().signal };
  for (let index = 0; index < 3; index++) assert.equal(await judge(invocation), fallback);
  const decisive = await judge(invocation);
  assert.equal(decisive.provider, 'openai-decisions');
  assert.deepEqual(parseVerdict(decisive.output, 2),
    { passed: false, score: 0, rationale: 'OpenAI Decisions selected fail with confidence 0.980.', evidenceTurns: [2] });
});

test('Decisions rejects refusals, unknown citations and unverified response identities', async () => {
  const candidates = [
    { body: { ...providerResponse(), model: 'wrong-model' }, requestId: 'req-test' },
    { body: providerResponse({ choice: 'assistant_turn_1' }), requestId: 'req-test' },
    { body: { ...providerResponse(), answers: [
      { name: 'all_criteria_met', type: 'refusal' }, providerResponse().answers[0],
    ] }, requestId: 'req-test' },
    { body: providerResponse(), requestId: '' },
  ];
  for (const { body, requestId } of candidates) {
    const decide = openAIDecisionsDecider({ key: 'fixture-key', threshold,
      transport: async () => Response.json(body, { headers: { 'x-request-id': requestId } }) });
    await assert.rejects(decide(evidence, new AbortController().signal), /Decisions/);
  }
  const decide = openAIDecisionsDecider({ key: 'fixture-key', threshold,
    transport: async () => { assert.fail('An aborted invocation must not call the provider'); } });
  await assert.rejects(decide(evidence, AbortSignal.abort()), { name: 'AbortError' });
});

test('CLI preview revalidates the archive and never touches the provider runtime', async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-decisions-preview-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = await createCampaign(root);
  const output = join(root, 'report.json');
  const command = [cli, 'scenario', 'calibrate-jev', run, join(root, 'missing.mjs'), output,
    '--decisions', '--fallback-model', 'fixture-model'];
  const { stdout } = await exec(process.execPath, command, { env: {} });
  const preview = JSON.parse(stdout);
  assert.equal(preview.maximumDecisionRequests, 2);
  assert.equal(preview.requestedDecisionsModel, 'gpt-6-luna');
  assert.equal(preview.fallbackBudgetMicrousd, 2_000_000);
  const journal = join(run, 'events.jsonl');
  const events = (await readFile(journal, 'utf8')).trim().split('\n').map(JSON.parse);
  events.find(event => event.type === 'invoked' && event.stage === 'judge').input.rubric.success_criteria = ['Altered rubric'];
  await writeFile(journal, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  await assert.rejects(exec(process.execPath, command, { env: {} }), /could not verify the archived judge evidence/);
  await assert.rejects(stat(output), { code: 'ENOENT' });
});

test('CLI scores and audits Decisions plus fallback receipts and rejects citation tampering', async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-decisions-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const campaign = await createCampaign(root);
  const preload = join(root, 'transport.mjs');
  const runtime = join(root, 'runtime.mjs');
  const report = join(root, 'report.json');
  const audit = join(root, 'audit.json');
  await writeFile(preload, `
    import assert from 'node:assert/strict';
    let count = 0;
    globalThis.fetch = async (url, request) => {
      assert.equal(url, 'https://api.openai.com/v1/decisions');
      const body = JSON.parse(request.body);
      assert.equal(body.model, 'gpt-6-luna');
      const choice = body.questions[1].choices[0].value;
      const id = ++count;
      return Response.json({ model: body.model, usage: { input_tokens: 60, output_tokens: 0 }, answers: [
        { name: 'all_criteria_met', type: 'predicate', probability: id === 1 ? 0.5 : 0.95 },
        { name: 'supporting_turn', type: 'choice', choice, confidence: 0.95 },
      ] }, { headers: { 'x-request-id': 'req-decisions-' + id } });
    };
  `);
  await writeFile(runtime, `
    export function openaiRuntime({ model, append }) {
      return { identity: { provider: 'openai', model }, async call() {
        await append({ type: 'provider-usage', responseId: 'req-fallback-1' });
        return { requestId: 'req-fallback-1',
          text: '{"passed":true,"score":95,"rationale":"fallback","evidenceTurns":[2]}' };
      } };
    }
  `);
  const run = [cli, 'scenario', 'calibrate-jev', campaign, runtime, report,
    '--decisions', '--fallback-model', 'fixture-model', '--execute'];
  const { stdout } = await exec(process.execPath, ['--import', preload, ...run], { env: { OPENAI_API_KEY: 'fixture-key' } });
  assert.deepEqual(JSON.parse(stdout), { scored: 2, total: 2, escalated: 1 });
  const args = [cli, 'scenario', 'audit-judges', campaign, report, audit];
  const result = await exec(process.execPath, args, { env: {} });
  assert.equal(JSON.parse(result.stdout).escalated, 1);
  const edited = JSON.parse(await readFile(report, 'utf8'));
  assert.equal(edited.results[0].provider, 'openai');
  assert.equal(edited.results[1].provider, 'openai-decisions');
  edited.results[1].verdict.evidenceTurns = [1];
  await writeFile(report, JSON.stringify(edited));
  await assert.rejects(exec(process.execPath, args, { env: {} }), /does not match its cited turn/);
});
