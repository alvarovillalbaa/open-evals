import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { loadSystemRegistry } from '../../apps/cli/src/system/registry.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const cli = join(repo, 'apps/cli/bin/open-evals.mjs');
const sdkRoot = process.env.OPEN_EVALS_TEST_SDK_ROOT;
const sdkProject = join(sdkRoot ? resolve(sdkRoot) : repo, 'package.json');
const require = createRequire(sdkProject);
let missingSdk;
try {
  require.resolve('@openai/agents');
  require.resolve('openai');
} catch (error) {
  if (sdkRoot) throw error;
  missingSdk = 'Supply a project with pinned OpenAI SDKs via OPEN_EVALS_TEST_SDK_ROOT';
}

function fixtureDriver(openAIAgentsSystemNode, sdk, OpenAI, assert) {
  const toolsByNode = { lookup: [{
    name: 'catalog_lookup', description: 'Read a fixture value.',
    parameters: { type: 'object', additionalProperties: false, required: ['sku', 'private'],
      properties: { sku: { type: 'string' }, private: { type: 'string' } } },
    execute(input, { signal }) {
      signal.throwIfAborted();
      assert.deepEqual(input, { sku: 'sku-7', private: 'PRIVATE_TOOL_ARG' });
      return { amount: 40 };
    },
  }] };
  return openAIAgentsSystemNode({ adapter: 'sdk-target', sdk, OpenAI, toolsByNode,
    apiKey: 'offline-fixture-key', async transport(url, options) {
      assert.equal(String(url), 'https://api.openai.com/v1/responses');
      assert.equal(options.redirect, 'error');
      options.signal.throwIfAborted();
      const { model, input, store, max_output_tokens, tools } = JSON.parse(options.body);
      assert.equal(store, false);
      assert.equal(max_output_tokens, 2048);
      const user = input.find(item => item.role === 'user');
      const selected = JSON.parse(typeof user.content === 'string' ? user.content : user.content[0].text);
      const toolOutput = input.find(item => item.type === 'function_call_output');
      let output, text, phase = 'final', reportedModel = model;
      if (model === 'fixture-left' || model === 'fixture-right') {
        assert.deepEqual(selected.dependencies, []);
        assert.equal(selected.input.item, 'sku-7');
        assert.equal((tools ?? []).length, 0);
        text = JSON.stringify({ sku: selected.input.item });
        if (model === 'fixture-left' && selected.input.control === 'duplicate-json') text = '{"sku":"sku-7","sku":"sku-8"}';
        if (model === 'fixture-left' && selected.input.control === 'wrong-model') reportedModel = 'unexpected';
      } else if (model === 'fixture-lookup') {
        assert.deepEqual(selected, { dependencies: [{ id: 'left', output: { sku: 'sku-7' } }] });
        assert.deepEqual(tools.map(tool => tool.name), ['catalog_lookup']);
        assert.equal(tools[0].strict, true);
        if (!toolOutput) {
          phase = 'read';
          output = [{ id:'fc_1', type:'function_call', call_id:'call_fixture_lookup', name:'catalog_lookup',
            arguments:JSON.stringify({ sku: 'sku-7', private: 'PRIVATE_TOOL_ARG' }), status:'completed' }];
        } else {
          assert.equal(toolOutput.call_id, 'call_fixture_lookup');
          text = JSON.stringify({ amount: JSON.parse(toolOutput.output).amount, status: 'found' });
        }
      } else {
        assert.equal(model, 'fixture-final');
        assert.deepEqual(selected, { dependencies: [{ id: 'lookup', output: { amount: 40, status: 'found' } }] });
        text = 'Found';
      }
      output ??= [{ id:'msg_fixture', type:'message', role:'assistant', status:'completed',
        content:[{ type:'output_text', text, annotations:[] }] }];
      const usage = model === 'fixture-left' && selected.input.control === 'missing-usage' ? null : {
        input_tokens:10, output_tokens:5, total_tokens:15,
        input_tokens_details:{ cached_tokens:0 }, output_tokens_details:{ reasoning_tokens:0 },
      };
      return Response.json({ id:'resp-' + model + '-' + phase, model:reportedModel, object:'response',
        created_at:0, status:'completed', output, usage });
    },
  });
}

