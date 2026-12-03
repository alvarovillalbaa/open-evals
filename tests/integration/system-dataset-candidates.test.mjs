import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.env.OPEN_EVALS_TEST_WORKER_ROOT ?? fileURLToPath(new URL('../..', import.meta.url));
const cli = join(root, 'apps/cli/bin/open-evals.mjs');
const { readSystemPlan, runSystemArtifact, systemBindingReference } =
  await import(pathToFileURL(join(root, 'packages/core/src/system-run.ts')).href);
const driverPin = 'a'.repeat(64);
const answerPath = ['messages', 0, 'text'];
const answer = 'The request was accepted.';
const unjudged = 'internal note outside the judge evidence';
const judge = { adapter: 'judge', provider: 'fixture', model: 'fixture-judge' };
const fromOutput = (node, path) => ({ kind: 'node_output', node, path });
const semantic = source => ({
  id: 'quality', kind: 'semantic', severity: 'required', minimumScore: 80, judge,
  rubric: 'Score the answer.', evidence: [{ id: 'answer', source }],
});
const nodes = ['reply', 'alternate'].map(id => ({
  id, kind: 'llm', adapter: 'target', provider: 'fixture', model: 'fixture-target',
  instructions: id, dependsOn: [], reads: [], receiveInput: true,
  output: { type: 'object', required: { messages: 'array' } },
}));

async function requestFor(check) {
  const plan = readSystemPlan({
    schema: check.kind === 'semantic' ? 'open-evals-system-plan-v4' : 'open-evals-system-plan-v2',
    id: 'reply-system', concurrency: 2,
    nodes, outputs: nodes.map(node => node.id), checks: [check],
  });
  const { systemId, bindingFingerprint } = systemBindingReference(plan, driverPin);
  const artifact = await runSystemArtifact(plan, driverPin, {
    systemId, bindingFingerprint, caseId: 'case-1', input: 'A synthetic request.',
  }, {
    async invoke({ node }) {
      return { adapter: node.adapter, provider: node.provider, model: node.model,
        requestId: node.id, output: { messages: [{ text: answer }], note: unjudged } };
    },
    async judge({ evidence }) {
      assert.deepEqual(evidence, [{ id: 'answer', value: answer }]);
      return { ...judge, requestId: 'observed-score', score: 97, rationale: 'Accepted.',
        citations: [{ evidenceId: 'answer', quote: answer }] };
    },
  });
  assert.equal(artifact.decision, 'pass');
  return {
    schema: 'open-evals-dataset-candidates-request-v2', target_slug: systemId,
    dataset_kind: 'golden', selection: 'passed', min_score: 80, limit: null,
    ranking: { evaluator: 'quality', fraction_basis_points: 100 },
    source: { kind: 'system', expected_binding_fingerprint: bindingFingerprint, output_id: 'reply',
      members: [{ artifact, expected_fingerprint: artifact.fingerprint }] },
  };
}

function command(args, request, env) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    input: JSON.stringify(request), encoding: 'utf8', timeout: 15000, env,
  });
  assert.ifError(result.error);
  return result;
}

const projection = ['system', 'dataset-candidate-rows', '-'];

test('ranking rejects an unrelated output and a broader or different path than the check saw', async () => {
  const { source, target_slug, ranking } = await requestFor(semantic(fromOutput('reply', answerPath)));
  const controls = [
    source,
    { ...source, output_id: 'alternate', output_path: answerPath },
    { ...source, output_path: ['messages', 0] },
    { ...source, output_path: ['messages', '0', 'text'] },
    { ...source, output_path: ['note'] },
  ];
  for (const control of controls) {
    const result = command(projection, { source: control, target_slug, evaluator: ranking.evaluator });
    assert.equal(result.status, 2, result.stdout);
    assert.match(result.stderr, /system_candidate_check_not_bound_to_output/);
  }
});

test('structural ranking binds its primary checked value, including a whole output', async () => {
  const expected = { messages: [{ text: answer }], note: unjudged };
  const { source, target_slug } = await requestFor({
    id: 'quality', kind: 'equals', severity: 'required', source: fromOutput('reply', []), expected,
  });
  const request = { source, target_slug, evaluator: 'quality' };
  const result = command(projection, request);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(Object.hasOwn(JSON.parse(result.stdout), 'output_path'), false);
  assert.deepEqual(JSON.parse(result.stdout).rows[0].output, expected);
  const empty = command(projection, { ...request, source: { ...source, output_path: [] } });
  assert.equal(empty.stdout, result.stdout);
  const pair = await requestFor({
    id: 'quality', kind: 'same_value', severity: 'required',
    source: fromOutput('reply', answerPath), reference: fromOutput('alternate', answerPath),
  });
  const selected = { ...pair.source, output_path: answerPath };
  const accepted = command(projection, { ...request, source: selected });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout).rows[0].output, answer);
  const rejected = command(projection, { ...request, source: { ...selected, output_id: 'alternate' } });
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /system_candidate_check_not_bound_to_output/);
});

