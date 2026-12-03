import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.env.OPEN_EVALS_TEST_REJUDGE_COHORT_PORTABLE_ROOT
  ? resolve(process.env.OPEN_EVALS_TEST_REJUDGE_COHORT_PORTABLE_ROOT)
  : fileURLToPath(new URL('../..', import.meta.url));
const load = path => import(pathToFileURL(join(root, path)).href);
const { loadSystemRegistry } = await load('apps/cli/src/system/registry.mjs');
const { createSystemWorker } = await load('apps/cli/src/system/server.mjs');
const driverImport = pathToFileURL(join(root, 'packages/adapters/src/openai-decisions.ts')).href;
const cli = join(root, 'apps/cli/bin/open-evals.mjs');
const token = 'cohort-local-fixture-no-credentials';
const scoring = { adapter: 'scoring', provider: 'fixture', model: 'original-judge' };
const ordinal = { adapter: 'ordinal', provider: 'openai-decisions', model: 'fixture-ordinal', minimumConfidence: 0.9,
  decisionRubric: [{ value: 0, label: 'No authority check', score: 0 }, { value: 1, label: 'Complete authority check', score: 85 }] };
const check = { id: 'authority', kind: 'semantic', severity: 'required', judge: scoring,
  rubric: 'Check the authority decision.', minimumScore: 80,
  evidence: [{ id: 'answer', source: { kind: 'node_output', node: 'navigator', path: ['safe'] } }] };
const original = { schema: 'open-evals-system-plan-v9', id: 'original', concurrency: 1, checks: [check],
  nodes: [{ id: 'navigator', kind: 'agent', adapter: 'fixture', provider: 'fixture', model: 'target',
    instructions: 'Fixture behavior.', dependsOn: [], reads: [], receiveInput: true,
    output: { type: 'object', required: { safe: 'string' } } }], outputs: ['navigator'] };
const candidate = { schema: 'open-evals-system-plan-v11', id: 'candidate', concurrency: 1, nodes: [], outputs: [],
  checks: [{ ...check, judge: ordinal,
    evidence: [{ id: 'answer', source: { kind: 'case_input', path: ['evidence', 'answer'] } }] }] };

