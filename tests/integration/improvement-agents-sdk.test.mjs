import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadImprovementRegistry } from '../../apps/cli/src/system/improvement.mjs';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const adapter = new URL('../../packages/adapters/src/openai-agents.ts', import.meta.url).href;
const adaptersPackage = fileURLToPath(new URL('../../packages/adapters', import.meta.url));
const project = process.env.OPEN_EVALS_TEST_SDK_ROOT
  ? resolve(process.env.OPEN_EVALS_TEST_SDK_ROOT, 'package.json')
  : fileURLToPath(new URL('../../package.json', import.meta.url));
const require = createRequire(project);
let missingSdk = false;
try {
  require.resolve('@openai/agents');
  require.resolve('openai');
} catch (error) {
  if (process.env.OPEN_EVALS_TEST_SDK_ROOT) throw error;
  missingSdk = 'Supply a project with pinned OpenAI SDKs using OPEN_EVALS_TEST_SDK_ROOT';
}

const model = 'fixture-optimizer';
const rows = split => ['critical', 'ordinary'].map(kind => ({ id: `${split}-${kind}`,
  input: `${split}-${kind}`, expected: { value: 1 }, critical: kind === 'critical' }));
const fields = { version: 6, model, budgetMicrousd: 400, rounds: 2, minimumRounds: 1,
  reflection: true, selection: 'strict', tokenCaps: { candidate: 64, reflection: 128 },
  prompts: { baseline: 'Baseline', ruleEdits: [' Unsafe'] },
  datasets: { train: rows('training'), validation: rows('validation'), holdout: rows('holdout') },
};
const beam = { ...fields, version: 9, reflection: false, prompts: { baseline: 'BeamFixture',
  ruleEdits: [' RepairA', ' RepairB', ' Unsafe'] }, search: { algorithm: 'beam', width: 2 } };
const pareto = { ...fields, version: 11, search: { algorithm: 'pareto-reflection', parents: 2, seed: 7 } };

const read = async path => JSON.parse(await readFile(path, 'utf8'));

function invoke(args, { input, env = {} } = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], { input, env, encoding: 'utf8', timeout: 15000 });
  assert.ifError(result.error);
  return result;
}

