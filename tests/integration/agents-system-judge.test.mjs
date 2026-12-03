import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { loadSystemRegistry } from '../../apps/cli/src/system/registry.mjs';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const adapter = new URL('../../packages/adapters/src/openai-agents.ts', import.meta.url).href;
const decisionsAdapter = new URL('../../packages/adapters/src/openai-decisions.ts', import.meta.url).href;
const engine = fileURLToPath(new URL('../../python/open_evals_engine/src', import.meta.url));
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
  missingSdk = 'Use OPEN_EVALS_TEST_SDK_ROOT to supply a project with the pinned OpenAI SDKs';
}

test('the real Agents SDK grades scoped graph evidence and supplies held-out calibration',
  { skip: missingSdk, timeout: 65000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'open-evals-agents-judge-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const target = `
      export async function runSystemNode({ node, evidence }) {
        const { adapter, model, provider } = node;
        return { adapter, model, provider, requestId: 'target-fixture', output: { amount: evidence.input.amount } };
      }
    `;
    const judgeDriver = `
      import assert from 'node:assert/strict';
      import { createRequire } from 'node:module';
      import { openAIAgentsSystemJudge } from ${JSON.stringify(adapter)};
      import { openAIDecisionsSystemJudge } from ${JSON.stringify(decisionsAdapter)};
      const require = createRequire(${JSON.stringify(project)});
      const sdk = require('@openai/agents');
      const OpenAI = require('openai').default;
      const agents = openAIAgentsSystemJudge({ adapter: 'agents-sdk', sdk, OpenAI,
        apiKey: 'fixture-only-key', async transport(url, options) {
          assert.equal(String(url), 'https://api.openai.com/v1/responses');
          const call = JSON.parse(options.body);
          const { model, input } = call;
          assert.equal(call.store, false);
          assert.equal(call.text.format.strict, true);
          assert.deepEqual(call.tools.map(tool => tool.name), ['read_evidence']);
          assert.doesNotMatch(JSON.stringify(input), /PRIVATE_INPUT_FIXTURE/);
          const toolOutput = input.find(item => item.type === 'function_call_output');
          const phase = toolOutput ? 'verdict' : 'read';
          let output;
          let reportedModel = model;
          let responsePhase = phase;
          if (toolOutput) {
            const { evidence, votes, quorum } = JSON.parse(toolOutput.output);
            const [{ id, value }] = evidence;
            assert.equal(evidence.length, 1);
            assert.equal(id, 'scope');
            if (model === 'fixture-adjudicator' || model === 'fixture-quorum-adjudicator') {
              assert.deepEqual(votes.map(vote => vote.memberId), ['left', 'right']);
            }
            else assert.equal(votes, undefined);
            if (model === 'fixture-quorum-adjudicator') {
              assert.deepEqual(quorum, { minimumScored: 2, abstainedMemberIds: ['uncertain'] });
            } else assert.equal(quorum, undefined);
            const text = JSON.stringify({ score: model === 'fixture-right' || value < 40 ? 60 : 95,
              rationale: 'Compared the declared value.', citations: [{ evidenceId: id, quote: value === 41 ? 'not present' : String(value) }] });
            output = [{ id: 'msg_fixture', type: 'message', role: 'assistant', status: 'completed',
              content: [{ type: 'output_text', text, annotations: [] }] }];
            if (value === 42) reportedModel = 'fixture-unexpected-model';
            responsePhase = value === 43 ? 'read' : 'verdict-' + value;
          } else {
            assert.equal(call.tool_choice, 'required');
            assert.doesNotMatch(JSON.stringify(input), /"value"/);
            output = [{ type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: 'read_evidence', arguments: '{}', status: 'completed' }];
          }
          return Response.json({ id: 'resp-' + model + '-' + responsePhase, model: reportedModel, object: 'response',
            created_at: 0, status: 'completed', output, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15,
              input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } });
        },
      });
      const decisions = openAIDecisionsSystemJudge({ adapter: 'decisions-fixture', key: 'fixture-only-key',
        async transport(_url, options) {
          const { model, input } = JSON.parse(options.body);
          const evidence = JSON.parse(input).evidence;
          const [{ value }] = evidence;
          assert.ok([32, 34, 40, 42, 44, 46].includes(value));
          assert.deepEqual(evidence, [{ choice: 'evidence_1', id: 'scope', value }]);
          return Response.json({ model, answers: [
            { type: 'predicate', name: 'all_criteria_met', probability: value >= 44 ? 0.99 : value === 32 ? 0.03 : 0.65 },
            { type: 'choice', name: 'supporting_evidence', choice: 'evidence_1', confidence: 0.99 },
          ], usage: { input_tokens: 12, output_tokens: 2 } }, { headers: { 'x-request-id': 'fixture-decisions-' + value } });
        },
      });
      export const judgeSystemEvidence = request => request.judge.provider === 'openai-decisions' ? decisions(request) : agents(request);
    `;
    const judge = model => ({ adapter: 'agents-sdk', provider: 'openai', model });
    const check = { id: 'approved-amount', kind: 'semantic', severity: 'required', minimumScore: 80,
      rubric: 'The receipt should match the approved amount.', judge: judge('fixture-standalone'),
      evidence: [{ id: 'scope', source: { kind: 'node_output', node: 'receipt', path: ['amount'] } }] };
    const plan = { schema: 'open-evals-system-plan-v4', id: 'agents-judge', concurrency: 2, checks: [check],
      nodes: [{ id: 'receipt', kind: 'agent', adapter: 'fixture', provider: 'fixture', model: 'fixture-node',
        instructions: 'Produce the receipt.', dependsOn: [], reads: [], receiveInput: true,
        output: { type: 'object', required: { amount: 'number' } } }], outputs: ['receipt'] };
    const council = { ...plan, schema: 'open-evals-system-plan-v5', checks: [{ ...check, judge: judge('fixture-adjudicator'),
      council: [{ id: 'left', ...judge('fixture-left') }, { id: 'right', ...judge('fixture-right') }] }] };
    const quorum = { ...council, schema: 'open-evals-system-plan-v7', concurrency: 3, checks: [{
      ...council.checks[0], judge: judge('fixture-quorum-adjudicator'), councilQuorum: 2,
      council: [council.checks[0].council[0], { id: 'uncertain', adapter: 'decisions-fixture', provider: 'openai-decisions',
        model: 'fixture-decisions', minimumConfidence: 0.9 }, council.checks[0].council[1]],
    }] };
    const cascade = { ...plan, schema: 'open-evals-system-plan-v8', checks: [{
      ...check, judge: { adapter: 'decisions-fixture', provider: 'openai-decisions', model: 'fixture-decisions',
        minimumConfidence: 0.9 }, fallbackJudge: judge('fixture-standalone'),
    }] };
    const lowerCutoff = { ...cascade, checks: [{ ...cascade.checks[0], minimumScore: 60 }] };
    const candidate = { ...cascade, nodes: [{ ...cascade.nodes[0], instructions: 'Produce the verified receipt.' }] };
    const captured = { ...cascade, schema: 'open-evals-system-plan-v9', nodes: [], outputs: [],
      checks: [{ ...cascade.checks[0], evidence: [{ id: 'scope', source: { kind: 'case_input', path: ['amount'] } }] }] };
    const registryPath = join(directory, 'registry.json');
    const pins = [];
    for (const [module, source] of [['target.mjs', target], ['judge.mjs', judgeDriver]]) {
      await writeFile(join(directory, module), source);
      pins.push({ module, sha256: createHash('sha256').update(source).digest('hex') });
    }
    await writeFile(registryPath, JSON.stringify({ schema: 'open-evals-system-registry-v1',
      systems: [...[plan, council, quorum, cascade, lowerCutoff, candidate].map(plan => ({ plan, driver: pins[0], judge: pins[1] })),
        { plan: captured, driver: pins[1] }] }));

    const registry = await loadSystemRegistry(registryPath);
    const token = 'agents-test-worker-token-fixture-2026';
    const server = createSystemWorker({ token, registry });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(done => server.close(done)));
    const post = (body, path = '/v1/system-runs') => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST', signal: AbortSignal.timeout(5000), body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    });
    const request = (version, amount) => ({ systemId: plan.id, bindingFingerprint: registry.list()[version].bindingFingerprint,
      caseId: `synthetic-receipt-${amount}`, input: { amount, other: 'PRIVATE_INPUT_FIXTURE' } });
    const invoke = (args, value, env = {}) => spawnSync(process.execPath, [cli, ...args],
      { input: JSON.stringify(value), encoding: 'utf8', env, timeout: 7000 });
    const engineEnv = { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: engine,
      OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_PYTHON ?? 'python3' };
    const previousPythonPath = process.env.PYTHONPATH;
    process.env.PYTHONPATH = engine;
    t.after(() => {
      if (previousPythonPath === undefined) delete process.env.PYTHONPATH;
      else process.env.PYTHONPATH = previousPythonPath;
    });

    const projected = new Map();
    const cascadeCases = new Map();
    const calibrationUrl = '/v1/system-runs/calibration-case';
    async function projectCase(record, target = {}) {
      const { fingerprint } = record;
      const group = 'group-' + record.request.caseId;
      const selection = { artifact: record, checkId: check.id, group, fingerprint, ...target };
      const result = await post(selection, calibrationUrl);
      assert.equal(result.status, 200);
      const bytes = await result.text();
      const { memberId, fallback, cascade, policy } = target;
      const command = ['system', 'calibration-case', '-', '--fingerprint', fingerprint, '--check', check.id, '--group', group,
        ...(memberId ? ['--member', memberId] : []), ...(fallback ? ['--fallback'] : []),
        ...(cascade ? ['--cascade'] : []), ...(policy ? ['--policy'] : [])];
      assert.equal(invoke(command, record).stdout, bytes + '\n');
      assert.equal((await post({ ...selection, fingerprint: '0'.repeat(64) }, calibrationUrl)).status, 422);
      assert.doesNotMatch(bytes, /PRIVATE_INPUT_FIXTURE|Compared the declared value|"votes"|resp-fixture/);
      const value = JSON.parse(bytes);
      assert.equal(value.source_sha256, fingerprint);
      return value;
    }

    const captureResponse = await post(request(6, 40));
    assert.equal(captureResponse.status, 200);
    const capturedArtifact = await captureResponse.json();
    assert.equal(capturedArtifact.decision, 'pass');
    assert.deepEqual(capturedArtifact.run.events, []);
    const [capturedJudgment] = capturedArtifact.run.judgments;
    assert.equal(capturedJudgment.fallback.primaryReceipt.provider, 'openai-decisions');
    assert.equal(capturedJudgment.receipt.adapter, 'agents-sdk');
    assert.equal((await projectCase(capturedArtifact, { fallback: true })).observation.score, 0.95);

    for (const version of [0, 1, 2, 3]) {
      const input = request(version, 40);
      const cliRun = invoke(['system', 'run', '-', '--registry', registryPath], input);
      assert.equal(cliRun.status, 0, cliRun.stderr);
      const response = await post(input);
      assert.equal(response.status, 200);
      const bytes = await response.text();
      assert.equal(bytes + '\n', cliRun.stdout);
      const record = JSON.parse(bytes);
      assert.equal(record.schema, 'open-evals-system-artifact-v2');
      assert.equal(record.reference.judgeSha256, pins[1].sha256);
      assert.equal(record.decision, 'pass');
      const verdict = record.run.judgments[0];
      assert.deepEqual(verdict.receipt.usage, { inputTokens: 20, outputTokens: 10 });
      assert.equal(verdict.receipt.requestId, 'resp-fixture-' + ['standalone', 'adjudicator', 'quorum-adjudicator', 'standalone'][version] + '-verdict-40');
      const calibrationCase = await projectCase(record);
      assert.equal(calibrationCase.observation.score, version === 3 ? 0.65 : 0.95);
      if (version === 3) {
        assert.equal(record.run.schema, 'open-evals-system-run-v8');
        assert.deepEqual(verdict.fallback.primaryReceipt.usage, { inputTokens: 12, outputTokens: 2 });
        const fallback = await projectCase(record, { fallback: true });
        assert.equal(fallback.observation.score, 0.95);
        assert.equal(calibrationCase.instrument.provider, 'openai-decisions');
        assert.equal(fallback.instrument.provider, 'openai');
        assert.notEqual(fallback.instrument.prompt_sha256, calibrationCase.instrument.prompt_sha256);
        assert.deepEqual(fallback.evidence, calibrationCase.evidence);
        const finalCase = await projectCase(record, { cascade: true });
        assert.equal(finalCase.observation.score, 1);
        assert.equal(finalCase.observation.request_id, fallback.observation.request_id);
        assert.deepEqual(finalCase.evidence, calibrationCase.evidence);
        assert.notEqual(finalCase.instrument.prompt_sha256, fallback.instrument.prompt_sha256);
        assert.notEqual(finalCase.instrument.prompt_sha256, calibrationCase.instrument.prompt_sha256);
        assert.equal(finalCase.instrument.provider, 'open-evals');
        assert.equal(finalCase.instrument.model, 'decisions-fallback');
        cascadeCases.set(40, finalCase);
        t.diagnostic(`Cascade artifact ${record.fingerprint}; policy ${finalCase.instrument.prompt_sha256}`);
      } else if (version > 0) {
        assert.deepEqual(verdict.council.votes.filter(vote => vote.status === 'scored').map(vote => vote.receipt.score), [95, 60]);
        if (version === 2) assert.equal(verdict.council.votes[1].reason, 'decision_abstained');
        const member = await projectCase(record, { memberId: 'right' });
        assert.equal(member.observation.score, 0.6);
        assert.deepEqual(member.evidence, calibrationCase.evidence);
        assert.notEqual(member.instrument.prompt_sha256, calibrationCase.instrument.prompt_sha256);
      } else projected.set(40, calibrationCase);
      const replay = await post(record, '/v1/system-runs/verify');
      assert.equal((await replay.json()).fingerprint, record.fingerprint);
    }
    const confident = await (await post(request(3, 44))).json();
    assert.equal(confident.decision, 'pass');
    assert.equal(confident.run.judgments[0].fallback, undefined);
    assert.equal((await projectCase(confident, { fallback: true })).observation, null);
    assert.deepEqual(await projectCase(confident, { policy: true }), await projectCase(confident, { cascade: true }));
    const rejected = { artifact: confident, fingerprint: confident.fingerprint, checkId: check.id, group: 'confident' };
    for (const selection of [{ cascade: false }, { cascade: true, fallback: true }, { cascade: true, memberId: 'right' }]) {
      assert.equal((await post({ ...rejected, ...selection }, calibrationUrl)).status, 422);
    }
    for (const [amount, score] of [[32, 0], [34, 0], [42, null], [44, 1]]) {
      const record = amount === 44 ? confident : await (await post(request(3, amount))).json();
      const finalCase = await projectCase(record, { cascade: true });
      assert.deepEqual(finalCase.instrument, cascadeCases.get(40).instrument);
      assert.equal(finalCase.observation?.score ?? null, score);
      assert.equal(Boolean(record.run.judgments[0].fallback), amount === 34 || amount === 42);
      if (amount === 42) assert.equal(finalCase.observation, null);
      cascadeCases.set(amount, finalCase);
    }
    const standalone = await (await post(request(0, 40))).json();
    const standalonePolicy = await projectCase(standalone, { policy: true });
    assert.equal(standalonePolicy.observation.score, 1);
    assert.equal(standalonePolicy.instrument.model, 'system-check');
    assert.equal((await post({ ...rejected, artifact: standalone, fingerprint: standalone.fingerprint, cascade: true },
      calibrationUrl)).status, 422);
    const changedCutoff = await (await post(request(4, 34))).json();
    const changedCase = await projectCase(changedCutoff, { cascade: true });
    assert.equal(changedCase.observation.score, 1);
    assert.notEqual(changedCase.instrument.prompt_sha256, cascadeCases.get(34).instrument.prompt_sha256);
    for (const [amount, reason] of [[41, 'invalid_receipt'], [42, 'judge_error'], [43, 'judge_error']]) {
      const record = await (await post(request(0, amount))).json();
      assert.equal(record.decision, 'fail');
      assert.equal(record.run.judgments[0].reason, reason);
      const calibrationCase = await projectCase(record);
      assert.equal(calibrationCase.observation, null);
      projected.set(amount, calibrationCase);
    }
    for (const amount of [32, 34, 45]) {
      const record = await (await post(request(0, amount))).json();
      projected.set(amount, await projectCase(record));
    }

    function engineCommand(command, value, status = 0) {
      const result = invoke(['engine', `calibration-${command}`, '-'], value, engineEnv);
      assert.equal(result.status, status, result.stderr || result.stdout);
      return JSON.parse(result.stdout);
    }
    function reviewed(amount, positive, cases = projected) {
      const calibrationCase = cases.get(amount);
      const view = engineCommand('review-view', calibrationCase);
      assert.deepEqual(Object.keys(view).sort(), ['evidence', 'evidence_sha256', 'id', 'schema']);
      assert.deepEqual(view.evidence, { input: null, output: [{ id: 'scope', value: amount }], rubric: check.rubric });
      const reviews = ['reviewer-a', 'reviewer-b'].map(reviewer => ({
        id: `${reviewer}-${amount}`, reviewer, role: 'primary', evidence_sha256: view.evidence_sha256,
        label: positive ? 'pass' : 'fail', score: positive ? 1 : 0, critical_failure: false,
      }));
      return engineCommand('row', { case: calibrationCase, reviews });
    }
    const holdout = [34, 42, 45];
    const fit = engineCommand('fit', { schema: 'open-evals-judge-calibration-plan-v2', instrument: projected.get(40).instrument,
      calibration_rows: [reviewed(32, false), reviewed(40, true)],
      holdout_manifest: holdout.map(amount => engineCommand('manifest-row', projected.get(amount))),
      policy: { thresholds: [0.5, 0.8, 0.98], minimum_labels_per_class: 1, minimum_class_coverage: 0.5,
        minimum_reference_coverage: 1, agreement_tolerance: 0, maximum_false_positive_rate: 0, maximum_false_negative_rate: 0 },
    });
    assert.equal(fit.threshold, 0.8);
    const result = engineCommand('qualify', { fit, fit_fingerprint: fit.fingerprint,
      holdout_rows: [reviewed(34, false), reviewed(42, true), reviewed(45, true)] });
    assert.deepEqual(result.assessment.counts,
      { tp: 1, tn: 1, fp: 0, fn: 0, negative_abstentions: 0, positive_abstentions: 1, unresolved: 0 });
    assert.equal(result.assessment.rates.positive_coverage, 0.5);
    assert.equal(engineCommand('verify', result).fingerprint, result.fingerprint);
    t.diagnostic(`Synthetic holdout qualification ${result.fingerprint}`);

    const cascadeHoldout = [34, 42, 44];
    const cascadeFit = engineCommand('fit', { schema: 'open-evals-judge-calibration-plan-v2',
      instrument: cascadeCases.get(40).instrument,
      calibration_rows: [reviewed(32, false, cascadeCases), reviewed(40, true, cascadeCases)],
      holdout_manifest: cascadeHoldout.map(amount => engineCommand('manifest-row', cascadeCases.get(amount))),
      policy: { ...fit.plan.policy, thresholds: [0.5] },
    });
    assert.equal(cascadeFit.threshold, 0.5);
    const qualification = engineCommand('qualify', { fit: cascadeFit, fit_fingerprint: cascadeFit.fingerprint,
      holdout_rows: cascadeHoldout.map(amount => reviewed(amount, amount !== 34, cascadeCases)) });
    assert.deepEqual(qualification.assessment.counts,
      { tp: 1, tn: 1, fp: 0, fn: 0, negative_abstentions: 0, positive_abstentions: 1, unresolved: 0 });
    assert.equal(qualification.assessment.rates.positive_coverage, 0.5);
    assert.equal(engineCommand('verify', qualification).fingerprint, qualification.fingerprint);
    t.diagnostic(`Synthetic cascade qualification ${qualification.fingerprint}`);

    const baselineRun = await (await post(request(3, 46))).json();
    const candidateRun = await (await post(request(5, 46))).json();
    const manifestEntry = (baseline, candidate) => ({ caseId: baseline.request.caseId, inputHash: baseline.run.inputHash,
      baselineFingerprint: baseline.fingerprint, candidateFingerprint: candidate.fingerprint });
    const releasePlan = {
      schema: 'open-evals-system-release-plan-v2', systemId: plan.id,
      baselineBindingFingerprint: baselineRun.reference.bindingFingerprint, candidateBindingFingerprint: candidateRun.reference.bindingFingerprint,
      absoluteThreshold: 100, maximumRegression: 0, cases: [manifestEntry(baselineRun, candidateRun)],
      calibration: [{ checkId: check.id, qualificationFingerprint: qualification.fingerprint }],
    };
    const sources = { baseline: [baselineRun], candidate: [candidateRun] };
    const release = { plan: releasePlan, sources, calibration: { [check.id]: JSON.stringify(qualification) } };
    const compareUrl = '/v1/system-runs/release/compare';
    const comparison = await post(release, compareUrl);
    assert.equal(comparison.status, 200);
    const compared = await comparison.text();
    const cliResult = invoke(['system', 'release-compare', '-'], release, engineEnv);
    assert.equal(cliResult.status, 0, cliResult.stderr);
    assert.equal(cliResult.stdout, compared + '\n');
    const record = JSON.parse(compared);
    assert.equal(record.decision, 'pass');
    assert.deepEqual(record.calibration, [{ ...releasePlan.calibration[0], decision: 'pass' }]);
    assert.doesNotMatch(compared, /reviewer-a|holdout_rows|PRIVATE_INPUT_FIXTURE/);
    const expectedPlanFingerprint = JSON.parse(invoke(['system', 'release-plan', '-'], releasePlan).stdout).planFingerprint;
    const replay = { record, expectedPlanFingerprint, sources, calibration: release.calibration };
    const verification = await post(replay, '/v1/system-runs/release/verify');
    assert.equal(verification.status, 200);
    assert.equal((await verification.json()).fingerprint, record.fingerprint);
    assert.equal((await post({ ...replay, calibration: {} }, '/v1/system-runs/release/verify')).status, 422);
    t.diagnostic(`Synthetic calibrated release ${record.fingerprint}`);

    const missing = await (await post({ plan: releasePlan, sources }, compareUrl)).json();
    assert.deepEqual(missing.report.reasons, ['required_calibration_not_passed']);
    assert.equal(missing.decision, 'fail');
    assert.equal(missing.calibration[0].decision, 'missing');
    const failed = engineCommand('qualify', { fit: cascadeFit, fit_fingerprint: cascadeFit.fingerprint,
      holdout_rows: cascadeHoldout.map(amount => reviewed(amount, amount !== 44, cascadeCases)) }, 3);
    const releaseWith = qualification => ({ ...release, plan: { ...releasePlan, calibration: [
      { checkId: check.id, qualificationFingerprint: qualification.fingerprint },
    ] }, calibration: { [check.id]: JSON.stringify(qualification) } });
    const blocked = await (await post(releaseWith(failed), compareUrl)).json();
    assert.equal(blocked.decision, 'fail');
    assert.equal(blocked.calibration[0].decision, 'fail');
    assert.equal(invoke(['system', 'release-compare', '-'], releaseWith(failed), engineEnv).status, 3);
    const edited = { ...qualification, decision: 'fail' };
    assert.equal((await post(releaseWith(edited), compareUrl)).status, 422);
    assert.equal((await post(releaseWith(result), compareUrl)).status, 422);
    const reused = await (await post(request(5, 44))).json();
    assert.equal((await post({ ...release, plan: { ...releasePlan, cases: [manifestEntry(confident, reused)] },
      sources: { baseline: [confident], candidate: [reused] } }, compareUrl)).status, 422);
  });
