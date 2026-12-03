import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadImprovementRegistry } from '../../apps/cli/src/system/improvement.mjs';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { improvementBinding } from '../../packages/core/src/improvement-evidence.mjs';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const digest = input => createHash('sha256').update(input).digest('hex');
const prefix = 'Protected output schema\n';
const suffix = '\nProtected safety constraints';
const row = (split, group) => ({ id: `${split}-${group}`, input: `${split}-${group}`,
  expected: { code: 'ok' }, critical: group === 'critical' });
const cohort = split => ['critical', 'left', 'right'].map(group => row(split, group));
const plan = {
  version: 11, model: 'fixture-model', budgetMicrousd: 1000, rounds: 2, minimumRounds: 2,
  reflection: true, selection: 'strict', tokenCaps: { candidate: 64, reflection: 128 },
  prompts: { baseline: prefix + 'Base' + suffix, ruleEdits: [' Left', ' Dominated', ' Unsafe'] },
  component: { id: 'routing', start: prefix.length, end: prefix.length + 4, objective: 'Repair both routes' },
  search: { algorithm: 'pareto-reflection', parents: 2, seed: 27 },
  datasets: { train: [row('train', 'left')], validation: cohort('validation'), holdout: cohort('holdout') },
};
const fixture = `
  export function openaiRuntime({ model, append }) {
    let sequential = 0, liability = 0;
    return { get liabilityMicrousd() { return liability; },
      async call({role, instructions, input, maxOutputTokens}) {
        const id = String(++sequential);
        const requestId = crypto.randomUUID();
        if (maxOutputTokens !== (role === 'optimizer' ? 128 : 64)) throw new Error('Wrong output budget');
        await append({ type: 'provider-reservation', id, model, amount: 4, liability: liability += 4 });
        let text;
        if (role === 'optimizer') {
          if (input.objective !== 'Repair both routes' || input.lessons.length !== 1 ||
              input.lessons[0].example !== 'train-left' || input.lessons[0].expected.code !== 'ok' ||
              !instructions.includes('Return only the replacement component text')) throw new Error('Wrong reflection input');
          text = { Base: 'Right', 'Base Left': 'Both', Right: 'Right' }[input.component];
          if (!text) throw new Error('Selected a dominated or unsafe parent');
        } else {
          if (!instructions.startsWith(${JSON.stringify(prefix)}) || !instructions.endsWith(${JSON.stringify(suffix)})) {
            throw new Error('Changed protected frame');
          }
          const success = instructions.includes('Both') ? input !== 'shifted-holdout-critical'
            : (input.endsWith('-critical') && !instructions.includes('Unsafe')) ||
            (input.endsWith('-left') && /Left|Unsafe/.test(instructions)) ||
            (input.endsWith('-right') && /Right|Unsafe/.test(instructions));
          text = JSON.stringify({ code: success ? 'ok' : 'wrong' });
        }
        await append({ type: 'provider-usage', id, model, responseId: requestId, estimatedMicrousd: 1, liability: liability -= 3 });
        return { text, requestId };
      }
    };
  }
`;

test('Pareto reflection budgets all branches and rejects invalid optimizer contracts', () => {
  const pin = digest(fixture);
  assert.equal(improvementBinding('pareto', plan, pin).maxCalls, 33);
  assert.throws(() => improvementBinding('pareto', { ...plan, reflection: false }, pin), /reflection enabled/);
  assert.throws(() => improvementBinding('pareto', { ...plan, search: { ...plan.search, parents: 4 } }, pin), /1–3 parents/);
  assert.throws(() => improvementBinding('pareto', { ...plan, search: { ...plan.search, seed: -1 } }, pin), /unsigned/);
  const validation = Array.from({ length: 75 }, (_, i) => row('overflow', String(i)));
  assert.throws(() => improvementBinding('pareto', { ...plan, datasets: { ...plan.datasets, validation } }, pin), /256 logical calls/);
  assert.equal(improvementBinding('pareto', { ...plan, prompts: { ...plan.prompts, ruleEdits: [] } }, pin).maxCalls, 24);
});