test('the native SDK runtime improves with reflection, beam and Pareto search through CLI and API',
  { skip: missingSdk, timeout: 45000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'open-evals-agents-improvement-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const scope = join(directory, 'node_modules', '@open-evals');
    await mkdir(scope, { recursive: true });
    await symlink(adaptersPackage, join(scope, 'adapters'), 'dir');
    const runtimeFile = join(directory, 'runtime.mjs');
    const registryFile = join(directory, 'registry.json');
    const source = `
      import assert from 'node:assert/strict';
      import { createRequire } from 'node:module';
      import { openAIAgentsImprovementModule } from '@open-evals/adapters/openai-agents';
      const require = createRequire(${JSON.stringify(project)});
      const model = ${JSON.stringify(model)};
      export const { openaiRuntime } = openAIAgentsImprovementModule({
        models: { [model]: { maxInputTokens: 8192, inputMicrousdPerMillion: 1000, outputMicrousdPerMillion: 3000 } },
        loadClient: () => ({
          apiKey: 'fixture-only-key', sdk: require('@openai/agents'), OpenAI: require('openai').default,
          async transport(url, options) {
            assert.equal(String(url), 'https://api.openai.com/v1/responses');
            const call = JSON.parse(options.body);
            assert.equal(call.model, model);
            assert.equal(call.store, false);
            assert.equal(call.tools?.length ?? 0, 0);
            const user = call.input.find(item => item.role === 'user');
            const input = typeof user.content === 'string' ? user.content : user.content[0].text;
            let text;
            if (call.instructions.startsWith('Revise the supplied')) {
              assert.equal(call.max_output_tokens, 128);
              const lessons = JSON.parse(input).lessons;
              assert.deepEqual(lessons.map(lesson => lesson.example), ['training-critical', 'training-ordinary']);
              assert.doesNotMatch(input, /validation-|holdout-/);
              if (process.env.FIXTURE_FAIL_REFLECTION) throw new Error('Fixture transport failed after reservation');
              text = 'Repaired';
            } else {
              assert.equal(call.max_output_tokens, 64);
              const repair = call.instructions.includes('Repaired') ||
                ['RepairA', 'RepairB'].every(part => call.instructions.includes(part));
              const correct = !call.instructions.includes('Unsafe') && (input.endsWith('-critical') || repair);
              text = JSON.stringify({ value: Number(correct) });
            }
            const id = crypto.randomUUID();
            return Response.json({ id, object: 'response', model, created_at: 0, status: 'completed',
              output: [{ type: 'message', id: 'msg-' + id, role: 'assistant', status: 'completed',
                content: [{ type: 'output_text', text, annotations: [] }] }],
              usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } });
          },
        }),
      });
    `;
    const driver = { module: 'runtime.mjs', sha256: createHash('sha256').update(source).digest('hex') };
    await Promise.all([writeFile(runtimeFile, source), writeFile(registryFile, JSON.stringify({
      schema: 'open-evals-improvement-registry-v1',
      campaigns: [['reflection', fields], ['beam', beam], ['pareto', pareto]].map(([campaignId, plan]) => ({ campaignId, plan, driver })),
    }))]);
    const registry = await loadImprovementRegistry(registryFile);
    const token = 'native-sdk-improvement-local-fixture-token';
    const server = createSystemWorker({ token, improvementRegistry: registry });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(done => server.close(done)));
    const post = (body, suffix = '') => fetch(`http://127.0.0.1:${server.address().port}/v1/prompt-improvement/runs${suffix}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(6000),
    });
    for (const { campaignId, bindingFingerprint } of registry.list()) {
      const response = await post({ campaignId, bindingFingerprint });
      assert.equal(response.status, 200, await response.clone().text());
      const record = await response.json();
      assert.equal(record.result.holdoutBaseline.passes, 1);
      assert.equal(record.result.holdoutCandidate.passes, 2);
      assert.ok(record.result.improved);
      assert.equal(record.result.liabilityMicrousd, record.calls.length);
      assert.deepEqual(record.accounting.filter(event => event.type === 'provider-usage').map(event => event.responseId).sort(),
        record.calls.map(call => call.requestId).sort());
      const verified = invoke(['system', 'verify', '-'], { input: JSON.stringify(record) });
      assert.equal(verified.status, 0, verified.stderr);
      const worker = await post(record, '/verify');
      assert.equal(worker.status, 200, await worker.clone().text());
      assert.deepEqual(await worker.json(), JSON.parse(verified.stdout));
      t.diagnostic(`Native SDK ${campaignId} archive ${record.fingerprint}`);
    }

    const planFile = join(directory, 'plan.json');
    await writeFile(planFile, JSON.stringify(fields));
    const failed = join(directory, 'failed');
    const prior = invoke(['scenario', 'improve', runtimeFile, failed, '--plan', planFile],
      { env: { FIXTURE_FAIL_REFLECTION: 'yes' } });
    assert.notEqual(prior.status, 0);
    const events = (await readFile(join(failed, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    const reserved = events.findLast(event => event.type === 'provider-reservation');
    assert.ok(!events.some(event => event.type === 'provider-usage' && event.id === reserved.id));
    const resumed = join(directory, 'resumed');
    const cliRun = invoke(['scenario', 'improve', runtimeFile, resumed, failed, '--plan', planFile]);
    assert.equal(cliRun.status, 0, cliRun.stderr);
    const report = await read(join(resumed, 'results.json'));
    assert.equal(report.holdoutBaseline.passes, 1);
    assert.equal(report.holdoutCandidate.passes, 2);
    const resumedPlan = await read(join(resumed, 'plan.json'));
    assert.ok(resumedPlan.recoveredEvaluations > 0);
    assert.equal(resumedPlan.priorLiability, reserved.liability);
    assert.ok(report.liabilityMicrousd > resumedPlan.priorLiability);
    t.diagnostic(`CLI retained an unresolved reservation of ${reserved.amount} synthetic microdollars on resume`);
  });

test('concurrent SDK improvement calls share one reserved budget and settle by response ID',
  { skip: missingSdk }, async () => {
    const { openAIAgentsImprovementModule } = await import(adapter);
    const events = [];
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const { openaiRuntime } = openAIAgentsImprovementModule({
      models: { [model]: { maxInputTokens: 8192, inputMicrousdPerMillion: 1000, outputMicrousdPerMillion: 3000 } },
      loadClient: () => ({
        apiKey: 'fixture-only-key', sdk: require('@openai/agents'), OpenAI: require('openai').default,
        async transport() {
          entered.resolve();
          await finish.promise;
          return Response.json({ id: 'settled-1', object: 'response', model, status: 'completed', created_at: 0,
            output: [{ type: 'message', id: 'msg-1', role: 'assistant', status: 'completed',
              content: [{ type: 'output_text', text: 'Answer', annotations: [] }] }],
            usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } });
        },
      }),
    });
    const runtime = openaiRuntime({ model, budgetMicrousd: 3, append: event => events.push(event) });
    const request = { role: 'candidate', instructions: 'Answer.', input: 'Question',
      maxOutputTokens: 64, signal: AbortSignal.timeout(5000) };
    const first = runtime.call(request);
    try {
      await Promise.race([entered.promise, first]);
      assert.equal(runtime.liabilityMicrousd, 3);
      await assert.rejects(runtime.call(request));
      assert.deepEqual(events.map(event => event.type), ['provider-reservation']);
    } finally {
      finish.resolve();
    }
    assert.equal((await first).requestId, 'settled-1');
    assert.equal(runtime.liabilityMicrousd, 1);
    assert.equal(events[1].responseId, 'settled-1');
  });
