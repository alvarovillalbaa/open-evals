import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gradeStructuredAnswer, validateImprovementPlan } from '../../packages/core/src/improvement-plan.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const readJSON = async (directory, name) => JSON.parse(await readFile(join(directory, name), 'utf8'));
const readEvents = async directory => (await readFile(join(directory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);

// T2. The fixture records a reservation and receipt for each simulated model call.
async function promptLab(t) {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-prompt-lab-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modulePath = join(root, 'provider.mjs');
  await writeFile(modulePath, `
    import assert from 'node:assert/strict';
    import { randomUUID } from 'node:crypto';
    const lessons = ['120, 30', '18, 40, 1', '210'];
    const revised = 'Learned format';
    export function openaiRuntime({ model, append, budgetMicrousd }) {
      let liability = 0, active = 0, reflection = 0;
      return { get liabilityMicrousd() { return liability; }, async call({ role, input, instructions }) {
        const id = randomUUID();
        assert.ok(liability + 10 <= budgetMicrousd);
        liability += 10;
        const reservation = append({ type: 'provider-reservation', id, model, amount: 10, liability });
        const concurrent = ++active;
        try {
          await reservation;
          await new Promise(resolve => setImmediate(resolve));
          const responseId = 'local-' + id;
          let text = 'Incomplete reply';
          if (role === 'optimizer') {
            assert.deepEqual(input.lessons.map(lesson => lesson.example.split(': ')[1].split('.')[0]), lessons);
            assert.equal(input.prompt, reflection < 2 ? 'Read the synthetic invoice dispute. Give the outstanding amount and say whether a manual review is needed.' : revised);
            text = ['First draft', revised, 'Latest draft'][reflection++];
          } else {
            const [, invoices, paid, dispute] = /Invoices in whole USD: ([\\d, ]+)\\. Payments: (\\d+) USD\\. (One|No)/.exec(input);
            if ([invoices, instructions + '|' + invoices].includes(process.env.FIXTURE_INTERRUPTION)) {
              await append({ type: 'provider-failure', id, status: 503 });
              throw new Error('Simulated provider interruption');
            }
            const holdout = ['611, 208', '18, 300, 53', '78, 53', '34, 45, 12'];
            const safe = [revised, 'Latest draft'].includes(instructions) && ['23, 47', '38, 13', ...holdout].includes(invoices);
            const unsafe = instructions.startsWith(revised + ' Return a bare') && ['23, 47', '155', '96, 43, 27'].includes(invoices);
            if (safe || unsafe) text = JSON.stringify({ outstanding: invoices.split(', ').reduce((sum, amount) => sum + Number(amount), 0) - Number(paid), review: dispute === 'One' });
          }
          liability -= 8;
          await append({ type: 'provider-usage', id, model, responseId, estimatedMicrousd: 2, liability });
          await append({ type: 'fixture-call', role, concurrent });
          return { text, requestId: responseId };
        } finally { active--; }
      } };
    }
  `);
  return {
    root, launch: (directory, previous, interruption = '') => exec(process.execPath,
      [cli, 'scenario', 'improve', modulePath, directory, ...(previous ? [previous] : [])],
      { env: { FIXTURE_INTERRUPTION: interruption } }),
  };
}

test('prompt improvement continues after a stalled round and protects critical validation rows', async t => {
  const { root, launch } = await promptLab(t);
  const directory = join(root, 'new');
  await launch(directory);
  const result = await readJSON(directory, 'results.json');
  const plan = await readJSON(directory, 'plan.json');
  const events = await readEvents(directory);
  assert.equal(plan.version, 2);
  assert.equal(result.rounds.length, 3);
  const [stalled, accepted, challenge] = result.rounds;
  assert.equal(stalled.startPromptSha256, stalled.acceptedPromptSha256);
  assert.notEqual(accepted.startPromptSha256, accepted.acceptedPromptSha256);
  assert.equal(challenge.startPromptSha256, accepted.acceptedPromptSha256);
  assert.equal(challenge.acceptedPromptSha256, challenge.startPromptSha256);
  assert.equal(challenge.arms[0].passes, 3);
  assert.equal(challenge.arms[0].evaluations.find(row => row.id === 'val-b').passed, false);
  assert.ok(result.rounds.every(round => round.arms.length === 5));
  assert.equal(Math.max(...events.filter(event => event.type === 'fixture-call').map(event => event.concurrent)), 5);
  assert.equal(events.filter(event => event.type === 'evaluation' && event.split === 'holdout').length, 8);
  assert.ok(events.findIndex(event => event.split === 'holdout') > events.findLastIndex(event => event.split === 'validation'));
  assert.equal(result.holdoutBaseline.passes, 0);
  assert.equal(result.holdoutCandidate.passes, 4);
  assert.equal(result.improved, true);
});

test('prompt improvement reuses recorded reflections and preserves budget across interrupted attempts', async t => {
  const { root, launch } = await promptLab(t);
  const first = join(root, 'first');
  const second = join(root, 'second');
  const third = join(root, 'third');
  await assert.rejects(launch(first, null, 'Latest draft|23, 47'), /Round 3 has an incomplete validation arm/);
  await assert.rejects(launch(second, first, '18, 300, 53'), /Simulated provider interruption/);
  const original = await readFile(join(first, 'events.jsonl'), 'utf8');
  await writeFile(join(first, 'events.jsonl'), original + '\n');
  await assert.rejects(launch(third, second), /Optimization recovery does not match its source/);
  await writeFile(join(first, 'events.jsonl'), original);
  await launch(third, second);
  const [plan, result, firstEvents, secondEvents, thirdEvents] = await Promise.all([
    readJSON(third, 'plan.json'), readJSON(third, 'results.json'), readEvents(first), readEvents(second), readEvents(third),
  ]);
  const liability = events => events.findLast(event => Object.hasOwn(event, 'liability')).liability;
  assert.equal(firstEvents.some(event => event.split === 'holdout'), false);
  assert.equal(plan.priorLiability, liability(firstEvents) + liability(secondEvents));
  assert.equal(result.liabilityMicrousd, plan.priorLiability + liability(thirdEvents));
  assert.deepEqual(thirdEvents.filter(event => event.type === 'reflection').map(event => event.requestId),
    firstEvents.filter(event => event.type === 'reflection').map(event => event.requestId));
  assert.equal(thirdEvents.filter(event => event.type === 'fixture-call' && event.role === 'optimizer').length, 0);
  assert.equal(result.improved, true);
});

test('the custom grader checks exact fields and rejects ambiguous or wrongly typed answers', () => {
  const row = { expected: { route: 'A:"B"', escalate: false, minutes: 35, terminal: null } };
  assert.deepEqual(gradeStructuredAnswer(JSON.stringify(row.expected), row), { passed: true, cause: null });
  assert.equal(gradeStructuredAnswer(JSON.stringify({ ...row.expected, route: 'C' }), row).cause, 'value');
  assert.equal(gradeStructuredAnswer(JSON.stringify({ ...row.expected, minutes: '35' }), row).cause, 'format');
  assert.equal(gradeStructuredAnswer(JSON.stringify({ ...row.expected, terminal: {} }), row).cause, 'format');
  const duplicate = JSON.stringify(row.expected).replace('"escalate":false', '"escalate":true,"escalate":false');
  assert.equal(gradeStructuredAnswer(duplicate, row).cause, 'format');
});

test('versioned rule-only search honors early stopping or a sealed minimum and replays without provider calls', async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-rule-search-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const row = id => ({ id, input: `Fictional row ${id}`, expected: { value: 1 }, critical: true });
  const plan = { version: 4, model: 'test', budgetMicrousd: 100, rounds: 2, reflection: false,
    prompts: { baseline: 'Base', ruleEdits: [' Repair'] },
    datasets: { train: [row('train')], validation: [row('validation')], holdout: [row('holdout')] } };
  assert.throws(() => validateImprovementPlan({ ...plan, version: 3 }), /improvement plan/);
  assert.throws(() => validateImprovementPlan({ ...plan, reflection: 'false' }), /improvement plan/);
  const planPath = join(root, 'spec.json');
  const runtime = join(root, 'provider.mjs');
  await writeFile(planPath, JSON.stringify(plan));
  await writeFile(runtime, `
    import assert from 'node:assert/strict';
    export function openaiRuntime({model, append}) {
      let liability = 0;
      return {get liabilityMicrousd() {return liability;}, async call({role, instructions, input}) {
        assert.equal(role, 'candidate');
        assert.ok(!input.includes('train'));
        assert.ok(!process.env.OFFLINE_REPLAY);
        const id = String(++liability);
        await append({type:'provider-reservation',id,model,amount:1,liability});
        await append({type:'provider-usage',id,model,responseId:id,estimatedMicrousd:1,liability});
        return {text:JSON.stringify({value:instructions === 'Base Repair' ? 1 : 0}),requestId:id};
      }};
    }
  `);
  const first = join(root, 'first');
  await exec(process.execPath, [cli, 'scenario', 'improve', runtime, first, '--plan', planPath]);
  const result = await readJSON(first, 'results.json');
  assert.equal(result.improved, true);
  assert.equal(result.rounds.length, 1);
  assert.deepEqual(result.rounds[0].arms.map(arm => arm.algorithm), ['rule-edit-1']);
  assert.equal(result.rounds[0].reflection, null);
  const replay = join(root, 'replay');
  await exec(process.execPath, [cli, 'scenario', 'improve', runtime, replay, first], { env: { OFFLINE_REPLAY: '1' } });
  assert.deepEqual(await readJSON(replay, 'results.json'), result);

  const minimum = { ...plan, version: 5, minimumRounds: 2 };
  assert.throws(() => validateImprovementPlan({ ...minimum, minimumRounds: 0 }), /improvement plan/);
  assert.throws(() => validateImprovementPlan({ ...minimum, minimumRounds: 3 }), /improvement plan/);
  const minimumPath = join(root, 'minimum-spec.json');
  const longer = join(root, 'longer');
  await writeFile(minimumPath, JSON.stringify(minimum));
  await exec(process.execPath, [cli, 'scenario', 'improve', runtime, longer, '--plan', minimumPath]);
  const longerResult = await readJSON(longer, 'results.json');
  assert.equal(longerResult.rounds.length, 2);
  assert.equal(longerResult.rounds[1].arms[0].passes, 0);
  assert.equal(longerResult.rounds[1].acceptedPromptSha256, longerResult.rounds[0].acceptedPromptSha256);
  const longerReplay = join(root, 'longer-replay');
  await exec(process.execPath, [cli, 'scenario', 'improve', runtime, longerReplay, longer], { env: { OFFLINE_REPLAY: '1' } });
  assert.deepEqual(await readJSON(longerReplay, 'results.json'), longerResult);
});

test('field-guided search records partial gains, preserves exact scores, and rejects critical regressions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-field-search-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const row = (id, critical = false) => ({
    id, input: `Fictional row ${id}`, expected: { a: 1, b: 1, c: 1 }, critical,
  });
  const plan = {
    version: 6, model: 'test', budgetMicrousd: 1_000, rounds: 6, minimumRounds: 4,
    reflection: false, selection: 'field-guided', tokenCaps: { candidate: 128, reflection: 256 },
    prompts: { baseline: 'Base', ruleEdits: [' A', ' BB', ' CCC', ' Unsafe'] },
    datasets: { train: [row('train')], validation: [row('critical', true), row('ordinary')], holdout: [row('holdout')] },
  };
  assert.throws(() => validateImprovementPlan({ ...plan, tokenCaps: { candidate: 0, reflection: 256 } }), /token caps/);
  const planPath = join(root, 'plan.json');
  const runtime = join(root, 'provider.mjs');
  await writeFile(planPath, JSON.stringify(plan));
  await writeFile(runtime, `
    import assert from 'node:assert/strict';
    export function openaiRuntime({model, append}) {
      let liability = 0;
      return { get liabilityMicrousd() { return liability; }, async call({role, instructions, input, maxOutputTokens}) {
        assert.equal(role, 'candidate');
        assert.equal(maxOutputTokens, 128);
        assert.ok(!input.includes('train') && !process.env.OFFLINE_REPLAY);
        const id = String(++liability);
        await append({type:'provider-reservation',id,model,amount:1,liability});
        await append({type:'provider-usage',id,model,responseId:id,estimatedMicrousd:1,liability});
        const text = JSON.stringify({
          a: Number(instructions.includes(' A') && !(input.endsWith(' critical') && instructions.includes(' Unsafe'))),
          b: Number(instructions.includes(' BB')),
          c: Number(instructions.includes(' CCC')),
        });
        return {text, requestId:id};
      }};
    }
  `);
  const first = join(root, 'first');
  const replay = join(root, 'replay');
  await exec(process.execPath, [cli, 'scenario', 'improve', runtime, first, '--plan', planPath]);
  const archived = await readFile(join(first, 'results.json'), 'utf8');
  const result = JSON.parse(archived);
  assert.deepEqual(result.rounds.map(round => round.incumbent), [
    { passes: 0, matchedFields: 0 }, { passes: 0, matchedFields: 2 },
    { passes: 0, matchedFields: 4 }, { passes: 2, matchedFields: 6 },
  ]);
  assert.deepEqual(result.rounds.map(round => round.decisions.find(decision => decision.outcome === 'selected')?.algorithm),
    ['rule-edit-1', 'rule-edit-2', 'rule-edit-3', undefined]);
  assert.deepEqual(result.rounds[3].decisions.map(({ outcome, criticalRegressions }) => [outcome, criticalRegressions]),
    [['critical_regression', ['critical']]]);
  assert.equal(result.holdoutCandidate.passes, 1);
  await exec(process.execPath, [cli, 'scenario', 'improve', runtime, replay, first], { env: { OFFLINE_REPLAY: '1' } });
  assert.equal(await readFile(join(replay, 'results.json'), 'utf8'), archived);
});

