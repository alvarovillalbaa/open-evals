import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// T2. Frozen source transcripts and all provider responses are synthetic.
test('rejudge seals the source, runs only judge calls, and verifies the recorded citation evidence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-rejudge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mock = join(root, 'gateway.mjs');
  const scenarios = join(root, 'scenarios.json');
  const source = join(root, 'source');
  const evaluated = join(root, 'evaluated');
  const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
  await writeFile(scenarios, JSON.stringify({ scenarios: ['one', 'two'].map(id => ({
    id, objective: `Resolve case ${id}`, simulator: { opening_intent: 'Ask the hours', scripted_opening: 'What are the hours?' },
    execution: { channel: 'text', max_user_turns: 1 }, evaluation: { success_criteria: ['States the hours'], severity: 'critical' },
  })) }));
  await writeFile(mock, `
    globalThis.fetch = async (url, options) => {
      if (url !== 'https://ai-gateway.vercel.sh/v1/chat/completions' || process.env.FIXTURE_MODE === 'offline') {
        throw new Error('Unexpected provider call');
      }
      const payload = JSON.parse(options.body);
      const input = JSON.parse(payload.messages[1].content);
      if (process.env.FIXTURE_MODE === 'rejudge' && !input.rubric) throw new Error('Rejudge must never call the target');
      let content = 'The office opens at nine.';
      if (input.rubric) {
        if (process.env.FIXTURE_MODE === 'rejudge') {
          if (!input.transcript[1].lines.some(line => line.lineId === '2.1' && line.text === 'The office opens at nine.')) {
            throw new Error('Expected the numbered archived answer');
          }
          content = JSON.stringify({ criteria: [{ criterion: 1, status: 'met', rationale: 'The answer states the hours.',
            evidenceLineIds: [process.env.BAD_LINE === 'yes' ? '2.9' : '2.1'] }] });
        } else content = JSON.stringify({ passed: true, score: 94, rationale: 'Hours stated.', evidenceTurns: [2] });
      }
      return Response.json({ id: crypto.randomUUID(), model: payload.model, usage: { prompt_tokens: 10, completion_tokens: 4 },
        choices: [{ message: { content } }] });
    };
  `);
  const call = (command, args, mode = 'offline', bad = false) =>
    spawnSync(process.execPath, ['--import', mock, cli, 'scenario', command, ...args], {
      timeout: 5000, encoding: 'utf8', env: { AI_GATEWAY_API_KEY: 'fixture', FIXTURE_MODE: mode, BAD_LINE: bad ? 'yes' : 'no' },
    });
  const originals = call('demo', ['--scenarios', scenarios, '--model', 'anthropic/claude-haiku-4.5', '--execute', '--out', source], 'source');
  assert.equal(originals.status, 0, originals.stderr);
  const originalResults = await readFile(join(source, 'results.json'), 'utf8');
  const [first] = JSON.parse(originalResults);
  const chosen = [source, '--run-id', first.runId];
  const preview = call('rejudge', chosen);
  assert.equal(preview.status, 0, preview.stderr);
  const { sha256, seal } = JSON.parse(preview.stdout);
  assert.equal(seal.protocol, 'criteria-v4');
  assert.equal(seal.cases.length, 1);
  assert.equal(seal.attemptsPerCase, 4);

  const rejectedPath = join(root, 'over-budget');
  const budgetFailure = call('rejudge', [...chosen, '--budget-usd', '0.001', '--execute', '--out', rejectedPath], 'rejudge');
  assert.equal(budgetFailure.status, 1);
  assert.match(budgetFailure.stderr, /exceeds the reservation ceiling/);
  await assert.rejects(readFile(join(rejectedPath, 'plan.json')), { code: 'ENOENT' });
  const execute = call('rejudge', [...chosen, '--execute', '--out', evaluated], 'rejudge');
  assert.equal(execute.status, 0, execute.stderr);
  assert.deepEqual(JSON.parse(execute.stdout), { sha256, planned: 1, completed: 1 });
  const result = JSON.parse(await readFile(join(evaluated, 'results.json'), 'utf8'));
  assert.equal(result.usage.responses, 4);
  assert.equal(result.results[0].original.score, 94);
  assert.equal(result.results[0].attempts[0].verdict.score, 100);
  assert.deepEqual(result.results[0].attempts[0].verdict.criteria[0].evidence,
    [{ messageIndex: 2, lineId: '2.1', quote: 'The office opens at nine.' }]);
  assert.equal(result.results[0].calibration.stable, true);
  assert.equal(await readFile(join(source, 'results.json'), 'utf8'), originalResults);
  const replay = call('rejudge', [evaluated, '--replay']);
  assert.equal(replay.status, 0, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout), { verified: 1, planSha256: sha256 });

  const rejected = join(root, 'invalid-line');
  assert.equal(call('rejudge', [...chosen, '--execute', '--out', rejected], 'rejudge', true).status, 3);
  const bad = JSON.parse(await readFile(join(rejected, 'results.json'), 'utf8')).results[0];
  assert.equal(bad.passed, null);
  assert.equal(bad.calibration, null);
  assert.ok(bad.attempts.every(item => item.status === 'invalid_verdict'));
  assert.equal(call('rejudge', [rejected, '--replay']).status, 0);
  const sourceJournal = join(source, 'events.jsonl');
  await writeFile(sourceJournal, await readFile(sourceJournal, 'utf8') + '\n');
  const changed = call('rejudge', [evaluated, '--replay']);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /no longer match the sealed plan/);
});
