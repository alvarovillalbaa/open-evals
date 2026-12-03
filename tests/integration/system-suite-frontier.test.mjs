import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const checkout = fileURLToPath(new URL('../../', import.meta.url));
const root = resolve(process.env.OPEN_EVALS_TEST_WORKER_ROOT ?? checkout);
const load = path => import(pathToFileURL(resolve(root, path)));
const { createSystemWorker } = await load('apps/cli/src/system/server.mjs');
const { readSystemPlan, systemBindingReference } = await load('packages/core/src/system-run.ts');
const { stableHash } = await load('packages/core/src/hash.ts');
const cli = resolve(root, 'apps/cli/bin/open-evals.mjs');
const token = 'local-frontier-fixture-token-with-no-credentials';
const prefix = '/v1/system-suite-frontiers/';
const systemId = 'support-configurations';
const variants = {
  baseline: { milliseconds: 60, tokens: 6 },
  fast: { milliseconds: 6, tokens: 10 },
  inefficient: { milliseconds: 150, tokens: 20 },
  'missing-usage': { milliseconds: 5, tokens: null },
  regression: { milliseconds: 5, tokens: 1 },
};

test('pinned multi-arm suites retain Pareto tradeoffs and exclude invalid evidence', { timeout: 30_000 }, async t => {
  process.env.OPEN_EVALS_PYTHON = process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12';
  if (!process.env.OPEN_EVALS_TEST_PYTHON) {
    process.env.PYTHONPATH = resolve(checkout, 'python/open_evals_engine/src');
  }
  let dispatches = 0;
  const fixtures = Object.fromEntries(Object.entries(variants).map(([model, { milliseconds, tokens }]) => {
    const plan = readSystemPlan({
      schema: 'open-evals-system-plan-v10', id: systemId, concurrency: 1,
      nodes: [{ id: 'answer', kind: 'llm', adapter: 'fixture', provider: 'fixture', model,
        instructions: 'Return the approved response.', dependsOn: [], reads: [], receiveInput: true, output: { type: 'string' } }],
      outputs: ['answer'],
      checks: [{ id: 'approved', kind: 'equals', severity: 'required',
        source: { kind: 'node_output', node: 'answer', path: [] }, expected: 'approved' }],
    });
    const sha = createHash('sha256').update(model).digest('hex');
    const reference = systemBindingReference(plan, sha);
    return [model, { plan, reference, async driver({ node, evidence }) {
      dispatches++;
      await delay(milliseconds);
      return {
        adapter: node.adapter, provider: node.provider, model: node.model, requestId: model + '-' + evidence.input.id,
        output: model === 'regression' && evidence.input.id === 'urgent' ? 'incorrect' : 'approved',
        ...(tokens === null ? {} : { usage: { inputTokens: tokens, outputTokens: 1 } }),
      };
    } }];
  }));
  const registry = {
    list: () => Object.values(fixtures).map(entry => entry.reference),
    get(id, pin) {
      assert.equal(id, systemId);
      const binder = Object.values(fixtures).find(entry => entry.reference.bindingFingerprint === pin);
      assert.ok(binder);
      return binder;
    },
  };
  const worker = createSystemWorker({ token, registry });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(async () => {
    worker.closeAllConnections();
    await new Promise(done => worker.close(done));
  });
  const origin = `http://127.0.0.1:${worker.address().port}`;
  async function post(path, value, expected = 200, authorization = token) {
    const response = await fetch(origin + path, {
      method: 'POST', body: JSON.stringify(value), signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', ...(authorization ? { authorization: 'Bearer ' + authorization } : {}) },
    });
    const body = await response.json();
    assert.equal(response.status, expected, JSON.stringify(body));
    return body;
  }
  function runCli(action, payload, status = 0) {
    const result = spawnSync(process.execPath, [cli, 'system', 'suite-frontier-' + action, '-'], {
      input: JSON.stringify(payload), encoding: 'utf8', timeout: 12_000,
    });
    assert.equal(result.status, status, result.stderr);
    return JSON.parse(result.stdout);
  }
  const arms = {}, byArm = {};
  for (const [id, { reference: { bindingFingerprint } }] of Object.entries(fixtures)) {
    const cases = [];
    const sources = {};
    for (const caseId of ['general', 'urgent']) {
      const artifact = await post('/v1/system-runs', { systemId, bindingFingerprint, caseId, input: { id: caseId } });
      sources[artifact.fingerprint] = artifact;
      cases.push({ case_id: caseId, input_hash: artifact.run.inputHash, artifact_fingerprint: artifact.fingerprint });
    }
    const plan = { schema: 'open-evals-system-suite-plan-v1', suite_id: id,
      agents: [{ id: systemId, binding_fingerprint: bindingFingerprint, risk_profile: 'critical_risk', eval_set_threshold: 100,
        dataset_pass_rate_threshold: 100, datasets: [{ id: 'evaluation', threshold: 100, cases }] }],
      policy: { overall_threshold: 100, ci_threshold: 100, criticality_thresholds: { critical: 100 } } };
    arms[id] = { plan, expectedPlanFingerprint: stableHash(plan, 64) };
    byArm[id] = sources;
  }
  const { baseline, ...candidates } = arms;
  const { baseline: baselineSources, ...candidateSources } = byArm;
  const plan = {
    schema: 'open-evals-system-suite-frontier-plan-v1', baseline, candidates,
    costPolicy: { rates: Object.keys(variants).map(model => ({
      provider: 'fixture', model, inputMicrousdPerMillion: 1_250_001, outputMicrousdPerMillion: 2_000_000,
    })), limits: [{ systemId, scope: 'combined', maximumIncreaseMicrousd: 100 }] },
    latencyLimits: [{ systemId, scope: 'full_case', maximumP95IncreaseMicros: 500_000 }],
  };
  const expectedDispatches = Object.keys(fixtures).length * 2;
  assert.equal(dispatches, expectedDispatches);
  await post(prefix + 'plan', plan, 401, '');
  const sealed = await post(prefix + 'plan', plan);
  assert.deepEqual(runCli('plan', plan), sealed);
  const request = { plan, expectedPlanFingerprint: sealed.planFingerprint,
    sources: { baseline: baselineSources, candidates: candidateSources } };
  const record = await post(prefix + 'compare', request);
  assert.equal(record.decision, 'candidate_on_frontier');
  assert.deepEqual(record.frontier, ['baseline', 'fast']);
  assert.deepEqual(runCli('compare', request), record);
  const report = Object.fromEntries(record.arms.map(arm => [arm.id, arm]));
  assert.deepEqual(report.inefficient.dominatedBy, ['baseline', 'fast']);
  assert.equal(report.baseline.estimatedMicrousd, '19.000012');
  assert.equal(report.fast.estimatedMicrousd, '29.00002');
  assert.ok(report.fast.worstSystemP95Micros < report.baseline.worstSystemP95Micros);
  assert.equal(report['missing-usage'].estimatedMicrousd, null);
  assert.deepEqual(report['missing-usage'].reasons, ['graph_cost_evidence_incomplete']);
  assert.equal(report.regression.passedCases, 1);
  assert.ok(report.regression.reasons.includes('required_graph_check_regression'));

  const replay = { record, expectedPlanFingerprint: sealed.planFingerprint,
    expectedRecordFingerprint: record.fingerprint, sources: request.sources };
  const verified = { verified: true, fingerprint: record.fingerprint, decision: record.decision };
  assert.deepEqual(await post(prefix + 'verify', replay), verified);
  assert.deepEqual(runCli('verify', replay), verified);
  const tampered = structuredClone(record);
  tampered.arms[2].dominatedBy = [];
  delete tampered.fingerprint;
  tampered.fingerprint = stableHash(tampered, 64);
  assert.equal((await post(prefix + 'verify', { ...replay, record: tampered,
    expectedRecordFingerprint: tampered.fingerprint }, 422)).error, 'system_suite_frontier_record_replay_mismatch');
  assert.equal((await post(prefix + 'compare', { ...request, expectedPlanFingerprint: '0'.repeat(64) }, 422)).error,
    'system_suite_frontier_request_or_pin_invalid');
  assert.equal((await post(prefix + 'plan', { ...plan, candidates: { ...plan.candidates, duplicate: arms.fast } }, 422)).error,
    'system_suite_frontier_duplicate_bindings');
  assert.equal((await post(prefix + 'plan', { ...plan, latencyLimits: [{ ...plan.latencyLimits[0], scope: 'targets' }] }, 422)).error,
    'system_suite_frontier_resource_coverage_required');
  const otherInput = structuredClone(arms.fast);
  otherInput.plan.agents[0].datasets[0].cases[0].input_hash = '0'.repeat(64);
  otherInput.expectedPlanFingerprint = stableHash(otherInput.plan, 64);
  assert.equal((await post(prefix + 'plan', { ...plan, candidates: { fast: otherInput } }, 422)).error,
    'system_suite_comparison_cohort_mismatch');

  const dominatedPlan = { ...plan, candidates: { inefficient: arms.inefficient } };
  const dominated = { plan: dominatedPlan, expectedPlanFingerprint: runCli('plan', dominatedPlan).planFingerprint,
    sources: { baseline: baselineSources, candidates: { inefficient: candidateSources.inefficient } } };
  const stopped = runCli('compare', dominated, 3);
  assert.equal(stopped.decision, 'no_candidate_on_frontier');
  assert.deepEqual(stopped.frontier, ['baseline']);
  assert.equal(dispatches, expectedDispatches, 'frontier planning and replay must not dispatch');
  const receipt = process.env.OPEN_EVALS_TEST_FRONTIER_RECEIPT;
  if (receipt) await writeFile(receipt, JSON.stringify(replay, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  t.diagnostic(JSON.stringify({ planFingerprint: sealed.planFingerprint, recordFingerprint: record.fingerprint,
    frontier: record.frontier, arms: record.arms, fixtureDispatches: dispatches, replayDispatches: 0 }));
});