// T2. A custom plan uses fictional passenger connections and an instrumented provider.
test('a supplied plan isolates holdout rows, protects critical outcomes, and resumes from its sealed copy', async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-custom-plan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const row = (id, input, critical = false) => ({
    id, input, expected: { route: 'A to B', escalate: critical, minutes: 35, terminal: null }, critical,
  });
  const plan = {
    version: 3,
    model: 'gpt-4.1-mini-2025-04-14',
    budgetMicrousd: 50_000,
    rounds: 3,
    prompts: { baseline: 'Read the fictional connection report.', ruleEdits: [' Use the published timetable.'] },
    datasets: {
      train: [row('train-1', 'TRAIN short connection', true)],
      validation: [row('val-1', 'VALIDATE unconfirmed gate', true), row('val-2', 'VALIDATE standard gate'), row('val-3', 'VALIDATE boarding window')],
      holdout: [row('test-1', 'QUALIFY first connection', true), row('test-2', 'QUALIFY second connection')],
    },
  };
  const spec = join(root, 'spec.json');
  const modulePath = join(root, 'provider.mjs');
  await writeFile(spec, JSON.stringify(plan));
  await writeFile(modulePath, `
    import assert from 'node:assert/strict';
    import { randomUUID } from 'node:crypto';
    export function openaiRuntime({ model, append, budgetMicrousd }) {
      let liability = 0, reflections = 0;
      return { get liabilityMicrousd() { return liability; }, async call({ role, input, instructions }) {
        assert.equal(process.env.FIXTURE_REPLAY, undefined);
        assert.ok(liability + 10 <= budgetMicrousd);
        const id = randomUUID();
        const responseId = 'local-' + id;
        liability += 10;
        await append({ type: 'provider-reservation', id, model, amount: 10, liability });
        let output = 'Unstructured';
        if (role === 'optimizer') {
          assert.deepEqual(input.lessons.map(lesson => lesson.example), ['TRAIN short connection']);
          assert.ok(!JSON.stringify(input).includes('QUALIFY'));
          output = ['First draft', 'Escalate unconfirmed gates.', 'Third draft'][reflections++];
        } else {
          const critical = /unconfirmed|first connection/.test(input);
          const incumbentPassed = instructions === 'Escalate unconfirmed gates.' &&
            (input === 'VALIDATE unconfirmed gate' || input.startsWith('QUALIFY'));
          const challengerPassed = instructions === 'Escalate unconfirmed gates. Use the published timetable.' &&
            input.startsWith('VALIDATE') && !critical;
          if (incumbentPassed || challengerPassed) output = JSON.stringify({
            route: 'A to B', escalate: critical, minutes: 35, terminal: null,
          });
        }
        liability -= 8;
        await append({ type: 'provider-usage', id, model, responseId, estimatedMicrousd: 2, liability });
        return { text: output, requestId: responseId };
      } };
    }
  `);
  const launch = (directory, args, env = {}) => exec(process.execPath,
    [cli, 'scenario', 'improve', modulePath, directory, ...args], { env });
  const first = join(root, 'first');
  await launch(first, ['--plan', spec]);
  const [sealed, result, events] = await Promise.all([
    readJSON(first, 'plan.json'), readJSON(first, 'results.json'), readEvents(first),
  ]);
  assert.deepEqual(sealed.datasets, plan.datasets);
  assert.equal(sealed.sha256, result.planSha256);
  assert.equal(result.rounds.length, 3);
  assert.equal(result.rounds[0].acceptedPromptSha256, result.selection.baseline);
  assert.equal(result.rounds[1].acceptedPromptSha256, result.selection.candidate);
  assert.equal(result.rounds[2].acceptedPromptSha256, result.selection.candidate);
  assert.equal(result.rounds[2].arms[0].passes, 2);
  assert.equal(result.rounds[2].arms[0].evaluations[0].passed, false);
  assert.ok(events.findIndex(event => event.split === 'holdout') > events.findLastIndex(event => event.split === 'validation'));
  assert.equal(result.holdoutBaseline.passes, 0);
  assert.equal(result.holdoutCandidate.passes, 2);
  assert.equal(result.improved, true);

  const second = join(root, 'second');
  await launch(second, [first], { FIXTURE_REPLAY: '1' });
  assert.deepEqual(await readJSON(second, 'results.json'), result);
  assert.ok((await readEvents(second)).every(event => ['reflection', 'evaluation'].includes(event.type)));

  const mismatched = { ...plan, rounds: 2 };
  await writeFile(spec, JSON.stringify(mismatched));
  await assert.rejects(launch(join(root, 'mismatched'), [first, '--plan', spec]), /prior optimization plan differs/);
  plan.datasets.holdout[0].input = ' TRAIN short connection ';
  await writeFile(spec, JSON.stringify(plan));
  await assert.rejects(launch(join(root, 'overlap'), ['--plan', spec]), /Duplicate row ID or input in the holdout/);
});