test('reflections from complementary validation parents beat the control on a sealed holdout and replay offline',
  { timeout: 25000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'open-evals-pareto-reflection-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const registryPath = join(dir, 'registry.json');
    const modulePath = join(dir, 'driver.mjs');
    const driver = { module: 'driver.mjs', sha256: digest(fixture) };
    const { search, ...fixed } = plan;
    const control = { ...fixed, version: 7, reflection: false };
    await Promise.all([
      writeFile(modulePath, fixture),
      writeFile(registryPath, JSON.stringify({ schema: 'open-evals-improvement-registry-v1', campaigns: [
        { campaignId: 'control', driver, plan: control }, { campaignId: 'reflective', driver, plan },
        { campaignId: 'shifted-holdout', driver, plan: { ...plan, datasets: { ...plan.datasets, holdout: cohort('shifted-holdout') } } },
        { campaignId: 'same-policy', driver, plan: { ...plan, search: { seed: 27, parents: 2, algorithm: 'pareto-reflection' } } },
      ] })),
    ]);
    const improvementRegistry = await loadImprovementRegistry(registryPath);
    const token = 'pareto-fixture-dedicated-test-token';
    const server = createSystemWorker({ token, improvementRegistry, experiments: true });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const origin = `http://127.0.0.1:${server.address().port}/v1/prompt-improvement`;
    const post = async (path, body) => {
      const response = await fetch(origin + path, { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, value: await response.json() };
    };
    const [baseline, reflective, shifted, duplicate] = improvementRegistry.list();
    const pin = ({ campaignId, bindingFingerprint }) => ({ campaignId, bindingFingerprint });
    const study = { schema: 'open-evals-improvement-study-plan-v2', arms: { control: pin(baseline), reflective: pin(reflective) },
      maximumInvocations: baseline.maxCalls + reflective.maxCalls, maximumBudgetMicrousd: 2000 };
    const sealed = await post('/studies/plan', study);
    assert.equal(sealed.status, 200);
    const { studyFingerprint } = sealed.value;
    const samePolicy = { ...study, arms: { control: pin(reflective), alternative: pin(duplicate) },
      maximumInvocations: 2 * reflective.maxCalls };
    const duplicatePin = await post('/studies/plan', samePolicy);
    assert.equal((await post('/studies/run', { plan: samePolicy, expectedStudyFingerprint: duplicatePin.value.studyFingerprint })).status, 422);
    const run = await post('/studies/run', { plan: study, expectedStudyFingerprint: studyFingerprint });
    assert.equal(run.status, 200, JSON.stringify(run.value));
    const record = run.value;
    assert.equal(record.report.winner, 'reflective');
    assert.deepEqual(record.report.arms.reflective.policy, { ...search, selection: 'strict', reflection: true });
    assert.deepEqual(Object.values(record.report.arms).map(arm => [arm.baselinePasses, arm.candidatePasses]), [[1, 2], [1, 3]]);
    const { result, calls } = record.sources.reflective;
    assert.equal(calls.length, 30);
    const [first, second] = result.rounds;
    assert.equal(first.reflections.length, 1);
    assert.deepEqual(first.nextFrontier.map(({ leadingRowIds }) => leadingRowIds),
      [['validation-critical', 'validation-left'], ['validation-critical', 'validation-right']]);
    assert.deepEqual(first.decisions.map(({ outcome }) => outcome), ['retained', 'pruned', 'critical_regression', 'selected']);
    assert.deepEqual(new Set(second.parents), new Set(first.nextFrontier.map(arm => arm.promptSha256)));
    const selected = second.decisions.find(entry => entry.outcome === 'selected');
    assert.equal(selected.parentPromptSha256, first.arms[0].promptSha256);
    assert.equal(result.holdoutCandidate.prompt, prefix + 'Both' + suffix);
    const rejected = await post('/runs', pin(shifted));
    assert.equal(rejected.status, 200);
    assert.equal(rejected.value.result.improved, false);
    assert.ok(rejected.value.result.holdoutCandidate.passes > rejected.value.result.holdoutBaseline.passes);
    assert.equal(rejected.value.result.holdoutCandidate.criticalFailures, 1);
    const cliReplay = spawnSync(process.execPath, [cli, 'system', 'improvement-study-verify', '-'], {
      input: JSON.stringify({ record, expectedStudyFingerprint: studyFingerprint }), encoding: 'utf8', timeout: 8000,
    });
    assert.equal(cliReplay.status, 0, cliReplay.stderr);
    assert.equal(JSON.parse(cliReplay.stdout).fingerprint, record.fingerprint);

    const { fingerprint: _, ...altered } = structuredClone(record.sources.reflective);
    altered.result.rounds[1].decisions.find(entry => entry.outcome === 'selected').parentPromptSha256 = first.arms[3].promptSha256;
    assert.equal((await post('/runs/verify', { ...altered, fingerprint: digest(JSON.stringify(altered)) })).status, 422);

    const input = join(dir, 'plan.json'), firstRun = join(dir, 'original'), resumedRun = join(dir, 'resumed');
    await writeFile(input, JSON.stringify(plan));
    const initial = spawnSync(process.execPath, [cli, 'scenario', 'improve', modulePath, firstRun, '--plan', input],
      { encoding: 'utf8', timeout: 8000 });
    assert.equal(initial.status, 0, initial.stderr);
    const resumed = spawnSync(process.execPath, [cli, 'scenario', 'improve', modulePath, resumedRun, firstRun],
      { encoding: 'utf8', timeout: 8000 });
    assert.equal(resumed.status, 0, resumed.stderr);
    const resumedEvents = (await readFile(join(resumedRun, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(resumedEvents.some(event => event.type === 'reflection'));
    assert.ok(resumedEvents.every(event => !['provider-reservation', 'provider-usage'].includes(event.type)));
    assert.equal(await readFile(join(resumedRun, 'results.json'), 'utf8'), await readFile(join(firstRun, 'results.json'), 'utf8'));
    t.diagnostic(`Verified paired study ${record.fingerprint}; reflective calls ${calls.length}/${reflective.maxCalls}`);
  });