test('SDK targets execute an LLM and agent graph with scoped tools and replayable receipts',
  { skip: missingSdk, timeout: 20_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'open-evals-sdk-target-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    // Exercise the actual exports without modifying this checkout's dependencies.
    const scope = join(directory, 'node_modules/@open-evals');
    await mkdir(scope, { recursive: true });
    const dependencies = [];
    for (const [name, files] of [
      ['adapters', ['package.json', 'src/openai-agents.ts', 'src/openai-system-node.ts']],
      ['core', ['package.json', 'src/strict-json.ts', 'src/system-run.ts', 'src/system-suite-batch.ts']],
    ]) {
      for (const file of files) {
        const path = join('packages', name, file);
        const target = join(directory, path);
        await mkdir(dirname(target), { recursive: true });
        await copyFile(join(repo, 'packages', name, file), target);
        dependencies.push({ path, sha256: createHash('sha256').update(await readFile(target)).digest('hex') });
      }
      await symlink(join(directory, 'packages', name), join(scope, name), 'dir');
    }
    const driver = [
      "import assert from 'node:assert/strict';",
      "import { createRequire } from 'node:module';",
      "import { openAIAgentsSystemNode } from '@open-evals/adapters/openai-system-node';",
      "const require = createRequire(" + JSON.stringify(sdkProject) + ");",
      fixtureDriver.toString(),
      "export const runSystemNode = fixtureDriver(openAIAgentsSystemNode, require('@openai/agents'), require('openai').default, assert);",
    ].join('\n');
    await writeFile(join(directory, 'driver.mjs'), driver);
    const node = (id, output, extra = {}) => ({
      id, kind: 'llm', adapter: 'sdk-target', provider: 'openai', model: 'fixture-' + id,
      instructions: 'Evaluate the supplied fixture input.', dependsOn: [], reads: [], receiveInput: true, output, ...extra,
    });
    const output = { type: 'object', required: { sku: 'string' } };
    const plan = { schema: 'open-evals-system-plan-v3', id: 'sdk-system', concurrency: 2,
      nodes: [
        node('left', output),
        node('right', output),
        node('lookup', { type: 'object', required: { amount: 'number' } }, {
          kind: 'agent', dependsOn: ['left', 'right'], reads: ['left'], receiveInput: false,
          toolEvidence: { argumentPaths: [{ tool: 'catalog_lookup', paths: [['sku']] }] },
        }),
        node('final', { type: 'string' }, { dependsOn: ['lookup'], reads: ['lookup'], receiveInput: false }),
      ],
      outputs: ['final'],
      checks: [
        { id: 'branches', kind: 'parallel_overlap', severity: 'required', nodes: ['left', 'right'] },
        { id: 'tool', kind: 'equals', severity: 'required', expected: 'sku-7',
          source: { kind: 'tool_argument', node: 'lookup', tool: 'catalog_lookup', occurrence: 1, path: ['sku'] } },
        { id: 'summary', kind: 'equals', severity: 'required', expected: 'Found',
          source: { kind: 'node_output', node: 'final', path: [] } },
      ],
    };
    const registryFile = join(directory, 'registry.json');
    await writeFile(registryFile, JSON.stringify({ schema: 'open-evals-system-registry-v1',
      systems: [{ plan, driver: { module: 'driver.mjs', sha256: createHash('sha256').update(driver).digest('hex'), dependencies } }],
    }));
    const registry = await loadSystemRegistry(registryFile);
    const [binding] = registry.list();
    const token = 'isolated-sdk-target-fixture-token';
    const server = createSystemWorker({ token, registry });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(done => server.close(done)));
    const post = (path, body) => fetch('http://127.0.0.1:' + server.address().port + path, {
      method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    });
    const request = { systemId: plan.id, bindingFingerprint: binding.bindingFingerprint,
      caseId: 'fixture-approved-item', input: { item: 'sku-7', hidden: 'PRIVATE_GRAPH_INPUT' } };
    const invoke = (args, value) => spawnSync(process.execPath, [cli, ...args],
      { input: JSON.stringify(value), encoding: 'utf8', timeout: 7000, env: {} });
    const local = invoke(['system', 'run', '-', '--registry', registryFile], request);
    assert.equal(local.status, 0, local.stderr || local.stdout);
    const response = await post('/v1/system-runs', request);
    assert.equal(response.status, 200);
    const artifact = await response.json();
    const localRecord = JSON.parse(local.stdout);
    for (const record of [localRecord, artifact]) {
      assert.equal(record.decision, 'pass');
      assert.deepEqual(record.run.outputs, [{ id: 'final', output: 'Found' }]);
      assert.ok(record.run.evaluation.checks.every(check => check.status === 'passed'));
      const lookup = record.run.events.find(event => event.type === 'completed' && event.nodeId === 'lookup').receipt;
      assert.deepEqual(lookup.usage, { inputTokens: 20, outputTokens: 10 });
      assert.equal(lookup.requestId, 'resp-fixture-lookup-final');
      assert.deepEqual(lookup.toolTrace, { complete: true, calls: [{ id: 'call_fixture_lookup', tool: 'catalog_lookup',
        arguments: [{ path: ['sku'], value: 'sku-7' }] }] });
      assert.doesNotMatch(JSON.stringify(record.run), /PRIVATE_TOOL_ARG|PRIVATE_GRAPH_INPUT/);
    }
    assert.equal((await (await post('/v1/system-runs/verify', artifact)).json()).fingerprint, artifact.fingerprint);
    assert.equal(invoke(['system', 'verify', '-'], localRecord).status, 0);
    const spanRequest = { schema: 'open-evals-system-span-inputs-request-v1', nodeId: 'lookup',
      sources: [{ artifact, expectedFingerprint: artifact.fingerprint }] };
    const spanResponse = await post('/v1/system-runs/span-inputs', spanRequest);
    assert.equal(spanResponse.status, 200);
    const span = await spanResponse.json();
    assert.deepEqual(span.outputs.map(row => row.rowId), [request.caseId]);
    const [anchor, tool] = span.outputs[0].trace;
    assert.equal(anchor.trace_id, artifact.fingerprint);
    assert.equal(tool.parent_id, anchor.id);
    assert.equal(tool.name, 'catalog_lookup');
    assert.deepEqual(tool.arguments, { '["sku"]': { value: 'sku-7' } });
    assert.doesNotMatch(JSON.stringify(span), /PRIVATE_TOOL_ARG|PRIVATE_GRAPH_INPUT/);
    const projected = invoke(['system', 'span-inputs', '-'], spanRequest);
    assert.equal(projected.status, 0, projected.stderr);
    assert.deepEqual(JSON.parse(projected.stdout), span);
    t.diagnostic('Projected SDK tool receipt ' + span.fingerprint);
    for (const control of ['duplicate-json', 'wrong-model', 'missing-usage']) {
      const failed = await (await post('/v1/system-runs', { ...request, input: { ...request.input, control } })).json();
      assert.equal(failed.decision, 'infrastructure_error');
      assert.ok(failed.run.events.some(event => event.type === 'failed' && event.nodeId === 'left' && event.reason === 'invocation_error'));
      assert.ok(failed.run.events.some(event => event.type === 'blocked' && event.nodeId === 'lookup'));
    }
    t.diagnostic('CLI artifact ' + localRecord.fingerprint + '; HTTP artifact ' + artifact.fingerprint);
  });
