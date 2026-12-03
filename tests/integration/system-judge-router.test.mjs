import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
const portableRoot = process.env.OPEN_EVALS_TEST_ROUTER_PORTABLE_ROOT;
const root = portableRoot ? resolve(portableRoot) : fileURLToPath(new URL('../..', import.meta.url));
const load = path => import(pathToFileURL(join(root, path)).href);
const { createSystemWorker } = await load('apps/cli/src/system/server.mjs');
const { loadSystemRegistry } = await load('apps/cli/src/system/registry.mjs');
const source = 'packages/adapters/src/system-judge-router.ts';
const { routeSystemJudges } = await load(source);
const cli = join(root, 'apps/cli/bin/open-evals.mjs');
const decision = { adapter: 'decisions-fixture', provider: 'openai-decisions',
  model: 'fixture-decision', minimumConfidence: 0.9 };
const scoring = { adapter: 'score-fixture', provider: 'openai', model: 'fixture-score' };

test('judge routes validate limit names, retain exact identities, and freeze configured limits', async () => {
  const limits = { maxOutputTokens: 0 };
  const route = { ...scoring, limits, async invoke({ judge }) {
    return { ...judge, requestId: 'fixture', usage: { inputTokens: 1, outputTokens: 1 } };
  } };
  assert.throws(() => routeSystemJudges([]), /at least one/);
  assert.throws(() => routeSystemJudges([route, route]), /Duplicate/);
  assert.throws(() => routeSystemJudges([{ ...route, limits: { maxRequestByte: 10 } }]), /Invalid.*limits/);
  assert.throws(() => routeSystemJudges([{ ...route, limits: { maxRequestBytes: 0 } }]), /Invalid.*limits/);
  const dispatch = routeSystemJudges([route]);
  limits.maxOutputTokens = 10;
  const request = { checkId: 'scope', judge: scoring, evidence: [], rubric: 'Score', signal: new AbortController().signal };
  await assert.rejects(dispatch(request), /exceeds its token limit/);
  await assert.rejects(dispatch({ ...request, judge: { ...scoring, provider: 'other' } }), /not registered/);
  await assert.rejects(dispatch({ ...request, signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('a registered judge module routes a mixed council and an abstention fallback through CLI and HTTP',
  { timeout: 45000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'open-evals-judge-router-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const routerImport = portableRoot ? pathToFileURL(join(root, source)).href : '@open-evals/adapters/system-judge-router';
    if (!portableRoot) {
      const scope = join(directory, 'node_modules', '@open-evals');
      await mkdir(scope, { recursive: true });
      await symlink(join(root, 'packages/adapters'), join(scope, 'adapters'), 'dir');
    }
    const driver = `
      import assert from 'node:assert/strict';
      import { routeSystemJudges } from ${JSON.stringify(routerImport)};
      export const calls = [];
      const decision = ${JSON.stringify(decision)};
      const scoring = ${JSON.stringify(scoring)};
      export const judgeSystemEvidence = routeSystemJudges([
        { adapter: decision.adapter, provider: decision.provider, model: decision.model,
          limits: { maxRequestBytes: 512, maxInputTokens: 25, maxOutputTokens: 0 },
          async invoke({ judge, checkId, evidence }) {
            assert.equal(evidence.length, 1);
            const [{ id, value }] = evidence;
            assert.equal(id, 'scoped');
            calls.push('decisions:' + value);
            const { adapter, provider, model } = judge;
            return { adapter, provider, model, requestId: checkId + ':decisions:' + value,
              usage: { inputTokens: value === 3 ? 26 : 20, outputTokens: 0 },
              decision: { passProbability: value === 2 ? 0.55 : 0.99, evidenceConfidence: 0.99, selectedEvidenceId: id } };
          }
        },
        ...[scoring.model, 'fixture-chair'].map(model => ({
          adapter: scoring.adapter, provider: scoring.provider, model,
          limits: { maxRequestBytes: 4096, maxInputTokens: 60, maxOutputTokens: 12 },
          async invoke({ judge, checkId, evidence, council }) {
            assert.equal(evidence.length, 1);
            const [{ id, value }] = evidence;
            assert.equal(id, 'scoped');
            assert.equal(judge.model, model);
            if (model === 'fixture-chair') {
              assert.deepEqual(council.votes.map(vote => vote.memberId), ['decision', 'scoring']);
              assert.equal(council.votes[0].decision.passProbability, 0.99);
            }
            calls.push(model + ':' + value);
            return { ...judge, requestId: checkId + ':' + model + ':' + value,
              usage: { inputTokens: 40, outputTokens: 10 }, score: 95,
              rationale: 'Scoped evidence compared.', citations: [{ evidenceId: id, quote: String(value) }] };
          }
        })),
      ]);
    `;
    const check = { id: 'routed-check', kind: 'semantic', severity: 'required',
      minimumScore: 80, rubric: 'Judge the captured evidence.', judge: decision,
      evidence: [{ id: 'scoped', source: { kind: 'case_input', path: ['answer'] } }] };
    const graph = { schema: 'open-evals-system-plan-v9', concurrency: 3, nodes: [], outputs: [] };
    const systems = [
      { ...graph, id: 'fallback', checks: [{ ...check, fallbackJudge: scoring }] },
      { ...graph, id: 'council', checks: [{ ...check, judge: { ...scoring, model: 'fixture-chair' },
        council: [{ ...decision, id: 'decision' }, { ...scoring, id: 'scoring' }] }] },
      { ...graph, id: 'unregistered', checks: [{ ...check, judge: { ...decision, model: 'fixture-unknown' },
        fallbackJudge: scoring }] },
    ];
    const registryPath = join(directory, 'registry.json');
    const driverPath = join(directory, 'judge.mjs');
    await writeFile(driverPath, driver);
    const pin = { module: 'judge.mjs', sha256: createHash('sha256').update(driver).digest('hex') };
    await writeFile(registryPath, JSON.stringify({ schema: 'open-evals-system-registry-v1',
      systems: systems.map(plan => ({ plan, driver: pin })) }));
    const registry = await loadSystemRegistry(registryPath);
    const { calls } = await import(pathToFileURL(driverPath).href);
    const token = 'system-judge-router-local-worker-token';
    const server = createSystemWorker({ token, registry });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(done => server.close(done)));
    const post = (path, body) => fetch(`http://127.0.0.1:${server.address().port}/v1/system-runs${path}`, {
      method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    });
    const request = (systemId, answer) => ({
      systemId, bindingFingerprint: registry.list().find(system => system.systemId === systemId).bindingFingerprint,
      caseId: 'synthetic-captured-answer', input: { answer, unrelated: 'excluded-case-field' },
    });
    for (const [systemId, value] of [['fallback', 2], ['council', 1]]) {
      const body = request(systemId, value);
      const cliResult = spawnSync(process.execPath, [cli, 'system', 'run', '-', '--registry', registryPath],
        { input: JSON.stringify(body), encoding: 'utf8', timeout: 10000 });
      assert.equal(cliResult.status, 0, cliResult.stderr);
      const response = await post('', body);
      assert.equal(response.status, 200);
      const bytes = await response.text();
      assert.equal(cliResult.stdout, bytes + '\n');
      const artifact = JSON.parse(bytes);
      assert.equal(artifact.decision, 'pass');
      const [judgment] = artifact.run.judgments;
      if (systemId === 'fallback') {
        assert.equal(judgment.fallback.primaryReceipt.decision.passProbability, 0.55);
        assert.equal(judgment.receipt.model, 'fixture-score');
      } else {
        assert.deepEqual(judgment.council.votes.map(vote => vote.receipt.provider), ['openai-decisions', 'openai']);
        assert.equal(judgment.receipt.model, 'fixture-chair');
      }
      const verified = await post('/verify', artifact);
      assert.equal(verified.status, 200);
      assert.equal((await verified.json()).fingerprint, artifact.fingerprint);
      t.diagnostic(`${systemId} artifact ${artifact.fingerprint}`);
    }
    const tests = [
      ['fallback', 'large'.repeat(200), []],
      ['fallback', 3, ['decisions:3']],
      ['unregistered', 1, []],
    ];
    for (const [systemId, input, expectedCalls] of tests) {
      const starting = calls.length;
      const response = await post('', request(systemId, input));
      assert.equal(response.status, 200);
      const record = await response.json();
      assert.equal(record.decision, 'fail');
      const [judgment] = record.run.judgments;
      assert.equal(judgment.reason, 'judge_error');
      assert.equal(judgment.fallback, undefined);
      assert.deepEqual(calls.slice(starting), expectedCalls);
    }
  });
