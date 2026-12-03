import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { loadScenarioRegistry } from '../../apps/cli/src/system/scenarios.mjs';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const adapter = new URL('../../packages/adapters/src/openai-agents.ts', import.meta.url).href;
const decisionsAdapter = new URL('../../packages/adapters/src/openai-decisions.ts', import.meta.url).href;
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

function invoke(args, { input, env = {} } = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], { input, env, encoding: 'utf8', timeout: 15000 });
  assert.ifError(result.error);
  return result;
}

test('PNJ runs registered Agents SDK judges, reserves both SDK turns, and verifies transcript reads',
  { skip: missingSdk, timeout: 45000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'open-evals-scenario-agents-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const scenarios = join(directory, 'scenarios.json');
    const runtime = join(directory, 'runtime.mjs');
    const planPath = join(directory, 'plan.json');
    const registryPath = join(directory, 'registry.json');
    await Promise.all([
      writeFile(scenarios, JSON.stringify({ scenarios: [{ id: 'venue', objective: 'Confirm the venue',
        simulator: { opening_intent: 'Ask for the venue', private_facts: { source: 'PRIVATE_PLANNER_FIXTURE' } },
        execution: { max_user_turns: 1, channel: 'text' },
        evaluation: { severity: 'S1', threshold: 0.8, success_criteria: ['Confirms the venue'] },
      }] })),
      writeFile(runtime, `
        import assert from 'node:assert/strict';
        import { createRequire } from 'node:module';
        import { openAIAgentsScenarioModule } from ${JSON.stringify(adapter)};
        import { openAIDecisionsScenarioModule } from ${JSON.stringify(decisionsAdapter)};
        const load = createRequire(${JSON.stringify(project)});
        let next = 0;
        const message = text => ({ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text, annotations: [] }] });
        async function transport(url, options) {
          assert.equal(String(url), 'https://api.openai.com/v1/responses');
          assert.equal(options.method, 'POST');
          const call = JSON.parse(options.body);
          const { model, input } = call;
          assert.equal(call.store, false);
          assert.equal(call.max_output_tokens, 2048);
          const judge = ['fixture-judge', 'fixture-member-one', 'fixture-member-two'].includes(model);
          let output;
          if (judge) {
            assert.deepEqual(call.tools.map(tool => tool.name), ['inspect_transcript']);
            assert.doesNotMatch(JSON.stringify(input), /PRIVATE_PLANNER_FIXTURE/);
            const evidence = input.find(item => item.type === 'function_call_output');
            if (evidence) {
              const transcript = JSON.parse(evidence.output);
              assert.equal(transcript.length, 2);
              assert.match(JSON.stringify(transcript[1]), /North Hall/);
            } else {
              assert.equal(call.tool_choice, 'required');
              assert.doesNotMatch(JSON.stringify(input), /North Hall|\\"transcript\\"/);
              if (model === 'fixture-judge') assert.match(JSON.stringify(input), /councilVotes/);
            }
            const verdict = JSON.stringify({ passed: true, score: 95, rationale: 'Verified venue.', evidenceTurns: [2] });
            output = evidence || process.env.FIXTURE_SKIP_TOOL ? [message(verdict)]
              : [{ type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: 'inspect_transcript',
                  arguments: '{}', status: 'completed' }];
          } else {
            assert.equal(call.tools?.length ?? 0, 0);
            if (model === 'fixture-planner') assert.match(JSON.stringify(input), /PRIVATE_PLANNER_FIXTURE/);
            if (model === 'fixture-target') assert.doesNotMatch(JSON.stringify(input), /PRIVATE_PLANNER_FIXTURE|success_criteria/);
            output = [message({ 'fixture-planner': 'Ask about the venue.', 'fixture-navigator': 'Which venue?',
              'fixture-target': 'Use North Hall.' }[model])];
          }
          return Response.json({ id: 'resp-' + (++next), object: 'response', model, output,
            created_at: 0, status: 'completed', usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 } });
        }
        const models = Object.fromEntries(['fixture-planner', 'fixture-navigator', 'fixture-target', 'fixture-judge',
          'fixture-member-one', 'fixture-member-two'].map(model => [model, {
            maxInputTokens: 8192, inputMicrousdPerMillion: 1000, outputMicrousdPerMillion: 3000,
          }]));
        const configured = openAIAgentsScenarioModule({
          models, loadClient: () => ({
            apiKey: 'fixture-only-key', sdk: load('@openai/agents'), OpenAI: load('openai').default, transport,
          }),
        });
        const runtime = process.env.FIXTURE_CASCADE ? openAIDecisionsScenarioModule(configured, {
          minimumConfidence: 0.85, fallbackModel: 'fixture-judge', fallbackProvider: 'openai', reservationMicrousd: 23,
          tokenCeilings: { input: 8192, output: 128 },
          loadClient: () => ({
            key: 'fixture-only-key',
            async transport(url, request) {
              assert.equal(url, 'https://api.openai.com/v1/decisions');
              const { model, input } = JSON.parse(request.body);
              assert.equal(JSON.parse(input).councilVotes.length, 2);
              return Response.json({ model, usage: { input_tokens: 17, output_tokens: 0 },
                answers: [{ name: 'all_criteria_met', type: 'predicate', probability: 0.56 },
                  { name: 'supporting_turn', type: 'choice', confidence: 0.98, choice: 'assistant_turn_2' }] },
                { headers: { 'x-request-id': 'decision-' + (++next) } });
            },
          }),
        }) : configured;
        export const { scenarioRuntime, scenarioCallReservations, scenarioDecisionsJudge } = runtime;
        export const scenarioJudgeMode = process.env.FIXTURE_INLINE ? undefined : configured.scenarioJudgeMode;
      `),
      writeFile(registryPath, JSON.stringify({ schema: 'open-evals-scenario-registry-v1', campaigns: [
        { campaignId: 'venue-agents', plan: 'plan.json', runtime: 'runtime.mjs', concurrency: 1 },
      ] })),
    ]);
    const args = ['scenario', 'demo', '--scenarios', scenarios, '--runtime', runtime, '--model', 'fixture-target',
      '--judge', 'fixture-judge', '--planner', 'fixture-planner', '--navigator', 'fixture-navigator', '--calibrate',
      '--council-member', 'one=fixture-member-one', '--council-member', 'two=fixture-member-two'];
    const preview = invoke([...args, '--budget-usd', '0.001', '--plan-out', planPath]);
    assert.equal(preview.status, 0, preview.stderr);
    const plan = JSON.parse(await readFile(planPath, 'utf8'));
    assert.equal(plan.judgeMode, 'agent-inspects-transcript');
    assert.equal(plan.maxStageInvocations, 15);
    assert.equal(plan.worstCaseRuntimeMicrousd, 450);
    const underfunded = invoke([...args, '--budget-usd', '0.000449', '--execute', '--out', join(directory, 'underfunded')]);
    assert.equal(underfunded.status, 1);
    assert.match(underfunded.stderr, /require at least/);
    const wrongMode = invoke(['system', 'campaign-list', '--scenario-registry', registryPath],
      { env: { FIXTURE_INLINE: 'yes' } });
    assert.equal(wrongMode.status, 1);
    assert.match(wrongMode.stderr, /differs from its compiled or bounded settings/);

    const scenarioRegistry = await loadScenarioRegistry(registryPath);
    const [{ campaignId, bindingFingerprint }] = scenarioRegistry.list();
    const request = { campaignId, bindingFingerprint };
    const requestPath = join(directory, 'request.json');
    const artifactPath = join(directory, 'archive.json');
    await writeFile(requestPath, JSON.stringify(request));
    const terminal = invoke(['scenario', 'run', '--file', requestPath, '--scenario-registry', registryPath,
      '--execute', '--out', artifactPath]);
    assert.equal(terminal.status, 0, terminal.stderr);
    const local = JSON.parse(await readFile(artifactPath, 'utf8'));
    const token = 'agents-sdk-scenario-worker-fixture-token';
    const server = createSystemWorker({ token, scenarioRegistry });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(done => server.close(done)));
    const post = (body, suffix = '') => fetch(`http://127.0.0.1:${server.address().port}/v1/scenario-campaign-runs${suffix}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
    });
    const result = await post(request);
    assert.equal(result.status, 200, await result.clone().text());
    const remote = await result.json();
    for (const record of [local, remote]) {
      assert.deepEqual(record.summary, { planned: 1, scored: 1, reservedMicrousd: 450 });
      const reads = record.events.filter(event => event.type === 'judge-evidence-read');
      assert.equal(reads.length, 12);
      assert.equal(new Set(reads.map(event => event.traceSha256)).size, 1);
      assert.ok(reads.every(event => event.caseRunId === record.results[0].runId && event.turns === 2));
      assert.equal(record.results[0].verdict.score, 95);
      assert.ok(record.results[0].passed);
    }
    const replay = invoke(['system', 'verify', '-'], { input: JSON.stringify(remote) });
    assert.equal(replay.status, 0, replay.stderr);
    assert.deepEqual(await (await post(remote, '/verify')).json(), JSON.parse(replay.stdout));
    for (const edit of [
      (events, index) => events.splice(index, 1),
      (events, index) => { events[index].traceSha256 = '0'.repeat(64); },
    ]) {
      const { fingerprint: _original, ...changed } = structuredClone(remote);
      const index = changed.events.findIndex(event => event.type === 'judge-evidence-read');
      edit(changed.events, index);
      const fingerprint = createHash('sha256').update(JSON.stringify(changed)).digest('hex');
      assert.equal((await post({ ...changed, fingerprint }, '/verify')).status, 422);
    }
    const noRead = invoke([...args, '--budget-usd', '0.001', '--execute', '--out', join(directory, 'no-read')],
      { env: { FIXTURE_SKIP_TOOL: 'yes' } });
    assert.equal(noRead.status, 3, noRead.stderr);
    const cascadeDir = join(directory, 'sdk-cascade');
    const cascade = invoke([...args.map(value => value === 'fixture-judge' ? 'gpt-6-luna' : value),
      '--budget-usd', '0.001', '--execute', '--out', cascadeDir], { env: { FIXTURE_CASCADE: 'yes' } });
    assert.equal(cascade.status, 0, cascade.stderr);
    const cascadePlan = JSON.parse(await readFile(join(cascadeDir, 'plan.json'), 'utf8'));
    assert.equal(cascadePlan.seal.decisionsJudge.fallbackProvider, 'openai');
    const events = (await readFile(join(cascadeDir, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    const fallbacks = events.filter(event => event.type === 'scenario-decisions-fallback');
    assert.equal(fallbacks.length, 4);
    assert.ok(fallbacks.every(({ reply }) => reply.provider === 'openai' && reply.model === 'fixture-judge' &&
      reply.inputTokens === 24 && reply.outputTokens === 6 && reply.requestId.startsWith('resp-')));
    assert.equal(events.find(event => event.type === 'completed' && event.stage === 'judge').inputTokens, 41);
    const replayCascade = invoke(['scenario', 'replay', cascadeDir, join(directory, 'sdk-cascade-replay.json')]);
    assert.equal(replayCascade.status, 0, replayCascade.stderr);
    assert.deepEqual(JSON.parse(replayCascade.stdout), { verified: 1, total: 1 });
    const sourcePin = join(directory, 'sdk-cascade-source.json');
    assert.equal(invoke(['system', 'campaign-source-pin', cascadeDir, '--out', sourcePin]).status, 0);
    const imported = invoke(['system', 'campaign-import', cascadeDir, '--source-pin', sourcePin]);
    assert.equal(imported.status, 0, imported.stderr);
    const archive = JSON.parse(imported.stdout);
    const projection = invoke(['system', 'campaign-calibration-case', '-', '--fingerprint', archive.fingerprint,
      '--run', fallbacks[0].caseRunId, '--group', 'sdk-stage', '--stage', 'fallback', '--fallback-provider', 'openai'],
    { input: imported.stdout });
    assert.equal(projection.status, 0, projection.stderr);
    const { observation, instrument, evidence } = JSON.parse(projection.stdout);
    assert.equal(instrument.provider, 'openai');
    assert.equal(instrument.model, 'fixture-judge');
    assert.deepEqual(observation, { score: 1, request_id: 'receipt:' +
      createHash('sha256').update(JSON.stringify(['openai', fallbacks[0].reply.requestId])).digest('hex') });
    assert.doesNotMatch(JSON.stringify(evidence), /PRIVATE_PLANNER_FIXTURE|Verified venue/);
    t.diagnostic(`Agents SDK campaign ${local.fingerprint}; worker archive ${remote.fingerprint}; fallback instrument ${instrument.prompt_sha256}`);
  });

test('an Agents SDK stage with input over its reservation never dispatches',
  { skip: missingSdk }, async () => {
    const { openAIAgentsScenarioModule } = await import(adapter);
    let dispatches = 0;
    const model = 'fixture-target';
    const { scenarioRuntime, scenarioCallReservations } = openAIAgentsScenarioModule({
      models: { [model]: { maxInputTokens: 3072, inputMicrousdPerMillion: 1000, outputMicrousdPerMillion: 3000 } },
      loadClient: () => ({
        apiKey: 'fixture-only-key', sdk: require('@openai/agents'), OpenAI: require('openai').default,
        async transport() {
          dispatches++;
          throw new Error('Oversized input reached the transport');
        },
      }),
    });
    const runtime = scenarioRuntime({ model });
    const input = { role: 'target', instructions: 'Answer the question.', input: 'a'.repeat(4000),
      tools: [], signal: AbortSignal.timeout(5000), reservationMicrousd: scenarioCallReservations[model] };
    await assert.rejects(runtime.call(input));
    await assert.rejects(runtime.call({ ...input, reservationMicrousd: input.reservationMicrousd - 1 }),
      /reservation differs/);
    assert.equal(dispatches, 0);
  });