test('paired regrading freezes every case and replays label, stability and abstention reports', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-rejudge-cohort-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const log = join(directory, 'calls.log');
  const registryPath = join(directory, 'registry.json');
  const driver = `
    import { appendFileSync } from 'node:fs';
    import { openAIDecisionsSystemJudge } from ${JSON.stringify(driverImport)};
    const log = value => appendFileSync(${JSON.stringify(log)}, value + '\\n');
    let nodeCalls = 0, originalGrades = 0;
    export function runSystemNode({ node, evidence }) {
      log('target');
      return { adapter: node.adapter, provider: node.provider, model: node.model,
        requestId: 'target-' + ++nodeCalls, output: { safe: evidence.input.answer } };
    }
    const ordinal = openAIDecisionsSystemJudge({ adapter: 'ordinal', key: 'local-fixture-key', async transport(_url, init) {
      log('candidate');
      const { model, input, questions } = JSON.parse(init.body);
      const [{ value }] = JSON.parse(input).evidence;
      const score = value === 'Approval D' ? { type: 'refusal', name: 'rubric_level' } :
        { type: 'score', name: 'rubric_level', confidence: 1, score: 1,
          probabilities: questions[0].levels.map(({ label }, level) => ({ label, value: level, probability: level })) };
      return Response.json({ model, usage: { input_tokens: 8, output_tokens: 0 }, answers: [
        score, { type: 'choice', name: 'supporting_evidence', choice: 'evidence_1', confidence: 1 },
      ] }, { headers: { 'x-request-id': value === 'Approval E' ? 'Approval C' : value } });
    } });
    export function judgeSystemEvidence(request) {
      if (request.judge.provider === 'openai-decisions') return ordinal(request);
      log('original');
      const [{ value }] = request.evidence;
      return { ...request.judge, requestId: 'original-' + ++originalGrades, score: value === 'Approval B' ? 60 : 100,
        rationale: 'Reads the admitted answer.', citations: [{ evidenceId: 'answer', quote: value }] };
    }
  `;
  await writeFile(join(directory, 'driver.mjs'), driver);
  const sha256 = createHash('sha256').update(driver).digest('hex');
  await writeFile(registryPath, JSON.stringify({ schema: 'open-evals-system-registry-v1',
    systems: [original, candidate].map(plan => ({ plan, driver: { module: 'driver.mjs', sha256 } })) }));
  const registry = await loadSystemRegistry(registryPath);
  const bindings = Object.fromEntries(registry.list().map(({ systemId, bindingFingerprint }) => [systemId, { systemId, bindingFingerprint }]));
  const server = createSystemWorker({ token, registry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => server.close(done)));
  const post = (path, body, authorized = true) => fetch(`http://127.0.0.1:${server.address().port}/v1/system-runs${path ? '/' + path : ''}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(authorized ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
  });
  const json = async (path, body) => {
    const response = await post(path, body);
    const raw = await response.text();
    assert.equal(response.status, 200, raw);
    return JSON.parse(raw);
  };
  const viaCli = (operation, body, status = 0) => {
    const result = spawnSync(process.execPath, [cli, 'system', `rejudge-cohort-${operation}`, '-',
      ...(operation === 'plan' ? ['--registry', registryPath] : [])],
    { input: JSON.stringify(body), encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, status, result.stderr || result.error?.message);
    return JSON.parse(result.stdout);
  };
  const archive = (caseId, answer) => json('', { ...bindings.original, caseId, input: { answer, private: 'NOT_SCOPED' } });
  const sources = [];
  for (const suffix of ['A', 'B', 'C', 'D', 'E']) sources.push(await archive(`case-${suffix.toLowerCase()}`, `Approval ${suffix}`));
  const repeatedScope = await archive('duplicate-answer', 'Approval A');
  const draft = (check, threshold, sources) => ({ sources, plan: { schema: 'open-evals-system-rejudge-cohort-plan-v1',
    check, threshold, checkId: 'authority', candidate: bindings.candidate, sourceFingerprints: sources.map(source => source.fingerprint) } });
  const cohort = (operation, body) => json(`rejudge/cohort/${operation}`, body);
  const labels = draft('labels', 95, sources.slice(0, 3));
  const stability = draft('stability', 5, labels.sources);
  const abstention = draft('labels', 95, [sources[0], sources[3]]);
  const duplicate = draft('labels', 95, [sources[2], sources[4]]);
  const labelPlan = await cohort('plan', labels);
  assert.deepEqual(viaCli('plan', labels), labelPlan);
  assert.equal(labelPlan.maximumInvocations, 3);
  assert.deepEqual(labelPlan.slots.map(slot => slot.caseId), ['case-a', 'case-b', 'case-c']);
  const stabilityPlan = await cohort('plan', stability);
  const abstentionPlan = await cohort('plan', abstention);
  const duplicatePlan = await cohort('plan', duplicate);
  assert.deepEqual(stabilityPlan.slots, labelPlan.slots);
  assert.notEqual(stabilityPlan.planFingerprint, labelPlan.planFingerprint);
  assert.equal((await post('rejudge/cohort/plan', labels, false)).status, 401);
  const alias = await post('rejudge/cohort/plan', draft('labels', 95, [sources[0], repeatedScope]));
  assert.equal(alias.status, 422);
  assert.match(await alias.text(), /cohort_inconsistent/);
  assert.doesNotMatch(await readFile(log, 'utf8'), /candidate/);

  const grade = async (source, slot) => {
    const record = await json('rejudge/run', { source, plan: slot.plan, expectedPlanFingerprint: slot.planFingerprint });
    assert.deepEqual(record.candidate.run.events, []);
    assert.doesNotMatch(JSON.stringify(record), /NOT_SCOPED/);
    return { record, expectedFingerprint: record.fingerprint };
  };
  const results = [];
  for (const [index, slot] of labelPlan.slots.entries()) results.push(await grade(sources[index], slot));
  const refused = await grade(sources[3], abstentionPlan.slots[1]);
  const reused = await grade(sources[4], duplicatePlan.slots[1]);
  const collect = (draft, approval, results) => ({ ...draft, results, expectedPlanFingerprint: approval.planFingerprint });

  const labelInput = collect(labels, labelPlan, results);
  const report = await cohort('collect', labelInput);
  assert.deepEqual(viaCli('collect', labelInput, 3), report);
  assert.equal(report.decision, 'fail');
  assert.equal(report.comparison.reports[0].agreement_pct, 66.667);
  assert.deepEqual(report.comparison.reports[0].disagreement_rows, ['case-b']);
  assert.doesNotMatch(JSON.stringify(report), /Approval|NOT_SCOPED/);
  const verification = { record: report, sources: labels.sources, results, expectedPlanFingerprint: labelPlan.planFingerprint,
    expectedFingerprint: report.fingerprint };
  assert.deepEqual(viaCli('verify', verification), await cohort('verify', verification));
  assert.equal((await post('rejudge/cohort/verify', { ...verification, record: { ...report, decision: 'pass' } })).status, 422);
  assert.equal((await post('rejudge/cohort/collect', { ...labelInput, results: results.toReversed() })).status, 422);
  assert.equal((await post('rejudge/cohort/collect', { ...labelInput, expectedPlanFingerprint: stabilityPlan.planFingerprint })).status, 422);

  const stableInput = collect(stability, stabilityPlan, results);
  const stable = await cohort('collect', stableInput);
  assert.deepEqual(viaCli('collect', stableInput), stable);
  assert.equal(stable.decision, 'pass');
  assert.equal(stable.comparison.reports[0].aggregate_variance_pct, 1.923);
  assert.equal(stable.comparison.reports[0].row_deltas['case-b'], 25);
  const unavailableInput = collect(abstention, abstentionPlan, [results[0], refused]);
  const unavailable = viaCli('collect', unavailableInput, 3);
  assert.equal(unavailable.decision, 'inconclusive');
  assert.deepEqual(unavailable.unavailable, ['case-d']);
  assert.equal(unavailable.comparison, null);
  const duplicateResponse = await post('rejudge/cohort/collect', collect(duplicate, duplicatePlan, [results[2], reused]));
  assert.equal(duplicateResponse.status, 422);
  assert.match(await duplicateResponse.text(), /receipt_reused/);

  const boundary = draft('labels', 66.667, labels.sources);
  const precise = { ...boundary, plan: { ...boundary.plan, schema: 'open-evals-system-rejudge-cohort-plan-v2' } };
  const legacyApproval = await cohort('plan', boundary);
  const preciseApproval = viaCli('plan', precise);
  assert.deepEqual(await cohort('plan', precise), preciseApproval);
  assert.deepEqual(preciseApproval.slots, legacyApproval.slots);
  assert.notEqual(preciseApproval.planFingerprint, legacyApproval.planFingerprint);
  const legacyBoundary = await cohort('collect', collect(boundary, legacyApproval, results));
  const exactInput = collect(precise, preciseApproval, results);
  const exactBoundary = await cohort('collect', exactInput);
  assert.deepEqual(viaCli('collect', exactInput, 3), exactBoundary);
  assert.equal(legacyBoundary.decision, 'pass');
  assert.equal(exactBoundary.decision, 'fail');
  assert.equal(exactBoundary.comparison.reports[0].agreement_pct, 200 / 3);
  for (const record of [legacyBoundary, exactBoundary]) {
    const verification = { record, sources: labels.sources, results, expectedPlanFingerprint: record.planFingerprint,
      expectedFingerprint: record.fingerprint };
    assert.deepEqual(viaCli('verify', verification), await cohort('verify', verification));
  }
  assert.equal((await post('rejudge/cohort/collect', { ...exactInput,
    expectedPlanFingerprint: legacyApproval.planFingerprint })).status, 422);

  const calls = (await readFile(log, 'utf8')).trim().split('\n');
  assert.equal(calls.filter(call => call === 'target').length, 6);
  assert.equal(calls.filter(call => call === 'original').length, 6);
  assert.equal(calls.filter(call => call === 'candidate').length, 5);
});