test('engine CLI and authenticated API rank and prepare only the judged field', { timeout: 25000 }, async t => {
  const request = await requestFor(semantic(fromOutput('reply', answerPath)));
  request.source.output_path = answerPath;
  const python = process.env.OPEN_EVALS_PYTHON ?? 'python3.12';
  const pin = process.env.OPEN_EVALS_TEST_ENGINE_PIN;
  const env = { ...process.env, OPEN_EVALS_PYTHON: python,
    OPEN_EVALS_ENGINE_TOKEN: 'synthetic-ranking-fixture-worker-token',
    ...(pin ? {} : { PYTHONPATH: join(root, 'python/open_evals_engine/src') }) };
  const run = (operation, input) => {
    const reply = command(['engine', operation, '-', '--system-verifier', cli], input, env);
    assert.equal(reply.status, 0, reply.stderr);
    return JSON.parse(reply.stdout);
  };
  const draft = run('dataset-candidates', request);
  assert.deepEqual(draft.source.output_path, answerPath);
  const [group] = draft.results;
  const [row] = group.rows;
  assert.equal(row.expected, answer);
  assert.equal(row.metadata.candidate_ranking.score, 97);
  assert.deepEqual(row.metadata.system_output_path, answerPath);
  assert.doesNotMatch(JSON.stringify(draft), /internal note/);
  const review = {
    schema: 'open-evals-candidate-dataset-revision-request-v1',
    candidate_request: request, expected_candidate_fingerprint: draft.fingerprint,
    dataset_name: group.dataset_name, dataset_key: 'scoped-dataset',
    source: { ref: 'fixture:scoped-candidate', version: '1', license: 'CC0-1.0' },
    prompt_package_checksum: 'b'.repeat(64), sensitivity: 'internal',
    approval: { creator: 'author', reviewer: 'reviewer', approved_at: '2026-11-27T12:00:00Z' },
    rows: [{ row_id: 'case-1' }],
  };
  const revision = run('dataset-revision-prepare', review);
  assert.doesNotMatch(JSON.stringify(revision), /internal note/);
  const reviewed = JSON.parse(revision.rows_jsonl);
  assert.equal(reviewed.expected, answer);
  assert.deepEqual(reviewed.metadata.system_output_path, answerPath);
  const workspace = {
    verification: { request: review, record: revision, expected_fingerprint: revision.fingerprint },
    destination: { workspaceId: 'scoped-fixture-workspace', datasetId: '11111111-1111-4111-8111-111111111111',
      versionId: '22222222-2222-4222-8222-222222222222', version: 1, expectedVersionId: null, name: 'Scoped fixture' },
  };
  const preview = run('dataset-revision-workspace', workspace);
  assert.doesNotMatch(JSON.stringify(preview), /internal note/);
  const imported = JSON.parse(preview.draft.sourceText);
  assert.equal(imported.expectedOutput, answer);
  assert.deepEqual(imported.metadata.system_output_path, answerPath);

  const server = spawn(python, ['-P', '-B', '-m', 'open_evals_engine', 'serve', '--port', '0',
    '--system-verifier', cli, ...(pin ? ['--distribution-pin', pin] : [])], {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stopped = once(server, 'close');
  t.after(async () => { server.kill('SIGTERM'); await stopped; });
  let diagnostic = '';
  server.stderr.setEncoding('utf8').on('data', chunk => { diagnostic += chunk; });
  const lines = createInterface({ input: server.stdout });
  const [line] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(10000) }),
    stopped.then(() => assert.fail(diagnostic || 'Engine exited before listening')),
  ]);
  const address = /127\.0\.0\.1:\d+/.exec(line)?.[0];
  assert.ok(address, line);
  const post = async (route, input) => {
    const response = await fetch(`http://${address}/v1/datasets/${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json',
        Authorization: 'Bearer ' + env.OPEN_EVALS_ENGINE_TOKEN },
      body: JSON.stringify(input), signal: AbortSignal.timeout(15000),
    });
    return { status: response.status, body: await response.json() };
  };
  assert.deepEqual(await post('candidates', request), { status: 200, body: draft });
  assert.deepEqual(await post('revisions/prepare', review), { status: 200, body: revision });
  assert.deepEqual(await post('revisions/workspace-draft', workspace), { status: 200, body: preview });
  const mismatched = { ...request, source: { ...request.source, output_id: 'alternate' } };
  const rejected = await post('candidates', mismatched);
  assert.deepEqual(rejected, { status: 422, body: { error: 'engine_artifact_invalid' } });
  const workspaceRequest = process.env.OPEN_EVALS_TEST_SCOPED_WORKSPACE_REQUEST;
  if (workspaceRequest) await writeFile(workspaceRequest, JSON.stringify(workspace, null, 2) + "\n", { flag: 'wx' });
});
