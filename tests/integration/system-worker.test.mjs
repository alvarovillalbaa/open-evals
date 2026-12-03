import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadSystemRegistry, runSystemEngine, SYSTEM_ARTIFACT_BYTES } from '../../apps/cli/src/system/registry.mjs';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { openSystemStudyJournal } from '../../apps/cli/src/system/study-journal.mjs';
import { probeSystemSuites } from '../../apps/cli/src/system/suite-probe.mjs';
import { stableHash } from '../../packages/core/src/hash.ts';
import { compareSystemSuiteLatency } from '../../packages/core/src/system-suite-batch.ts';
import { collectSystemRepeatability, collectSystemStudy, countSystemJudgments, prepareSystemRepeatability, readSystemPlan,
  replaySystemArtifact, runSystemArtifact, systemBindingReference, systemRepeatabilityTrial } from '../../packages/core/src/system-run.ts';
import { verifySystemWorkerResponse } from '../../packages/core/src/workspace-system-run.ts';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const core = new URL('../../packages/core/src/system-run.ts', import.meta.url).href;
const adapters = new URL('../../packages/adapters/src/openai-decisions.ts', import.meta.url).href;
const token = 'a-local-test-token-that-is-not-a-credential';
const auth = { Authorization: `Bearer ${token}` };
const runs = '/v1/system-runs';
const post = (origin, path, value, headers = auth) => fetch(origin + path, { method: 'POST',
  body: typeof value === 'string' ? value : JSON.stringify(value),
  headers: { 'Content-Type': 'application/json', ...headers }, signal: AbortSignal.timeout(5000) });
const run = (args, input, env = {}) => spawnSync(process.execPath, [cli, 'system', ...args], {
  input, encoding: 'utf8', timeout: 8000, env,
});
const digest = value => createHash('sha256').update(value).digest('hex');

test('recovers a paired study after losing its HTTP response and restarting the worker', { timeout: 12000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-study-journal-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const publicDirectory = join(directory, 'public');
  await mkdir(publicDirectory, { mode: 0o755 });
  await assert.rejects(openSystemStudyJournal(publicDirectory, SYSTEM_ARTIFACT_BYTES), /private directory/);
  const graph = readSystemPlan({ schema: 'open-evals-system-plan-v2', id: 'journal-fixture', concurrency: 1,
    nodes: [{ id: 'target', kind: 'llm', adapter: 'fixture', provider: 'fixture', model: 'fixture',
      instructions: 'Return approved.', dependsOn: [], reads: [], receiveInput: true, output: { type: 'string' } }],
    outputs: ['target'], checks: [{ id: 'result', kind: 'equals', severity: 'required',
      source: { kind: 'node_output', node: 'target', path: [] }, expected: 'approved' }] });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const calls = [];
  const bindings = ['baseline', 'candidate'].map((arm, index) => {
    const reference = systemBindingReference(graph, String(index + 1).repeat(64));
    return { plan: graph, reference, async driver({ node }) {
      calls.push(arm);
      if (calls.length === 1) {
        entered.resolve();
        await release.promise;
      }
      return { adapter: node.adapter, provider: node.provider, model: node.model,
        requestId: `journal-${arm}`, output: 'approved' };
    } };
  });
  const registry = {
    list: () => bindings.map(({ reference }) => reference),
    get: (id, pin) => bindings.find(({ reference }) => reference.systemId === id && reference.bindingFingerprint === pin),
  };
  async function start(enabled) {
    const studyJournal = enabled ? await openSystemStudyJournal(directory, SYSTEM_ARTIFACT_BYTES) : undefined;
    const server = createSystemWorker({ token, registry, studyJournal, maxActiveRuns: 2 });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const close = async () => {
      if (!server.listening) return;
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    };
    t.after(close);
    return { server, close, origin: `http://127.0.0.1:${server.address().port}` };
  }
  const base = runs + '/study';
  const key = digest('first reserved step');
  const keyed = { ...auth, 'Idempotency-Key': key };
  const plan = { schema: 'open-evals-system-study-plan-v1', systemId: graph.id,
    baselineBindingFingerprint: bindings[0].reference.bindingFingerprint,
    candidateBindingFingerprint: bindings[1].reference.bindingFingerprint,
    absoluteThreshold: 100, maximumRegression: 0, maximumInvocations: 4,
    cases: [{ caseId: 'first', input: {} }, { caseId: 'second', input: {} }] };
  const disabled = await start(false);
  const planResponse = await post(disabled.origin, base + '/plan', plan);
  const { studyFingerprint, error } = await planResponse.json();
  assert.equal(planResponse.status, 200, error);
  assert.match(studyFingerprint, /^[a-f0-9]{64}$/);
  const body = JSON.stringify({ plan, expectedStudyFingerprint: studyFingerprint, maxSteps: 1 });
  assert.equal((await post(disabled.origin, base + '/run', body, keyed)).status, 503);
  assert.equal((await post(disabled.origin, base + '/recover', body, keyed)).status, 404);
  await disabled.close();

  const initial = await start(true);
  assert.equal((await post(initial.origin, base + '/recover', body, keyed)).status, 404);
  assert.equal((await post(initial.origin, base + '/recover', body)).status, 422);
  assert.equal((await post(initial.origin, base + '/recover', body, { 'Idempotency-Key': key })).status, 401);
  const disconnected = Promise.withResolvers();
  initial.server.once('request', (_, response) => response.once('close', disconnected.resolve));
  const request = httpRequest(initial.origin + base + '/run', { method: 'POST', headers: {
    ...keyed, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
  } });
  request.on('error', () => {});
  request.end(body);
  await Promise.race([entered.promise, delay(2000, null, { ref: false }).then(() => assert.fail('first adapter did not start'))]);
  const competing = await post(initial.origin, base + '/run', body, keyed);
  assert.equal(competing.status, 409);
  assert.equal((await competing.json()).error, 'system_study_outcome_unavailable');
  request.destroy();
  await disconnected.promise;
  release.resolve();
  let recovered;
  for (let index = 0; index < 25; index++) {
    recovered = await post(initial.origin, base + '/recover', body, keyed);
    if (recovered.status !== 409) break;
    await recovered.arrayBuffer();
    await delay(10);
  }
  assert.equal(recovered.status, 200);
  const result = await recovered.text();
  const checkpoint = JSON.parse(result);
  assert.equal(checkpoint.completedSteps, 1);
  assert.deepEqual(calls, ['baseline', 'candidate']);
  for (const suffix of ['.claim', '.result.json']) {
    assert.equal((await stat(join(directory, key + suffix))).mode & 0o777, 0o600);
  }
  await initial.close();

  const restarted = await start(true);
  for (const route of ['/recover', '/run']) {
    const response = await post(restarted.origin, base + route, body, keyed);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), result);
  }
  const changed = await post(restarted.origin, base + '/run', body + '\n', keyed);
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).error, 'system_study_idempotency_conflict');
  const interruptedKey = digest('reserved step without evidence');
  await writeFile(join(directory, interruptedKey + '.claim'), digest(body), { mode: 0o600 });
  const interrupted = await post(restarted.origin, base + '/run', body, { ...auth, 'Idempotency-Key': interruptedKey });
  assert.equal(interrupted.status, 409);
  assert.deepEqual(calls, ['baseline', 'candidate']);
  const replay = run(['study-checkpoint-verify', '-'], JSON.stringify({ plan, expectedStudyFingerprint: studyFingerprint,
    record: checkpoint, expectedFingerprint: checkpoint.fingerprint }));
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).fingerprint, checkpoint.fingerprint);
  const filename = join(directory, key + '.result.json');
  const receipt = JSON.parse(await readFile(filename));
  receipt.artifactJson += '\n';
  await writeFile(filename, JSON.stringify(receipt));
  const damaged = await post(restarted.origin, base + '/run', body, keyed);
  assert.equal(damaged.status, 500);
  assert.equal((await damaged.json()).error, 'invalid_system_study_journal_receipt');
  assert.deepEqual(calls, ['baseline', 'candidate']);
});

function aggregationPolicy() {
  return {
    row: { reducer: 'weighted_mean', threshold: 100 },
    task: { reducer: 'min', threshold: 100 },
    dataset: { reducer: 'pass_rate' },
    agent: { reducer: 'weighted_mean', weights: { benchmark: 1 } },
    cross_agent: { reducer: 'lower_confidence_bound', confidence: 0.95 },
  };
}

function verifyTerminalSystemAlert({ envelope, target, kind, trigger, releaseId }) {
  const project = new URL('../../python/open_evals_engine/', import.meta.url);
  const pythonPath = ['src', 'tests'].map(folder => fileURLToPath(new URL(folder, project))).join(delimiter);
  const result = spawnSync(process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12', ['-B', '-c', `
import json, sys
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from open_evals_engine.artifacts import ArtifactError
from open_evals_engine.comparison.release_evidence import check_release_evidence
from open_evals_engine.comparison.release_terminal import seal_terminal_release, commit_terminal_release
from open_evals_engine.comparison.release_alert_review import review_release_alerts
from test_release_evidence import CLI, add_system_evidence, alert_input, mixed_fixture, replace_pair_source
from test_gym_episode import ENVIRONMENTS
from open_evals_engine.gym_episode import GymEpisodeRunner
from test_release_sources import digest
from test_release_terminal_api import TerminalReleaseWorkerTests

fixture = json.load(sys.stdin)
comparison = fixture["envelope"]
report = comparison["record"]
target = fixture["target"]
draft, evidence = mixed_fixture(case_limit=0.25)
add_system_evidence(draft, evidence, target, fixture["kind"], report,
                    comparison["expectedPlanFingerprint"], comparison["sources"])
options = dict(load_gym_runner=lambda: GymEpisodeRunner(ENVIRONMENTS), system_verifier=CLI)
checked = check_release_evidence(evidence, **options)
assert checked["comparisons"][target] == {
    "kind": fixture["kind"], "source_fingerprint": report["fingerprint"], "decision": "fail",
}
if fixture["kind"] == "system-study":
    worker = TerminalReleaseWorkerTests()
    worker.setUp()
    try:
        with worker.worker(configured=False, gym_registry="test_gym_episode", system_verifier=CLI) as request:
            assert request("release/evidence/check", evidence, authorized=False)[0] == 401
            assert request("release/evidence/check", evidence) == (200, checked)
    finally:
        worker.doCleanups()
    overlapping = deepcopy(evidence)
    overlapping["calibrations"]["judge-a"] = replace_pair_source(
        overlapping["calibrations"]["judge-a"], comparison["sources"]["study"]["fingerprint"]
    )
    try:
        check_release_evidence(overlapping, **options)
    except ArtifactError as exc:
        assert str(exc) == "calibration_release_cohort_overlap"
    else:
        raise AssertionError("The paired study cannot also calibrate its release judge")
policy = alert_input(evidence, report=checked)["policy"]
archive = seal_terminal_release({"release_id": fixture["releaseId"], "observed_at_ms": 1790000000000,
                                 "policy_fingerprint": digest(policy), "evidence": evidence}, **options)
assert archive["report"]["decision"] == "fail"
with TemporaryDirectory(prefix="release-system-alert-fixture-") as directory:
    root = Path(directory)
    result = commit_terminal_release(archive, expected_fingerprint=archive["fingerprint"],
                                     root=root, policy=policy, **options)
    signals = result["entry"]["receipt"]["signals"]
    assert len(signals) == 1 and signals[0]["trigger"] == fixture["trigger"] and signals[0]["metrics"] == {}
    review = review_release_alerts({"after_sequence": 0, "limit": 1}, root=root, policy=policy)
    assert review["alerts"][0]["signal"] == signals[0]
    print(json.dumps({"plan": report["planFingerprint"], "comparison": report["fingerprint"],
                      "terminal": archive["fingerprint"], "trigger": signals[0]["trigger"]}))
`], { input: JSON.stringify({ envelope, target, kind, trigger, releaseId }), env: { ...process.env, PYTHONPATH: pythonPath },
    encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr || result.error);
  return result.stdout.trim();
}

async function fixture(t, { release = false, quorum = false, fallback = false, metered = false,
  usageVariants = false, pricedCandidate = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-system-worker-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const module = join(directory, 'driver.mjs');
  const registryPath = join(directory, 'registry.json');
  const variantUsage = `, ...(() => {
        const candidate = node.instructions === 'Candidate fixture';
        if (candidate && received.variant === 'metered-missing') return {};
        const variations = { 'metered-growth': 9, 'metered-saving': 1 };
        return { usage: { inputTokens: candidate ? variations[received.variant] ?? 5 : 5, outputTokens: 2 } };
      })()`;
  const source = `
    import { projectSystemToolTrace } from ${JSON.stringify(core)};
    import { openAIDecisionsSystemJudge } from ${JSON.stringify(adapters)};
    if (process.env.SYSTEM_TEST_FORBID_LOAD) throw new Error('This command must not import the driver');
    export async function runSystemNode({node, evidence}) {
      const { adapter, provider, model, id } = node;
      if (id === 'extract' && evidence.input.abort) throw new Error('Simulated provider unavailable');
      const received = id === 'extract' ? evidence.input : evidence.dependencies[0].output;
      const output = { amount: received.amount };
      if (received.variant) output.variant = received.variant;
      if (node.instructions === 'Candidate fixture') {
        if (received.variant === 'regression') output.amount = 44;
        if (received.variant === 'improvement') output.amount = 40;
      }
      const toolTrace = node.toolEvidence ? projectSystemToolTrace(node, { complete: true, calls: [
        { id: 'lookup-1', tool: 'lookup', arguments: { amount: output.amount === 42 ? 41 : output.amount,
          debug: 'unapproved fixture argument' } },
      ] }) : undefined;
      return { adapter, provider, model, requestId: 'receipt-' + id, output, ...(toolTrace ? {toolTrace} : {})${usageVariants
        ? variantUsage : metered
        ? ", ...(id === 'extract' && received.variant === 'missing-target' ? {} : { usage: { inputTokens: 5, outputTokens: 2 } })"
        : ''} };
    }
    const decisions = openAIDecisionsSystemJudge({ adapter: 'fixture-decisions', key: 'fixture-key',
      async transport(url, options) {
        const { model, input, questions } = JSON.parse(options.body);
        const { evidence, councilVotes, councilQuorum } = JSON.parse(input);
        const adjudicating = model === 'fixture-decisions-arbiter';
        if ((!adjudicating && model !== 'fixture-decisions-model') || evidence.length !== 1 || evidence[0].id !== 'amount' ||
            questions[1].name !== 'supporting_evidence' || questions[1].choices[0].value !== 'evidence_1') {
          throw new Error('Unexpected Decisions evidence');
        }
        const amount = evidence[0].value;
        if (adjudicating) {
          const members = amount === 41 ? 'center,right' : 'left,center,right';
          const abstained = amount === 41 ? 'left' : '';
          if (councilVotes?.map(vote => vote.memberId).join(',') !== members ||
              councilQuorum?.minimumScored !== 2 || councilQuorum.abstainedMemberIds.join(',') !== abstained ||
              !questions[0].instructions.includes('abstentions carry no verdict')) throw new Error('Incorrect quorum handoff');
        } else if (councilVotes || councilQuorum) throw new Error('A member cannot read any votes');
        const probability = adjudicating || amount === 40 || amount === 45 ? 0.98 : amount === 44 ? 0.02 : 0.68;
        return Response.json({ model, answers: [
          amount === 42 ? { type: 'refusal', name: 'all_criteria_met' }
            : { type: 'predicate', name: 'all_criteria_met', probability },
          { type: 'choice', name: 'supporting_evidence', choice: amount === 43 ? 'no_supported_finding' : 'evidence_1', confidence: 0.99 },
        ], usage: { input_tokens: 12, output_tokens: 2 } }, { headers: {
          'x-request-id': adjudicating ? 'fixture-decisions-adjudicator' : 'fixture-decisions' } });
      },
    });
    export const judgeSystemEvidence = process.env.SYSTEM_TEST_NO_JUDGE ? undefined : async request => {
      const { judge, rubric, evidence, council } = request;
      if (judge.provider === 'openai-decisions') return decisions(request);
      if (rubric !== 'The amount should match the approved control.' || evidence.length !== 1 || evidence[0].id !== 'amount') {
        throw new Error('Unexpected semantic evidence');
      }
      const value = evidence[0].value;
      if (council?.phase === 'adjudicator' && council.votes.map(vote => vote.memberId).join(',') !== 'left,right') {
        throw new Error('Adjudication did not receive the planned members');
      }
      const member = council?.phase === 'member' ? council.memberId : undefined;
      return { ...judge, requestId: 'fixture-semantic' + (member ? '-' + member : ''),
        score: member === 'right' || value !== 40 ? 60 : 95,
        rationale: 'Compared the selected amount.', citations: [{ evidenceId: 'amount',
          quote: member === 'center' && value === 45 ? 'unsupported citation' : String(value) }]${metered
            ? ', ...(value === 44 ? {} : { usage: { inputTokens: 3, outputTokens: 1 } })'
            : ''} };
    };
  `;
  const node = (id, kind, dependsOn = []) => ({ id, kind, adapter: `fixture-${kind}`, provider: 'fixture-provider',
    model: `fixture-${kind}-model`, instructions: `Run ${id}`, dependsOn, reads: dependsOn, receiveInput: id === 'extract',
    output: { type: 'object', required: { amount: 'number' } } });
  const base = { schema: 'open-evals-system-plan-v2', id: 'check-amount', concurrency: 2,
    nodes: [node('extract', 'llm'), node('approve', 'agent', ['extract'])], outputs: ['approve'] };
  const plans = [40, 41].map(expected => ({ ...base, checks: [
    { id: 'check-handoff', kind: 'equals', severity: 'required',
      source: { kind: 'handoff', from: 'extract', to: 'approve', path: ['amount'] }, expected },
  ] }));
  plans.push({ ...base, schema: 'open-evals-system-plan-v3', nodes: [base.nodes[0],
    { ...base.nodes[1], toolEvidence: { argumentPaths: [{ tool: 'lookup', paths: [['amount']] }] } }], checks: [
    { id: 'use-handoff-amount', kind: 'same_value', severity: 'required',
      source: { kind: 'tool_argument', node: 'approve', tool: 'lookup', occurrence: 1, path: ['amount'] },
      reference: { kind: 'handoff', from: 'extract', to: 'approve', path: ['amount'] } },
  ] });
  plans.push({ ...base, schema: 'open-evals-system-plan-v4', checks: [
    { id: 'semantic-control', kind: 'semantic', severity: 'required', minimumScore: 80,
      rubric: 'The amount should match the approved control.',
      judge: { adapter: 'fixture-semantic', provider: 'fixture-provider', model: 'fixture-qualitative' },
      evidence: [{ id: 'amount', source: { kind: 'node_output', node: 'approve', path: ['amount'] } }] },
  ] });
  const semantic = plans.at(-1);
  plans.push({ ...semantic, schema: 'open-evals-system-plan-v5', checks: [{
    ...semantic.checks[0], council: [
      { ...semantic.checks[0].judge, id: 'left', model: 'fixture-judge-left' },
      { ...semantic.checks[0].judge, id: 'right', model: 'fixture-judge-right' },
    ],
  }] });
  const council = plans.at(-1);
  plans.push({ ...council, schema: 'open-evals-system-plan-v6', checks: [{
    ...council.checks[0], council: [
      { id: 'left', adapter: 'fixture-decisions', provider: 'openai-decisions', model: 'fixture-decisions-model', minimumConfidence: 0.9 },
      council.checks[0].council[1],
    ],
  }] });
  if (quorum) {
    const previous = plans.at(-1);
    const [left, right] = previous.checks[0].council;
    const check = { ...previous.checks[0], judge: { adapter: left.adapter, provider: left.provider,
      model: 'fixture-decisions-arbiter', minimumConfidence: left.minimumConfidence },
      council: [left, { ...right, id: 'center', model: 'fixture-judge-center' }, right], councilQuorum: 2 };
    const quorumPlan = { ...previous, schema: 'open-evals-system-plan-v7', concurrency: 3, checks: [check] };
    plans.push(quorumPlan, { ...quorumPlan, checks: [{ ...check, councilQuorum: 3 }] });
  }
  if (release) {
    const baseline = plans.at(-1);
    const candidate = { ...baseline, nodes: [baseline.nodes[0], { ...baseline.nodes[1], instructions: 'Candidate fixture' }] };
    plans.push(candidate, { ...candidate, checks: [{ ...candidate.checks[0], minimumScore: 90 }] });
    const single = { ...semantic, id: 'single-agent', nodes: [{ ...base.nodes[0], kind: 'agent' }], outputs: ['extract'],
      checks: [{ ...semantic.checks[0], evidence: [{ id: 'amount', source: { kind: 'node_output', node: 'extract', path: ['amount'] } }] }],
    };
    plans.push(single, { ...single, nodes: [{ ...single.nodes[0], instructions: 'Candidate fixture' }] });
    if (pricedCandidate) plans.push({ ...single, nodes: [{ ...single.nodes[0], model: 'fixture-premium-model' }] });
  }
  if (fallback) {
    const { id, ...decisionsJudge } = plans[5].checks[0].council[0];
    const check = semantic.checks[0];
    plans.push({ ...semantic, schema: 'open-evals-system-plan-v8',
      checks: [{ ...check, judge: decisionsJudge, fallbackJudge: check.judge }] });
  }
  await writeFile(module, source);
  await writeFile(registryPath, JSON.stringify({ schema: 'open-evals-system-registry-v1',
    systems: plans.map(plan => ({ plan, driver: { module: 'driver.mjs', sha256: digest(source) } })),
  }));
  const list = run(['list', '--registry', registryPath], undefined, { SYSTEM_TEST_FORBID_LOAD: '1' });
  assert.equal(list.status, 0, list.stderr);
  const { systems } = JSON.parse(list.stdout);
  const request = { systemId: 'check-amount', bindingFingerprint: systems[0].bindingFingerprint,
    caseId: 'fixture-amount-01', input: { amount: 40 } };
  return { directory, module, registryPath, systems, request };
}

test('the attested package seals runtime identity into graph artifacts across CLI, HTTP and suite replay', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-provenance-'));
  const archive = join(directory, 'workers.tar.gz');
  const exporter = fileURLToPath(new URL('../../scripts/export-worker-source.py', import.meta.url));
  let worker, closed;
  try {
    const python = process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12';
    const exported = spawnSync(python, [exporter, '--out', archive], { encoding: 'utf8' });
    assert.equal(exported.status, 0, exported.stderr || exported.error);
    const extracted = spawnSync('tar', ['-xzf', archive, '-C', directory], { encoding: 'utf8' });
    assert.equal(extracted.status, 0, extracted.stderr);
    const root = join(directory, 'open-evals-workers');
    const cli = join(root, 'apps/cli/bin/open-evals.mjs');
    const registryExample = join(root, 'apps/cli/examples/system-suite-probe');
    const registryPath = join(directory, 'study-registry.json');
    const manifestExample = JSON.parse(await readFile(join(registryExample, 'registry.json'), 'utf8'));
    const baseline = manifestExample.systems[0];
    const candidate = structuredClone(baseline);
    candidate.plan.nodes[0].instructions += ' Candidate revision.';
    manifestExample.systems.push(candidate);
    await writeFile(join(directory, baseline.driver.module), await readFile(join(registryExample, baseline.driver.module)));
    await writeFile(registryPath, JSON.stringify(manifestExample));
    const manifest = await readFile(join(root, 'SHA256SUMS'));
    const manifestSha256 = digest(manifest);
    const pin = ['--worker-source-sha256', manifestSha256];
    const env = { OPEN_EVALS_SYSTEM_TOKEN: token, OPEN_EVALS_PYTHON: python, PATH: process.env.PATH,
      PYTHONPATH: join(root, 'python/open_evals_engine/src'), PYTHONDONTWRITEBYTECODE: '1' };
    const journal = join(directory, 'study-journal');
    await mkdir(journal, { mode: 0o700 });
    async function launch() {
      worker = spawn(process.execPath,
        [cli, 'system', 'serve', '--registry', registryPath, '--study-journal', journal, '--port', '0', ...pin],
        { env, stdio: ['ignore', 'pipe', 'pipe'] });
      closed = once(worker, 'close');
      let stderr = '';
      worker.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const stdout = createInterface({ input: worker.stdout });
      const [line] = await Promise.race([
        once(stdout, 'line', { signal: AbortSignal.timeout(8000) }),
        closed.then(() => { throw new Error(stderr || 'Worker exited before listening'); }),
      ]);
      assert.match(line, /listening on 127\.0\.0\.1:\d+$/);
      return 'http://' + line.split(' ').at(-1);
    }
    const origin = await launch();
    const identity = await fetch(origin + '/v1/runtime-identity', { headers: auth, signal: AbortSignal.timeout(5000) });
    assert.equal(identity.status, 200);
    const runtime = await identity.json();
    assert.equal(runtime.sourceManifestSha256, manifestSha256);
    const planList = await fetch(origin + '/v1/system-plans', { headers: auth, signal: AbortSignal.timeout(5000) });
    assert.equal(planList.status, 200);
    const { systems: [{ systemId, bindingFingerprint }, alternative] } = await planList.json();
    const request = { systemId, bindingFingerprint, caseId: 'source-fixture', input: { topic: 'arrival', urgent: true } };
    const withPin = (payload, expectedSourceManifestSha256 = manifestSha256) => ({
      schema: 'open-evals-system-pinned-request-v1', expectedSourceManifestSha256, payload,
    });
    const wrongSource = (manifestSha256[0] === '0' ? '1' : '0') + manifestSha256.slice(1);
    for (const [path, payload] of [[runs, request], [runs + '/batch', { cases: [request] }]]) {
      const wrong = await post(origin, path, withPin(payload, wrongSource));
      assert.equal(wrong.status, 409);
      assert.deepEqual(await wrong.json(), { error: 'system_worker_source_pin_mismatch' });
      const invalid = await post(origin, path, withPin(payload, 'invalid'));
      assert.equal(invalid.status, 422);
      assert.deepEqual(await invalid.json(), { error: 'invalid_system_worker_source_pin' });
    }
    const response = await post(origin, runs, withPin(request));
    assert.equal(response.status, 200);
    const artifact = verifySystemWorkerResponse(await response.text(), request);
    assert.equal(artifact.schema, 'open-evals-system-artifact-v3');
    assert.deepEqual(artifact.runtime, runtime);
    assert.equal(artifact.decision, 'pass');

    const execute = (args, input) => spawnSync(process.execPath, [cli, 'system', ...args], {
      env, encoding: 'utf8', input: JSON.stringify(input), timeout: 8000,
    });
    const studyPlan = {
      schema: 'open-evals-system-study-plan-v1', systemId, baselineBindingFingerprint: bindingFingerprint,
      candidateBindingFingerprint: alternative.bindingFingerprint, absoluteThreshold: 100, maximumRegression: 0,
      maximumInvocations: 12, cases: [{ caseId: request.caseId, input: request.input },
        { caseId: 'second-case', input: request.input }],
    };
    const studySeal = await post(origin, runs + '/study/plan', studyPlan);
    assert.equal(studySeal.status, 200);
    const { studyFingerprint } = await studySeal.json();
    const study = { plan: studyPlan, expectedStudyFingerprint: studyFingerprint };
    for (const path of ['/study/preflight', '/study/run']) {
      const wrong = await post(origin, runs + path, withPin(study, wrongSource));
      assert.equal(wrong.status, 409);
      assert.deepEqual(await wrong.json(), { error: 'system_worker_source_pin_mismatch' });
    }
    const preflight = await post(origin, runs + '/study/preflight', withPin(study));
    assert.equal(preflight.status, 200);
    const receipt = await preflight.json();
    assert.deepEqual(receipt.runtimeIdentity, runtime);
    assert.equal(receipt.invocationLimit, 12);
    const localPreflight = execute(['study-preflight', '-', '--registry', registryPath, ...pin], study);
    assert.equal(localPreflight.status, 0, localPreflight.stderr);
    assert.deepEqual(JSON.parse(localPreflight.stdout), receipt);
    const studyBody = JSON.stringify(withPin(study));
    const studyAuth = { ...auth, 'Idempotency-Key': digest('attested portable study') };
    const studyRun = await post(origin, runs + '/study/run', studyBody, studyAuth);
    assert.equal(studyRun.status, 200);
    const studyBytes = await studyRun.text();
    const studyRecord = JSON.parse(studyBytes);
    assert.equal(studyRecord.invocationLimit, receipt.invocationLimit);
    assert.deepEqual(studyRecord.sources.baseline[0].runtime, runtime);
    assert.deepEqual(studyRecord.sources.candidate[0].runtime, runtime);

    const checkpointFile = join(directory, 'study-checkpoint.json');
    const step = execute(['study-run', '-', '--registry', registryPath, '--out', checkpointFile, ...pin],
      { ...study, maxSteps: 1 });
    assert.equal(step.status, 0, step.stderr);
    const checkpoint = JSON.parse(await readFile(checkpointFile, 'utf8'));
    assert.equal(checkpoint.schema, 'open-evals-system-study-checkpoint-v1');
    assert.equal(checkpoint.completedSteps, 1);
    const resume = { record: checkpoint, expectedFingerprint: checkpoint.fingerprint };
    const archived = execute(['study-checkpoint-verify', '-'], { ...study, ...resume });
    assert.equal(archived.status, 0, archived.stderr);
    const verifiedCheckpoint = await post(origin, runs + '/study/checkpoint/verify', { ...study, ...resume });
    assert.equal(verifiedCheckpoint.status, 200);
    assert.deepEqual(await verifiedCheckpoint.json(), JSON.parse(archived.stdout));
    const unattested = execute(['study-run', '-', '--registry', registryPath], { ...study, resume });
    assert.equal(unattested.status, 2, unattested.stderr);
    assert.match(unattested.stderr, /system_study_checkpoint_runtime_mismatch/);
    const next = await post(origin, runs + '/study/preflight', withPin({ ...study, resume }));
    assert.equal(next.status, 200);
    const projection = await next.json();
    assert.equal(projection.completedSteps, 1);
    assert.equal(projection.newSteps, 1);
    const resumed = await post(origin, runs + '/study/run', withPin({ ...study, resume }));
    assert.equal(resumed.status, 200);
    assert.equal(await resumed.text(), studyBytes);

    const local = execute(['run', '-', '--registry', registryPath, ...pin], request);
    assert.equal(local.status, 0, local.stderr);
    assert.deepEqual(JSON.parse(local.stdout), artifact);
    const verifyArgs = ['verify', '-', '--fingerprint', artifact.fingerprint, ...pin];
    const verified = execute(verifyArgs, artifact);
    assert.equal(verified.status, 0, verified.stderr);
    const attestation = JSON.parse(verified.stdout);
    assert.deepEqual(attestation, { verified: true, bindingFingerprint, decision: 'pass', fingerprint: artifact.fingerprint, runtime });
    assert.deepEqual(await (await post(origin, runs + '/verify', artifact)).json(), attestation);

    const cases = [request, { ...request, caseId: 'source-fixture-batch' }];
    const batch = await post(origin, runs + '/batch', withPin({ cases }));
    assert.equal(batch.status, 200);
    const records = (await batch.text()).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(records.length, cases.length);
    for (const { index, artifactJson } of records) {
      assert.deepEqual(verifySystemWorkerResponse(artifactJson, cases[index]).runtime, runtime);
    }
    const observedSuiteCases = new Set();
    const suite = await probeSystemSuites(async (path, stage, body, expectedStatus = 200) => {
      const response = await post(origin, path, body);
      assert.equal(response.status, expectedStatus, stage);
      const value = await response.json();
      for (const source of value.sources ?? []) {
        assert.deepEqual(source.runtime, runtime);
        observedSuiteCases.add(source.request.caseId);
      }
      if (stage === 'suite_probe_checkpoint') {
        const localCheckpoint = execute(['suite-execution-run', '-', '--registry', registryPath, ...pin], body);
        assert.equal(localCheckpoint.status, 0, localCheckpoint.stderr);
        assert.deepEqual(JSON.parse(localCheckpoint.stdout), value);
      }
      return value;
    });
    assert.equal(suite.verified, true);
    assert.deepEqual([...observedSuiteCases].sort(), ['regression-case', 'smoke-case']);

    const forged = { ...artifact, runtime: { ...runtime, nodeVersion: 'v99.0.0' } };
    assert.equal((await post(origin, runs + '/verify', forged)).status, 422);
    const { fingerprint: original, ...body } = forged;
    const resealed = { ...body, fingerprint: digest(JSON.stringify(body)) };
    assert.notEqual(resealed.fingerprint, original);
    assert.match(execute(verifyArgs, resealed).stderr, /system_artifact_fingerprint_mismatch/);
    assert.match(execute(['verify', '-', '--worker-source-sha256', wrongSource], artifact).stderr, /system_artifact_worker_source_mismatch/);
    const legacy = execute(['run', '-', '--registry', registryPath], request);
    assert.equal(legacy.status, 0, legacy.stderr);
    const priorArtifact = JSON.parse(legacy.stdout);
    assert.equal(priorArtifact.schema, 'open-evals-system-artifact-v1');
    assert.equal(execute(['verify', '-', '--fingerprint', priorArtifact.fingerprint], priorArtifact).status, 0);
    assert.match(execute(['verify', '-', ...pin], priorArtifact).stderr, /system_artifact_worker_source_mismatch/);
    const previousPid = worker.pid;
    worker.kill('SIGTERM');
    await closed;
    const restarted = await launch();
    assert.notEqual(worker.pid, previousPid);
    const fromJournal = await post(restarted, runs + '/study/recover', studyBody, studyAuth);
    assert.equal(fromJournal.status, 200);
    assert.equal(await fromJournal.text(), studyBytes);
    t.diagnostic(`Packaged worker ${manifestSha256}, artifact ${artifact.fingerprint}, legacy ${priorArtifact.fingerprint}, suite ${suite.reportFingerprint}`);
  } finally {
    worker?.kill('SIGTERM');
    try {
      if (closed) await closed;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test('registered quorum adjudication replays valid abstentions and blocks invalid receipts', { timeout: 30000 }, async t => {
  const { registryPath, systems, request } = await fixture(t, { quorum: true });
  const registry = await loadSystemRegistry(registryPath);
  const worker = createSystemWorker({ token, registry });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(async () => {
    worker.closeAllConnections();
    await new Promise(resolve => worker.close(resolve));
  });
  const origin = `http://127.0.0.1:${worker.address().port}`;
  const select = (index, amount) => ({ ...request, bindingFingerprint: systems[index].bindingFingerprint,
    input: { amount, privateInput: 'quorum fixture outside the evidence scope' } });
  async function execute(index, amount) {
    const response = await post(origin, runs, select(index, amount));
    assert.equal(response.status, 200);
    return response.json();
  }

  const artifact = await execute(6, 41);
  const judgment = artifact.run.judgments[0];
  assert.equal(artifact.run.schema, 'open-evals-system-run-v7');
  assert.equal(countSystemJudgments(artifact.plan), 4);
  assert.equal(artifact.decision, 'pass');
  assert.equal(judgment.receipt.requestId, 'fixture-decisions-adjudicator');
  assert.deepEqual(judgment.council.votes.map(vote => [vote.memberId, vote.status]), [
    ['left', 'unavailable'], ['center', 'scored'], ['right', 'scored'],
  ]);
  assert.equal(judgment.council.votes[0].receipt.decision.passProbability, 0.68);
  assert.match(judgment.council.handoffHash, /^[a-f0-9]{64}$/);
  const offline = run(['run', '-', '--registry', registryPath], JSON.stringify(select(6, 41)));
  assert.equal(offline.status, 0, offline.stderr);
  assert.equal(offline.stdout, JSON.stringify(artifact) + '\n');
  const restored = run(['verify', '-'], offline.stdout, { SYSTEM_TEST_FORBID_LOAD: '1' });
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(JSON.parse(restored.stdout).fingerprint, artifact.fingerprint);
  const projected = await post(origin, `${runs}/calibration-case`, {
    artifact, fingerprint: artifact.fingerprint, checkId: 'semantic-control', group: 'quorum-fixture',
  });
  assert.equal(projected.status, 200);
  const calibration = await projected.json();
  assert.deepEqual(calibration.evidence.output, [{ id: 'amount', value: 41 }]);
  assert.equal(calibration.observation.score, 0.98);

  const completePanel = await execute(6, 40);
  assert.equal(completePanel.decision, 'pass');
  assert.ok(completePanel.run.judgments[0].council.votes.every(vote => vote.status === 'scored'));
  for (const [binding, amount, unavailable] of [[7, 41, 'decision_abstained'], [6, 42, 'judge_error'], [6, 45, 'invalid_receipt']]) {
    const blocked = await execute(binding, amount);
    const entry = blocked.run.judgments[0];
    assert.equal(blocked.decision, 'fail');
    assert.equal(entry.reason, 'council_unavailable');
    assert.equal(entry.council.votes.filter(vote => vote.status === 'scored').length, 2);
    assert.ok(entry.council.votes.some(vote => vote.reason === unavailable));
    assert.equal(entry.council.handoffHash, undefined);
    assert.equal((await post(origin, `${runs}/verify`, blocked)).status, 200);
  }

  const forged = structuredClone(artifact);
  forged.run.judgments[0].council.handoffHash = '0'.repeat(64);
  const { fingerprint: _oldRun, ...runBody } = forged.run;
  forged.run.fingerprint = digest(JSON.stringify(runBody));
  const { fingerprint: _oldArtifact, ...artifactBody } = forged;
  forged.fingerprint = digest(JSON.stringify(artifactBody));
  assert.equal((await post(origin, `${runs}/verify`, forged)).status, 422);
  for (const value of [1, 4, 2.5]) {
    assert.throws(() => readSystemPlan({ ...artifact.plan, checks: [{ ...artifact.plan.checks[0], councilQuorum: value }] }),
      /quorum must be an integer/);
  }
  assert.throws(() => readSystemPlan({ ...artifact.plan, schema: 'open-evals-system-plan-v6' }));
  t.diagnostic(`quorum artifact ${artifact.fingerprint}`);
});

test('standalone CLI and the self-hosted system worker execute pinned plans and replay portable evidence', { timeout: 30000 }, async t => {
  const { directory, module, registryPath, systems, request } = await fixture(t);
  assert.equal(systems.length, 6);
  assert.notEqual(systems[0].bindingFingerprint, systems[1].bindingFingerprint);
  assert.equal(systems[0].driverSha256, systems[1].driverSha256);

  const cliArtifact = join(directory, 'record.json');
  const outcome = run(['run', '-', '--registry', registryPath, '--out', cliArtifact], JSON.stringify(request));
  assert.equal(outcome.status, 0, outcome.stderr);
  const artifact = JSON.parse(await readFile(cliArtifact, 'utf8'));
  assert.equal(artifact.decision, 'pass');
  assert.equal(artifact.reference.planSha256, artifact.run.planHash);
  const repeatOutput = run(['run', '-', '--registry', registryPath, '--out', cliArtifact], JSON.stringify(request),
    { SYSTEM_TEST_FORBID_LOAD: '1' });
  assert.equal(repeatOutput.status, 1);
  assert.match(repeatOutput.stderr, /new system artifact path/);

  const worker = spawn(process.execPath, [cli, 'system', 'serve', '--registry', registryPath, '--port', '0'], {
    env: { OPEN_EVALS_SYSTEM_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (worker.exitCode === null && worker.signalCode === null) {
      worker.kill();
      await once(worker, 'exit');
    }
  });
  const lines = createInterface({ input: worker.stdout });
  const [startup] = await once(lines, 'line', { signal: AbortSignal.timeout(5000) });
  lines.close();
  const origin = `http://${startup.match(/127\.0\.0\.1:\d+$/)?.[0]}`;
  assert.match(origin, /127\.0\.0\.1:\d+$/);

  assert.equal((await fetch(origin + '/v1/system-plans')).status, 401);
  assert.deepEqual(await (await fetch(origin + '/v1/system-plans', { headers: auth })).json(), { systems });
  assert.equal((await fetch(origin + runs, { headers: auth })).status, 405);
  assert.equal((await post(origin, runs, request, {})).status, 401);
  const reply = await post(origin, runs, request);
  assert.equal(reply.status, 200);
  const received = await reply.text();
  assert.equal(received + '\n', await readFile(cliArtifact, 'utf8'));

  const replay = await post(origin, `${runs}/verify`, received);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { verified: true, decision: 'pass', bindingFingerprint: request.bindingFingerprint,
    fingerprint: artifact.fingerprint });

  const failed = await post(origin, runs, { ...request, bindingFingerprint: systems[1].bindingFingerprint });
  assert.equal(failed.status, 200);
  assert.equal((await failed.json()).decision, 'fail');
  const scoped = { ...request, bindingFingerprint: systems[2].bindingFingerprint };
  const accepted = await post(origin, runs, scoped);
  assert.equal(accepted.status, 200);
  const scopedArtifact = await accepted.json();
  assert.equal(scopedArtifact.decision, 'pass');
  assert.equal(scopedArtifact.run.schema, 'open-evals-system-run-v3');
  assert.doesNotMatch(JSON.stringify(scopedArtifact), /unapproved fixture argument/);
  const mismatchedTool = await post(origin, runs, { ...scoped, input: { amount: 42 } });
  assert.equal(mismatchedTool.status, 200);
  const badArgument = await mismatchedTool.json();
  assert.equal(badArgument.decision, 'fail');
  assert.deepEqual(badArgument.run.outputs, [{ id: 'approve', output: { amount: 42 } }]);
  assert.equal((await post(origin, `${runs}/verify`, scopedArtifact)).status, 200);
  const alteredTool = scopedArtifact.run.events.find(event => event.receipt?.toolTrace);
  alteredTool.receipt.toolTrace.calls[0].arguments[0].value = 41;
  assert.equal((await post(origin, `${runs}/verify`, scopedArtifact)).status, 422);

  const semantic = { ...request, bindingFingerprint: systems[3].bindingFingerprint };
  const missingJudge = run(['run', '-', '--registry', registryPath], JSON.stringify(semantic), { SYSTEM_TEST_NO_JUDGE: '1' });
  assert.equal(missingJudge.status, 1);
  assert.match(missingJudge.stderr, /must export judgeSystemEvidence/);
  const scored = await post(origin, runs, semantic);
  assert.equal(scored.status, 200);
  const judgment = await scored.json();
  assert.equal(judgment.decision, 'pass');
  assert.equal(judgment.run.judgments[0].receipt.score, 95);
  assert.equal((await post(origin, `${runs}/verify`, judgment)).status, 200);
  const below = await post(origin, runs, { ...semantic, input: { amount: 41 } });
  assert.equal((await below.json()).decision, 'fail');
  judgment.run.judgments[0].evidenceHash = 'a'.repeat(64);
  assert.equal((await post(origin, `${runs}/verify`, judgment)).status, 422);

  const council = { ...request, bindingFingerprint: systems[4].bindingFingerprint };
  const councilReply = await post(origin, runs, council);
  assert.equal(councilReply.status, 200);
  const councilBytes = await councilReply.text();
  const panel = JSON.parse(councilBytes);
  assert.equal(panel.decision, 'pass');
  assert.equal(panel.run.schema, 'open-evals-system-run-v5');
  assert.deepEqual(panel.run.judgments[0].council.votes.map(vote => vote.receipt.score), [95, 60]);
  assert.equal(panel.run.judgments[0].receipt.score, 95);
  const liveCli = run(['run', '-', '--registry', registryPath], JSON.stringify(council));
  assert.equal(liveCli.status, 0, liveCli.stderr);
  assert.equal(liveCli.stdout, councilBytes + '\n');
  assert.equal((await post(origin, `${runs}/verify`, panel)).status, 200);
  panel.run.judgments[0].council.votes[0].receipt.score = 80;
  assert.equal((await post(origin, `${runs}/verify`, panel)).status, 422);

  const decisionsCouncil = { ...request, bindingFingerprint: systems[5].bindingFingerprint,
    input: { ...request.input, privateInput: 'excluded from calibration view' } };
  const decisionsReply = await post(origin, runs, decisionsCouncil);
  assert.equal(decisionsReply.status, 200);
  const decisionsBytes = await decisionsReply.text();
  const decisionsPanel = JSON.parse(decisionsBytes);
  assert.equal(decisionsPanel.decision, 'pass');
  assert.equal(decisionsPanel.run.schema, 'open-evals-system-run-v6');
  const decisionVote = decisionsPanel.run.judgments[0].council.votes[0].receipt;
  assert.equal(decisionVote.score, 100);
  assert.deepEqual(decisionVote.decision, { passProbability: 0.98, evidenceConfidence: 0.99, selectedEvidenceId: 'amount' });
  assert.equal(run(['run', '-', '--registry', registryPath], JSON.stringify(decisionsCouncil)).stdout, decisionsBytes + '\n');
  const projectPath = `${runs}/calibration-case`;
  const project = (artifact, fingerprint = artifact.fingerprint) => post(origin, projectPath,
    { artifact, fingerprint, checkId: 'semantic-control', group: 'fixture-household', memberId: 'left' });
  const projection = await project(decisionsPanel);
  assert.equal(projection.status, 200);
  const projected = await projection.text();
  const projectionCli = ['calibration-case', '-', '--fingerprint', decisionsPanel.fingerprint,
    '--check', 'semantic-control', '--group', 'fixture-household', '--member', 'left'];
  const calibrationCase = run(projectionCli, decisionsBytes);
  assert.equal(calibrationCase.status, 0, calibrationCase.stderr);
  assert.equal(calibrationCase.stdout, projected + '\n');
  assert.doesNotMatch(projected, /privateInput|Compared the selected amount/);
  const caseRow = JSON.parse(projected);
  assert.deepEqual(caseRow.evidence.output, [{ id: 'amount', value: 40 }]);
  assert.equal(caseRow.observation.score, 0.98);
  assert.equal(caseRow.source_sha256, decisionsPanel.fingerprint);
  assert.equal((await project(decisionsPanel, 'a'.repeat(64))).status, 422);
  assert.equal((await post(origin, projectPath, { artifact: decisionsPanel }, {})).status, 401);

  const abstentionReply = await post(origin, runs, { ...decisionsCouncil, input: { amount: 41 } });
  assert.equal(abstentionReply.status, 200);
  const abstention = await abstentionReply.json();
  assert.equal(abstention.decision, 'fail');
  const unavailableCouncil = abstention.run.judgments[0];
  assert.equal(unavailableCouncil.reason, 'council_unavailable');
  assert.equal(unavailableCouncil.receipt, undefined);
  assert.equal(unavailableCouncil.council.handoffHash, undefined);
  const [unavailableVote] = unavailableCouncil.council.votes;
  assert.equal(unavailableVote.reason, 'decision_abstained');
  assert.equal(unavailableVote.receipt.decision.passProbability, 0.68);
  assert.equal((await post(origin, `${runs}/verify`, abstention)).status, 200);
  assert.equal((await (await project(abstention)).json()).observation.score, 0.68);
  for (const amount of [42, 43]) {
    const rejected = await post(origin, runs, { ...decisionsCouncil, input: { amount } });
    const rejectedCase = await (await project(await rejected.json())).json();
    assert.deepEqual(rejectedCase.instrument, caseRow.instrument);
    if (amount === 42) assert.equal(rejectedCase.observation, null);
    else assert.equal(rejectedCase.observation.score, null);
  }
  decisionVote.decision.passProbability = 0.68;
  assert.equal((await post(origin, `${runs}/verify`, decisionsPanel)).status, 422);
  assert.equal((await project(decisionsPanel)).status, 422);
  const broken = await post(origin, runs, { ...request, input: { ...request.input, abort: true } });
  assert.equal(broken.status, 200);
  assert.equal((await broken.json()).decision, 'infrastructure_error');
  assert.equal((await post(origin, runs, { ...request, bindingFingerprint: 'a'.repeat(64) })).status, 409);
  assert.equal((await post(origin, runs, { ...request, module: 'caller-supplied' })).status, 422);
  assert.equal((await post(origin, runs, JSON.stringify(request).replace('"amount":40', '"amount":40,"amount":41'))).status, 422);
  assert.equal((await post(origin, runs, { ...request, input: 'a'.repeat(530000) })).status, 413);

  artifact.run.evaluation.checks[0].eventIndices.reverse();
  assert.equal((await post(origin, `${runs}/verify`, artifact)).status, 422);
  await writeFile(module, 'throw new Error("Replay must not load this changed driver");');
  const archived = run(['verify', cliArtifact]);
  assert.equal(archived.status, 0, archived.stderr);
  assert.equal(JSON.parse(archived.stdout).verified, true);
  const councilArchived = run(['verify', '-'], councilBytes);
  assert.equal(councilArchived.status, 0, councilArchived.stderr);
  assert.equal(JSON.parse(councilArchived.stdout).verified, true);
  const decisionsArchived = run(['verify', '-'], decisionsBytes);
  assert.equal(decisionsArchived.status, 0, decisionsArchived.stderr);
  assert.equal(JSON.parse(decisionsArchived.stdout).verified, true);
  const projectedOffline = run(projectionCli, decisionsBytes);
  assert.equal(projectedOffline.stdout, calibrationCase.stdout);
  const improvementPath = '/v1/prompt-improvement/evidence';
  const improvementArtifact = JSON.parse(decisionsBytes);
  const improvementRequest = { artifact: improvementArtifact, fingerprint: improvementArtifact.fingerprint };
  const improvement = run(['improvement-evidence', '-'], JSON.stringify(improvementRequest));
  assert.equal(improvement.status, 0, improvement.stderr);
  const improvementResponse = await post(origin, improvementPath, improvementRequest);
  assert.equal(improvementResponse.status, 200);
  assert.equal(improvementResponse.headers.get('cache-control'), 'no-store');
  assert.equal((await improvementResponse.text()) + '\n', improvement.stdout);
  const summary = JSON.parse(improvement.stdout);
  assert.equal(summary.sourceKind, 'system_run');
  assert.equal(summary.sourceFingerprint, improvementArtifact.fingerprint);
  assert.equal(summary.evidence.passed, true);
  assert.equal(summary.evidence.checks.find(check => check.id === 'semantic-control').score, 95);
  assert.doesNotMatch(improvement.stdout, /privateInput|Compared the selected amount|evidenceHash|citations/);
  assert.equal((await post(origin, improvementPath, { ...improvementRequest, fingerprint: '0'.repeat(64) })).status, 422);
  assert.equal((await post(origin, improvementPath, { artifact: abstention, fingerprint: abstention.fingerprint })).status, 422);
  assert.equal((await post(origin, improvementPath, improvementRequest, {})).status, 401);
  const mismatch = run(['list', '--registry', registryPath]);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /Driver module bytes differ/);
});


test('driver dependency pins bind execution and reject drift before dispatch', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-driver-files-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registryPath = join(directory, 'registry.json');
  const driver = [
    "import { output } from './value.mjs';",
    "if (process.env.SYSTEM_TEST_FORBID_LOAD) throw new Error('Unexpected driver import');",
    "export async function runSystemNode({ node: {adapter, provider, model} }) {",
    "  return { adapter, provider, model, requestId: 'fixture-response', output };",
    "}",
  ].join('\n');
  const original = "export const output = 'original';\n";
  const updated = "export const output = 'updated';\n";
  const config = '{"mode":"fixture"}\n';
  await writeFile(join(directory, 'driver.mjs'), driver);
  await writeFile(join(directory, 'value.mjs'), original);
  await writeFile(join(directory, 'config.json'), config);
  const plan = { schema: 'open-evals-system-plan-v1', id: 'pinned-driver', concurrency: 1, outputs: ['main'], nodes: [{
    id: 'main', kind: 'llm', adapter: 'fixture', provider: 'fixture', model: 'fixture',
    instructions: 'Return the fixture output.', dependsOn: [], reads: [], receiveInput: false, output: { type: 'string' },
  }] };
  const pins = value => [{ path: 'value.mjs', sha256: digest(value) }, { path: 'config.json', sha256: digest(config) }];
  const register = dependencies => writeFile(registryPath, JSON.stringify({ schema: 'open-evals-system-registry-v1', systems: [
    { plan, driver: { module: './driver.mjs', sha256: digest(driver), dependencies } },
  ] }));
  const list = () => run(['list', '--registry', registryPath], undefined, { SYSTEM_TEST_FORBID_LOAD: '1' });
  await register(pins(original));
  const initial = list();
  assert.equal(initial.status, 0, initial.stderr);
  const [before] = JSON.parse(initial.stdout).systems;
  assert.notEqual(before.driverSha256, digest(driver));
  await register(pins(original).toReversed());
  assert.equal(list().stdout, initial.stdout);
  const registry = await loadSystemRegistry(registryPath);
  assert.deepEqual(registry.list(), [before]);

  let dispatches = 0;
  const observed = { list: registry.list, get(...args) {
    const binding = registry.get(...args);
    return { ...binding, driver(request) {
      dispatches++;
      return binding.driver(request);
    } };
  } };
  const server = createSystemWorker({ token, registry: observed });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const request = { systemId: plan.id, bindingFingerprint: before.bindingFingerprint, caseId: 'fixture', input: null };
  const initialRun = await post(origin, runs, request);
  assert.equal(initialRun.status, 200);
  const artifact = await initialRun.json();
  assert.deepEqual(artifact.reference, before);
  assert.equal(artifact.run.outputs[0].output, 'original');
  assert.equal(dispatches, 1);

  await writeFile(join(directory, 'value.mjs'), updated);
  const changed = list();
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /Driver dependency bytes differ/);
  const refused = await post(origin, runs, request);
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: 'system_driver_files_changed' });
  assert.equal(dispatches, 1);
  assert.equal((await post(origin, runs + '/verify', artifact)).status, 200);

  await register(pins(updated));
  const nextList = list();
  assert.equal(nextList.status, 0, nextList.stderr);
  const [after] = JSON.parse(nextList.stdout).systems;
  assert.notEqual(after.driverSha256, before.driverSha256);
  assert.notEqual(after.bindingFingerprint, before.bindingFingerprint);
  assert.equal(after.planSha256, before.planSha256);
  await assert.rejects(loadSystemRegistry(registryPath), /fresh worker process/);
  const nextRun = run(['run', '-', '--registry', registryPath], JSON.stringify({ ...request, bindingFingerprint: after.bindingFingerprint }));
  assert.equal(nextRun.status, 0, nextRun.stderr);
  assert.equal(JSON.parse(nextRun.stdout).run.outputs[0].output, 'updated');
  assert.equal(run(['verify', '-'], JSON.stringify(artifact), { SYSTEM_TEST_FORBID_LOAD: '1' }).status, 0);

  await register([...pins(updated), { path: './value.mjs', sha256: digest(updated) }]);
  assert.match(list().stderr, /Duplicate pinned driver file/);
  await register([{ path: '../value.mjs', sha256: digest(updated) }]);
  assert.match(list().stderr, /inside the registry directory/);
});


test('semantic release comparisons pin an independent judge across target revisions', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-independent-judge-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registryPath = join(directory, 'registry.json');
  const target = value => [
    'if (process.env.SYSTEM_TEST_FORBID_LOAD) throw new Error("The preflight must not import drivers");',
    'export async function runSystemNode({node: {adapter, provider, model}, evidence}) {',
    '  if (evidence.input?.unavailable) throw new Error("Fixture target unavailable");',
    '  return { adapter, provider, model, requestId: "target-fixture", output: ' + value + ' };',
    '}',
  ].join('\n');
  const judge = [
    'if (process.env.SYSTEM_TEST_FORBID_LOAD) throw new Error("The preflight must not import judges");',
    'export async function judgeSystemEvidence({judge: {adapter, provider, model}, evidence}) {',
    '  const item = evidence[0];',
    '  return { adapter, provider, model, requestId: "judge-fixture", score: item.value >= 10 ? 100 : 30,',
    '    rationale: "Applied the configured threshold.", citations: [{evidenceId: item.id, quote: String(item.value)}] };',
    '}',
  ].join('\n');
  const pin = async (module, contents) => {
    await writeFile(join(directory, module), contents);
    return { module, sha256: digest(contents) };
  };
  const [before, after, instrument, alteredInstrument, combined] = await Promise.all([
    pin('before.mjs', target(9)), pin('after.mjs', target(10)), pin('judge.mjs', judge),
    pin('judge-next.mjs', judge + '\n// A distinct judge release.'),
    pin('combined.mjs', target(10) + '\n' + judge),
  ]);
  const plan = {
    schema: 'open-evals-system-plan-v4', id: 'stable-instrument', concurrency: 1,
    nodes: [{ id: 'target', kind: 'llm', adapter: 'fixture', provider: 'fixture', model: 'fixture-target',
      instructions: 'Return a fixture value.', dependsOn: [], reads: [], receiveInput: true, output: { type: 'number' } }],
    outputs: ['target'], checks: [{ id: 'quality', kind: 'semantic', severity: 'required', minimumScore: 80,
      judge: { adapter: 'fixture-judge', provider: 'fixture', model: 'fixture-judge-model' },
      rubric: 'A value of at least ten satisfies the requirement.',
      evidence: [{ id: 'observed-value', source: { kind: 'node_output', node: 'target', path: [] } }] }],
  };
  const systems = [
    { plan, driver: before, judge: instrument },
    { plan, driver: after, judge: instrument },
    { plan, driver: after, judge: alteredInstrument },
    { plan, driver: combined },
  ];
  const register = entries => writeFile(registryPath, JSON.stringify({ schema: 'open-evals-system-registry-v1', systems: entries }));
  await register([{ plan, driver: combined, judge: combined }]);
  await assert.rejects(loadSystemRegistry(registryPath, { loadDrivers: false }), /separate module/);
  await register(systems);
  const registry = await loadSystemRegistry(registryPath);
  const references = registry.list();
  assert.equal(references[0].judgeSha256, instrument.sha256);
  assert.equal(references[1].judgeSha256, instrument.sha256);
  assert.notEqual(references[0].driverSha256, references[1].driverSha256);
  assert.equal(references[0].planSha256, references[1].planSha256);
  assert.notEqual(references[1].bindingFingerprint, references[2].bindingFingerprint);
  const dispatched = [];
  const observedRegistry = { list: registry.list, get(...args) {
    const binding = registry.get(...args);
    return { ...binding, driver(request) {
      dispatched.push([binding.reference.bindingFingerprint, request.evidence.input?.label]);
      return binding.driver(request);
    } };
  } };
  const server = createSystemWorker({ token, registry: observedRegistry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => server.close(done)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const requests = references.map(({ systemId, bindingFingerprint }) => ({ systemId, bindingFingerprint, caseId: 'sample-case', input: null }));
  const records = [];
  for (const request of requests) {
    const executed = await post(origin, runs, request);
    assert.equal(executed.status, 200);
    records.push(await executed.json());
  }
  const [baseline, candidate, changedJudge, legacy] = records;
  assert.equal(baseline.schema, 'open-evals-system-artifact-v2');
  assert.equal(baseline.decision, 'fail');
  assert.equal(candidate.decision, 'pass');
  assert.equal(legacy.schema, 'open-evals-system-artifact-v1');
  const binding = registry.get(plan.id, baseline.reference.bindingFingerprint);
  const attested = await runSystemArtifact(plan, binding.reference.driverSha256, baseline.request, {
    invoke: binding.driver, judge: binding.judge, judgeSha256: binding.reference.judgeSha256,
    runtimeIdentity: { schema: 'open-evals-system-runtime-identity-v1', sourceManifestSha256: 'a'.repeat(64),
      fileCount: 1, nodeVersion: process.version },
  });
  assert.equal(attested.schema, 'open-evals-system-artifact-v3');
  assert.deepEqual(attested.reference, baseline.reference);
  assert.deepEqual(replaySystemArtifact(attested), attested);
  const request = right => ({
    plan: { schema: 'open-evals-system-release-plan-v1', systemId: plan.id,
      baselineBindingFingerprint: baseline.reference.bindingFingerprint,
      candidateBindingFingerprint: right.reference.bindingFingerprint, absoluteThreshold: 100, maximumRegression: 0,
      cases: [{ caseId: baseline.request.caseId, inputHash: baseline.run.inputHash,
        baselineFingerprint: baseline.fingerprint, candidateFingerprint: right.fingerprint }] },
    sources: { baseline: [baseline], candidate: [right] },
  });
  const comparison = await post(origin, runs + '/release/compare', request(candidate));
  assert.equal(comparison.status, 200);
  const report = await comparison.json();
  assert.equal(report.decision, 'pass');
  assert.equal(report.report.delta, 100);
  assert.equal(run(['release-compare', '-'], JSON.stringify(request(candidate))).stdout, JSON.stringify(report) + '\n');
  assert.equal((await post(origin, runs + '/release/verify', { record: report, sources: request(candidate).sources,
    expectedPlanFingerprint: report.planFingerprint })).status, 200);
  assert.equal((await post(origin, runs + '/release/compare', request(changedJudge))).status, 422);
  assert.equal((await post(origin, runs + '/release/compare', request(legacy))).status, 422);
  const study = {
    schema: 'open-evals-system-study-plan-v1', systemId: plan.id,
    baselineBindingFingerprint: baseline.reference.bindingFingerprint,
    candidateBindingFingerprint: candidate.reference.bindingFingerprint,
    absoluteThreshold: 100, maximumRegression: 0, maximumInvocations: 8,
    cases: [{ caseId: 'first', input: { label: 'first' } }, { caseId: 'second', input: { label: 'second' } }],
  };
  async function approveStudy(plan) {
    const planResponse = await post(origin, runs + '/study/plan', plan);
    assert.equal(planResponse.status, 200);
    const { studyFingerprint } = await planResponse.json();
    return { plan, expectedStudyFingerprint: studyFingerprint };
  }
  const approved = await approveStudy(study);
  const offlineSeal = run(['study-plan', '-'], JSON.stringify(study), { SYSTEM_TEST_FORBID_LOAD: '1' });
  assert.equal(offlineSeal.status, 0, offlineSeal.stderr);
  assert.equal(JSON.parse(offlineSeal.stdout).studyFingerprint, approved.expectedStudyFingerprint);
  dispatched.length = 0;
  const preflightPath = runs + '/study/preflight';
  assert.equal((await post(origin, preflightPath, approved, {})).status, 401);
  const preflight = await post(origin, preflightPath, approved);
  assert.equal(preflight.status, 200);
  const preflightBytes = await preflight.text();
  assert.deepEqual(JSON.parse(preflightBytes), {
    schema: 'open-evals-system-study-preflight-v1', studyFingerprint: approved.expectedStudyFingerprint,
    systemId: study.systemId, baselineBindingFingerprint: study.baselineBindingFingerprint,
    candidateBindingFingerprint: study.candidateBindingFingerprint, caseCount: 2, invocationLimit: 8,
    maximumInvocations: 8, calibration: [],
  });
  const preflightFile = join(directory, 'preflight.json');
  const cliPreflight = run(['study-preflight', '-', '--registry', registryPath, '--out', preflightFile],
    JSON.stringify(approved), { SYSTEM_TEST_FORBID_LOAD: '1' });
  assert.equal(cliPreflight.status, 0, cliPreflight.stderr);
  assert.equal(await readFile(preflightFile, 'utf8'), preflightBytes + '\n');

  const budget = await approveStudy({ ...study, maximumInvocations: 7 });
  const wrongJudge = await approveStudy({ ...study, candidateBindingFingerprint: changedJudge.reference.bindingFingerprint });
  const untimed = await approveStudy({ ...study, schema: 'open-evals-system-study-plan-v2',
    latencyLimits: [{ systemId: study.systemId, scope: 'full_case', maximumP95IncreaseMicros: 0 }],
  });
  for (const rejected of [budget, wrongJudge, untimed, { ...approved, expectedStudyFingerprint: 'a'.repeat(64) }]) {
    const rejection = await post(origin, runs + '/study/run', rejected);
    assert.equal(rejection.status, 422);
    const refused = await post(origin, preflightPath, rejected);
    assert.equal(refused.status, rejection.status);
    assert.deepEqual(await refused.json(), await rejection.json());
  }
  const absent = await approveStudy({ ...study, candidateBindingFingerprint: 'f'.repeat(64) });
  const unregistered = await post(origin, preflightPath, absent);
  assert.equal(unregistered.status, 409);
  assert.deepEqual(await unregistered.json(), { error: 'system_binding_not_registered' });
  const rejectedPath = join(directory, 'rejected-preflight.json');
  const rejectedCli = run(['study-preflight', '-', '--registry', registryPath, '--out', rejectedPath], JSON.stringify(budget));
  assert.equal(rejectedCli.status, 2, rejectedCli.stderr);
  await assert.rejects(readFile(rejectedPath), { code: 'ENOENT' });
  assert.deepEqual(dispatched, []);
  const studyResponse = await post(origin, runs + '/study/run', approved);
  assert.equal(studyResponse.status, 200);
  const studyBytes = await studyResponse.text();
  const studyRecord = JSON.parse(studyBytes);
  const { plan: comparisonPlan, sources, invocationLimit, readyForComparison } = studyRecord;
  assert.equal(invocationLimit, 8);
  assert.equal(readyForComparison, true);
  assert.deepEqual(dispatched, [[study.baselineBindingFingerprint, 'first'], [study.candidateBindingFingerprint, 'first'],
    [study.candidateBindingFingerprint, 'second'], [study.baselineBindingFingerprint, 'second']]);
  const cliStudy = run(['study-run', '-', '--registry', registryPath], JSON.stringify(approved));
  assert.equal(cliStudy.status, 0, cliStudy.stderr);
  assert.equal(cliStudy.stdout, studyBytes + '\n');
  const studyVerification = { record: studyRecord, expectedStudyFingerprint: approved.expectedStudyFingerprint };
  const cliVerification = run(['study-verify', '-'], JSON.stringify(studyVerification), { SYSTEM_TEST_FORBID_LOAD: '1' });
  assert.equal(cliVerification.status, 0, cliVerification.stderr);
  const verifiedStudy = await post(origin, runs + '/study/verify', studyVerification);
  assert.equal(verifiedStudy.status, 200);
  assert.equal(cliVerification.stdout, await verifiedStudy.text() + '\n');
  const studyCompare = await post(origin, runs + '/release/compare', { plan: comparisonPlan, sources });
  assert.equal(studyCompare.status, 200);
  const studyComparison = await studyCompare.json();
  assert.equal(studyComparison.report.candidatePassed, 2);
  assert.equal(studyComparison.report.baselinePassed, 0);
  const reorder = structuredClone(studyVerification);
  reorder.record.sources.candidate.reverse();
  assert.equal((await post(origin, runs + '/study/verify', reorder)).status, 422);
  const incomplete = await approveStudy({ ...study, cases: [{ caseId: 'unavailable', input: { unavailable: true } }] });
  const failedStudy = run(['study-run', '-', '--registry', registryPath], JSON.stringify(incomplete));
  assert.equal(failedStudy.status, 3, failedStudy.stderr);
  const failedRecord = JSON.parse(failedStudy.stdout);
  assert.equal(failedRecord.sources.candidate[0].decision, 'infrastructure_error');
  assert.equal(failedRecord.readyForComparison, false);
  assert.equal((await post(origin, runs + '/study/verify', { record: failedRecord,
    expectedStudyFingerprint: incomplete.expectedStudyFingerprint })).status, 200);
  assert.equal((await post(origin, runs + '/release/compare', { plan: failedRecord.plan, sources: failedRecord.sources })).status, 422);
  await t.test('a paired study seals a release failure when execution evidence is unavailable', async sub => {
    assert.equal(failedRecord.sources.baseline[0].decision, 'infrastructure_error');
    const dispatchesBeforeReplay = dispatched.length;
    const runOffline = (operation, body) => run([operation, '-'], JSON.stringify(body), { SYSTEM_TEST_FORBID_LOAD: '1' });
    const summarize = async (record, decision, unavailableCases) => {
      const input = { record, expectedStudyFingerprint: record.studyFingerprint, expectedRecordFingerprint: record.fingerprint };
      assert.equal((await post(origin, runs + '/study/release', input, {})).status, 401);
      const response = await post(origin, runs + '/study/release', input);
      assert.equal(response.status, 200, await response.clone().text());
      const summary = await response.json();
      assert.deepEqual(summary, { schema: 'open-evals-system-study-release-v1', systemId: study.systemId,
        planFingerprint: record.studyFingerprint, studyRecordFingerprint: record.fingerprint,
        decision, unavailableCases, comparisonFingerprint: summary.comparisonFingerprint, fingerprint: summary.fingerprint });
      const command = runOffline('study-release', input);
      assert.equal(command.status, decision === 'pass' ? 0 : 3, command.stderr);
      assert.deepEqual(JSON.parse(command.stdout), summary);
      const envelope = { record: summary, sources: { study: record }, expectedPlanFingerprint: record.studyFingerprint };
      const verified = await post(origin, runs + '/study/release/verify', envelope);
      assert.equal(verified.status, 200);
      const receipt = { verified: true, planFingerprint: summary.planFingerprint, fingerprint: summary.fingerprint, decision };
      assert.deepEqual(await verified.json(), receipt);
      const replayed = runOffline('study-release-verify', envelope);
      assert.equal(replayed.status, 0, replayed.stderr);
      assert.deepEqual(JSON.parse(replayed.stdout), receipt);
      return envelope;
    };
    const passing = await summarize(studyRecord, 'pass', { baseline: 0, candidate: 0 });
    assert.equal(passing.record.comparisonFingerprint, studyComparison.fingerprint);
    const regression = collectSystemStudy({ ...study, baselineBindingFingerprint: study.candidateBindingFingerprint,
      candidateBindingFingerprint: study.baselineBindingFingerprint }, { baseline: sources.candidate, candidate: sources.baseline });
    const scoredFailure = await summarize(regression, 'fail', { baseline: 0, candidate: 0 });
    assert.match(scoredFailure.record.comparisonFingerprint, /^[a-f0-9]{64}$/);
    const blocked = await summarize(failedRecord, 'fail', { baseline: 1, candidate: 1 });
    assert.equal(blocked.record.comparisonFingerprint, null);
    const changed = { ...blocked.record, unavailableCases: { baseline: 0, candidate: 0 }, decision: 'pass' };
    const { fingerprint: _fingerprint, ...body } = changed;
    const forged = { ...body, fingerprint: digest(JSON.stringify(body)) };
    for (const bad of [
      { ...blocked, record: forged },
      { ...blocked, expectedPlanFingerprint: '0'.repeat(64) },
      { ...blocked, sources: passing.sources },
    ]) {
      assert.equal((await post(origin, runs + '/study/release/verify', bad)).status, 422);
    }
    assert.equal((await post(origin, runs + '/study/release', {
      record: failedRecord, expectedStudyFingerprint: failedRecord.studyFingerprint, expectedRecordFingerprint: '0'.repeat(64),
    })).status, 422);
    assert.equal(dispatched.length, dispatchesBeforeReplay);
    sub.diagnostic(verifyTerminalSystemAlert({ envelope: blocked, target: study.systemId,
      kind: 'system-study', trigger: 'runtime_unavailable', releaseId: 'unavailable-study-fixture' }));
  });
  t.diagnostic('Paired study ' + studyRecord.fingerprint + ', comparison ' + studyComparison.fingerprint);
  async function projection(artifact) {
    const response = await post(origin, runs + '/calibration-case',
      { artifact, fingerprint: artifact.fingerprint, checkId: 'quality', group: 'fixture' });
    assert.equal(response.status, 200);
    return response.json();
  }
  const [leftCase, rightCase, changedCase] = await Promise.all([baseline, candidate, changedJudge].map(projection));
  assert.deepEqual(leftCase.instrument, rightCase.instrument);
  assert.notDeepEqual(leftCase.evidence, rightCase.evidence);
  assert.notEqual(rightCase.instrument.prompt_sha256, changedCase.instrument.prompt_sha256);
  await t.test('requires a pinned held-out qualification before a paired study dispatches', async sub => {
    const python = process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12';
    const engineEnv = { PYTHONPATH: fileURLToPath(new URL('../../python/open_evals_engine/src', import.meta.url)),
      OPEN_EVALS_PYTHON: python };
    const previous = Object.fromEntries(Object.keys(engineEnv).map(key => [key, process.env[key]]));
    Object.assign(process.env, engineEnv);
    sub.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
    const env = { ...engineEnv, PATH: process.env.PATH };
    const project = await post(origin, runs + '/calibration-case', {
      artifact: candidate, fingerprint: candidate.fingerprint, checkId: 'quality', group: 'fixture', policy: true,
    });
    assert.equal(project.status, 200);
    const { instrument } = await project.json();
    const makeRow = (index, pass) => {
      const id = 'calibration-' + index;
      const evidence_sha256 = digest('evidence-' + id);
      return { id, group: id, evidence_sha256, source_sha256: digest('source-' + id), instrument,
        prediction: { ...instrument, evidence_sha256, request_id: 'decision-' + id, score: Number(pass) },
        reviews: [1, 2].map(reviewer => ({ id: `${id}-review-${reviewer}`, reviewer: 'reviewer-' + reviewer,
          role: 'primary', label: pass ? 'pass' : 'fail', score: Number(pass), critical_failure: false, evidence_sha256 })) };
    };
    const replay = (command, input) => {
      const result = spawnSync(python, ['-P', '-B', '-m', 'open_evals_engine', command, '-'],
        { env, input: JSON.stringify(input), encoding: 'utf8', timeout: 8000 });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const holdout = [makeRow(3, true), makeRow(4, false)];
    const fit = replay('calibration-fit', { schema: 'open-evals-judge-calibration-plan-v2', instrument,
      calibration_rows: [makeRow(1, true), makeRow(2, false)],
      holdout_manifest: holdout.map(({ id, group, evidence_sha256, source_sha256 }) => ({ id, group, evidence_sha256, source_sha256 })),
      policy: { thresholds: [0.5], minimum_labels_per_class: 1, minimum_class_coverage: 1, minimum_reference_coverage: 1,
        agreement_tolerance: 0, maximum_false_positive_rate: 0, maximum_false_negative_rate: 0 },
    });
    const qualification = replay('calibration-qualify', { fit, fit_fingerprint: fit.fingerprint, holdout_rows: holdout });
    assert.equal(qualification.decision, 'pass');
    const gate = { checkId: 'quality', qualificationFingerprint: qualification.fingerprint };
    const calibration = { quality: JSON.stringify(qualification) };
    const calibrated = { ...study, schema: 'open-evals-system-study-plan-v3', calibration: [gate] };
    const approved = await approveStudy(calibrated);
    const overlap = await approveStudy({ ...calibrated, cases: [{ caseId: 'calibration-3', input: null }] });
    const called = dispatched.length;
    const missing = await post(origin, runs + '/study/run', approved);
    assert.equal(missing.status, 409);
    assert.deepEqual(await missing.json(), { error: 'system_study_calibration_not_passed' });
    const missingPreflight = await post(origin, preflightPath, approved);
    assert.equal(missingPreflight.status, 409);
    assert.deepEqual(await missingPreflight.json(), { error: 'system_study_calibration_not_passed' });
    for (const rejected of [
      { ...overlap, calibration },
      { ...approved, calibration: { quality: JSON.stringify({ ...qualification, decision: 'fail' }) } },
      { ...approved, calibration: { unrelated: calibration.quality } },
    ]) {
      assert.equal((await post(origin, runs + '/study/run', rejected)).status, 422);
      assert.equal((await post(origin, preflightPath, rejected)).status, 422);
    }
    const preflight = await post(origin, preflightPath, { ...approved, calibration });
    assert.equal(preflight.status, 200);
    const receipt = await preflight.json();
    assert.deepEqual(receipt.calibration, [{ ...gate, decision: 'pass' }]);
    const preflightCli = run(['study-preflight', '-', '--registry', registryPath], JSON.stringify({ ...approved, calibration }),
      { ...env, SYSTEM_TEST_FORBID_LOAD: '1' });
    assert.equal(preflightCli.status, 0, preflightCli.stderr);
    assert.deepEqual(JSON.parse(preflightCli.stdout), receipt);
    assert.equal(dispatched.length, called);

    const collected = await post(origin, runs + '/study/run', { ...approved, calibration });
    assert.equal(collected.status, 200, await collected.clone().text());
    const record = await collected.json();
    assert.equal(dispatched.length, called + 4);
    assert.equal(record.plan.schema, 'open-evals-system-release-plan-v2');
    assert.deepEqual(record.plan.calibration, [gate]);
    const close = { record, expectedStudyFingerprint: approved.expectedStudyFingerprint, expectedRecordFingerprint: record.fingerprint };
    const release = await post(origin, runs + '/study/release', close);
    assert.equal(release.status, 200);
    const blocked = await release.json();
    assert.equal(blocked.decision, 'fail');
    assert.deepEqual(blocked.calibration, [{ ...gate, decision: 'missing' }]);
    assert.deepEqual(blocked.reasons, ['required_calibration_not_passed']);
    const qualified = await post(origin, runs + '/study/release', { ...close, calibration });
    assert.equal(qualified.status, 200, await qualified.clone().text());
    const summary = await qualified.json();
    assert.equal(summary.schema, 'open-evals-system-study-release-v3');
    assert.deepEqual(summary.calibration, [{ ...gate, decision: 'pass' }]);
    assert.equal(summary.decision, 'pass');
    assert.deepEqual(summary.reasons, []);
    const bundle = { record: summary, sources: { study: record }, calibration, expectedPlanFingerprint: record.studyFingerprint };
    const verify = await post(origin, runs + '/study/release/verify', bundle);
    assert.equal(verify.status, 200);
    const offline = run(['study-release-verify', '-'], JSON.stringify(bundle), env);
    assert.equal(offline.status, 0, offline.stderr);
    assert.deepEqual(JSON.parse(offline.stdout), await verify.json());
    const { calibration: _requiredSource, ...withoutEvidence } = bundle;
    assert.equal((await post(origin, runs + '/study/release/verify', withoutEvidence)).status, 422);
    assert.equal(dispatched.length, called + 4);

    const resourceApproved = await approveStudy({ ...calibrated,
      tokenLimits: [{ systemId: study.systemId, scope: 'targets', maximumIncreaseTokens: 0 }],
    });
    const cli = run(['study-run', '-', '--registry', registryPath], JSON.stringify({ ...resourceApproved, calibration }), env);
    assert.equal(cli.status, 0, cli.stderr);
    const resourceRecord = JSON.parse(cli.stdout);
    assert.equal(resourceRecord.plan.schema, 'open-evals-system-release-plan-v4');
    const resourceSummary = run(['study-release', '-'], JSON.stringify({
      record: resourceRecord, calibration, expectedStudyFingerprint: resourceRecord.studyFingerprint,
      expectedRecordFingerprint: resourceRecord.fingerprint,
    }), env);
    assert.equal(resourceSummary.status, 3, resourceSummary.stderr);
    assert.deepEqual(JSON.parse(resourceSummary.stdout).reasons, ['graph_token_usage_incomplete']);
    if (process.env.OPEN_EVALS_TEST_CALIBRATED_STUDY_EVIDENCE) {
      await writeFile(process.env.OPEN_EVALS_TEST_CALIBRATED_STUDY_EVIDENCE, JSON.stringify(bundle) + '\n',
        { flag: 'wx', mode: 0o600 });
    }
  });
  const edited = structuredClone(candidate);
  edited.reference.judgeSha256 = alteredInstrument.sha256;
  assert.equal((await post(origin, runs + '/verify', edited)).status, 422);
  await writeFile(join(directory, after.module), target(11));
  dispatched.length = 0;
  const staleStudy = await post(origin, runs + '/study/run', approved);
  assert.equal(staleStudy.status, 409);
  const stalePreflight = await post(origin, preflightPath, approved);
  assert.equal(stalePreflight.status, 409);
  assert.deepEqual(await stalePreflight.json(), { error: 'system_driver_files_changed' });
  assert.deepEqual(dispatched, []);
  assert.equal((await post(origin, runs + '/study/verify', studyVerification)).status, 200);
  await writeFile(join(directory, after.module), target(10));
  await writeFile(join(directory, instrument.module), judge + '\n// changed on disk');
  const stale = await post(origin, runs, requests[1]);
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: 'system_driver_files_changed' });
  assert.equal((await post(origin, runs + '/verify', candidate)).status, 200);
  assert.equal(run(['verify', '-'], JSON.stringify(candidate), { SYSTEM_TEST_FORBID_LOAD: '1' }).status, 0);
  t.diagnostic('Independent judge release comparison ' + report.fingerprint);
});

test('a timed-out run occupies its slot until the driver settles', { timeout: 12000 }, async t => {
  const { registryPath, request } = await fixture(t);
  const real = await loadSystemRegistry(registryPath);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let heldSignal;
  const registry = { list: real.list, get(...args) {
    const binding = real.get(...args);
    return { ...binding, async driver(input) {
      if (!heldSignal) {
        heldSignal = input.signal;
        started.resolve();
        await release.promise;
      }
      return binding.driver(input);
    } };
  } };
  const server = createSystemWorker({ token, registry, runTimeoutMs: 200 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    release.resolve();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const active = post(origin, runs, request);
  await started.promise;
  assert.equal((await post(origin, runs, request)).status, 503);
  assert.equal((await active).status, 504);
  assert.equal(heldSignal.aborted, true);
  assert.equal((await post(origin, runs, request)).status, 503);
  release.resolve();
  const next = await post(origin, runs, request);
  assert.equal(next.status, 200);
  assert.equal((await next.json()).decision, 'pass');
});

test('system suites replay archived cases and apply dataset, agent, risk and CI gates through CLI and HTTP', { timeout: 120000 }, async t => {
  const { registryPath, systems } = await fixture(t, { release: true });
  const registry = await loadSystemRegistry(registryPath, { loadDrivers: false });
  const env = {
    PATH: process.env.PATH,
    PYTHONPATH: process.env.OPEN_EVALS_TEST_ENGINE_PATH ?? fileURLToPath(new URL('../../python/open_evals_engine/src', import.meta.url)),
    OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12',
    SYSTEM_TEST_FORBID_LOAD: '1',
  };
  const oldPythonEnv = new Map(['PYTHONPATH', 'OPEN_EVALS_PYTHON'].map(key => [key, process.env[key]]));
  for (const key of oldPythonEnv.keys()) process.env[key] = env[key];
  t.after(() => {
    for (const [key, value] of oldPythonEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const server = createSystemWorker({ token, registry, harbor: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const suite = '/v1/system-suites';
  const offline = (command, value) => run([`suite-${command}`, '-'], JSON.stringify(value), env);
  function execute(binding, caseId, amount, variant) {
    const { systemId, bindingFingerprint } = binding;
    const result = run(['run', '-', '--registry', registryPath], JSON.stringify({
      systemId, bindingFingerprint, caseId, input: { amount, privateInput: 'sealed input stays in the source', variant },
    }));
    assert.ok(result.status === 0 || result.status === 3, result.stderr);
    return JSON.parse(result.stdout);
  }
  const council = systems[5], single = systems.find(binding => binding.systemId === 'single-agent');
  const passing = execute(council, 'observed-pass', 40);
  const failing = execute(council, 'observed-fail', 44);
  const control = execute(single, 'control', 40);
  const unavailable = execute(council, 'unavailable', 42);
  assert.deepEqual([passing.decision, failing.decision, control.decision], ['pass', 'fail', 'pass']);
  assert.equal(unavailable.run.evaluation.checks[0].status, 'unavailable');

  const pin = artifact => ({ case_id: artifact.request.caseId, input_hash: artifact.run.inputHash, artifact_fingerprint: artifact.fingerprint });
  const sourceMap = artifacts => Object.fromEntries(artifacts.map(artifact => [artifact.fingerprint, artifact]));
  const plan = {
    schema: 'open-evals-system-suite-plan-v1', suite_id: 'finance-readiness',
    agents: [
      { id: council.systemId, binding_fingerprint: council.bindingFingerprint, risk_profile: 'critical_risk',
        eval_set_threshold: 50, dataset_pass_rate_threshold: 100, datasets: [
          { id: 'approval-regression', threshold: 100, cases: [pin(passing)] },
          { id: 'refund-regression', threshold: 100, cases: [pin(failing)] },
        ] },
      { id: single.systemId, binding_fingerprint: single.bindingFingerprint, risk_profile: 'low_medium_risk_default',
        eval_set_threshold: 100, dataset_pass_rate_threshold: 100, datasets: [
          { id: 'extraction-control', threshold: 100, cases: [pin(control)] },
        ] },
    ],
    policy: { overall_threshold: 100, ci_threshold: 75, criticality_thresholds: { critical: 100 } },
  };
  const approval = offline('plan', plan);
  assert.equal(approval.status, 0, approval.stderr);
  const { planFingerprint } = JSON.parse(approval.stdout);
  const sources = sourceMap([control, failing, passing]);
  const input = { plan, expectedPlanFingerprint: planFingerprint, sources };
  const capabilities = await (await fetch(origin + '/v1/capabilities', { headers: auth })).json();
  assert.deepEqual(capabilities.routes.filter(route => route.path.startsWith(suite + '/')).map(route => route.path),
    ['plan', 'run', 'verify', 'aggregation/plan', 'aggregation/bound',
      'execution/plan', 'execution/run', 'execution/cancel', 'execution/verify']
      .map(operation => suite + '/' + operation));
  assert.equal((await post(origin, suite + '/plan', plan, {})).status, 401);
  assert.deepEqual(await (await post(origin, suite + '/plan', plan)).json(), { planFingerprint });

  const blocked = offline('run', input);
  assert.equal(blocked.status, 3, blocked.stderr);
  const record = JSON.parse(blocked.stdout);
  assert.equal(record.plan_fingerprint, planFingerprint);
  assert.deepEqual(record.graphs.map(graph => [graph.case_id, graph.passed]),
    [['observed-pass', true], ['observed-fail', false], ['control', true]]);
  assert.deepEqual(record.graphs[1].checks, [
    { id: 'semantic-control', kind: 'semantic', severity: 'required', status: 'failed' },
  ]);
  assert.equal(record.engine_suite.agents[0].gate.details.dataset_pass_rate, 50);
  assert.equal(record.engine_suite.gates.run.passed, false);
  assert.equal(record.decision, 'hard_fail');
  assert.doesNotMatch(blocked.stdout, /sealed input stays|receipt-approve|Compared the selected amount|Candidate fixture/);
  const response = await post(origin, suite + '/run', input);
  assert.equal(response.status, 200);
  assert.equal(await response.text() + '\n', blocked.stdout);
  const reordered = JSON.parse(JSON.stringify(plan), (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).reverse()) : value);
  assert.equal(offline('run', { ...input, plan: reordered }).stdout, blocked.stdout);

  const verify = { record, expectedPlanFingerprint: planFingerprint, sources };
  const verified = { verified: true, fingerprint: record.fingerprint, decision: 'hard_fail' };
  assert.deepEqual(JSON.parse(offline('verify', verify).stdout), verified);
  assert.deepEqual(await (await post(origin, suite + '/verify', verify)).json(), verified);
  async function rejects(operation, data, error) {
    const response = await post(origin, suite + '/' + operation, data);
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), { error });
  }
  await rejects('run', { ...input, expectedPlanFingerprint: '0'.repeat(64) }, 'system_suite_plan_pin_mismatch');
  await rejects('run', { ...input, sources: sourceMap([passing, failing]) }, 'system_suite_source_coverage_mismatch');
  await rejects('run', { ...input, sources: { ...sources, [failing.fingerprint]: control } }, 'system_suite_case_pin_mismatch');
  const repeated = structuredClone(plan);
  repeated.agents[0].datasets[1].cases = [pin(passing)];
  await rejects('plan', repeated, 'system_suite_case_invalid');
  const forged = structuredClone(failing);
  forged.run.judgments[0].council.votes[0].receipt.decision.passProbability = 1;
  await rejects('run', { ...input, sources: { ...sources, [failing.fingerprint]: forged } }, 'system_suite_artifact_invalid');
  await rejects('verify', { ...verify, record: { ...record, decision: 'pass' } }, 'system_suite_record_replay_mismatch');
  const absentJudge = structuredClone(plan);
  absentJudge.agents[0].datasets[1].cases = [pin(unavailable)];
  await rejects('run', { plan: absentJudge, expectedPlanFingerprint: JSON.parse(offline('plan', absentJudge).stdout).planFingerprint,
    sources: sourceMap([control, unavailable, passing]) }, 'system_suite_case_incomplete');

  const lenient = structuredClone(plan);
  lenient.agents[0].datasets[1].threshold = 0;
  const permitted = offline('run', { ...input, plan: lenient,
    expectedPlanFingerprint: JSON.parse(offline('plan', lenient).stdout).planFingerprint });
  assert.equal(permitted.status, 0, permitted.stderr);
  const passingRecord = JSON.parse(permitted.stdout);
  assert.equal(passingRecord.decision, 'pass');
  assert.equal(passingRecord.engine_suite.gates.ci.score, 75);
  lenient.policy.ci_threshold = 76;
  const strictCI = offline('run', { ...input, plan: lenient,
    expectedPlanFingerprint: JSON.parse(offline('plan', lenient).stdout).planFingerprint });
  assert.equal(strictCI.status, 3, strictCI.stderr);
  const ciRecord = JSON.parse(strictCI.stdout);
  assert.equal(ciRecord.engine_suite.gates.run.passed, true);
  assert.equal(ciRecord.engine_suite.gates.ci.passed, false);
  assert.equal(ciRecord.decision, 'soft_fail');
  t.diagnostic(`System suite ${planFingerprint}, blocked record ${record.fingerprint}, passing record ${passingRecord.fingerprint}, CI-only block ${ciRecord.fingerprint}`);

  await t.test('aggregates graph evidence and approved Harbor task archives in one suite', async sub => {
    const harborPath = '/v1/harbor/results/';
    const timestamp = '2026-11-22T00:04:00Z';
    const jobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const taskNames = ['amount-total', 'amount-currency'];
    const trialIds = ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'];
    const agentInfo = { name: 'oracle', version: '1.0.0', model_info: null };
    const locks = taskNames.map(name => ({ schema_version: 2, task: {
      name, path: '/private/mixed-harbor/' + name, digest: 'sha256:' + digest(name),
    }, agent: { name: 'oracle', env: { FIXTURE: 'private verifier configuration' } },
    environment: { type: 'docker' }, verifier: { disable: false } }));
    async function harborSource({ dataset = 'tool-benchmark', threshold = 100, rewards = [1, 1],
      taskIds = ['tool-total', 'tool-currency'], revision = 0, environment = 'docker', concurrency = 2, legacy = false } = {}) {
      const job = revision ? `d0000000-0000-4000-8000-00000000000${revision}` : jobId;
      const ids = revision ? taskNames.map((_, index) => `e0000000-0000-4000-8000-0000000000${revision}${index}`) : trialIds;
      const agent = revision ? { ...agentInfo, version: `1.0.${revision}` } : agentInfo;
      const workload = revision || environment !== 'docker' ? locks.map(lock => ({
        ...lock, agent: { ...lock.agent, version: agent.version }, environment: { type: environment },
      })) : locks;
      const draft = { schema: 'open-evals-harbor-lock-draft-v1', suite_id: 'harbor-fixture',
        dataset, agent, reward: { key: 'reward', minimum: 1 }, task_pass_rate: threshold,
        tasks: taskNames.map((task_name, index) => ({ id: taskIds[index], task_name })) };
      const archived = {
        job: JSON.stringify({ id: job, finished_at: timestamp, n_total_trials: 2,
          stats: { n_completed_trials: 2, n_running_trials: 0, n_pending_trials: 0 } }),
        jobLock: JSON.stringify({ schema_version: 3, harbor: { version: '0.22.0' }, created_at: timestamp,
          n_concurrent_trials: concurrency, retry: { max_retries: 0 }, trials: workload }),
        trials: workload.map(({ task }, index) => JSON.stringify({ id: ids[index], task_name: task.name,
          task_checksum: digest(task.name), trial_name: task.name + '-trial', finished_at: timestamp, agent_info: agent,
          verifier_result: { rewards: rewards[index] === null ? {} : { reward: rewards[index] } },
          config: { job_id: job, trial_name: task.name + '-trial', task: { name: task.name, path: task.path } } })),
        trialLocks: Object.fromEntries(workload.map((lock, index) => [ids[index], JSON.stringify(lock)])),
      };
      const legacyPlan = { ...draft, schema: 'open-evals-harbor-plan-v1',
        tasks: draft.tasks.map(task => ({ ...task, task_checksum: digest(task.task_name), trials: 1 })) };
      const approved = await post(origin, harborPath + (legacy ? 'plan' : 'lock-plan'), legacy ? legacyPlan : { draft, jobLock: archived.jobLock });
      assert.equal(approved.status, 200);
      const { plan: lockedPlan, planFingerprint: harborPlanPin } = await approved.json();
      const sourceReply = await post(origin, harborPath + 'source-pin', archived);
      assert.equal(sourceReply.status, 200);
      const { sourceFingerprint } = await sourceReply.json();
      return {
        dataset: { kind: 'harbor', id: dataset, threshold, task_count: taskNames.length,
          plan_fingerprint: harborPlanPin, source_fingerprint: sourceFingerprint },
        source: { plan: legacy ? legacyPlan : lockedPlan, sources: archived },
      };
    }
    const mixed = structuredClone(plan);
    mixed.schema = 'open-evals-system-suite-plan-v2';
    mixed.agents[0].datasets = [{ ...plan.agents[0].datasets[0], kind: 'graph' }];
    mixed.agents[1].datasets[0].kind = 'graph';
    async function approve(approvedPlan, pinnedSources) {
      const response = await post(origin, suite + '/plan', approvedPlan);
      assert.equal(response.status, 200);
      const { planFingerprint: expectedPlanFingerprint } = await response.json();
      return { plan: approvedPlan, expectedPlanFingerprint, sources: pinnedSources };
    }
    async function envelope(harbor, approvedPlan = mixed) {
      const withHarbor = structuredClone(approvedPlan);
      withHarbor.agents[0].datasets.push(harbor.dataset);
      return approve(withHarbor, { ...sourceMap([passing, control]), [harbor.dataset.source_fingerprint]: harbor.source });
    }
    const passingSource = await harborSource();
    const mixedInput = await envelope(passingSource);
    const planSeal = offline('plan', mixedInput.plan);
    assert.equal(planSeal.status, 0, planSeal.stderr);
    assert.equal(JSON.parse(planSeal.stdout).planFingerprint, mixedInput.expectedPlanFingerprint);
    const graphOnlyWorker = createSystemWorker({ token, registry });
    graphOnlyWorker.listen(0, '127.0.0.1');
    await once(graphOnlyWorker, 'listening');
    sub.after(async () => {
      graphOnlyWorker.closeAllConnections();
      await new Promise(resolve => graphOnlyWorker.close(resolve));
    });
    const unconfigured = await post(`http://127.0.0.1:${graphOnlyWorker.address().port}`, suite + '/run', mixedInput);
    assert.equal(unconfigured.status, 422);
    assert.deepEqual(await unconfigured.json(), { error: 'system_suite_harbor_disabled' });
    async function replay(request, exitCode) {
      const command = offline('run', request);
      assert.equal(command.status, exitCode, command.stderr);
      const response = await post(origin, suite + '/run', request);
      assert.equal(response.status, 200);
      assert.equal(await response.text() + '\n', command.stdout);
      return JSON.parse(command.stdout);
    }
    const passed = await replay(mixedInput, 0);
    assert.equal(passed.schema, 'open-evals-system-suite-run-v2');
    assert.equal(passed.decision, 'pass');
    assert.deepEqual(passed.graphs.map(graph => graph.case_id), ['observed-pass', 'control']);
    assert.deepEqual(passed.harbor[0].tasks.map(task => [task.task_id, task.passed]),
      [['tool-total', true], ['tool-currency', true]]);
    assert.equal(passed.harbor[0].job_id, jobId);
    assert.deepEqual(passed.engine_suite.agents[0].datasets.map(dataset => dataset.dataset),
      ['approval-regression', 'tool-benchmark']);
    assert.doesNotMatch(JSON.stringify(passed), /private\/mixed-harbor|private verifier configuration|sealed input stays/);

    const policyPlan = structuredClone(mixedInput.plan);
    policyPlan.schema = 'open-evals-system-suite-plan-v3';
    policyPlan.aggregation = aggregationPolicy();
    policyPlan.agents[0].datasets[1].task_ids = ['tool-currency', 'tool-total'];
    policyPlan.aggregation.task_groups = {
      [council.systemId]: { 'tool-benchmark': { tools: ['tool-total', 'tool-currency'] } },
    };
    const approvedPolicy = JSON.parse(offline('plan', policyPlan).stdout);
    assert.deepEqual(await (await post(origin, suite + '/plan', policyPlan)).json(), approvedPolicy);
    assert.match(approvedPolicy.aggregationFingerprint, /^[a-f0-9]{64}$/);
    const policyInput = { plan: policyPlan, expectedPlanFingerprint: approvedPolicy.planFingerprint, sources: mixedInput.sources };
    const policyRecord = await replay(policyInput, 3);
    assert.equal(policyRecord.schema, 'open-evals-system-suite-run-v3');
    assert.equal(policyRecord.engine_suite.aggregation_fingerprint, approvedPolicy.aggregationFingerprint);
    assert.equal(policyRecord.engine_suite.gates.run.passed, true);
    assert.equal(policyRecord.decision, 'soft_fail');
    assert.deepEqual(Object.keys(policyRecord.engine_suite.agents[0].datasets[1].aggregation.tasks), ['tools']);
    const policyVerification = { record: policyRecord, expectedPlanFingerprint: policyRecord.plan_fingerprint,
      sources: mixedInput.sources };
    assert.equal((await (await post(origin, suite + '/verify', policyVerification)).json()).verified, true);
    const forgedManifest = structuredClone(policyPlan);
    forgedManifest.agents[0].datasets[1].task_ids = ['phantom-task', 'tool-total'];
    forgedManifest.aggregation.task_groups[council.systemId]['tool-benchmark'].tools = ['phantom-task', 'tool-total'];
    await rejects('run', await approve(forgedManifest, mixedInput.sources), 'system_suite_harbor_task_manifest_mismatch');

    const failed = await replay(await envelope(await harborSource({ rewards: [1, 0] })), 3);
    assert.equal(failed.decision, 'hard_fail');
    assert.equal(failed.harbor[0].tasks[1].trials[0].status, 'fail');
    assert.equal(failed.engine_suite.agents[0].gate.details.dataset_pass_rate, 50);
    assert.deepEqual(failed.engine_suite.agents[0].datasets[1].uncovered_rows, []);

    const loosePlan = structuredClone(mixed);
    loosePlan.agents[0].risk_profile = 'low_medium_risk_default';
    loosePlan.agents[0].eval_set_threshold = 0;
    loosePlan.agents[0].dataset_pass_rate_threshold = 0;
    loosePlan.policy = { overall_threshold: 0, ci_threshold: 0, criticality_thresholds: {} };
    const incompleteInput = await envelope(await harborSource({ rewards: [1, null], threshold: 0 }), loosePlan);
    const incomplete = await replay(incompleteInput, 3);
    assert.equal(incomplete.decision, 'hard_fail');
    assert.equal(incomplete.harbor[0].tasks[1].trials[0].status, 'reward_unavailable');
    assert.deepEqual(incomplete.engine_suite.agents[0].datasets[1].uncovered_rows, ['tool-currency']);
    assert.equal(incomplete.engine_suite.gates.run.passed, false);
    const { plan: _, ...verification } = incompleteInput;
    const verifyRequest = { ...verification, record: incomplete };
    const verified = { verified: true, fingerprint: incomplete.fingerprint, decision: 'hard_fail' };
    assert.deepEqual(await (await post(origin, suite + '/verify', verifyRequest)).json(), verified);
    assert.deepEqual(JSON.parse(offline('verify', verifyRequest).stdout), verified);
    const forgedRecord = structuredClone(incomplete);
    forgedRecord.harbor[0].tasks[1].trials[0].reward = 1;
    await rejects('verify', { ...verifyRequest, record: forgedRecord }, 'system_suite_record_replay_mismatch');

    const sourcePin = passingSource.dataset.source_fingerprint;
    await rejects('run', { ...mixedInput, sources: sourceMap([passing, control]) }, 'system_suite_source_coverage_mismatch');
    const editedSource = structuredClone(mixedInput);
    editedSource.sources[sourcePin].sources.jobLock += ' ';
    await rejects('run', editedSource, 'harbor_source_pin_mismatch');
    const changedThreshold = structuredClone(mixedInput.plan);
    changedThreshold.agents[0].datasets[1].threshold = 0;
    await rejects('run', await approve(changedThreshold, mixedInput.sources), 'system_suite_harbor_dataset_pin_mismatch');
    const excess = structuredClone(mixedInput.plan);
    excess.agents[0].datasets[1].task_count = 128;
    await rejects('plan', excess, 'system_suite_case_count_invalid');
    const duplicate = structuredClone(mixedInput.plan);
    const second = await harborSource({ dataset: 'other-benchmark', rewards: [1, 0], taskIds: ['other-total', 'other-currency'] });
    duplicate.agents[1].datasets.push(second.dataset);
    await rejects('run', await approve(duplicate, { ...mixedInput.sources, [second.dataset.source_fingerprint]: second.source }),
      'system_suite_harbor_job_reused');
    const collision = await harborSource({ taskIds: ['observed-pass', 'tool-currency'] });
    await rejects('run', await envelope(collision), 'system_suite_row_reused');

    const external = structuredClone(mixedInput.plan);
    external.agents[0] = { ...external.agents[0], id: 'external-agent', binding_fingerprint: null,
      datasets: [passingSource.dataset] };
    const externalInput = await approve(external, { ...sourceMap([control]), [sourcePin]: passingSource.source });
    const grouped = await replay(externalInput, 0);
    assert.equal(grouped.harbor[0].agent_id, 'external-agent');
    assert.deepEqual(grouped.engine_suite.agents.map(agent => agent.id), ['external-agent', single.systemId]);
    sub.diagnostic(`Mixed plan ${mixedInput.expectedPlanFingerprint}, pass ${passed.fingerprint}, regression ${failed.fingerprint}, uncovered ${incomplete.fingerprint}`);

    await sub.test('compares both kinds of evidence on the same approved release cohort', async pairTest => {
      const comparisonRoute = '/v1/system-suite-comparisons/';
      const left = execute(council, 'paired-case', 40, 'regression');
      const right = execute(systems[6], 'paired-case', 40, 'regression');
      const drifted = execute(systems[7], 'paired-case', 40, 'regression');
      assert.deepEqual([left.decision, right.decision], ['pass', 'fail']);
      assert.equal(left.run.inputHash, right.run.inputHash);
      const withGraph = async (source, graph, policy = loosePlan) => {
        const arm = structuredClone(policy);
        arm.agents[0].binding_fingerprint = graph.reference.bindingFingerprint;
        arm.agents[0].datasets[0] = { id: 'graph-release', threshold: 0, kind: 'graph', cases: [pin(graph)] };
        arm.agents[0].datasets.push(source.dataset);
        return approve(arm, { ...sourceMap([graph, control]), [source.dataset.source_fingerprint]: source.source });
      };
      const baselineSource = await harborSource({ threshold: 0 });
      const passingSource = await harborSource({ threshold: 0, revision: 1 });
      const regressedSource = await harborSource({ threshold: 0, revision: 1, rewards: [1, 0] });
      const before = await withGraph(baselineSource, left);
      const after = await withGraph(regressedSource, right);
      function comparison(left, right, maximumHarborRegressionRate = 0) {
        const { sources: baseline, ...baselineArm } = left;
        const { sources: candidate, ...candidateArm } = right;
        return { plan: { schema: 'open-evals-system-suite-comparison-plan-v1', baseline: baselineArm, candidate: candidateArm,
          maximumHarborRegressionRate }, sources: { baseline, candidate } };
      }
      async function call(operation, value, status = 200, headers = auth) {
        const reply = await post(origin, comparisonRoute + operation, value, headers);
        const raw = await reply.text();
        assert.equal(reply.status, status, raw);
        return { value: JSON.parse(raw), raw };
      }
      async function seal(draft) {
        const approved = await call('plan', draft.plan);
        return { ...draft, expectedComparisonFingerprint: approved.value.comparisonFingerprint };
      }
      const paired = await seal(comparison(before, after));
      assert.equal((await call('plan', paired.plan, 401, {})).value.error, 'system_auth_required');
      assert.deepEqual(JSON.parse(offline('comparison-plan', paired.plan).stdout), { comparisonFingerprint: paired.expectedComparisonFingerprint });
      const off = offline('comparison-compare', paired);
      assert.equal(off.status, 3, off.stderr);
      const result = await call('compare', paired);
      assert.equal(result.raw + '\n', off.stdout);
      const report = result.value;
      assert.equal(report.candidate.decision, 'pass');
      assert.deepEqual(report.report.reasons, ['required_graph_check_regression', 'maximum_harbor_regression_rate_exceeded']);
      assert.deepEqual(report.report.graphs.regressions, [{ system_id: council.systemId, dataset_id: 'graph-release',
        case_id: 'paired-case', check_id: 'semantic-control' }]);
      assert.equal(report.report.harbor[0].regressionRate, 50);
      assert.deepEqual(report.report.harbor[0].regressions, ['tool-currency']);
      assert.doesNotMatch(result.raw, /private\/mixed-harbor|private verifier configuration|sealed input stays|Compared the selected amount/);

      const verification = { record: report, sources: paired.sources, expectedComparisonFingerprint: paired.expectedComparisonFingerprint };
      const verified = { verified: true, fingerprint: report.fingerprint, decision: 'fail' };
      assert.deepEqual((await call('verify', verification)).value, verified);
      assert.deepEqual(JSON.parse(offline('comparison-verify', verification).stdout), verified);

      const evidenceRequest = { comparison: verification, expectedComparisonRecordFingerprint: report.fingerprint,
        case: { kind: 'graph', systemId: council.systemId, datasetId: 'graph-release', caseId: 'paired-case' } };
      assert.equal((await call('case', evidenceRequest, 401, {})).value.error, 'system_auth_required');
      const graphCase = await call('case', evidenceRequest);
      const offlineGraphCase = offline('comparison-case', evidenceRequest);
      assert.equal(offlineGraphCase.status, 0, offlineGraphCase.stderr);
      assert.equal(graphCase.raw + '\n', offlineGraphCase.stdout);
      assert.equal(graphCase.value.schema, 'open-evals-system-suite-comparison-case-v1');
      assert.equal(graphCase.value.comparisonRecordFingerprint, report.fingerprint);
      const { fingerprint: graphEvidenceFingerprint, ...graphEvidence } = graphCase.value;
      assert.equal(graphEvidenceFingerprint, stableHash(graphEvidence, 64));
      for (const [actual, artifact] of [[graphEvidence.baseline, left], [graphEvidence.candidate, right]]) {
        assert.equal(actual.artifactFingerprint, artifact.fingerprint);
        assert.deepEqual(actual.input, artifact.request.input);
        assert.deepEqual(actual.outputs, artifact.run.outputs);
        assert.deepEqual(actual.evaluation, artifact.run.evaluation);
        assert.deepEqual(actual.checkDefinitions, artifact.plan.checks);
      }
      assert.equal(graphEvidence.candidate.judgments[0].rationale, right.run.judgments[0].receipt.rationale);
      const harborRequest = { ...evidenceRequest,
        case: { kind: 'harbor', systemId: council.systemId, datasetId: 'tool-benchmark', caseId: 'tool-currency' } };
      const harborCase = await call('case', harborRequest);
      const offlineHarborCase = offline('comparison-case', harborRequest);
      assert.equal(offlineHarborCase.status, 0, offlineHarborCase.stderr);
      assert.equal(harborCase.raw + '\n', offlineHarborCase.stdout);
      assert.equal(harborCase.value.baseline.task.id, 'tool-currency');
      assert.equal(harborCase.value.baseline.trials[0].reward, 1);
      assert.equal(harborCase.value.candidate.trials[0].reward, 0);
      assert.equal(harborCase.value.candidate.passed, false);
      assert.equal(harborCase.value.candidate.trials[0].sha256, digest(regressedSource.source.sources.trials[1]));
      assert.equal(harborCase.value.candidate.trials[0].status, 'fail');
      assert.doesNotMatch(harborCase.raw, /private\/mixed-harbor|private verifier configuration|tool-total/);
      assert.equal((await call('case', { ...evidenceRequest, case: { ...evidenceRequest.case, caseId: 'control' } }, 422)).value.error,
        'system_suite_comparison_case_not_found');
      assert.equal((await call('case', { ...evidenceRequest, expectedComparisonRecordFingerprint: 'f'.repeat(64) }, 422)).value.error,
        'system_suite_comparison_case_comparison_record_pin_mismatch');
      const alteredEvidence = { ...evidenceRequest, comparison: { ...verification, record: { ...report, decision: 'pass' } } };
      assert.equal((await call('case', alteredEvidence, 422)).value.error, 'system_suite_comparison_record_replay_mismatch');
      const swappedSources = { ...evidenceRequest, comparison: { ...verification, sources: { ...verification.sources, candidate: verification.sources.baseline } } };
      assert.equal((await call('case', swappedSources, 422)).value.error, 'system_suite_source_coverage_mismatch');
      const missingReward = await harborSource({ threshold: 0, revision: 1, rewards: [1, null] });
      const uncoveredPair = await seal(comparison(before, await withGraph(missingReward, right)));
      const uncoveredReport = (await call('compare', uncoveredPair)).value;
      const uncoveredEvidence = await call('case', { ...harborRequest, expectedComparisonRecordFingerprint: uncoveredReport.fingerprint,
        comparison: { ...verification, record: uncoveredReport, sources: uncoveredPair.sources,
          expectedComparisonFingerprint: uncoveredPair.expectedComparisonFingerprint } });
      assert.equal(uncoveredEvidence.value.candidate.passed, null);
      assert.equal(uncoveredEvidence.value.candidate.trials[0].status, 'reward_unavailable');
      pairTest.diagnostic(`Case evidence graph ${graphCase.value.fingerprint}, Harbor ${harborCase.value.fingerprint}, unavailable ${uncoveredEvidence.value.fingerprint}`);

      const review = { reviewerId: 'fixture-reviewer', disposition: 'investigate',
        rationale: 'Check the required graph regression and the tool-currency result.' };
      const reviewRequest = { comparison: verification, expectedComparisonRecordFingerprint: report.fingerprint, review };
      assert.equal((await call('review', reviewRequest, 401, {})).value.error, 'system_auth_required');
      const recorded = await call('review', reviewRequest);
      const offlineReview = offline('comparison-review', reviewRequest);
      assert.equal(offlineReview.status, 0, offlineReview.stderr);
      assert.equal(recorded.raw + '\n', offlineReview.stdout);
      assert.deepEqual(recorded.value, {
        schema: 'open-evals-system-suite-review-v1', comparisonPlanFingerprint: paired.expectedComparisonFingerprint,
        comparisonRecordFingerprint: report.fingerprint, machineDecision: 'fail', review,
        fingerprint: recorded.value.fingerprint,
      });
      assert.match(recorded.value.fingerprint, /^[0-9a-f]{64}$/);
      assert.doesNotMatch(recorded.raw, /sealed input stays|private verifier configuration/);

      const reviewVerification = { comparison: verification,
        record: recorded.value, expectedReviewFingerprint: recorded.value.fingerprint };
      const replayed = { verified: true, fingerprint: recorded.value.fingerprint, machineDecision: 'fail', disposition: 'investigate' };
      assert.equal((await call('review-verify', reviewVerification, 401, {})).value.error, 'system_auth_required');
      assert.deepEqual((await call('review-verify', reviewVerification)).value, replayed);
      const offlineReplay = offline('comparison-review-verify', reviewVerification);
      assert.equal(offlineReplay.status, 0, offlineReplay.stderr);
      assert.deepEqual(JSON.parse(offlineReplay.stdout), replayed);
      assert.equal((await call('review', { ...reviewRequest, expectedComparisonRecordFingerprint: 'f'.repeat(64) }, 422)).value.error,
        'system_suite_comparison_review_comparison_record_pin_mismatch');
      assert.equal((await call('review', { ...reviewRequest, review: { ...review, rationale: ' ' } }, 422)).value.error,
        'system_suite_comparison_review_invalid');
      const { fingerprint: _, ...editedReview } = { ...recorded.value, machineDecision: 'pass' };
      const editedPin = stableHash(editedReview, 64);
      const editedRecord = { ...editedReview, fingerprint: editedPin };
      assert.equal((await call('review-verify', { ...reviewVerification, record: editedRecord }, 422)).value.error,
        'system_suite_comparison_review_pin_mismatch');
      assert.equal((await call('review-verify', { ...reviewVerification, record: editedRecord, expectedReviewFingerprint: editedPin }, 422)).value.error,
        'system_suite_comparison_review_replay_mismatch');
      assert.equal((await call('review', { ...reviewRequest, comparison: { ...verification, record: { ...report, decision: 'pass' } } }, 422)).value.error,
        'system_suite_comparison_record_replay_mismatch');
      const rejectedReview = (await call('review', { ...reviewRequest,
        review: { ...review, disposition: 'reject', rationale: 'A required check regressed.' },
      })).value;
      assert.deepEqual([rejectedReview.review.disposition, rejectedReview.machineDecision], ['reject', 'fail']);
      assert.notEqual(rejectedReview.fingerprint, recorded.value.fingerprint);
      pairTest.diagnostic(`Reviewer disposition ${recorded.value.fingerprint} replays the original failing comparison ${report.fingerprint}`);

      assert.equal((await call('verify', { ...verification, record: { ...report, decision: 'pass' } }, 422)).value.error,
        'system_suite_comparison_record_replay_mismatch');
      assert.equal((await call('compare', { ...paired, expectedComparisonFingerprint: 'f'.repeat(64) }, 422)).value.error,
        'system_suite_comparison_pin_mismatch');
      assert.equal((await call('compare', { ...paired, sources: { ...paired.sources, candidate: {} } }, 422)).value.error,
        'system_suite_source_coverage_mismatch');
      const permitted = await seal(comparison(before, await withGraph(regressedSource, left), 50));
      const passingComparison = (await call('compare', permitted)).value;
      assert.equal(passingComparison.decision, 'pass');
      const accepted = await call('review', {
        comparison: { record: passingComparison, expectedComparisonFingerprint: permitted.expectedComparisonFingerprint, sources: permitted.sources },
        expectedComparisonRecordFingerprint: passingComparison.fingerprint,
        review: { ...review, disposition: 'accept', rationale: 'The result stays within the approved regression limit.' },
      });
      assert.equal(accepted.value.machineDecision, 'pass');
      assert.equal(accepted.value.review.disposition, 'accept');
      const reordered = structuredClone(after);
      reordered.plan.agents.reverse();
      reordered.plan.agents[1].datasets.reverse();
      const withReordered = await approve(reordered.plan, reordered.sources);
      assert.deepEqual((await call('compare', await seal(comparison(before, withReordered)))).value.report, report.report);
      const noGraphRegression = await withGraph(passingSource, left);
      const clean = await seal(comparison(before, noGraphRegression));
      assert.equal(offline('comparison-compare', clean).status, 0);
      const cleanRecord = (await call('compare', clean)).value;
      assert.equal(cleanRecord.decision, 'pass');
      const evaluateRelease = (command, input, status = 0) => {
        const result = spawnSync(process.execPath, [cli, 'engine', command, '-',
          ...(command === 'release-evidence-check' ? ['--system-verifier', cli] : [])], {
          input: JSON.stringify(input), encoding: 'utf8', timeout: 20_000,
          env: { ...env, PYTHONDONTWRITEBYTECODE: '1',
            PYTHONPATH: fileURLToPath(new URL('../../python/open_evals_engine/src', import.meta.url)) },
        });
        assert.equal(result.status, status, result.stderr);
        return JSON.parse(result.stdout);
      };
      const target = 'mixed-harbor';
      const route = { paths: ['systems/target.json'], prefixes: [] };
      const impactRecord = evaluateRelease('change-impact-project', {
        schema: 'open-evals-change-impact-request-v1', changed_paths: route.paths,
        policy: { behavior: route, instrument: { paths: [], prefixes: [] }, static: { paths: [], prefixes: [] },
          model_routes: [{ match: route, targets: [target] }], calibration_routes: [] },
      });
      const impact = { record: impactRecord, expected_request_fingerprint: impactRecord.request_fingerprint };
      const harborPair = await seal(comparison(before, await withGraph(regressedSource, left)));
      const onlyHarborRegressed = (await call('compare', harborPair)).value;
      assert.deepEqual(onlyHarborRegressed.report.reasons, ['maximum_harbor_regression_rate_exceeded']);
      const configure = async arm => {
        const plan = structuredClone(arm.plan);
        plan.schema = 'open-evals-system-suite-plan-v3';
        plan.aggregation = aggregationPolicy();
        plan.policy.ci_threshold = 90;
        plan.agents[0].datasets[1].task_ids = ['tool-currency', 'tool-total'];
        return approve(plan, arm.sources);
      };
      const configuredBefore = await configure(before);
      const configuredAfter = await configure(noGraphRegression);
      const configured = await seal(comparison(configuredBefore, configuredAfter));
      const configuredRecord = (await call('compare', configured)).value;
      assert.equal(configuredRecord.decision, 'fail');
      assert.deepEqual(configuredRecord.report.reasons, ['candidate_suite_blocked']);
      assert.equal(configuredRecord.baseline.aggregationFingerprint, configuredRecord.candidate.aggregationFingerprint);
      pairTest.diagnostic(`Configured comparison ${configuredRecord.fingerprint}; compiled policy ${configuredRecord.candidate.aggregationFingerprint}`);
      assert.deepEqual(JSON.parse(offline('comparison-verify', { record: configuredRecord, sources: configured.sources,
        expectedComparisonFingerprint: configured.expectedComparisonFingerprint }).stdout),
      { verified: true, fingerprint: configuredRecord.fingerprint, decision: 'fail' });
      const alteredPolicy = structuredClone(configuredAfter.plan);
      alteredPolicy.aggregation.cross_agent.confidence = 0.9;
      assert.equal((await call('plan', comparison(configuredBefore, await approve(alteredPolicy, configuredAfter.sources)).plan, 422)).value.error,
        'system_suite_comparison_cohort_mismatch');
      for (const [saved, sources, status] of [
        [onlyHarborRegressed, harborPair.sources, 3],
        [cleanRecord, clean.sources, 0],
        [configuredRecord, configured.sources, 3],
      ]) {
        const plan = evaluateRelease('release-evidence-plan', {
          schema: 'open-evals-release-evidence-request-v2', impact, calibration_plans: {},
          comparison_plans: { [target]: { kind: 'system-suite', plan_fingerprint: saved.comparisonFingerprint } },
        });
        const result = evaluateRelease('release-evidence-check', {
          ...plan, impact, calibrations: {}, comparisons: { [target]: { record: saved, sources,
            expected_plan_fingerprint: saved.comparisonFingerprint, expected_record_fingerprint: saved.fingerprint } },
        }, status);
        assert.equal(result.decision, status ? 'fail' : 'pass');
        assert.deepEqual(result.comparisons[target], { kind: 'system-suite', source_fingerprint: saved.fingerprint, decision: result.decision });
        pairTest.diagnostic(`Routed Harbor release ${result.fingerprint} decided ${result.decision}`);
      }
      const missingBaseline = await withGraph(await harborSource({ threshold: 0, rewards: [1, null] }), left);
      const missing = (await call('compare', await seal(comparison(missingBaseline, noGraphRegression)))).value;
      assert.deepEqual(missing.report.reasons, ['unscored_harbor_tasks']);
      assert.equal(missing.candidate.decision, 'pass');
      const absolute = structuredClone(loosePlan);
      absolute.agents[0].dataset_pass_rate_threshold = 100;
      absolute.policy.overall_threshold = 100;
      const failingBaseline = await withGraph(await harborSource({ rewards: [1, 0] }), left, absolute);
      const failingCandidate = await withGraph(await harborSource({ rewards: [1, 0], revision: 1 }), left, absolute);
      const absoluteBlock = (await call('compare', await seal(comparison(failingBaseline, failingCandidate)))).value;
      assert.deepEqual(absoluteBlock.report.reasons, ['candidate_suite_blocked']);
      const wrongGraph = await seal(comparison(before, await withGraph(passingSource, drifted)));
      assert.equal((await call('compare', wrongGraph, 422)).value.error, 'system_suite_comparison_graph_instrument_mismatch');
      const wrongEnvironment = await withGraph(await harborSource({ threshold: 0, revision: 2, environment: 'other' }), left);
      assert.equal((await call('compare', await seal(comparison(before, wrongEnvironment)), 422)).value.error,
        'harbor_comparison_workload_mismatch');
      const legacyBaseline = await withGraph(await harborSource({ threshold: 0, legacy: true }), left);
      const legacyCandidate = await withGraph(await harborSource({ threshold: 0, legacy: true, revision: 1 }), left);
      assert.equal((await call('compare', await seal(comparison(legacyBaseline, legacyCandidate)))).value.decision, 'pass');
      const changedSchedule = await withGraph(await harborSource({ threshold: 0, legacy: true, revision: 1, concurrency: 1 }), left);
      assert.equal((await call('compare', await seal(comparison(legacyBaseline, changedSchedule)), 422)).value.error,
        'harbor_comparison_workload_mismatch');
      const overlap = await withGraph(await harborSource({ threshold: 0, rewards: [1, 0] }), right);
      assert.equal((await call('compare', await seal(comparison(before, overlap)), 422)).value.error, 'system_suite_comparison_harbor_overlap');
      const changedInput = await withGraph(passingSource, execute(systems[6], 'paired-case', 41, 'regression'));
      assert.equal((await call('plan', comparison(before, changedInput).plan, 422)).value.error,
        'system_suite_comparison_cohort_mismatch');
      pairTest.diagnostic(`Mixed comparison ${paired.expectedComparisonFingerprint}, blocked ${report.fingerprint}, missing ${missing.fingerprint}`);
    });
  });
});

test('planned suites enforce a binding budget, resume archived prefixes and retry aggregation without dispatch', { timeout: 30000 }, async t => {
  const { directory, registryPath, systems } = await fixture(t, { release: true });
  const realRegistry = await loadSystemRegistry(registryPath);
  let invocations = 0;
  let registryLookups = 0;
  let observeInvocation;
  const dispatch = driver => async args => {
    invocations++;
    await observeInvocation?.(args);
    return driver(args);
  };
  const registry = {
    list: () => realRegistry.list(),
    get(systemId, fingerprint) {
      registryLookups++;
      const binding = realRegistry.get(systemId, fingerprint);
      return { ...binding, driver: dispatch(binding.driver), ...(binding.judge ? { judge: dispatch(binding.judge) } : {}) };
    },
  };
  const env = { PATH: process.env.PATH,
    PYTHONPATH: fileURLToPath(new URL('../../python/open_evals_engine/src', import.meta.url)),
    OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12' };
  const oldPythonEnv = new Map(['PYTHONPATH', 'OPEN_EVALS_PYTHON'].map(key => [key, process.env[key]]));
  for (const key of oldPythonEnv.keys()) process.env[key] = env[key];
  t.after(() => {
    for (const [key, value] of oldPythonEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const server = createSystemWorker({ token, registry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const route = '/v1/system-suites/execution';
  const offline = (operation, input, extraEnv = {}) => run([
    `suite-execution-${operation}`, '-', ...(['cancel', 'verify'].includes(operation) ? [] : ['--registry', registryPath]),
  ], JSON.stringify(input), { ...env, ...extraEnv });
  async function request(operation, value, expectedStatus = 200) {
    const response = await post(origin, route + '/' + operation, value);
    const body = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(body));
    return body;
  }
  const council = systems[5], single = systems.find(binding => binding.systemId === 'single-agent');
  const agent = (binding, datasets) => ({
    id: binding.systemId, binding_fingerprint: binding.bindingFingerprint,
    risk_profile: 'critical_risk', eval_set_threshold: 100, dataset_pass_rate_threshold: 100, datasets,
  });
  const dataset = (id, caseId) => ({ id, threshold: 100, cases: [{ case_id: caseId, input: { amount: 40 } }] });
  const draft = { schema: 'open-evals-system-suite-execution-draft-v1', suite_id: 'planned-fixture', maximum_invocations: 12,
    agents: [agent(council, [dataset('standard', 'standard-1'), dataset('regression', 'regression-1')]),
      agent(single, [dataset('control', 'control-1')])],
    policy: { overall_threshold: 100, ci_threshold: 100, criticality_thresholds: { critical: 100 } } };
  const offlinePlan = offline('plan', draft, { SYSTEM_TEST_FORBID_LOAD: '1' });
  assert.equal(offlinePlan.status, 0, offlinePlan.stderr);
  const approved = await request('plan', draft);
  assert.deepEqual(approved, JSON.parse(offlinePlan.stdout));
  assert.deepEqual(approved.plan.agents.map(value => value.invocations_per_case), [5, 2]);
  assert.equal((await request('plan', { ...draft, maximum_invocations: 11 }, 422)).error, 'system_suite_invocation_budget_exceeded');
  const changedInput = structuredClone(approved);
  changedInput.inputs[council.systemId]['regression-1'].amount = 44;
  assert.equal((await request('run', changedInput, 422)).error, 'system_suite_execution_input_pin_mismatch');
  assert.equal(invocations, 0);

  const first = await request('run', { ...approved, maxCases: 1 });
  assert.equal(first.status, 'pending');
  assert.equal(first.reserved_invocations, 12);
  assert.deepEqual(first.sources.map(source => source.request.caseId), ['standard-1']);
  assert.equal(invocations, 5);
  const cliPrefix = offline('run', { ...approved, maxCases: 1 });
  assert.equal(cliPrefix.status, 0, cliPrefix.stderr);
  assert.deepEqual(JSON.parse(cliPrefix.stdout), first);
  const verify = record => ({ record, expectedPlanFingerprint: approved.expectedPlanFingerprint });
  const resume = record => ({ record, expectedFingerprint: record.fingerprint });
  const firstCheck = await request('verify', verify(first));
  assert.deepEqual(firstCheck, JSON.parse(offline('verify', verify(first), { SYSTEM_TEST_FORBID_LOAD: '1' }).stdout));
  const altered = structuredClone(first);
  altered.sources[0].run.evaluation.passed = false;
  assert.equal((await request('run', { ...approved, resume: resume(altered) }, 422)).error, 'system_suite_artifact_invalid');
  assert.equal(invocations, 5);

  await t.test('cancellation seals the empty or retained prefix without starting a driver or aggregator', async sub => {
    const { plan, expectedPlanFingerprint } = approved;
    const pin = { plan, expectedPlanFingerprint };
    const before = invocations;
    const beforeLookups = registryLookups;
    const noEngine = { SYSTEM_TEST_FORBID_LOAD: '1', OPEN_EVALS_PYTHON: join(directory, 'missing-python') };
    const empty = await request('cancel', pin);
    assert.equal(empty.status, 'cancelled');
    assert.deepEqual(empty.sources, []);
    assert.equal(empty.suite, null);
    const offlineEmpty = offline('cancel', pin, noEngine);
    assert.equal(offlineEmpty.status, 0, offlineEmpty.stderr);
    assert.deepEqual(JSON.parse(offlineEmpty.stdout), empty);
    assert.equal((await request('cancel', { ...pin, resume: { ...resume(first), expectedFingerprint: '0'.repeat(64) } }, 422)).error,
      'system_suite_execution_checkpoint_pin_mismatch');
    assert.equal((await request('cancel', { ...pin, resume: resume(altered) }, 422)).error, 'system_suite_artifact_invalid');
    assert.equal((await request('cancel', { ...pin, expectedPlanFingerprint: '0'.repeat(64) }, 422)).error,
      'system_suite_execution_plan_pin_mismatch');
    const cancellation = { ...pin, resume: resume(first) };
    const stopped = await request('cancel', cancellation);
    assert.equal(stopped.status, 'cancelled');
    assert.equal(stopped.suite, null);
    assert.equal(stopped.stop, null);
    assert.deepEqual(stopped.sources, first.sources);
    assert.deepEqual(stopped.cancellation, { checkpoint_fingerprint: first.fingerprint });
    assert.notEqual(stopped.fingerprint, first.fingerprint);
    const cliCancellation = offline('cancel', cancellation, noEngine);
    assert.equal(cliCancellation.status, 0, cliCancellation.stderr);
    assert.deepEqual(JSON.parse(cliCancellation.stdout), stopped);
    assert.deepEqual(await request('cancel', { ...pin, resume: resume(stopped) }), stopped);
    assert.equal(registryLookups, beforeLookups);
    assert.equal(invocations, before);

    for (const record of [empty, stopped]) {
      const checked = await request('verify', verify(record));
      assert.deepEqual(checked, { verified: true, status: 'cancelled', decision: null, fingerprint: record.fingerprint });
      const cli = offline('verify', verify(record), noEngine);
      assert.equal(cli.status, 0, cli.stderr);
      assert.deepEqual(JSON.parse(cli.stdout), checked);
      assert.deepEqual(await request('run', { ...approved, resume: resume(record) }), record);
      const replay = offline('run', { ...approved, resume: resume(record) }, noEngine);
      assert.equal(replay.status, 3, replay.stderr);
      assert.deepEqual(JSON.parse(replay.stdout), record);
    }
    const tampered = { ...stopped, cancellation: { checkpoint_fingerprint: empty.cancellation.checkpoint_fingerprint } };
    assert.equal((await request('verify', verify(tampered), 422)).error, 'system_suite_execution_record_replay_mismatch');
    assert.equal(invocations, before);
    sub.diagnostic(`Cancelled before dispatch ${empty.fingerprint}, cancelled after one case ${stopped.fingerprint}, prefix ${first.fingerprint}`);
  });

  let ready;
  try {
    process.env.OPEN_EVALS_PYTHON = join(directory, 'missing-python');
    ready = await request('run', { ...approved, resume: resume(first) });
    assert.equal(ready.status, 'ready');
    assert.equal(ready.suite, null);
    assert.equal((await request('verify', verify(ready))).status, 'ready');
    assert.equal(invocations, 12);
  } finally {
    process.env.OPEN_EVALS_PYTHON = env.OPEN_EVALS_PYTHON;
  }
  const completed = await request('run', { ...approved, resume: resume(ready) });
  assert.equal(completed.status, 'completed');
  assert.deepEqual(completed.sources, ready.sources);
  assert.equal(completed.suite.decision, 'pass');
  assert.equal(invocations, 12);
  assert.deepEqual(await request('run', { ...approved, resume: resume(completed) }), completed);
  assert.equal(invocations, 12);
  assert.deepEqual(await request('verify', verify(completed)),
    { verified: true, fingerprint: completed.fingerprint, status: 'completed', decision: 'pass' });
  for (const record of [ready, completed]) {
    assert.equal((await request('cancel', { plan: approved.plan, expectedPlanFingerprint: approved.expectedPlanFingerprint,
      resume: resume(record) }, 409)).error, 'system_suite_execution_not_cancellable');
  }
  try {
    process.env.OPEN_EVALS_PYTHON = join(directory, 'missing-python');
    assert.equal((await request('verify', verify(completed), 503)).error, 'system_suite_engine_failed');
  } finally {
    process.env.OPEN_EVALS_PYTHON = env.OPEN_EVALS_PYTHON;
  }

  const unavailable = structuredClone(draft);
  unavailable.agents[0].datasets[0].cases[0].input.amount = 42;
  const stopPlan = await request('plan', unavailable);
  const stopped = await request('run', stopPlan);
  const callsAtStop = invocations;
  assert.equal(stopped.status, 'stopped');
  assert.deepEqual(stopped.stop, { system_id: council.systemId, dataset_id: 'standard', case_id: 'standard-1',
    reason: 'required_result_unavailable' });
  assert.equal(stopped.sources.length, 1);
  assert.ok(callsAtStop > 12 && callsAtStop <= 17);
  assert.deepEqual(await request('run', { ...stopPlan, resume: resume(stopped) }), stopped);
  assert.equal(invocations, callsAtStop);
  assert.equal((await request('verify', { record: stopped, expectedPlanFingerprint: stopPlan.expectedPlanFingerprint })).status, 'stopped');
  t.diagnostic(`Execution plan ${approved.expectedPlanFingerprint}, pending ${first.fingerprint}, ready ${ready.fingerprint}, completed ${completed.fingerprint}, stopped ${stopped.fingerprint}`);

  await t.test('sealed batches run concurrently, stop on an unreachable dataset and replay the exact boundary', async sub => {
    const rows = [44, 40, 40, 40].map((amount, index) => ({ case_id: `batch-${index}`, input: { amount } }));
    const batched = { ...draft, schema: 'open-evals-system-suite-execution-draft-v2', suite_id: 'batch-fixture', maximum_invocations: 10,
      stop_policy: { batch_size: 2, stop_on_unreachable_dataset: true },
      agents: [agent(systems[0], [{ id: 'batch', threshold: 80, cases: rows }, dataset('later', 'later-0')])] };
    const before = invocations;
    const batch = await request('plan', batched);
    assert.equal(batch.plan.schema, 'open-evals-system-suite-execution-plan-v2');
    assert.deepEqual(batch.plan.stop_policy, batched.stop_policy);
    const plannedCli = offline('plan', batched, { SYSTEM_TEST_FORBID_LOAD: '1' });
    assert.equal(plannedCli.status, 0, plannedCli.stderr);
    assert.deepEqual(JSON.parse(plannedCli.stdout), batch);
    assert.equal((await request('plan', { ...batched, stop_policy: { ...batched.stop_policy, batch_size: 9 } }, 422)).error,
      'system_suite_stop_policy_invalid');
    assert.equal((await request('run', { ...batch, maxCases: 1 }, 422)).error, 'system_suite_execution_slice_smaller_than_next_batch');
    const editedPlan = { ...batch.plan, stop_policy: { ...batch.plan.stop_policy, stop_on_unreachable_dataset: false } };
    assert.equal((await request('run', { ...batch, plan: editedPlan }, 422)).error, 'system_suite_execution_plan_pin_mismatch');
    assert.equal(invocations, before);

    let active = 0, peak = 0;
    observeInvocation = async ({ node }) => {
      if (node?.id !== 'extract') return;
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 25));
      active--;
    };
    sub.after(() => { observeInvocation = undefined; });
    const early = await request('run', batch);
    assert.equal(peak, 2);
    assert.equal(early.schema, 'open-evals-system-suite-execution-v2');
    assert.equal(early.status, 'stopped');
    assert.equal(early.suite, null);
    assert.deepEqual(early.sources.map(source => source.request.caseId), ['batch-0', 'batch-1']);
    assert.deepEqual(early.stop, { system_id: systems[0].systemId, dataset_id: 'batch', case_id: 'batch-1',
      reason: 'dataset_pass_impossible', observed_cases: 2, passed_cases: 1, total_cases: 4, max_possible_pass_rate: 75, threshold: 80 });
    assert.equal(invocations, before + 4);
    assert.deepEqual(await request('run', { ...batch, resume: resume(early) }), early);
    assert.equal(invocations, before + 4);
    const verifyBatch = record => ({ record, expectedPlanFingerprint: batch.expectedPlanFingerprint });
    const proof = await request('verify', verifyBatch(early));
    assert.deepEqual(proof, { verified: true, fingerprint: early.fingerprint, status: 'stopped', decision: null });
    const cliProof = offline('verify', verifyBatch(early), { SYSTEM_TEST_FORBID_LOAD: '1' });
    assert.equal(cliProof.status, 0, cliProof.stderr);
    assert.deepEqual(JSON.parse(cliProof.stdout), proof);
    const offlineStop = offline('run', batch);
    assert.equal(offlineStop.status, 3, offlineStop.stderr);
    assert.deepEqual(JSON.parse(offlineStop.stdout), early);

    observeInvocation = undefined;
    const control = await request('plan', { ...batched, stop_policy: { ...batched.stop_policy, stop_on_unreachable_dataset: false } });
    const slice = await request('run', { ...control, maxCases: 3 });
    assert.equal(slice.status, 'pending');
    assert.deepEqual(slice.sources, early.sources);
    const partial = { ...early, sources: early.sources.slice(0, 1) };
    assert.equal((await request('verify', verifyBatch(partial), 422)).error, 'system_suite_execution_checkpoint_not_at_batch_boundary');
    const cancellation = { plan: control.plan, expectedPlanFingerprint: control.expectedPlanFingerprint, resume: resume(slice) };
    const invalidBoundary = { ...slice, sources: slice.sources.slice(0, 1) };
    assert.equal((await request('cancel', { ...cancellation, resume: resume(invalidBoundary) }, 422)).error,
      'system_suite_execution_checkpoint_not_at_batch_boundary');
    const cancelled = await request('cancel', cancellation);
    assert.equal(cancelled.status, 'cancelled');
    assert.deepEqual(cancelled.sources, slice.sources);
    assert.equal(cancelled.cancellation.checkpoint_fingerprint, slice.fingerprint);
    assert.equal((await request('cancel', { plan: batch.plan, expectedPlanFingerprint: batch.expectedPlanFingerprint,
      resume: resume(early) }, 409)).error, 'system_suite_execution_not_cancellable');
    const complete = await request('run', { ...control, resume: resume(slice) });
    assert.equal(complete.status, 'completed');
    assert.notEqual(complete.suite.decision, 'pass');
    assert.equal(complete.sources.length, 5);
    assert.deepEqual(complete.sources.slice(0, 2), slice.sources);
    assert.equal((await request('verify', verifyBatch({ ...early, sources: complete.sources }), 422)).error,
      'system_suite_execution_source_after_stop');

    const borderline = await request('plan', { ...batched, agents: [agent(systems[0], [
      { id: 'borderline', threshold: 66.667, cases: rows.slice(0, 3) },
    ])] });
    const rounded = await request('run', borderline);
    assert.equal(rounded.status, 'completed');
    assert.equal(rounded.suite.engine_suite.agents[0].datasets[0].gate.passed, true);

    const missing = structuredClone(batched);
    missing.agents[0].datasets[0].cases[0].input.abort = true;
    const missingPlan = await request('plan', missing);
    const beforeMissing = invocations;
    const unavailableBatch = await request('run', missingPlan);
    assert.equal(unavailableBatch.status, 'stopped');
    assert.equal(unavailableBatch.stop.reason, 'required_result_unavailable');
    assert.equal(unavailableBatch.stop.case_id, 'batch-0');
    assert.deepEqual(unavailableBatch.sources.map(source => source.decision), ['infrastructure_error', 'pass']);
    assert.equal(invocations, beforeMissing + 3);
    assert.equal((await request('verify', { record: unavailableBatch, expectedPlanFingerprint: missingPlan.expectedPlanFingerprint })).status,
      'stopped');
    sub.diagnostic(`Batched suite plan ${batch.expectedPlanFingerprint}, stopped ${early.fingerprint}, completed control ${complete.fingerprint}`);
  });
});

test('registered suites pin and retain aggregation through a partial run and offline replay', { timeout: 45000 }, async t => {
  const { registryPath, systems } = await fixture(t, { release: true });
  const loaded = await loadSystemRegistry(registryPath);
  let calls = 0;
  const registry = { list: () => loaded.list(), get(id, fingerprint) {
    const binding = loaded.get(id, fingerprint);
    return { ...binding, driver: async request => {
      calls++;
      return binding.driver(request);
    } };
  } };
  const env = { PATH: process.env.PATH,
    PYTHONPATH: fileURLToPath(new URL('../../python/open_evals_engine/src', import.meta.url)),
    OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12' };
  const prior = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  let sourceChecks = 0;
  const engineCommands = [];
  const server = createSystemWorker({ token, registry, engine: {
    async checkSource() { sourceChecks++; },
    runEngine(args, input, limits) {
      engineCommands.push(args[0]);
      return runSystemEngine(args, input, limits);
    },
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const route = '/v1/system-suites/execution/';
  const request = async (operation, body, status = 200) => {
    const response = await post(origin, route + operation, body);
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  const single = systems.find(binding => binding.systemId === 'single-agent');
  const draft = {
    schema: 'open-evals-system-suite-execution-draft-v4', suite_id: 'fixture-policy', maximum_invocations: 4,
    stop_policy: { batch_size: 1, stop_on_unreachable_dataset: false },
    aggregation: aggregationPolicy(),
    policy: { overall_threshold: 100, ci_threshold: 80, criticality_thresholds: {} },
    agents: [{ id: single.systemId, binding_fingerprint: single.bindingFingerprint,
      risk_profile: 'critical_risk', eval_set_threshold: 100, dataset_pass_rate_threshold: 100,
      datasets: [{ id: 'cases', threshold: 100, cases: ['one', 'two'].map(case_id => ({ case_id, input: { amount: 40 } })) }] }],
  };
  const prepared = await request('plan', draft);
  assert.deepEqual(engineCommands, ['suite-aggregation-plan']);
  assert.equal(sourceChecks, 1);
  const aggregationPath = '/v1/system-suites/aggregation/plan';
  const manifests = evaluator => ({
    aggregation: draft.aggregation,
    matrices: { [single.systemId]: [{ dataset: 'cases', dataset_kind: 'benchmark',
      evaluators: [{ name: evaluator }], rows: ['one', 'two'] }] },
  });
  assert.equal((await post(origin, aggregationPath, manifests('system-case'), {})).status, 401);
  const compiled = await post(origin, aggregationPath, manifests('system-case'));
  assert.equal(compiled.status, 200);
  const { aggregationFingerprint } = await compiled.json();
  assert.deepEqual(engineCommands, ['suite-aggregation-plan', 'suite-aggregation-plan']);
  const harbor = await post(origin, aggregationPath, manifests('harbor-task'));
  assert.equal(harbor.status, 422);
  assert.deepEqual(await harbor.json(), { error: 'system_suite_harbor_disabled' });
  assert.equal(engineCommands.length, 2);
  const cliPlan = run(['suite-execution-plan', '-', '--registry', registryPath], JSON.stringify(draft), env);
  assert.equal(cliPlan.status, 0, cliPlan.stderr);
  assert.deepEqual(JSON.parse(cliPlan.stdout), prepared);
  const invalid = structuredClone(prepared);
  invalid.plan.aggregation.agent.weights = { irrelevant: 1 };
  invalid.expectedPlanFingerprint = stableHash(invalid.plan, 64);
  assert.equal((await request('run', invalid, 422)).error, 'system_suite_aggregation_invalid');
  invalid.plan.aggregation = null;
  invalid.expectedPlanFingerprint = stableHash(invalid.plan, 64);
  assert.equal((await request('run', invalid, 422)).error, 'system_suite_aggregation_invalid');
  assert.equal(calls, 0);
  const first = await request('run', { ...prepared, maxCases: 1 });
  assert.equal(first.status, 'pending');
  const completed = await request('run', { ...prepared, resume: { record: first, expectedFingerprint: first.fingerprint } });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.suite.decision, 'soft_fail');
  assert.equal(completed.suite.engine_suite.aggregation_fingerprint, aggregationFingerprint);
  assert.deepEqual(completed.sources.slice(0, 1), first.sources);
  assert.equal(calls, 2);
  const envelope = { record: completed, expectedPlanFingerprint: prepared.expectedPlanFingerprint };
  const receipt = await request('verify', envelope);
  assert.deepEqual(receipt, { verified: true, fingerprint: completed.fingerprint, status: 'completed', decision: 'soft_fail' });
  const verification = run(['suite-execution-verify', '-'], JSON.stringify(envelope),
    { ...env, SYSTEM_TEST_FORBID_LOAD: '1' });
  assert.equal(verification.status, 0, verification.stderr);
  assert.deepEqual(JSON.parse(verification.stdout), receipt);
  assert.equal(calls, 2);
  t.diagnostic(`Policy execution ${completed.fingerprint}; compiled policy ${completed.suite.engine_suite.aggregation_fingerprint}`);

  const grouped = structuredClone(draft);
  grouped.maximum_invocations = 8;
  grouped.stop_policy.stop_on_unreachable_dataset = true;
  grouped.agents[0].datasets[0] = { id: 'cases', threshold: 50, cases: [44, 40, 40, 40].map((amount, index) =>
    ({ case_id: `group-${index}`, input: { amount } })) };
  grouped.aggregation.dataset.threshold = 70;
  grouped.aggregation.task_groups = { [single.systemId]: { cases: {
    paired: ['group-0', 'group-1'], left: ['group-2'], right: ['group-3'],
  } } };
  const approved = await request('plan', grouped);
  const stopped = await request('run', approved);
  assert.equal(calls, 3);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.suite, null);
  assert.deepEqual(stopped.sources.map(item => item.request.caseId), ['group-0']);
  assert.deepEqual(stopped.stop, { reason: 'dataset_aggregation_impossible', system_id: single.systemId,
    dataset_id: 'cases', case_id: 'group-0', observed_cases: 1, passed_cases: 0, total_cases: 4,
    max_possible_score: 2 / 3 * 100, threshold: 70, bound_reasons: ['threshold_not_met'] });
  assert.deepEqual(await request('run', { ...approved, resume: { record: stopped, expectedFingerprint: stopped.fingerprint } }), stopped);
  assert.equal(calls, 3);

  const stoppedEnvelope = { record: stopped, expectedPlanFingerprint: approved.expectedPlanFingerprint };
  const stoppedReceipt = await request('verify', stoppedEnvelope);
  const offlineStop = run(['suite-execution-verify', '-'], JSON.stringify(stoppedEnvelope), env);
  assert.equal(offlineStop.status, 0, offlineStop.stderr);
  assert.deepEqual(JSON.parse(offlineStop.stdout), stoppedReceipt);
  const editedStop = { ...stopped, stop: { ...stopped.stop, max_possible_score: 75 } };
  assert.equal((await request('verify', { ...stoppedEnvelope, record: editedStop }, 422)).error,
    'system_suite_execution_record_replay_mismatch');

  const reachable = structuredClone(grouped);
  reachable.aggregation.task = { reducer: 'mean', threshold: 50 };
  reachable.aggregation.dataset.threshold = 100;
  reachable.agents[0].datasets[0].threshold = 100;
  const reachableResult = await request('run', await request('plan', reachable));
  assert.equal(calls, 7);
  assert.equal(reachableResult.status, 'completed');
  const extra = { ...stopped, sources: [...stopped.sources, reachableResult.sources[1]] };
  assert.equal((await request('verify', { ...stoppedEnvelope, record: extra }, 422)).error,
    'system_suite_execution_source_after_stop');
  t.diagnostic(`Grouped stop ${stopped.fingerprint}; reachable control ${reachableResult.fingerprint}`);
});

test('token budgets count graph and council receipts and stop before the next batch', { timeout: 30000 }, async t => {
  const { registryPath, systems } = await fixture(t, { metered: true, fallback: true });
  const loaded = await loadSystemRegistry(registryPath);
  let calls = 0;
  const dispatch = driver => async request => { calls++; return driver(request); };
  const registry = { list: () => loaded.list(), get(id, fingerprint) {
    const binding = loaded.get(id, fingerprint);
    return { ...binding, driver: dispatch(binding.driver), ...(binding.judge ? { judge: dispatch(binding.judge) } : {}) };
  } };
  const env = { PATH: process.env.PATH,
    PYTHONPATH: fileURLToPath(new URL('../../python/open_evals_engine/src', import.meta.url)),
    OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12' };
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const worker = createSystemWorker({ token, registry });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(async () => {
    worker.closeAllConnections();
    await new Promise(resolve => worker.close(resolve));
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const origin = `http://127.0.0.1:${worker.address().port}`;
  async function operation(name, input, status = 200) {
    const response = await post(origin, '/v1/system-suites/execution/' + name, input);
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  }
  const offline = (name, input, status) => {
    const result = run([`suite-execution-${name}`, '-', ...(name === 'run' ? ['--registry', registryPath] : [])],
      JSON.stringify(input), env);
    assert.equal(result.status, status, result.stderr);
    return JSON.parse(result.stdout);
  };
  const approve = (max_tokens, { binding = systems[5], inputs = [{ amount: 40 }, { amount: 40 }, { amount: 40 }],
    batchSize = 2, status = 200 } = {}) => operation('plan', {
    schema: 'open-evals-system-suite-execution-draft-v2', suite_id: 'metered-suite', maximum_invocations: 15,
    stop_policy: { batch_size: batchSize, stop_on_unreachable_dataset: false, max_tokens },
    agents: [{ id: binding.systemId, binding_fingerprint: binding.bindingFingerprint,
      risk_profile: 'critical_risk', eval_set_threshold: 100, dataset_pass_rate_threshold: 100,
      datasets: [{ id: 'cases', threshold: 100, cases: inputs.map((input, i) => ({ case_id: `case-${i + 1}`, input })) }] }],
    policy: { overall_threshold: 100, ci_threshold: 100, criticality_thresholds: { critical: 100 } },
  }, status);
  const verify = (approved, record) => ({ record, expectedPlanFingerprint: approved.expectedPlanFingerprint });
  const resume = record => ({ record, expectedFingerprint: record.fingerprint });

  for (const maxTokens of [-1, 2.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await approve(maxTokens, { status: 422 })).error, 'system_suite_stop_policy_invalid');
  }
  const zero = await approve(0);
  const noCalls = await operation('run', zero);
  assert.deepEqual(noCalls.stop, { reason: 'zero_budget' });
  assert.equal(noCalls.sources.length, 0);
  assert.equal(noCalls.status, 'stopped');
  assert.equal(noCalls.usage.reportedTokens, '0');
  assert.equal(calls, 0);
  assert.deepEqual(offline('run', zero, 3), noCalls);
  assert.equal((await operation('verify', verify(zero, noCalls))).status, 'stopped');

  const capped = await approve(72);
  const stopped = await operation('run', capped);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.stop.reason, 'token_limit_exceeded');
  assert.equal(stopped.stop.case_id, 'case-2');
  assert.equal(calls, 10);
  assert.deepEqual(stopped.usage, { maximumTokens: 72, reportedTokens: '72',
    targets: { inputTokens: '20', outputTokens: '8', missingReceipts: 0 },
    judges: { inputTokens: '36', outputTokens: '8', missingReceipts: 0 } });
  assert.deepEqual(offline('run', capped, 3), stopped);
  assert.deepEqual(await operation('run', { ...capped, resume: resume(stopped) }), stopped);
  assert.equal(calls, 10);
  const proof = await operation('verify', verify(capped, stopped));
  assert.deepEqual(offline('verify', verify(capped, stopped), 0), proof);
  const edited = structuredClone(stopped);
  edited.usage.reportedTokens = '71';
  delete edited.fingerprint;
  edited.fingerprint = stableHash(edited, 64);
  assert.equal((await operation('verify', verify(capped, edited), 422)).error, 'system_suite_execution_record_replay_mismatch');

  const exact = await approve(108);
  const prefix = await operation('run', { ...exact, maxCases: 2 });
  assert.equal(prefix.status, 'pending');
  assert.equal(prefix.usage.reportedTokens, '72');
  const ready = await operation('run', { ...exact, resume: resume(prefix) });
  assert.equal(ready.status, 'completed');
  assert.equal(ready.suite.decision, 'pass');
  assert.equal(ready.usage.reportedTokens, '108');
  assert.equal(calls, 25);

  const over = await approve(35, { inputs: [{ amount: 40 }] });
  const last = await operation('run', over);
  assert.equal(last.stop.reason, 'token_limit_exceeded');
  assert.equal(last.usage.reportedTokens, '36');
  assert.equal(last.suite, null);

  for (const [role, config, total] of [
    ['targets', { inputs: [{ amount: 40, variant: 'missing-target' }] }, '29'],
    ['judges', { binding: systems[3], inputs: [{ amount: 44 }] }, '14'],
  ]) {
    const missing = await operation('run', await approve(200, config));
    assert.equal(missing.status, 'stopped');
    assert.equal(missing.stop.reason, 'usage_missing_for_budget_enforcement');
    assert.equal(missing.usage[role].missingReceipts, 1);
    assert.equal(missing.usage.reportedTokens, total);
  }
  const cascade = await operation('run', await approve(200, { binding: systems.at(-1), inputs: [{ amount: 41 }] }));
  assert.equal(cascade.status, 'completed');
  assert.equal(cascade.usage.reportedTokens, '32');
  assert.deepEqual(cascade.usage.judges, { inputTokens: '15', outputTokens: '3', missingReceipts: 0 });
  t.diagnostic(`Token budget stopped ${stopped.fingerprint}; complete at cap ${ready.fingerprint}; zero ${noCalls.fingerprint}`);
});

test('paired suite token and cost limits catch regressions beneath unchanged quality', { timeout: 60000 }, async t => {
  const { registryPath, systems } = await fixture(t, {
    metered: true, release: true, usageVariants: true, pricedCandidate: true,
  });
  const registry = await loadSystemRegistry(registryPath, { loadDrivers: false });
  const env = { PATH: process.env.PATH,
    PYTHONPATH: fileURLToPath(new URL('../../python/open_evals_engine/src', import.meta.url)),
    OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12' };
  const oldPythonEnv = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const worker = createSystemWorker({ token, registry });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(async () => {
    worker.closeAllConnections();
    await new Promise(resolve => worker.close(resolve));
    for (const [key, value] of oldPythonEnv) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const origin = `http://127.0.0.1:${worker.address().port}`;
  async function operation(name, body, status = 200) {
    const response = await post(origin, '/v1/system-suite-comparisons/' + name, body);
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value;
  }
  const offline = (name, body, status = 0) => {
    const result = run([`suite-comparison-${name}`, '-'], JSON.stringify(body), { ...env, SYSTEM_TEST_FORBID_LOAD: '1' });
    assert.equal(result.status, status, result.stderr);
    return JSON.parse(result.stdout);
  };
  const [left, right, premium] = systems.filter(binding => binding.systemId === 'single-agent');
  const assemble = (binding, id, variants) => {
    const artifacts = variants.map((variant, index) => {
      const value = run(['run', '-', '--registry', registryPath], JSON.stringify({
        systemId: binding.systemId, bindingFingerprint: binding.bindingFingerprint, caseId: `case-${index + 1}`,
        input: { amount: 40, variant },
      }), env);
      assert.equal(value.status, 0, value.stderr);
      return JSON.parse(value.stdout);
    });
    const plan = { schema: 'open-evals-system-suite-plan-v1', suite_id: id,
      agents: [{ id: binding.systemId, binding_fingerprint: binding.bindingFingerprint, risk_profile: 'critical_risk',
        eval_set_threshold: 100, dataset_pass_rate_threshold: 100, datasets: [{ id: 'graph', threshold: 100,
          cases: artifacts.map(sample => ({ case_id: sample.request.caseId, input_hash: sample.run.inputHash,
            artifact_fingerprint: sample.fingerprint })) }] }],
      policy: { overall_threshold: 100, ci_threshold: 100, criticality_thresholds: { critical: 100 } } };
    return { arm: { plan, expectedPlanFingerprint: stableHash(plan, 64) },
      sources: Object.fromEntries(artifacts.map(sample => [sample.fingerprint, sample])) };
  };
  const limit = { systemId: left.systemId, scope: 'targets', maximumIncreaseTokens: 0, maximumCaseIncreaseTokens: 0 };
  const judgeLimit = { systemId: left.systemId, scope: 'judges', maximumIncreaseTokens: 0 };
  const pair = (variants, tokenLimits) => {
    const before = assemble(left, 'baseline', variants);
    const after = assemble(right, 'candidate', variants);
    return { plan: { schema: 'open-evals-system-suite-comparison-plan-v3', baseline: before.arm, candidate: after.arm,
      maximumHarborRegressionRate: 0, tokenLimits }, sources: { baseline: before.sources, candidate: after.sources } };
  };
  const seal = async value => ({ ...value, expectedComparisonFingerprint: (await operation('plan', value.plan)).comparisonFingerprint });
  const matched = pair(['metered-growth', 'metered-saving'], [limit, judgeLimit]);
  const planned = await seal(matched);
  assert.deepEqual(offline('plan', matched.plan), { comparisonFingerprint: planned.expectedComparisonFingerprint });
  const report = await operation('compare', planned);
  assert.equal(report.schema, 'open-evals-system-suite-comparison-v3');
  assert.equal(report.candidate.decision, 'pass');
  assert.equal(report.decision, 'fail');
  assert.deepEqual(report.report.reasons, ['graph_token_regression_exceeded']);
  assert.deepEqual(report.tokenUsage[0], { systemId: left.systemId, scope: 'targets',
    baseline: { reportedTokens: '14', missingReceipts: 0 }, candidate: { reportedTokens: '14', missingReceipts: 0 },
    increaseTokens: '0', incompleteCases: [], regressedCases: [{ caseId: 'case-1', increaseTokens: '4' }], decision: 'fail' });
  assert.equal(report.tokenUsage[1].decision, 'pass');
  assert.deepEqual(offline('compare', planned, 3), report);
  const verify = { record: report, sources: planned.sources, expectedComparisonFingerprint: planned.expectedComparisonFingerprint };
  assert.deepEqual(offline('verify', verify), await operation('verify', verify));
  const forged = structuredClone(report);
  forged.tokenUsage[0].decision = 'pass';
  delete forged.fingerprint;
  forged.fingerprint = stableHash(forged, 64);
  assert.equal((await operation('verify', { ...verify, record: forged }, 422)).error, 'system_suite_comparison_record_replay_mismatch');

  const allowed = await seal({ ...matched, plan: { ...matched.plan, tokenLimits: [{ ...limit, maximumCaseIncreaseTokens: 4 }] } });
  assert.equal((await operation('compare', allowed)).decision, 'pass');
  const growth = await operation('compare', await seal(pair(['metered-growth'], [judgeLimit,
    { ...limit, scope: 'combined', maximumCaseIncreaseTokens: 4 }])));
  assert.equal(growth.decision, 'fail');
  assert.equal(growth.tokenUsage[1].increaseTokens, '4');
  assert.deepEqual(growth.tokenUsage[1].regressedCases, []);
  const missingPair = pair(['metered-missing'], [limit, judgeLimit]);
  const missing = await operation('compare', await seal(missingPair));
  assert.equal(missing.decision, 'fail');
  assert.deepEqual(missing.report.reasons, ['graph_token_usage_incomplete']);
  assert.deepEqual(missing.tokenUsage[0].incompleteCases, ['case-1']);
  assert.equal(missing.tokenUsage[0].increaseTokens, null);
  assert.equal(missing.tokenUsage[1].decision, 'pass');

  for (const tokenLimits of [[], [limit, limit], [{ ...limit, maximumIncreaseTokens: -1 }], [{ ...limit, systemId: 'unregistered' }]]) {
    assert.equal((await operation('plan', { ...matched.plan, tokenLimits }, 422)).error, 'system_suite_comparison_token_limits_invalid');
  }
  assert.equal((await operation('compare', { ...planned, plan: allowed.plan }, 422)).error, 'system_suite_comparison_pin_mismatch');

  const rate = { provider: 'fixture-provider', model: 'fixture-llm-model',
    inputMicrousdPerMillion: 250_001, outputMicrousdPerMillion: 500_000 };
  const costLimit = { systemId: left.systemId, scope: 'targets',
    maximumIncreaseMicrousd: 0, maximumCaseIncreaseMicrousd: 1 };
  const costPolicy = { rates: [rate], limits: [costLimit] };
  const price = (fixture, policy) => {
    const { tokenLimits, ...original } = fixture.plan;
    return { ...fixture, plan: { ...original, schema: 'open-evals-system-suite-comparison-plan-v4', costPolicy: policy } };
  };
  const priced = await seal(price(matched, costPolicy));
  const costs = await operation('compare', priced);
  assert.equal(costs.schema, 'open-evals-system-suite-comparison-v4');
  assert.equal(costs.candidate.decision, 'pass');
  assert.deepEqual(costs.report.reasons, ['graph_cost_regression_exceeded']);
  assert.deepEqual(costs.estimatedCost[0], { systemId: left.systemId, scope: 'targets',
    baseline: { knownMicrousd: '4.50001', missingUsage: 0, missingRates: 0 },
    candidate: { knownMicrousd: '4.50001', missingUsage: 0, missingRates: 0 },
    increaseMicrousd: '0', incompleteCases: [],
    regressedCases: [{ caseId: 'case-1', increaseMicrousd: '1.000004' }], decision: 'fail' });
  assert.deepEqual(offline('compare', priced, 3), costs);
  const replayCost = { record: costs, sources: priced.sources, expectedComparisonFingerprint: priced.expectedComparisonFingerprint };
  assert.deepEqual(offline('verify', replayCost), await operation('verify', replayCost));
  const edited = structuredClone(costs);
  delete edited.fingerprint;
  edited.estimatedCost[0].regressedCases = [];
  edited.fingerprint = stableHash(edited, 64);
  assert.equal((await operation('verify', { ...replayCost, record: edited }, 422)).error, 'system_suite_comparison_record_replay_mismatch');

  const absentRate = await operation('compare', await seal(price(matched, {
    ...costPolicy, rates: [{ ...rate, model: 'unused-fixture-model' }],
  })));
  assert.deepEqual(absentRate.report.reasons, ['graph_cost_evidence_incomplete']);
  assert.equal(absentRate.estimatedCost[0].candidate.missingRates, 2);
  assert.equal(absentRate.estimatedCost[0].increaseMicrousd, null);
  const missingUsage = await operation('compare', await seal(price(missingPair, costPolicy)));
  assert.deepEqual(missingUsage.report.reasons, ['graph_cost_evidence_incomplete']);
  assert.equal(missingUsage.estimatedCost[0].candidate.missingUsage, 1);
  const within = await operation('compare', await seal(price(allowed, {
    ...costPolicy, limits: [{ ...costLimit, maximumCaseIncreaseMicrousd: 2 }],
  })));
  assert.equal(within.decision, 'pass');
  const both = await operation('compare', await seal({
    ...priced, plan: { ...priced.plan, tokenLimits: [limit], costPolicy },
  }));
  assert.deepEqual(both.report.reasons, ['graph_token_regression_exceeded', 'graph_cost_regression_exceeded']);
  const cheapCase = assemble(left, 'cheap', ['matched-tokens']);
  const premiumCase = assemble(premium, 'premium', ['matched-tokens']);
  const priceModel = (model, inputMicrousdPerMillion) => ({
    ...rate, model, inputMicrousdPerMillion, outputMicrousdPerMillion: 0,
  });
  const premiumRates = [priceModel('fixture-llm-model', 1_000_000), priceModel('fixture-premium-model', 3_000_000),
    priceModel('fixture-qualitative', 2_000_000)];
  const premiumReport = await operation('compare', await seal({
    plan: { ...priced.plan, baseline: cheapCase.arm, candidate: premiumCase.arm, tokenLimits: [limit],
      costPolicy: { rates: premiumRates, limits: [{ ...costLimit, scope: 'combined' }] } },
    sources: { baseline: cheapCase.sources, candidate: premiumCase.sources },
  }));
  assert.equal(premiumReport.tokenUsage[0].decision, 'pass');
  assert.equal(premiumReport.estimatedCost[0].baseline.knownMicrousd, '11');
  assert.equal(premiumReport.estimatedCost[0].candidate.knownMicrousd, '21');
  assert.equal(premiumReport.estimatedCost[0].increaseMicrousd, '10');
  assert.deepEqual(premiumReport.report.reasons, ['graph_cost_regression_exceeded']);
  for (const policy of [{ ...costPolicy, rates: [rate, rate] },
    { ...costPolicy, limits: [{ ...costLimit, maximumIncreaseMicrousd: -1 }] },
    { ...costPolicy, limits: [{ ...costLimit, systemId: 'unregistered' }] }]) {
    assert.equal((await operation('plan', price(matched, policy).plan, 422)).error, 'system_suite_comparison_cost_policy_invalid');
  }
  t.diagnostic(`Pinned prices ${priced.expectedComparisonFingerprint}; archived cost report ${costs.fingerprint}`);
  t.diagnostic(`Paired token policy ${planned.expectedComparisonFingerprint}, case regression ${report.fingerprint}, incomplete ${missing.fingerprint}`);
});

test('paired suite and system release resource gates replay original parallel graph timings', { timeout: 45000 }, async t => {
  const systemId = 'timed-graph';
  const node = (id, kind, dependsOn = []) => ({ id, kind, adapter: 'fixture', provider: 'fixture',
    model: 'target-v1', instructions: 'Return the approved response.', dependsOn, reads: dependsOn,
    receiveInput: !dependsOn.length, output: { type: 'string' } });
  const timedPlan = readSystemPlan({ schema: 'open-evals-system-plan-v10', id: systemId, concurrency: 2,
    nodes: [node('first', 'llm'), node('second', 'agent'), node('merge', 'llm', ['first', 'second'])],
    outputs: ['merge'], checks: [
      { id: 'overlap', kind: 'parallel_overlap', severity: 'required', nodes: ['first', 'second'] },
      { id: 'quality', kind: 'semantic', severity: 'required', minimumScore: 80,
        rubric: 'Check the approved response.', judge: { adapter: 'fixture', provider: 'fixture', model: 'judge-v1' },
        evidence: [{ id: 'answer', source: { kind: 'node_output', node: 'merge', path: [] } }] },
    ] });
  const sameInstrument = 'c'.repeat(64);
  let dispatches = 0;
  const fixtures = [10, 220].map((milliseconds, index) => {
    const reference = systemBindingReference(timedPlan, String(index + 1).repeat(64), sameInstrument);
    return { plan: timedPlan, reference, async driver({ node: current, evidence }) {
      dispatches++;
      if (index === 1 && evidence.input?.unavailable) throw new Error('Candidate fixture unavailable');
      await delay(current.id === 'merge' ? 8 : milliseconds);
      return { adapter: current.adapter, provider: current.provider, model: current.model,
        requestId: 'fixture-' + current.id, output: 'approved', usage: { inputTokens: 5, outputTokens: 2 } };
    }, async judge({ judge: identity }) {
      await delay(20);
      return { ...identity, requestId: 'fixture-judge', score: 100, rationale: 'Approved response.',
        citations: [{ evidenceId: 'answer', quote: 'approved' }] };
    } };
  });
  const env = { PATH: process.env.PATH,
    PYTHONPATH: fileURLToPath(new URL('../../python/open_evals_engine/src', import.meta.url)),
    OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12' };
  const oldPythonEnv = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const worker = createSystemWorker({ token, registry: {
    list: () => fixtures.map(item => item.reference),
    get(id, fingerprint) {
      assert.equal(id, systemId);
      const binding = fixtures.find(item => item.reference.bindingFingerprint === fingerprint);
      assert.ok(binding);
      return binding;
    },
  } });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(async () => {
    worker.closeAllConnections();
    await new Promise(resolve => worker.close(resolve));
    for (const [key, value] of oldPythonEnv) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const origin = `http://127.0.0.1:${worker.address().port}`;
  async function jsonPost(route, payload, status = 200) {
    const response = await post(origin, route, payload);
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  }
  const artifacts = [];
  for (const { reference } of fixtures) {
    const artifact = await jsonPost(runs, { systemId, bindingFingerprint: reference.bindingFingerprint,
      caseId: 'case-1', input: { z: 'confirm', a: 'status' } });
    assert.equal(artifact.decision, 'pass');
    assert.equal(artifact.run.schema, 'open-evals-system-run-v10');
    assert.equal(artifact.run.evaluation.checks[0].status, 'passed');
    assert.ok(artifact.run.timing.targetMicros >= 8_000);
    assert.ok(artifact.run.timing.totalMicros - artifact.run.timing.targetMicros >= 10_000);
    assert.equal((await jsonPost(runs + '/verify', artifact)).fingerprint, artifact.fingerprint);
    artifacts.push(artifact);
  }
  const [before, after] = artifacts;
  const makeArm = (artifact, suite) => {
    const plan = { schema: 'open-evals-system-suite-plan-v1', suite_id: suite,
      agents: [{ id: systemId, binding_fingerprint: artifact.reference.bindingFingerprint,
        risk_profile: 'critical_risk', eval_set_threshold: 100, dataset_pass_rate_threshold: 100,
        datasets: [{ id: 'graph', threshold: 100, cases: [{ case_id: artifact.request.caseId,
          input_hash: artifact.run.inputHash, artifact_fingerprint: artifact.fingerprint }] }] }],
      policy: { overall_threshold: 100, ci_threshold: 100, criticality_thresholds: { critical: 100 } } };
    return { plan, expectedPlanFingerprint: stableHash(plan, 64) };
  };
  const limit = { systemId, scope: 'targets', maximumP95IncreaseMicros: 0 };
  const plan = { schema: 'open-evals-system-suite-comparison-plan-v5', baseline: makeArm(before, 'before'),
    candidate: makeArm(after, 'after'), latencyLimits: [limit], maximumHarborRegressionRate: 0 };
  const base = '/v1/system-suite-comparisons';
  const { comparisonFingerprint } = await jsonPost(base + '/plan', plan);
  const sources = { baseline: { [before.fingerprint]: before }, candidate: { [after.fingerprint]: after } };
  const request = { plan, expectedComparisonFingerprint: comparisonFingerprint, sources };
  const report = await jsonPost(base + '/compare', request);
  assert.equal(report.schema, 'open-evals-system-suite-comparison-v5');
  assert.equal(report.candidate.decision, 'pass');
  assert.deepEqual(report.report.reasons, ['graph_latency_regression_exceeded']);
  assert.deepEqual(report.latency[0], { systemId, scope: 'targets', baselineP95Micros: before.run.timing.targetMicros,
    candidateP95Micros: after.run.timing.targetMicros, increaseP95Micros: after.run.timing.targetMicros - before.run.timing.targetMicros,
    pairedSamples: 1, incompleteCases: [], regressedCases: [], decision: 'fail' });
  const offline = run(['suite-comparison-compare', '-'], JSON.stringify(request), env);
  assert.equal(offline.status, 3, offline.stderr);
  assert.deepEqual(JSON.parse(offline.stdout), report);
  const replay = { record: report, expectedComparisonFingerprint: comparisonFingerprint, sources };
  assert.equal((await jsonPost(base + '/verify', replay)).fingerprint, report.fingerprint);

  const forged = structuredClone(report);
  forged.latency[0].increaseP95Micros = 0;
  delete forged.fingerprint;
  forged.fingerprint = stableHash(forged, 64);
  assert.equal((await jsonPost(base + '/verify', { ...replay, record: forged }, 422)).error,
    'system_suite_comparison_record_replay_mismatch');

  const release = runs + '/release';
  const releaseSources = { baseline: [before], candidate: [after] };
  const releasePlan = { schema: 'open-evals-system-release-plan-v4', systemId,
    baselineBindingFingerprint: before.reference.bindingFingerprint,
    candidateBindingFingerprint: after.reference.bindingFingerprint,
    absoluteThreshold: 100, maximumRegression: 0,
    cases: [{ caseId: before.request.caseId, inputHash: before.run.inputHash,
      baselineFingerprint: before.fingerprint, candidateFingerprint: after.fingerprint }],
    tokenLimits: [{ systemId, scope: 'targets', maximumIncreaseTokens: 0 }],
    costPolicy: {
      rates: [{ provider: 'fixture', model: 'target-v1', inputMicrousdPerMillion: 1_000_000, outputMicrousdPerMillion: 1_000_000 }],
      limits: [{ systemId, scope: 'targets', maximumIncreaseMicrousd: 0 }],
    },
    latencyLimits: [limit],
  };
  const releaseRequest = { plan: releasePlan, sources: releaseSources };
  const sealedRelease = run(['release-plan', '-'], JSON.stringify(releasePlan), env);
  assert.equal(sealedRelease.status, 0, sealedRelease.stderr);
  const { planFingerprint } = JSON.parse(sealedRelease.stdout);
  const decision = await jsonPost(release + '/compare', releaseRequest);
  assert.equal(decision.schema, 'open-evals-system-release-comparison-v4');
  assert.equal(decision.planFingerprint, planFingerprint);
  assert.equal(decision.decision, 'fail');
  assert.equal(decision.report.candidatePassRate, 100);
  assert.deepEqual(decision.report.reasons, report.report.reasons);
  assert.deepEqual(decision.latency, report.latency);
  assert.deepEqual([decision.tokenUsage[0].decision, decision.tokenUsage[0].increaseTokens], ['pass', '0']);
  assert.deepEqual([decision.estimatedCost[0].decision, decision.estimatedCost[0].increaseMicrousd], ['pass', '0']);
  const offlineRelease = run(['release-compare', '-'], JSON.stringify(releaseRequest), env);
  assert.equal(offlineRelease.status, 3, offlineRelease.stderr);
  assert.deepEqual(JSON.parse(offlineRelease.stdout), decision);
  const verifyRelease = { record: decision, sources: releaseSources, expectedPlanFingerprint: planFingerprint };
  const verified = await jsonPost(release + '/verify', verifyRelease);
  const offlineVerify = run(['release-verify', '-'], JSON.stringify(verifyRelease), env);
  assert.equal(offlineVerify.status, 0, offlineVerify.stderr);
  assert.equal(verified.fingerprint, decision.fingerprint);
  assert.deepEqual(JSON.parse(offlineVerify.stdout), verified);

  const allowed = await jsonPost(release + '/compare', { ...releaseRequest, plan: { ...releasePlan,
    latencyLimits: [{ ...limit, maximumP95IncreaseMicros: decision.latency[0].increaseP95Micros }],
  } });
  assert.equal(allowed.decision, 'pass');
  assert.deepEqual(allowed.report.reasons, []);

  const { fingerprint: _releasePin, ...editedDecision } = structuredClone(decision);
  editedDecision.latency[0].increaseP95Micros = 0;
  const editedRelease = { ...editedDecision, fingerprint: digest(JSON.stringify(editedDecision)) };
  await jsonPost(release + '/verify', { ...verifyRelease, record: editedRelease }, 422);
  const { tokenLimits, costPolicy, latencyLimits, ...noLimits } = releasePlan;
  await jsonPost(release + '/compare', { ...releaseRequest, plan: noLimits }, 422);
  await jsonPost(release + '/compare', { ...releaseRequest,
    plan: { ...noLimits, latencyLimits: [{ ...limit, systemId: 'other-graph' }] },
  }, 422);
  const requiredStudy = { caseId: before.request.caseId, planFingerprint: 'a'.repeat(64), recordFingerprint: 'b'.repeat(64) };
  const missingStudy = await jsonPost(release + '/compare', {
    ...releaseRequest, plan: { ...releasePlan, repeatability: [requiredStudy] },
  });
  assert.deepEqual(missingStudy.repeatability, [{ ...requiredStudy, decision: 'missing' }]);
  assert.deepEqual(missingStudy.report.reasons, ['required_repeatability_not_passed', ...report.report.reasons]);
  t.diagnostic(verifyTerminalSystemAlert({
    envelope: { record: missingStudy, expectedPlanFingerprint: missingStudy.planFingerprint, sources: releaseSources },
    target: systemId, kind: 'system', trigger: 'repeatability_failed', releaseId: 'graph-resource-and-study',
  }));

  await t.test('seals resource limits before dispatch and carries them through terminal replay', async sub => {
    const study = runs + '/study';
    const { schema: _releaseSchema, cases: _releaseCases, ...policy } = releasePlan;
    const studyPlan = { ...policy, schema: 'open-evals-system-study-plan-v2', maximumInvocations: 8,
      cases: [{ caseId: before.request.caseId, input: before.request.input }] };
    const { studyFingerprint } = await jsonPost(study + '/plan', studyPlan);
    const sealedStudy = run(['study-plan', '-'], JSON.stringify(studyPlan), env);
    assert.equal(sealedStudy.status, 0, sealedStudy.stderr);
    assert.deepEqual(JSON.parse(sealedStudy.stdout), { studyFingerprint });
    const approved = { plan: studyPlan, expectedStudyFingerprint: studyFingerprint };
    const count = dispatches;
    const { tokenLimits, costPolicy, latencyLimits, ...bare } = studyPlan;
    await jsonPost(study + '/plan', bare, 422);
    await jsonPost(study + '/plan', { ...studyPlan, schema: 'open-evals-system-study-plan-v1' }, 422);
    await jsonPost(study + '/run', { ...approved, plan: { ...studyPlan,
      latencyLimits: [{ ...limit, maximumP95IncreaseMicros: 1_000_000 }],
    } }, 422);
    assert.equal(dispatches, count);

    const archive = await jsonPost(study + '/run', approved);
    assert.equal(dispatches, count + 6);
    assert.equal(archive.invocationLimit, 8);
    assert.equal(archive.studyFingerprint, studyFingerprint);
    assert.equal(archive.readyForComparison, true);
    assert.equal(archive.plan.schema, 'open-evals-system-release-plan-v4');
    for (const field of ['tokenLimits', 'costPolicy', 'latencyLimits']) {
      assert.deepEqual(archive.plan[field], studyPlan[field]);
    }
    assert.equal((await jsonPost(study + '/verify', {
      record: archive, expectedStudyFingerprint: studyFingerprint,
    })).fingerprint, archive.fingerprint);
    const result = await jsonPost(release + '/compare', { plan: archive.plan, sources: archive.sources });
    assert.equal(result.report.candidatePassRate, 100);
    assert.deepEqual(result.report.reasons, ['graph_latency_regression_exceeded']);

    const closing = { record: archive, expectedStudyFingerprint: studyFingerprint, expectedRecordFingerprint: archive.fingerprint };
    const summary = await jsonPost(study + '/release', closing);
    assert.equal(summary.schema, 'open-evals-system-study-release-v2');
    assert.equal(summary.comparisonFingerprint, result.fingerprint);
    assert.deepEqual(summary.reasons, result.report.reasons);
    const offlineSummary = run(['study-release', '-'], JSON.stringify(closing), env);
    assert.equal(offlineSummary.status, 3, offlineSummary.stderr);
    assert.deepEqual(JSON.parse(offlineSummary.stdout), summary);

    const envelope = { record: summary, sources: { study: archive }, expectedPlanFingerprint: studyFingerprint };
    const verified = await jsonPost(study + '/release/verify', envelope);
    assert.equal(verified.fingerprint, summary.fingerprint);
    const offlineVerify = run(['study-release-verify', '-'], JSON.stringify(envelope), env);
    assert.equal(offlineVerify.status, 0, offlineVerify.stderr);
    assert.deepEqual(JSON.parse(offlineVerify.stdout), verified);
    const { fingerprint: _pin, ...body } = summary;
    const forged = { ...body, reasons: [] };
    await jsonPost(study + '/release/verify', {
      ...envelope, record: { ...forged, fingerprint: digest(JSON.stringify(forged)) },
    }, 422);
    assert.equal(dispatches, count + 6);

    async function finishStudy(plan) {
      const { studyFingerprint } = await jsonPost(study + '/plan', plan);
      const record = await jsonPost(study + '/run', { plan, expectedStudyFingerprint: studyFingerprint });
      return jsonPost(study + '/release', {
        record, expectedStudyFingerprint: studyFingerprint, expectedRecordFingerprint: record.fingerprint,
      });
    }
    const metered = await finishStudy({ ...bare, tokenLimits, costPolicy });
    assert.equal(metered.decision, 'pass');
    assert.deepEqual(metered.reasons, []);
    const unavailable = await finishStudy({ ...studyPlan,
      cases: [{ caseId: 'unavailable', input: { unavailable: true } }],
    });
    assert.equal(unavailable.decision, 'fail');
    assert.equal(unavailable.comparisonFingerprint, null);
    assert.deepEqual(unavailable.unavailableCases, { baseline: 0, candidate: 1 });
    assert.deepEqual(unavailable.reasons, ['required_check_evidence_unavailable']);

    sub.diagnostic(verifyTerminalSystemAlert({
      envelope, target: systemId, kind: 'system-study', trigger: 'comparison_failed', releaseId: 'study-resource-gate',
    }));
    if (process.env.OPEN_EVALS_TEST_PAIRED_RESOURCES_EVIDENCE) {
      await writeFile(process.env.OPEN_EVALS_TEST_PAIRED_RESOURCES_EVIDENCE, JSON.stringify(envelope) + '\n',
        { flag: 'wx', mode: 0o600 });
    }
  });

  const retime = timing => {
    const { fingerprint: _pin, ...artifact } = after;
    const { fingerprint: _runPin, ...runBody } = artifact.run;
    runBody.timing = timing;
    artifact.run = { ...runBody, fingerprint: digest(JSON.stringify(runBody)) };
    return { ...artifact, fingerprint: digest(JSON.stringify(artifact)) };
  };
  const edited = retime({ targetMicros: 0, totalMicros: 1 });
  assert.equal(replaySystemArtifact(edited).fingerprint, edited.fingerprint);
  // A self-consistent edit still cannot replace a source in the approved manifest.
  await jsonPost(base + '/compare', { ...request, sources: { ...sources, candidate: { [after.fingerprint]: edited } } }, 422);
  assert.throws(() => replaySystemArtifact(retime({ targetMicros: 5, totalMicros: 1 })), /target duration/);

  const samples = Array.from({ length: 20 }, (_, index) => ({
    ...before, request: { ...before.request, caseId: 'sample-' + index },
    run: { ...before.run, timing: { targetMicros: (index + 1) * 1000, totalMicros: 600_000 } },
  }));
  const slower = samples.map((item, index) => ({ ...item, run: { ...item.run, timing: {
    ...item.run.timing, targetMicros: index === 19 ? 500_000 : item.run.timing.targetMicros + 10_000,
  } } }));
  const [p95] = compareSystemSuiteLatency([{ ...limit, maximumP95IncreaseMicros: 10_000 }], samples, slower);
  assert.deepEqual([p95.baselineP95Micros, p95.candidateP95Micros, p95.decision], [19_000, 29_000, 'pass']);
  const [caseGate] = compareSystemSuiteLatency([{ ...limit, maximumP95IncreaseMicros: 10_000,
    maximumCaseIncreaseMicros: 90_000 }], samples, slower);
  assert.deepEqual(caseGate.regressedCases, [{ caseId: 'sample-19', increaseMicros: 480_000 }]);
  assert.equal(caseGate.decision, 'fail');

  const capturedPlan = readSystemPlan({ schema: timedPlan.schema, id: systemId, concurrency: 1, nodes: [], outputs: [],
    checks: [{ id: 'check', kind: 'equals', severity: 'required',
      source: { kind: 'case_input', path: ['answer'] }, expected: 'approved' }] });
  const capturedBinding = systemBindingReference(capturedPlan, 'f'.repeat(64));
  const captured = await runSystemArtifact(capturedPlan, capturedBinding.driverSha256,
    { systemId, bindingFingerprint: capturedBinding.bindingFingerprint, caseId: 'case-1', input: { answer: 'approved' } }, {});
  assert.equal(captured.run.timing.targetMicros, null);
  assert.equal(compareSystemSuiteLatency([limit], [captured], [captured])[0].decision, 'incomplete');
  assert.equal(compareSystemSuiteLatency([{ ...limit, scope: 'full_case' }], [captured], [captured])[0].decision, 'pass');
});

test('paired studies seal and enforce candidate repeatability within the invocation budget', { timeout: 45000 }, async t => {
  const systemId = 'repeatability-study';
  const graph = readSystemPlan({ schema: 'open-evals-system-plan-v2', id: systemId, concurrency: 1,
    nodes: [{ id: 'target', kind: 'agent', adapter: 'fixture', provider: 'fixture', model: 'target',
      instructions: 'Return the approval.', dependsOn: [], reads: [], receiveInput: true, output: { type: 'string' } }],
    outputs: ['target'], checks: [{ id: 'quality', kind: 'equals', severity: 'required',
      source: { kind: 'node_output', node: 'target', path: [] }, expected: 'approved' }],
  });
  const calls = [];
  const bindings = ['baseline', 'candidate'].map((arm, index) => {
    const reference = systemBindingReference(graph, String(index + 1).repeat(64));
    const counters = new Map();
    return { plan: graph, reference, async driver({ node, evidence }) {
      const mode = evidence.input.mode;
      const count = (counters.get(mode) ?? 0) + 1;
      counters.set(mode, count);
      calls.push({ arm, mode, count });
      const output = arm === 'candidate' && mode === 'unstable' && count > 1 && count % 2 === 1 ? 'changed' : 'approved';
      return { adapter: node.adapter, provider: node.provider, model: node.model,
        requestId: `${arm}-${mode}-${count}`, output, usage: { inputTokens: 5, outputTokens: 1 } };
    } };
  });
  const registry = {
    list: () => bindings.map(binding => binding.reference),
    get(id, pin) {
      assert.equal(id, systemId);
      return bindings.find(({ reference }) => reference.bindingFingerprint === pin);
    },
  };
  const server = createSystemWorker({ token, registry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const base = runs + '/study';
  async function request(path, input, status = 200) {
    const response = await post(origin, base + path, input);
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  const policy = { schema: 'open-evals-system-repeatability-plan-v2', selection: { kind: 'node_output', nodeId: 'target', path: [] },
    trials: 5, labels: ['approved', 'changed'], minimumAgreementPercent: 100 };
  const study = {
    schema: 'open-evals-system-study-plan-v4', systemId,
    baselineBindingFingerprint: bindings[0].reference.bindingFingerprint,
    candidateBindingFingerprint: bindings[1].reference.bindingFingerprint,
    absoluteThreshold: 100, maximumRegression: 0, maximumInvocations: 21,
    tokenLimits: [{ systemId, scope: 'targets', maximumIncreaseTokens: 0 }],
    cases: ['stable', 'unstable', 'unavailable'].map(mode => ({ caseId: mode, input: { mode } })),
    repeatability: ['stable', 'unstable', 'unavailable'].map(caseId => ({ id: caseId, caseId,
      policy: caseId === 'unavailable' ? { ...policy, labels: ['safe', 'unsafe'] } : policy })),
  };
  async function seal(plan) {
    return { plan, expectedStudyFingerprint: (await request('/plan', plan)).studyFingerprint };
  }
  const approved = await seal(study);
  const offline = run(['study-plan', '-'], JSON.stringify(study));
  assert.equal(offline.status, 0, offline.stderr);
  assert.equal(JSON.parse(offline.stdout).studyFingerprint, approved.expectedStudyFingerprint);
  await request('/run', { ...approved, plan: { ...study, repeatability: [{ ...study.repeatability[0] }] } }, 422);
  await request('/run', await seal({ ...study, maximumInvocations: 20 }), 422);
  assert.equal((await request('/preflight', approved)).invocationLimit, 21);
  await request('/preflight', await seal({ ...study, maximumInvocations: 20 }), 422);
  await request('/run', await seal({ ...study, repeatability: [{ ...study.repeatability[0],
    policy: { ...policy, selection: { ...policy.selection, nodeId: 'missing-node' } },
  }] }), 422);
  await request('/plan', { ...study, repeatability: [{ ...study.repeatability[0], policy: {
    ...policy, sourceFingerprint: '0'.repeat(64),
  } }] }, 422);
  assert.deepEqual(calls, []);

  const first = await request('/run', { ...approved, maxSteps: 2 });
  assert.equal(first.completedSteps, 2);
  assert.equal(first.totalSteps, 6);
  assert.deepEqual(first.repeatability, {});
  assert.deepEqual(calls.map(({ arm, mode }) => [arm, mode]), [
    ['baseline', 'stable'], ['candidate', 'stable'], ['candidate', 'unstable'], ['baseline', 'unstable'],
  ]);
  const resumeFirst = { record: first, expectedFingerprint: first.fingerprint };
  async function rejectChangedPrefix(edit) {
    const { fingerprint: _pin, ...body } = structuredClone(first);
    edit(body);
    const fingerprint = digest(JSON.stringify(body));
    await request('/run', { ...approved, resume: { record: { ...body, fingerprint }, expectedFingerprint: fingerprint } }, 422);
  }
  await rejectChangedPrefix(body => body.sources.baseline.reverse());
  await rejectChangedPrefix(body => body.sources.candidate.pop());
  await request('/run', { ...approved, resume: { ...resumeFirst, expectedFingerprint: '0'.repeat(64) } }, 422);
  assert.equal(calls.length, 4);

  const second = await request('/run', { ...approved, resume: resumeFirst, maxSteps: 2 });
  assert.equal(second.completedSteps, 4);
  assert.deepEqual(Object.keys(second.repeatability), ['stable']);
  assert.equal(calls.length, 11);
  const resumeSecond = { record: second, expectedFingerprint: second.fingerprint };
  const checkpointView = await request('/checkpoint/verify', { ...approved, ...resumeSecond });
  assert.equal(checkpointView.fingerprint, second.fingerprint);
  const record = await request('/run', { ...approved, resume: resumeSecond });
  assert.equal(record.schema, 'open-evals-system-study-v2');
  assert.equal(record.readyForComparison, true);
  assert.equal(record.invocationLimit, 21);
  assert.equal(calls.length, 16);
  assert.deepEqual(calls.slice(6).map(({ arm, mode }) => [arm, mode]),
    ['stable', 'unstable'].flatMap(mode => Array.from({ length: 5 }, () => ['candidate', mode])));
  assert.equal(record.repeatability.stable.decision, 'stable');
  assert.deepEqual(record.repeatability.stable, second.repeatability.stable);
  assert.equal(record.repeatability.unstable.statistics.agreementPercent, 60);
  assert.equal(record.repeatability.unavailable, null);
  assert.equal(record.repeatability.unstable.plan.sourceFingerprint, record.sources.candidate[1].fingerprint);
  assert.equal((await request('/verify', { record, expectedStudyFingerprint: record.studyFingerprint })).fingerprint, record.fingerprint);
  const { fingerprint: _pin, ...body } = record;
  const grafted = { ...body, repeatability: { ...body.repeatability, unstable: body.repeatability.stable } };
  await request('/verify', { record: { ...grafted, fingerprint: digest(JSON.stringify(grafted)) },
    expectedStudyFingerprint: record.studyFingerprint }, 422);

  const closing = { record, expectedStudyFingerprint: record.studyFingerprint, expectedRecordFingerprint: record.fingerprint };
  const summary = await request('/release', closing);
  assert.equal(summary.schema, 'open-evals-system-study-release-v4');
  assert.equal(summary.decision, 'fail');
  assert.deepEqual(summary.reasons, ['required_repeatability_not_passed']);
  assert.deepEqual(summary.repeatability.map(({ id, decision }) => [id, decision]),
    [['stable', 'pass'], ['unstable', 'fail'], ['unavailable', 'unavailable']]);
  const comparison = run(['release-compare', '-'], JSON.stringify({ plan: record.plan, sources: record.sources }));
  assert.equal(comparison.status, 0, comparison.stderr);
  assert.equal(JSON.parse(comparison.stdout).fingerprint, summary.comparisonFingerprint);
  const archived = run(['study-release', '-'], JSON.stringify(closing));
  assert.equal(archived.status, 3, archived.stderr);
  assert.deepEqual(JSON.parse(archived.stdout), summary);
  const envelope = { record: summary, sources: { study: record }, expectedPlanFingerprint: record.studyFingerprint };
  const verified = await request('/release/verify', envelope);
  assert.equal(verified.fingerprint, summary.fingerprint);
  const replay = run(['study-release-verify', '-'], JSON.stringify(envelope));
  assert.equal(replay.status, 0, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout), verified);
  assert.equal(calls.length, 16);
  t.diagnostic(verifyTerminalSystemAlert({
    envelope, target: systemId, kind: 'system-study', trigger: 'repeatability_failed', releaseId: 'paired-study-repeatability',
  }));
  const stable = await seal({ ...study, maximumInvocations: 7, cases: [{ caseId: 'new-stable', input: { mode: 'new-stable' } }],
    repeatability: [{ id: 'stable', caseId: 'new-stable', policy }],
  });
  const stableRecord = await request('/run', stable);
  const passed = await request('/release', { record: stableRecord, expectedStudyFingerprint: stable.expectedStudyFingerprint,
    expectedRecordFingerprint: stableRecord.fingerprint });
  assert.equal(passed.decision, 'pass');
  assert.deepEqual(passed.reasons, []);
  if (process.env.OPEN_EVALS_TEST_REPEATED_STUDY_EVIDENCE) {
    await writeFile(process.env.OPEN_EVALS_TEST_REPEATED_STUDY_EVIDENCE, JSON.stringify(envelope) + '\n',
      { flag: 'wx', mode: 0o600 });
  }
});

test('repeatability freezes one node or judge request and replays sealed measurements', { timeout: 30000 }, async t => {
  const { registryPath, systems } = await fixture(t, { fallback: true });
  const loaded = await loadSystemRegistry(registryPath);
  let invoke;
  const registry = { list: () => loaded.list(), get(systemId, fingerprint) {
    const binding = loaded.get(systemId, fingerprint);
    return { ...binding, driver: async request => invoke('node_output', request, binding.driver),
      ...(binding.judge ? { judge: async request => invoke('judge_score', request, binding.judge) } : {}) };
  } };
  const server = createSystemWorker({ token, registry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const route = '/v1/system-runs/repeatability';
  const offline = (operation, value) => run([`repeatability-${operation}`, '-',
    ...(operation === 'run' ? ['--registry', registryPath] : [])], JSON.stringify(value),
  operation === 'run' ? {} : { SYSTEM_TEST_FORBID_LOAD: '1' });
  async function request(operation, value, expectedStatus = 200) {
    const result = await post(origin, route + '/' + operation, value);
    const body = await result.json();
    assert.equal(result.status, expectedStatus, JSON.stringify(body));
    return body;
  }
  function sourceFor(binding, amount = 40, expectedExit = 0) {
    const result = run(['run', '-', '--registry', registryPath], JSON.stringify({
      systemId: binding.systemId, bindingFingerprint: binding.bindingFingerprint,
      caseId: 'reference-case', input: { amount, privateInput: 'unshared original context' },
    }));
    assert.equal(result.status, expectedExit, result.stderr);
    return JSON.parse(result.stdout);
  }
  function studyFor(source, selection, maximumDeviationPercent = 5) {
    return { source, plan: { schema: 'open-evals-system-repeatability-plan-v1', sourceFingerprint: source.fingerprint,
      selection, trials: 5, valueRange: { minimum: 0, maximum: 100 }, maximumDeviationPercent } };
  }
  function verification(approved, record) {
    return { source: approved.source, expectedPlanFingerprint: approved.expectedPlanFingerprint, record };
  }
  const resume = record => ({ record, expectedFingerprint: record.fingerprint });
  const source = sourceFor(systems[0]);
  const numeric = studyFor(source, { kind: 'node_output', nodeId: 'approve', path: ['amount'] }, 2);
  let calls = 0;
  invoke = async (kind, request, driver) => {
    assert.equal(kind, 'node_output');
    assert.equal(request.node.id, 'approve');
    assert.deepEqual(request.evidence, { dependencies: [{ id: 'extract', output: { amount: 40 } }] });
    const amount = [38, 39, 40, 41, 42][calls++];
    return { ...await driver(request), requestId: `numeric-trial-${calls}`, output: { amount } };
  };
  const pin = await request('plan', numeric);
  const cliPlan = offline('plan', numeric);
  assert.equal(cliPlan.status, 0, cliPlan.stderr);
  assert.deepEqual(JSON.parse(cliPlan.stdout), pin);
  const approved = { ...numeric, expectedPlanFingerprint: pin.planFingerprint };
  assert.equal((await request('plan', { ...numeric, plan: { ...numeric.plan, trials: 4 } }, 422)).error,
    'system_repeatability_source_or_plan_invalid');
  assert.equal((await request('plan', { ...numeric, plan: { ...numeric.plan, trials: 21 } }, 422)).error,
    'system_repeatability_source_or_plan_invalid');
  assert.equal((await request('plan', { ...numeric, source: { ...source, fingerprint: '0'.repeat(64) } }, 422)).error,
    'system_repeatability_source_or_plan_invalid');
  assert.equal((await request('run', { ...approved, plan: { ...numeric.plan, maximumDeviationPercent: 3 } }, 422)).error,
    'system_repeatability_plan_pin_mismatch');
  assert.equal(calls, 0);

  const prefix = await request('run', { ...approved, maxTrials: 2 });
  assert.equal(prefix.status, 'pending');
  assert.equal(prefix.decision, null);
  assert.equal(prefix.measuredTrials, 2);
  assert.equal(calls, 2);
  const forged = structuredClone(prefix);
  forged.trials[0].value = 60;
  assert.equal((await request('run', { ...approved, resume: resume(forged) }, 422)).error, 'system_repeatability_record_invalid');
  assert.equal(calls, 2);
  const stable = await request('run', { ...approved, resume: resume(prefix) });
  assert.equal(stable.status, 'completed');
  assert.equal(stable.decision, 'stable');
  assert.equal(stable.measuredTrials, 5);
  assert.deepEqual(stable.statistics, { meanPercent: 40, variancePercentSquared: 2, maximumDeviationPercent: 2 });
  assert.deepEqual(stable.trials.slice(0, 2), prefix.trials);
  assert.doesNotMatch(JSON.stringify(stable), /unshared original context/);
  assert.equal(calls, 5);
  assert.deepEqual(await request('run', { ...approved, resume: resume(stable) }), stable);
  assert.equal(calls, 5);
  const checked = await request('verify', verification(approved, stable));
  const cliVerification = offline('verify', verification(approved, stable));
  assert.equal(cliVerification.status, 0, cliVerification.stderr);
  assert.deepEqual(JSON.parse(cliVerification.stdout), checked);

  const repeatedReceipt = offline('run', approved);
  assert.equal(repeatedReceipt.status, 3, repeatedReceipt.stderr);
  const inconclusive = JSON.parse(repeatedReceipt.stdout);
  assert.equal(inconclusive.decision, 'inconclusive');
  assert.equal(inconclusive.measuredTrials, 0);
  assert.ok(inconclusive.trials.every(trial => trial.reason === 'invalid_receipt'));

  const judgeStudy = studyFor(sourceFor(systems[3]), { kind: 'judge_score', checkId: 'semantic-control' });
  calls = 0;
  invoke = async (kind, request, driver) => {
    assert.equal(kind, 'judge_score');
    assert.deepEqual(request.evidence, [{ id: 'amount', value: 40 }]);
    assert.equal(request.council, undefined);
    const score = [100, 90, 80, 70, 60][calls++];
    return { ...await driver(request), requestId: `judge-trial-${calls}`, score };
  };
  const judgeApproval = { ...judgeStudy, expectedPlanFingerprint: (await request('plan', judgeStudy)).planFingerprint };
  const unstable = await request('run', judgeApproval);
  assert.equal(unstable.decision, 'unstable');
  assert.equal(calls, 5);
  assert.deepEqual(unstable.statistics, { meanPercent: 80, variancePercentSquared: 200, maximumDeviationPercent: 20 });
  assert.equal((await request('verify', verification(judgeApproval, unstable))).decision, 'unstable');

  const council = sourceFor(systems[5]);
  const finalJudge = studyFor(council, { kind: 'judge_score', checkId: 'semantic-control' });
  calls = 0;
  invoke = async (kind, request, driver) => {
    assert.equal(kind, 'judge_score');
    assert.equal(request.council.phase, 'adjudicator');
    assert.deepEqual(request.council.votes.map(vote => vote.memberId), ['left', 'right']);
    assert.deepEqual(request.evidence, [{ id: 'amount', value: 40 }]);
    return { ...await driver(request), requestId: `final-trial-${++calls}` };
  };
  const finalApproval = { ...finalJudge, expectedPlanFingerprint: (await request('plan', finalJudge)).planFingerprint };
  const adjudication = await request('run', finalApproval);
  assert.equal(adjudication.decision, 'stable');
  assert.equal(calls, 5);

  const memberStudy = studyFor(council, { kind: 'judge_score', checkId: 'semantic-control', memberId: 'left' });
  calls = 0;
  invoke = async (kind, request, driver) => {
    assert.equal(kind, 'judge_score');
    assert.deepEqual(request.council, { phase: 'member', memberId: 'left' });
    const original = await driver(request);
    const passProbability = [0.98, 0.97, 0.51, 0.96, 0.98][calls++];
    return { ...original, requestId: `member-trial-${calls}`, decision: { ...original.decision, passProbability } };
  };
  const memberApproval = { ...memberStudy, expectedPlanFingerprint: (await request('plan', memberStudy)).planFingerprint };
  const member = await request('run', memberApproval);
  assert.equal(member.decision, 'inconclusive');
  assert.equal(calls, 5);
  assert.equal(member.measuredTrials, 4);
  assert.equal(member.trials[2].value, null);
  assert.equal(member.trials[2].receipt.decision.passProbability, 0.51);
  assert.equal((await request('verify', verification(memberApproval, member))).decision, 'inconclusive');

  const fallback = sourceFor(systems.at(-1), 41, 3);
  assert.ok(fallback.run.judgments[0].fallback);
  const fallbackStudy = studyFor(fallback, { kind: 'judge_score', checkId: 'semantic-control', fallback: true });
  fallbackStudy.plan.trials = 20;
  calls = 0;
  invoke = async (kind, request, driver) => {
    assert.equal(kind, 'judge_score');
    assert.equal(request.judge.adapter, 'fixture-semantic');
    assert.deepEqual(request.evidence, [{ id: 'amount', value: 41 }]);
    return { ...await driver(request), requestId: `fallback-trial-${++calls}` };
  };
  const fallbackApproval = { ...fallbackStudy, expectedPlanFingerprint: (await request('plan', fallbackStudy)).planFingerprint };
  const fallbackRecord = await request('run', fallbackApproval);
  assert.equal(fallbackRecord.decision, 'stable');
  assert.equal(fallbackRecord.measuredTrials, 20);
  assert.equal(calls, 20);
  assert.deepEqual(fallbackRecord.statistics, { meanPercent: 60, variancePercentSquared: 0, maximumDeviationPercent: 0 });
  assert.equal((await request('verify', verification(fallbackApproval, fallbackRecord))).decision, 'stable');
  t.diagnostic(`Repeatability plan ${pin.planFingerprint}, prefix ${prefix.fingerprint}, stable ${stable.fingerprint}, unstable ${unstable.fingerprint}, adjudicator ${adjudication.fingerprint}, member ${member.fingerprint}, fallback ${fallbackRecord.fingerprint}`);

  await t.test('an opt-in suite replays required repeatability before dispatch and during verification', async sub => {
    const engine = { PATH: process.env.PATH, OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12',
      PYTHONPATH: fileURLToPath(new URL('../../python/open_evals_engine/src', import.meta.url)) };
    const previous = Object.fromEntries(Object.keys(engine).map(key => [key, process.env[key]]));
    Object.assign(process.env, engine);
    sub.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
    calls = 0;
    invoke = async (_kind, request, driver) => { calls++; return driver(request); };
    async function suite(operation, body, status = 200) {
      const response = await post(origin, '/v1/system-suites/execution/' + operation, body);
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    }
    const requirement = { system_id: systems[0].systemId, plan_fingerprint: pin.planFingerprint, record_fingerprint: stable.fingerprint };
    const draft = { schema: 'open-evals-system-suite-execution-draft-v3', suite_id: 'repeatability-first', maximum_invocations: 4,
      stop_policy: { batch_size: 1, stop_on_unreachable_dataset: true }, repeatability: [requirement],
      agents: [{ id: systems[0].systemId, binding_fingerprint: systems[0].bindingFingerprint, risk_profile: 'critical_risk',
        eval_set_threshold: 100, dataset_pass_rate_threshold: 100, datasets: [{ id: 'held-out', threshold: 100, cases: [
          { case_id: 'smoke-1', input: { amount: 40 } }, { case_id: 'smoke-2', input: { amount: 40, variant: 'held-out' } },
        ] }] }],
      policy: { overall_threshold: 100, ci_threshold: 100, criticality_thresholds: { critical: 100 } } };
    const planned = await suite('plan', draft);
    assert.equal(planned.plan.schema, 'open-evals-system-suite-execution-plan-v3');
    assert.deepEqual(planned.plan.repeatability, [requirement]);
    assert.equal((await suite('plan', { ...draft, repeatability: [requirement, requirement] }, 422)).error,
      'system_suite_repeatability_requirements_invalid');
    const cli = (operation, value) => run([`suite-execution-${operation}`, '-',
      ...(operation === 'verify' ? [] : ['--registry', registryPath])], JSON.stringify(value), {
      ...engine, ...(operation === 'run' ? {} : { SYSTEM_TEST_FORBID_LOAD: '1' }),
    });
    const plannedCli = cli('plan', draft);
    assert.equal(plannedCli.status, 0, plannedCli.stderr);
    assert.deepEqual(planned, JSON.parse(plannedCli.stdout));
    const proof = record => ({ [pin.planFingerprint]: { record, source } });
    assert.equal((await suite('run', planned, 409)).error, 'system_suite_execution_repeatability_missing');
    assert.equal((await suite('run', { ...planned, repeatability: proof(forged) }, 422)).error,
      'system_suite_execution_repeatability_evidence_invalid');
    const unqualified = await suite('plan', { ...draft, repeatability: [{ ...requirement, record_fingerprint: inconclusive.fingerprint }] });
    assert.equal((await suite('run', { ...unqualified, repeatability: proof(inconclusive) }, 409)).error,
      'system_suite_execution_repeatability_not_stable');
    const unfinished = await suite('plan', { ...draft, repeatability: [{ ...requirement, record_fingerprint: prefix.fingerprint }] });
    assert.equal((await suite('run', { ...unfinished, repeatability: proof(prefix) }, 409)).error,
      'system_suite_execution_repeatability_not_stable');
    const wrongBinding = structuredClone(draft);
    wrongBinding.agents[0].binding_fingerprint = systems[1].bindingFingerprint;
    assert.equal((await suite('run', { ...await suite('plan', wrongBinding), repeatability: proof(stable) }, 422)).error,
      'system_suite_execution_repeatability_evidence_invalid');
    const reusedInput = structuredClone(draft);
    reusedInput.agents[0].datasets[0].cases[0].input = source.request.input;
    assert.equal((await suite('run', { ...await suite('plan', reusedInput), repeatability: proof(stable) }, 422)).error,
      'system_suite_execution_repeatability_evidence_invalid');
    const reusedCase = structuredClone(draft);
    reusedCase.agents[0].datasets[0].cases[0].case_id = source.request.caseId;
    assert.equal((await suite('run', { ...await suite('plan', reusedCase), repeatability: proof(stable) }, 422)).error,
      'system_suite_execution_repeatability_evidence_invalid');
    assert.equal(calls, 0);

    const checkpoint = await suite('run', { ...planned, repeatability: proof(stable), maxCases: 1 });
    assert.equal(checkpoint.status, 'pending');
    assert.equal(checkpoint.schema, 'open-evals-system-suite-execution-v3');
    assert.equal(calls, 2);
    assert.equal((await suite('run', { ...planned, resume: resume(checkpoint) }, 409)).error,
      'system_suite_execution_repeatability_missing');
    const cancellation = { plan: planned.plan, expectedPlanFingerprint: planned.expectedPlanFingerprint, resume: resume(checkpoint) };
    assert.equal((await suite('cancel', cancellation, 409)).error, 'system_suite_execution_repeatability_missing');
    const cancelled = await suite('cancel', { ...cancellation, repeatability: proof(stable) });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.cancellation.checkpoint_fingerprint, checkpoint.fingerprint);
    const cancelledVerify = { record: cancelled, expectedPlanFingerprint: planned.expectedPlanFingerprint };
    assert.equal((await suite('verify', cancelledVerify, 409)).error, 'system_suite_execution_repeatability_missing');
    assert.equal((await suite('verify', { ...cancelledVerify, repeatability: proof(stable) })).status, 'cancelled');
    assert.deepEqual(await suite('run', { ...planned, repeatability: proof(stable), resume: resume(cancelled) }), cancelled);
    assert.equal(calls, 2);
    const finished = await suite('run', { ...planned, resume: resume(checkpoint), repeatability: proof(stable) });
    assert.equal(finished.status, 'completed');
    assert.equal(finished.suite.decision, 'pass');
    assert.equal(calls, 4);
    assert.deepEqual(finished.sources[0], checkpoint.sources[0]);
    assert.doesNotMatch(JSON.stringify(finished), /unshared original context|numeric-trial-1/);
    const verify = { record: finished, expectedPlanFingerprint: planned.expectedPlanFingerprint };
    assert.equal((await suite('verify', verify, 409)).error, 'system_suite_execution_repeatability_missing');
    const verified = await suite('verify', { ...verify, repeatability: proof(stable) });
    const cliRun = cli('run', { ...planned, repeatability: proof(stable) });
    assert.equal(cliRun.status, 0, cliRun.stderr);
    assert.deepEqual(JSON.parse(cliRun.stdout), finished);
    const cliVerify = cli('verify', { ...verify, repeatability: proof(stable) });
    assert.equal(cliVerify.status, 0, cliVerify.stderr);
    assert.deepEqual(JSON.parse(cliVerify.stdout), verified);
    assert.equal(verified.decision, 'pass');
    sub.diagnostic(`Qualified suite ${planned.expectedPlanFingerprint}, pending ${checkpoint.fingerprint}, completed ${finished.fingerprint}, repeatability ${stable.fingerprint}`);
  });
});

test('categorical repeatability detects stable drift and judges abstain on frozen evidence', { timeout: 30000 }, async t => {
  const { registryPath, systems } = await fixture(t);
  const loaded = await loadSystemRegistry(registryPath);
  let invoke, calls = 0;
  const registry = { list: () => loaded.list(), get(systemId, fingerprint) {
    const binding = loaded.get(systemId, fingerprint);
    const call = method => async request => {
      const index = calls++;
      return invoke(request, await binding[method](request), index);
    };
    return { ...binding, driver: call('driver'), judge: binding.judge && call('judge') };
  } };
  const worker = createSystemWorker({ token, registry });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(async () => { worker.closeAllConnections(); await new Promise(done => worker.close(done)); });
  const origin = `http://127.0.0.1:${worker.address().port}`;
  const route = runs + '/repeatability/';
  async function operation(name, body, expected = 200) {
    const response = await post(origin, route + name, body);
    const value = await response.json();
    assert.equal(response.status, expected, JSON.stringify(value));
    return value;
  }
  function sourceFor(binding) {
    const invocation = run(['run', '-', '--registry', registryPath], JSON.stringify({ systemId: binding.systemId,
      bindingFingerprint: binding.bindingFingerprint, caseId: 'categorical-probe',
      input: { amount: 40, variant: 'accepted', internal: 'frozen-private-field' },
    }));
    assert.equal(invocation.status, 0, invocation.stderr);
    return JSON.parse(invocation.stdout);
  }
  async function approve(source, selection, labels) {
    const draft = { source, plan: { schema: 'open-evals-system-repeatability-plan-v2',
      sourceFingerprint: source.fingerprint, selection, trials: 5, labels, minimumAgreementPercent: 80 } };
    const pin = await operation('plan', draft);
    const offline = run(['repeatability-plan', '-'], JSON.stringify(draft), { SYSTEM_TEST_FORBID_LOAD: '1' });
    assert.equal(offline.status, 0, offline.stderr);
    assert.deepEqual(JSON.parse(offline.stdout), pin);
    return { ...draft, expectedPlanFingerprint: pin.planFingerprint };
  }
  const subject = sourceFor(systems[0]);
  const approved = await approve(subject, { kind: 'node_output', nodeId: 'approve', path: ['variant'] }, ['accepted', 'review']);
  assert.equal((await operation('plan', { ...approved, expectedPlanFingerprint: undefined,
    plan: { ...approved.plan, labels: ['review', 'rejected'] } }, 422)).error, 'system_repeatability_source_or_plan_invalid');
  assert.equal(calls, 0);
  function nodePolicy(values) {
    return (request, receipt, index) => {
      assert.deepEqual(request.evidence, { dependencies: [{ id: 'extract', output: { amount: 40, variant: 'accepted' } }] });
      return { ...receipt, requestId: `categorical-${index}`, output: { ...receipt.output, variant: values[index] } };
    };
  }
  invoke = nodePolicy(['accepted', 'accepted', 'review', 'accepted', 'accepted']);
  const prefix = await operation('run', { ...approved, maxTrials: 2 });
  assert.equal(prefix.status, 'pending');
  assert.equal(calls, 2);
  const matched = await operation('run', { ...approved, resume: { record: prefix, expectedFingerprint: prefix.fingerprint } });
  assert.equal(matched.schema, 'open-evals-system-repeatability-v2');
  assert.equal(matched.decision, 'stable');
  assert.deepEqual(matched.trials.slice(0, 2), prefix.trials);
  assert.deepEqual(matched.statistics, { sourceLabel: 'accepted', counts: [{ label: 'accepted', count: 4 }, { label: 'review', count: 1 }],
    agreementPercent: 80, pairwiseAgreementPercent: 60 });
  assert.doesNotMatch(JSON.stringify(matched), /frozen-private-field/);
  const verification = { source: subject, expectedPlanFingerprint: approved.expectedPlanFingerprint, record: matched };
  const verified = await operation('verify', verification);
  const offline = run(['repeatability-verify', '-'], JSON.stringify(verification), { SYSTEM_TEST_FORBID_LOAD: '1' });
  assert.equal(offline.status, 0, offline.stderr);
  assert.deepEqual(JSON.parse(offline.stdout), verified);
  const { fingerprint, ...edited } = structuredClone(matched);
  edited.trials[0].value = 'review';
  await operation('verify', { ...verification, record: { ...edited, fingerprint: digest(JSON.stringify(edited)) } }, 422);

  calls = 0;
  invoke = nodePolicy(Array(5).fill('review'));
  const drifted = await operation('run', approved);
  assert.equal(drifted.decision, 'unstable');
  assert.equal(drifted.statistics.agreementPercent, 0);
  assert.equal(drifted.statistics.pairwiseAgreementPercent, 100);

  calls = 0;
  invoke = nodePolicy(['accepted', 'unexpected', 'accepted', 'accepted', 'accepted']);
  const invalid = await operation('run', approved);
  assert.equal(invalid.decision, 'inconclusive');
  assert.equal(invalid.measuredTrials, 4);
  assert.equal(invalid.statistics, null);
  const cliRun = run(['repeatability-run', '-', '--registry', registryPath], JSON.stringify(approved));
  assert.equal(cliRun.status, 3, cliRun.stderr);
  assert.equal(JSON.parse(cliRun.stdout).measuredTrials, 0);

  const council = sourceFor(systems[5]);
  const judge = await approve(council, { kind: 'judge_verdict', checkId: 'semantic-control', memberId: 'left' }, [false, true]);
  calls = 0;
  invoke = (_request, original, index) => ({ ...original, requestId: `verdict-${index}`,
    decision: { ...original.decision, passProbability: [0.98, 0.02, 0.98, 0.98, 0.98][index] } });
  const verdict = await operation('run', judge);
  assert.equal(verdict.decision, 'stable');
  assert.equal(verdict.statistics.sourceLabel, true);
  assert.deepEqual(verdict.trials.map(trial => trial.value), [true, false, true, true, true]);
  calls = 0;
  invoke = (_request, original, index) => ({ ...original, requestId: `abstain-${index}`,
    decision: { ...original.decision, passProbability: index === 2 ? 0.51 : 0.98 } });
  const abstained = await operation('run', judge);
  assert.equal(abstained.decision, 'inconclusive');
  assert.equal(abstained.trials[2].value, null);
  const semantic = await approve(sourceFor(systems[3]), { kind: 'judge_verdict', checkId: 'semantic-control' }, [false, true]);
  calls = 0;
  invoke = (_request, original, index) => ({ ...original, requestId: `semantic-verdict-${index}`, score: [79, 80, 95, 80, 99][index] });
  const threshold = await operation('run', semantic);
  assert.equal(threshold.decision, 'stable');
  assert.deepEqual(threshold.trials.map(trial => trial.value), [false, true, true, true, true]);
  assert.equal((await operation('verify', { source: semantic.source, expectedPlanFingerprint: semantic.expectedPlanFingerprint,
    record: threshold })).decision, 'stable');
  t.diagnostic(`Categorical node ${matched.fingerprint}; stable drift ${drifted.fingerprint}; Decisions verdict ${verdict.fingerprint}; abstention ${abstained.fingerprint}`);
});

test('categorical cohort replay gates chance-adjusted agreement over identical cases', { timeout: 30000 }, async t => {
  const { registryPath, systems } = await fixture(t);
  const loaded = await loadSystemRegistry(registryPath);
  const perCase = new Map();
  let mode = 'source', forbidden = false;
  const registry = { list: () => loaded.list(), get(systemId, fingerprint) {
    const binding = loaded.get(systemId, fingerprint);
    return { ...binding, driver: async request => {
      assert.equal(forbidden, false, 'Cohort operations must work from retained evidence');
      const original = await binding.driver(request);
      const { amount, variant } = original.output;
      const index = perCase.get(amount) ?? 0;
      if (mode === 'source') return { ...original, requestId: `source-${request.node.id}-${amount}` };
      perCase.set(amount, index + 1);
      const flip = mode === 'stable' && amount === 40 && index === 0 || mode === 'inverted' && index === 0;
      const label = mode === 'missing' && amount === 40 && index === 0 ? 'unknown' :
        flip ? (variant === 'accept' ? 'reject' : 'accept') : variant;
      const idPart = mode === 'duplicate' ? 'shared' : amount;
      return { ...original, requestId: `${mode}-${idPart}-${index}`, output: { ...original.output, variant: label } };
    } };
  } };
  const worker = createSystemWorker({ token, registry });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(async () => { worker.closeAllConnections(); await new Promise(done => worker.close(done)); });
  const origin = `http://127.0.0.1:${worker.address().port}`;
  const route = runs + '/repeatability/';
  async function submit(path, body, status = 200) {
    const response = await post(origin, path, body);
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value;
  }
  const { systemId, bindingFingerprint } = systems[0];
  const approved = [];
  for (let index = 0; index < 6; index++) {
    const source = await submit(runs, { systemId, bindingFingerprint, caseId: `cohort-case-${index}`,
      input: { amount: 40 + index, variant: index < 3 ? 'accept' : 'reject' } });
    const draft = { source, plan: { schema: 'open-evals-system-repeatability-plan-v2', sourceFingerprint: source.fingerprint,
      selection: { kind: 'node_output', nodeId: 'approve', path: ['variant'] }, trials: 5, labels: ['accept', 'reject'], minimumAgreementPercent: 80 } };
    const pin = await submit(route + 'plan', draft);
    approved.push({ ...draft, expectedPlanFingerprint: pin.planFingerprint });
  }
  const draft = { schema: 'open-evals-system-repeatability-cohort-plan-v1',
    cases: approved.map(({ source, expectedPlanFingerprint }) =>
      ({ sourceFingerprint: source.fingerprint, planFingerprint: expectedPlanFingerprint })),
    minimumAgreementPercent: 80, minimumKappa: 0.6 };
  const cohort = await submit(route + 'cohort-plan', { plan: draft });
  const offline = (action, body) => run([`repeatability-cohort-${action}`, '-'],
    JSON.stringify(body), { SYSTEM_TEST_FORBID_LOAD: '1' });
  assert.deepEqual(JSON.parse(offline('plan', { plan: draft }).stdout), cohort);
  const repeatedCase = { ...draft, cases: [...draft.cases.slice(0, 5), draft.cases[0]] };
  assert.equal((await submit(route + 'cohort-plan', { plan: repeatedCase }, 422)).error,
    'system_repeatability_cohort_evidence_invalid');
  async function evidence(kind) {
    forbidden = false;
    mode = kind;
    perCase.clear();
    const cases = [];
    for (const item of approved) {
      const record = await submit(route + 'run', item);
      cases.push({ source: item.source, record, expectedRecordFingerprint: record.fingerprint });
    }
    forbidden = true;
    return { plan: cohort.plan, expectedPlanFingerprint: cohort.planFingerprint, sources: cases };
  }
  const stableEvidence = await evidence('stable');
  const stable = await submit(route + 'cohort-collect', stableEvidence);
  assert.equal(stable.decision, 'stable');
  assert.equal(stable.measured, 30);
  assert.equal(stable.matches, 29);
  assert.equal(stable.agreementPercent, 96.666666667);
  assert.equal(stable.minimumObservedKappa, 0.666666667);
  assert.deepEqual(stable.repetitions.map(item => item.kappa), [0.666666667, 1, 1, 1, 1]);
  const cliCollect = offline('collect', stableEvidence);
  assert.equal(cliCollect.status, 0, cliCollect.stderr);
  assert.deepEqual(JSON.parse(cliCollect.stdout), stable);
  const verify = { record: stable, sources: stableEvidence.sources,
    expectedPlanFingerprint: cohort.planFingerprint, expectedRecordFingerprint: stable.fingerprint };
  const checked = await submit(route + 'cohort-verify', verify);
  assert.deepEqual(JSON.parse(offline('verify', verify).stdout), checked);
  assert.equal(checked.verified, true);
  const { fingerprint, ...edited } = structuredClone(stable);
  edited.minimumObservedKappa = 1;
  const rehashed = digest(JSON.stringify(edited));
  await submit(route + 'cohort-verify', { ...verify, expectedRecordFingerprint: rehashed, record: { ...edited, fingerprint: rehashed } }, 422);
  const rotated = [...stableEvidence.sources.slice(1), stableEvidence.sources[0]];
  await submit(route + 'cohort-collect', { ...stableEvidence, sources: rotated }, 422);
  await submit(route + 'cohort-collect', { ...stableEvidence, sources: stableEvidence.sources.slice(1) }, 422);

  const inversionEvidence = await evidence('inverted');
  const inverted = await submit(route + 'cohort-collect', inversionEvidence);
  assert.equal(inverted.agreementPercent, 80);
  assert.equal(inverted.minimumObservedKappa, -1);
  assert.equal(inverted.decision, 'unstable');
  const cliInverted = offline('collect', inversionEvidence);
  assert.equal(cliInverted.status, 3, cliInverted.stderr);
  assert.deepEqual(JSON.parse(cliInverted.stdout), inverted);
  const missing = await submit(route + 'cohort-collect', await evidence('missing'));
  assert.equal(missing.expected, 30);
  assert.equal(missing.measured, 29);
  assert.equal(missing.agreementPercent, 96.666666667);
  assert.equal(missing.minimumObservedKappa, null);
  assert.equal(missing.decision, 'inconclusive');
  await submit(route + 'cohort-collect', await evidence('duplicate'), 422);
  const uniform = await submit(route + 'cohort-plan', { plan: { ...draft, cases: draft.cases.slice(1, 3) } });
  const uniformReport = await submit(route + 'cohort-collect', { plan: uniform.plan, expectedPlanFingerprint: uniform.planFingerprint,
    sources: stableEvidence.sources.slice(1, 3) });
  assert.equal(uniformReport.agreementPercent, 100);
  assert.equal(uniformReport.minimumObservedKappa, null);
  assert.equal(uniformReport.decision, 'inconclusive');
  const imbalanced = await submit(route + 'cohort-plan', { plan: { ...draft, cases: draft.cases.slice(0, 5) } });
  const imbalancedReport = await submit(route + 'cohort-collect', { plan: imbalanced.plan, expectedPlanFingerprint: imbalanced.planFingerprint,
    sources: stableEvidence.sources.slice(0, 5) });
  assert.equal(imbalancedReport.agreementPercent, 96);
  assert.equal(imbalancedReport.minimumObservedKappa, 0.615384615);
  if (process.env.OPEN_EVALS_TEST_COHORT_EVIDENCE) {
    await writeFile(process.env.OPEN_EVALS_TEST_COHORT_EVIDENCE, JSON.stringify(verify) + '\n', { flag: 'wx', mode: 0o600 });
  }
  t.diagnostic(`Cohort ${cohort.planFingerprint}; stable ${stable.fingerprint}; inverted ${inverted.fingerprint}; missing ${missing.fingerprint}; uniform ${uniformReport.fingerprint}; imbalanced ${imbalancedReport.fingerprint}`);
});

test('numeric vector repeatability gates compensating drift and field deviations independently', { timeout: 30000 }, async t => {
  const { registryPath, systems } = await fixture(t);
  const loaded = await loadSystemRegistry(registryPath);
  let measurements, calls = 0;
  const registry = { list: () => loaded.list(), get(systemId, fingerprint) {
    const binding = loaded.get(systemId, fingerprint);
    return { ...binding, driver: async request => {
      const original = await binding.driver(request);
      if (request.node.id !== 'approve') return original;
      if (measurements) {
        assert.deepEqual(request.evidence, { dependencies: [{ id: 'extract', output: { amount: 40 } }] });
      }
      const [amount, risk] = measurements ? measurements[calls++] : [40, 0.5];
      return { ...original, requestId: measurements ? `vector-trial-${calls}` : original.requestId,
        output: { amount, signals: [risk === null ? {} : { risk }] } };
    } };
  } };
  const worker = createSystemWorker({ token, registry });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(async () => { worker.closeAllConnections(); await new Promise(done => worker.close(done)); });
  const origin = `http://127.0.0.1:${worker.address().port}`;
  async function submit(path, body, status = 200) {
    const response = await post(origin, path, body);
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value;
  }
  const { systemId, bindingFingerprint } = systems[0];
  const source = await submit(runs, { systemId, bindingFingerprint, caseId: 'vector-case',
    input: { amount: 40, hidden: 'private-source-only' } });
  const route = runs + '/repeatability/';
  const plan = { schema: 'open-evals-system-repeatability-plan-v3', sourceFingerprint: source.fingerprint,
    selection: { kind: 'node_output', nodeId: 'approve', path: [] }, trials: 5,
    fields: [
      { id: 'amount', path: ['amount'], valueRange: { minimum: 0, maximum: 100 }, maximumAbsoluteDeviation: 6.25 },
      { id: 'risk', path: ['signals', 0, 'risk'], valueRange: { minimum: 0, maximum: 1 }, maximumAbsoluteDeviation: 0.0625 },
    ],
    maximumVectorDistancePercent: 5,
  };
  const draft = { plan, source };
  const pin = await submit(route + 'plan', draft);
  const cliPlan = run(['repeatability-plan', '-'], JSON.stringify(draft), { SYSTEM_TEST_FORBID_LOAD: '1' });
  assert.equal(cliPlan.status, 0, cliPlan.stderr);
  assert.deepEqual(JSON.parse(cliPlan.stdout), pin);
  const approved = { ...draft, expectedPlanFingerprint: pin.planFingerprint };
  for (const changed of [
    { ...plan.fields[1], path: ['absent'] },
    { ...plan.fields[1], path: ['amount'] },
    { ...plan.fields[1], valueRange: { minimum: 0.75, maximum: 1 } },
  ]) {
    const declined = await submit(route + 'plan', { source, plan: { ...plan, fields: [plan.fields[0], changed] } }, 422);
    assert.equal(declined.error, 'system_repeatability_source_or_plan_invalid');
  }
  assert.equal(calls, 0);
  measurements = [[40, 0.5], [42, 0.484375], [39, 0.515625], [40, 0.5], [40, 0.5]];
  const prefix = await submit(route + 'run', { ...approved, maxTrials: 2 });
  assert.equal(prefix.status, 'pending');
  assert.equal(calls, 2);
  const stable = await submit(route + 'run', { ...approved, resume: { record: prefix, expectedFingerprint: prefix.fingerprint } });
  assert.equal(calls, 5);
  assert.equal(stable.schema, 'open-evals-system-repeatability-v3');
  assert.equal(stable.decision, 'stable');
  assert.deepEqual(stable.trials.slice(0, 2), prefix.trials);
  assert.deepEqual(stable.statistics.fields, [
    { id: 'amount', sourceValue: 40, maximumAbsoluteDeviation: 2, withinTolerance: true },
    { id: 'risk', sourceValue: 0.5, maximumAbsoluteDeviation: 0.015625, withinTolerance: true },
  ]);
  assert.doesNotMatch(JSON.stringify(stable), /private-source-only/);
  const verify = { source, expectedPlanFingerprint: pin.planFingerprint, record: stable };
  const onlineVerify = await submit(route + 'verify', verify);
  const offlineVerify = run(['repeatability-verify', '-'], JSON.stringify(verify), { SYSTEM_TEST_FORBID_LOAD: '1' });
  assert.equal(offlineVerify.status, 0, offlineVerify.stderr);
  assert.deepEqual(JSON.parse(offlineVerify.stdout), onlineVerify);
  const { fingerprint, ...forged } = structuredClone(stable);
  forged.trials[0].value[1] = 0.51;
  await submit(route + 'verify', { ...verify, record: { ...forged, fingerprint: digest(JSON.stringify(forged)) } }, 422);

  async function withMeasurements(values) {
    measurements = values;
    calls = 0;
    return submit(route + 'run', approved);
  }
  const unchanged = [40, 0.5];
  const compensating = await withMeasurements([[46.25, 0.4375], ...Array(4).fill(unchanged)]);
  assert.equal(compensating.statistics.maximumVectorDistancePercent, 6.25);
  assert.deepEqual(compensating.statistics.fields.map(field => field.maximumAbsoluteDeviation), [6.25, 0.0625]);
  assert.ok(compensating.statistics.fields.every(field => field.withinTolerance));
  assert.equal(compensating.decision, 'unstable');
  const fieldFailure = await withMeasurements([[46.5, 0.5], ...Array(4).fill(unchanged)]);
  assert.ok(fieldFailure.statistics.maximumVectorDistancePercent < 5);
  assert.equal(fieldFailure.statistics.fields[0].maximumAbsoluteDeviation, 6.5);
  assert.equal(fieldFailure.statistics.fields[0].withinTolerance, false);
  assert.equal(fieldFailure.decision, 'unstable');
  const incomplete = await withMeasurements([[40, null], [40, 1.2], ...Array(3).fill(unchanged)]);
  assert.deepEqual(incomplete.trials.slice(0, 2).map(trial => trial.value), [null, null]);
  assert.equal(incomplete.measuredTrials, 3);
  assert.equal(incomplete.decision, 'inconclusive');
  const decimal = { source, plan: { ...plan,
    fields: [plan.fields[0], { ...plan.fields[1], maximumAbsoluteDeviation: 0.05 }] } };
  const decimalPin = await submit(route + 'plan', decimal);
  measurements = [[40, 0.55], ...Array(4).fill(unchanged)];
  calls = 0;
  const boundary = await submit(route + 'run', { ...decimal, expectedPlanFingerprint: decimalPin.planFingerprint });
  assert.equal(boundary.statistics.fields[1].withinTolerance, true);
  assert.equal(boundary.decision, 'stable');
  if (process.env.OPEN_EVALS_TEST_VECTOR_EVIDENCE) {
    await writeFile(process.env.OPEN_EVALS_TEST_VECTOR_EVIDENCE, JSON.stringify(verify) + '\n', { flag: 'wx', mode: 0o600 });
  }
  t.diagnostic(`Vector plan ${pin.planFingerprint}; stable ${stable.fingerprint}; compensating ${compensating.fingerprint}; field failure ${fieldFailure.fingerprint}; incomplete ${incomplete.fingerprint}`);
});

test('numeric threshold repeatability catches verdict flips and distribution shifts on frozen evidence', { timeout: 30000 }, async t => {
  const { registryPath, systems } = await fixture(t, { release: true });
  const loaded = await loadSystemRegistry(registryPath);
  let measure, calls = 0;
  const registry = { list: () => loaded.list(), get(systemId, fingerprint) {
    const binding = loaded.get(systemId, fingerprint);
    const wrap = method => async request => {
      const receipt = await binding[method](request);
      if (!measure) return receipt;
      return measure(request, receipt, calls++);
    };
    return { ...binding, driver: wrap('driver'), judge: binding.judge && wrap('judge') };
  } };
  const worker = createSystemWorker({ token, registry });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(async () => { worker.closeAllConnections(); await new Promise(done => worker.close(done)); });
  const origin = `http://127.0.0.1:${worker.address().port}`;
  const route = runs + '/repeatability/';
  async function submit(path, body, status = 200) {
    const response = await post(origin, path, body);
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value;
  }
  async function sourceFor(binding, amount = 40) {
    measure = null;
    return submit(runs, { systemId: binding.systemId, bindingFingerprint: binding.bindingFingerprint,
      caseId: 'threshold-example', input: { amount, private: 'unshared-threshold-fixture' } });
  }
  const source = await sourceFor(systems[3]);
  const plan = { schema: 'open-evals-system-repeatability-plan-v4', sourceFingerprint: source.fingerprint,
    selection: { kind: 'judge_score', checkId: 'semantic-control' }, trials: 5,
    valueRange: { minimum: 0, maximum: 100 },
    limits: { maximumMedianDeviationPercent: 1, maximumCentralSpreadPercent: 1.5, maximumCrossingRate: 0.1 },
  };
  async function approve(draft) {
    const pin = await submit(route + 'plan', draft);
    const cli = run(['repeatability-plan', '-'], JSON.stringify(draft), { SYSTEM_TEST_FORBID_LOAD: '1' });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout), pin);
    return { ...draft, expectedPlanFingerprint: pin.planFingerprint };
  }
  const approved = await approve({ source, plan });
  for (const invalid of [
    { ...plan, threshold: { value: 79, direction: 'at_least' } },
    { ...plan, limits: { ...plan.limits, maximumCrossingRate: 1.1 } },
    ...[-1, 101, '5', null].map(maximumSourceDeviationPercent =>
      ({ ...plan, limits: { ...plan.limits, maximumSourceDeviationPercent } })),
  ]) await submit(route + 'plan', { source, plan: invalid }, 422);
  assert.equal(calls, 0);
  function scores(values) {
    calls = 0;
    measure = (request, receipt, index) => {
      assert.deepEqual(request.evidence, [{ id: 'amount', value: 40 }]);
      return { ...receipt, requestId: `threshold-trial-${index}`, score: values[index] };
    };
  }
  scores([79.9, 80, 80.1, 80.2, 80.3]);
  const partial = await submit(route + 'run', { ...approved, maxTrials: 2 });
  assert.equal(partial.status, 'pending');
  assert.equal(calls, 2);
  const crossed = await submit(route + 'run', { ...approved, resume: { record: partial, expectedFingerprint: partial.fingerprint } });
  assert.equal(calls, 5);
  assert.equal(crossed.schema, 'open-evals-system-repeatability-v4');
  assert.deepEqual(crossed.trials.slice(0, 2), partial.trials);
  assert.equal(crossed.decision, 'unstable');
  assert.deepEqual(crossed.statistics, { p05Percent: 79.92, medianPercent: 80.1, p95Percent: 80.28, centralSpreadPercent: 0.36,
    maximumMedianDeviationPercent: 0.2, threshold: { value: 80, direction: 'at_least' }, sourcePassed: true,
    crossings: 1, crossingRate: 0.2 });
  assert.doesNotMatch(JSON.stringify(crossed), /unshared-threshold-fixture/);
  const verify = { source, expectedPlanFingerprint: approved.expectedPlanFingerprint, record: crossed };
  const cliVerify = run(['repeatability-verify', '-'], JSON.stringify(verify), { SYSTEM_TEST_FORBID_LOAD: '1' });
  assert.equal(cliVerify.status, 0, cliVerify.stderr);
  assert.deepEqual(JSON.parse(cliVerify.stdout), await submit(route + 'verify', verify));
  const { fingerprint, ...edited } = structuredClone(crossed);
  edited.statistics.crossingRate = 0;
  await submit(route + 'verify', { ...verify, record: { ...edited, fingerprint: digest(JSON.stringify(edited)) } }, 422);

  scores([80, 80.1, 80.2, 80.3, 80.4]);
  const stable = await submit(route + 'run', approved);
  assert.equal(stable.decision, 'stable');
  assert.equal(stable.statistics.crossingRate, 0);
  scores([90, 90, 90, 90, 91.2]);
  const median = await submit(route + 'run', approved);
  assert.equal(median.statistics.maximumMedianDeviationPercent, 1.2);
  assert.equal(median.statistics.centralSpreadPercent, 0.96);
  assert.equal(median.decision, 'unstable');
  scores([89, 89.3, 90, 90.7, 91]);
  const spread = await submit(route + 'run', approved);
  assert.equal(spread.statistics.maximumMedianDeviationPercent, 1);
  assert.equal(spread.statistics.centralSpreadPercent, 1.88);
  assert.equal(spread.decision, 'unstable');

  const council = await sourceFor(systems[5]);
  const decisions = await approve({ source: council, plan: { ...plan, sourceFingerprint: council.fingerprint,
    selection: { ...plan.selection, memberId: 'left' } } });
  calls = 0;
  measure = (_request, receipt, index) => ({ ...receipt, requestId: `decisions-threshold-${index}`,
    decision: { ...receipt.decision, passProbability: index === 2 ? 0.51 : 0.97 } });
  const abstained = await submit(route + 'run', decisions);
  assert.equal(abstained.decision, 'inconclusive');
  assert.equal(abstained.measuredTrials, 4);
  assert.deepEqual(abstained.trials.map(trial => trial.value), [100, 100, null, 100, 100]);

  const node = await sourceFor(systems[0]);
  const upper = await approve({ source: node, plan: { ...plan, sourceFingerprint: node.fingerprint,
    selection: { kind: 'node_output', nodeId: 'approve', path: ['amount'] }, threshold: { value: 40, direction: 'at_most' } } });
  calls = 0;
  measure = (_request, receipt, index) => ({ ...receipt, requestId: `node-threshold-${index}`,
    output: { amount: index === 2 ? 40.1 : 40 } });
  const upperRecord = await submit(route + 'run', upper);
  assert.equal(upperRecord.statistics.sourcePassed, true);
  assert.equal(upperRecord.statistics.crossings, 1);
  assert.equal(upperRecord.decision, 'unstable');
  const shifted = await approve({ source: node, plan: { ...upper.plan, valueRange: { minimum: -10, maximum: 90 },
    limits: { ...upper.plan.limits, maximumSourceDeviationPercent: 5 } } });
  calls = 0;
  measure = (_request, receipt, index) => ({ ...receipt, requestId: `shifted-node-${index}`, output: { amount: 34 } });
  const nativeDrift = await submit(route + 'run', shifted);
  assert.equal(nativeDrift.statistics.sourcePercent, 50);
  assert.equal(nativeDrift.statistics.maximumSourceDeviationPercent, 6);
  assert.equal(nativeDrift.statistics.crossingRate, 0);
  assert.equal(nativeDrift.decision, 'unstable');

  const before = await sourceFor(systems[5]);
  const after = await sourceFor(systems[6]);
  const legacy = await approve({ source: after, plan: { ...plan, sourceFingerprint: after.fingerprint } });
  const driftPlan = await approve({ source: after, plan: {
    ...legacy.plan, limits: { ...plan.limits, maximumSourceDeviationPercent: 5 },
  } });
  assert.notEqual(legacy.expectedPlanFingerprint, driftPlan.expectedPlanFingerprint);
  scores(Array(5).fill(83));
  const oldDecision = await submit(route + 'run', legacy);
  assert.equal(oldDecision.decision, 'stable');
  assert.equal(Object.hasOwn(oldDecision.statistics, 'sourcePercent'), false);
  scores(Array(5).fill(83));
  const drift = await submit(route + 'run', driftPlan);
  assert.equal(drift.statistics.sourcePercent, 95);
  assert.equal(drift.statistics.maximumSourceDeviationPercent, 12);
  assert.equal(drift.statistics.maximumMedianDeviationPercent, 0);
  assert.equal(drift.statistics.centralSpreadPercent, 0);
  assert.equal(drift.statistics.crossingRate, 0);
  assert.equal(drift.decision, 'unstable');
  const driftProof = { source: after, expectedPlanFingerprint: driftPlan.expectedPlanFingerprint, record: drift };
  const replayedDrift = run(['repeatability-verify', '-'], JSON.stringify(driftProof), { SYSTEM_TEST_FORBID_LOAD: '1' });
  assert.equal(replayedDrift.status, 0, replayedDrift.stderr);
  assert.deepEqual(JSON.parse(replayedDrift.stdout), await submit(route + 'verify', driftProof));
  const { fingerprint: _driftPin, ...editedDrift } = structuredClone(drift);
  editedDrift.statistics.maximumSourceDeviationPercent = 0;
  await submit(route + 'verify', { ...driftProof,
    record: { ...editedDrift, fingerprint: stableHash(editedDrift, 64) },
  }, 422);
  scores(Array(5).fill(90));
  const atLimit = await submit(route + 'run', driftPlan);
  assert.equal(atLimit.statistics.maximumSourceDeviationPercent, 5);
  assert.equal(atLimit.decision, 'stable');

  async function compareRelease(proof) {
    const requirement = { caseId: after.request.caseId, planFingerprint: proof.planFingerprint,
      recordFingerprint: proof.fingerprint };
    const draft = { plan: { schema: 'open-evals-system-release-plan-v3', systemId: after.reference.systemId,
      baselineBindingFingerprint: before.reference.bindingFingerprint,
      candidateBindingFingerprint: after.reference.bindingFingerprint, absoluteThreshold: 100, maximumRegression: 0,
      cases: [{ caseId: after.request.caseId, inputHash: after.run.inputHash, baselineFingerprint: before.fingerprint,
        candidateFingerprint: after.fingerprint }], repeatability: [requirement] },
    sources: { baseline: [before], candidate: [after], repeatability: { [proof.planFingerprint]: proof } } };
    const release = runs + '/release/';
    const report = await submit(release + 'compare', draft);
    const offline = run(['release-compare', '-'], JSON.stringify(draft), { SYSTEM_TEST_FORBID_LOAD: '1' });
    assert.equal(offline.status, report.decision === 'pass' ? 0 : 3, offline.stderr);
    assert.deepEqual(JSON.parse(offline.stdout), report);
    return { record: report, sources: draft.sources, expectedPlanFingerprint: report.planFingerprint };
  }
  const blockedRelease = await compareRelease(drift);
  assert.equal(blockedRelease.record.report.candidatePassRate, 100);
  assert.equal(blockedRelease.record.decision, 'fail');
  assert.deepEqual(blockedRelease.record.report.reasons, ['required_repeatability_not_passed']);
  assert.equal((await compareRelease(atLimit)).record.decision, 'pass');
  assert.equal((await submit(runs + '/release/verify', blockedRelease)).fingerprint, blockedRelease.record.fingerprint);
  if (process.env.OPEN_EVALS_TEST_SOURCE_DRIFT_EVIDENCE) {
    await writeFile(process.env.OPEN_EVALS_TEST_SOURCE_DRIFT_EVIDENCE, JSON.stringify(blockedRelease) + '\n',
      { flag: 'wx', mode: 0o600 });
  }
  if (process.env.OPEN_EVALS_TEST_THRESHOLD_EVIDENCE) {
    await writeFile(process.env.OPEN_EVALS_TEST_THRESHOLD_EVIDENCE, JSON.stringify(verify) + '\n', { flag: 'wx', mode: 0o600 });
  }
  t.diagnostic(`Threshold plan ${approved.expectedPlanFingerprint}; crossed ${crossed.fingerprint}; stable ${stable.fingerprint}; median ${median.fingerprint}; spread ${spread.fingerprint}; abstention ${abstained.fingerprint}; upper gate ${upperRecord.fingerprint}; blocked release ${blockedRelease.record.fingerprint}`);
});

test('release comparison replays the approved single-agent and council cases through CLI and HTTP', { timeout: 30000 }, async t => {
  const { directory, registryPath, systems } = await fixture(t, { release: true });
  const registry = await loadSystemRegistry(registryPath, { loadDrivers: false });
  const server = createSystemWorker({ token, registry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const compare = `${runs}/release/compare`;
  const verify = `${runs}/release/verify`;
  const offline = (command, input) => run([command, '-'], JSON.stringify(input), { SYSTEM_TEST_FORBID_LOAD: '1' });
  function execute(binding, caseId, input) {
    const { systemId, bindingFingerprint } = binding;
    const outcome = run(['run', '-', '--registry', registryPath], JSON.stringify({ systemId, bindingFingerprint, caseId, input }));
    assert.ok(outcome.status === 0 || outcome.status === 3, outcome.stderr);
    return JSON.parse(outcome.stdout);
  }
  function comparison(baseline, candidate) {
    return {
      plan: {
        schema: 'open-evals-system-release-plan-v1',
        systemId: baseline[0].reference.systemId,
        baselineBindingFingerprint: baseline[0].reference.bindingFingerprint,
        candidateBindingFingerprint: candidate[0].reference.bindingFingerprint,
        absoluteThreshold: 50,
        maximumRegression: 0,
        cases: baseline.map((before, index) => ({
          caseId: before.request.caseId,
          inputHash: before.run.inputHash,
          baselineFingerprint: before.fingerprint,
          candidateFingerprint: candidate[index].fingerprint,
        })),
      },
      sources: { baseline, candidate },
    };
  }
  const cases = [
    ['regression', { amount: 40, variant: 'regression' }],
    ['improvement', { amount: 44, variant: 'improvement' }],
  ];
  const before = cases.map(args => execute(systems[5], ...args));
  const after = cases.map(args => execute(systems[6], ...args));
  assert.deepEqual(before.map(record => record.decision), ['pass', 'fail']);
  assert.deepEqual(after.map(record => record.decision), ['fail', 'pass']);
  assert.equal(before[0].run.judgments[0].council.votes[0].receipt.decision.passProbability, 0.98);
  assert.equal(after[0].run.judgments[0].council.votes[0].receipt.decision.passProbability, 0.02);

  const pair = comparison(before, after);
  const approved = offline('release-plan', pair.plan);
  assert.equal(approved.status, 0, approved.stderr);
  const { planFingerprint } = JSON.parse(approved.stdout);
  const compared = offline('release-compare', pair);
  assert.equal(compared.status, 3, compared.stderr);
  const record = JSON.parse(compared.stdout);
  assert.equal(record.planFingerprint, planFingerprint);
  assert.equal(record.decision, 'fail');
  assert.deepEqual(record.report.reasons, ['required_check_regression']);
  assert.equal(record.report.baselinePassRate, 50);
  assert.equal(record.report.candidatePassRate, 50);
  assert.equal(record.report.delta, 0);
  assert.deepEqual(record.report.requiredRegressions, [{ caseId: 'regression', checkId: 'semantic-control' }]);
  assert.deepEqual(record.report.cases[0].checks,
    [{ id: 'semantic-control', kind: 'semantic', severity: 'required', baseline: 'passed', candidate: 'failed' }]);
  assert.doesNotMatch(compared.stdout, /Compared the selected amount|privateInput|receipt-approve|fixture-decisions/);
  const reversed = { ...pair, sources: { ...pair.sources, candidate: [...after].reverse() } };
  assert.equal(offline('release-compare', reversed).stdout, compared.stdout);

  const envelope = { record, sources: pair.sources, expectedPlanFingerprint: planFingerprint };
  const replayed = offline('release-verify', envelope);
  assert.equal(replayed.status, 0, replayed.stderr);
  assert.deepEqual(JSON.parse(replayed.stdout), { verified: true, planFingerprint, fingerprint: record.fingerprint, decision: 'fail' });
  assert.equal((await post(origin, compare, pair, {})).status, 401);
  const comparedHTTP = await post(origin, compare, pair);
  assert.equal(comparedHTTP.status, 200);
  assert.equal(comparedHTTP.headers.get('cache-control'), 'no-store');
  assert.equal(await comparedHTTP.text() + '\n', compared.stdout);
  const replayedHTTP = await post(origin, verify, envelope);
  assert.equal(replayedHTTP.status, 200);
  assert.equal(await replayedHTTP.text() + '\n', replayed.stdout);

  const altered = [execute(systems[7], ...cases[0])];
  const unavailable = [5, 6].map(index => execute(systems[index], 'abstention', { amount: 41 }));
  assert.equal(unavailable[0].run.evaluation.checks[0].status, 'unavailable');
  const changedInput = [execute(systems[6], 'regression', { amount: 41, variant: 'regression' })];
  assert.equal(changedInput[0].decision, 'fail');
  for (const invalid of [
    { ...pair, sources: { ...pair.sources, candidate: after.slice(1) } },
    { ...pair, sources: { ...pair.sources, candidate: [changedInput[0], after[1]] } },
    comparison(before.slice(0, 1), changedInput),
    comparison(before.slice(0, 1), altered),
    comparison([unavailable[0]], [unavailable[1]]),
  ]) {
    const reply = await post(origin, compare, invalid);
    assert.equal(reply.status, 422);
    assert.deepEqual(await reply.json(), { error: 'invalid_system_release_evidence' });
  }
  const invalidOutput = join(directory, 'invalid-release.json');
  const invalidPin = { ...envelope, expectedPlanFingerprint: '0'.repeat(64) };
  const refused = run(['release-verify', '-', '--out', invalidOutput], JSON.stringify(invalidPin));
  assert.match(refused.stderr, /invalid_system_release_evidence/);
  await assert.rejects(readFile(invalidOutput), { code: 'ENOENT' });
  assert.equal((await post(origin, verify, { ...envelope, record: { ...record, decision: 'pass' } })).status, 422);

  const dropped = comparison(before.slice(0, 1), after.slice(0, 1));
  const totalRegression = offline('release-compare', dropped);
  assert.equal(totalRegression.status, 3, totalRegression.stderr);
  assert.deepEqual(JSON.parse(totalRegression.stdout).report.reasons,
    ['absolute_threshold_failed', 'maximum_regression_exceeded', 'required_check_regression']);

  let details = null;
  for (let depth = 0; depth < 31; depth++) details = { value: details };
  const single = comparison(...[8, 9].map(index => [execute(systems[index], 'improvement', { ...cases[1][1], details })]));
  const eligible = offline('release-compare', single);
  assert.equal(eligible.status, 0, eligible.stderr);
  const singleRecord = JSON.parse(eligible.stdout);
  assert.equal(singleRecord.decision, 'pass');
  assert.equal(singleRecord.report.baselinePassRate, 0);
  assert.equal(singleRecord.report.candidatePassRate, 100);
  const singleReplay = await post(origin, verify, {
    record: singleRecord, sources: single.sources, expectedPlanFingerprint: singleRecord.planFingerprint,
  });
  assert.equal(singleReplay.status, 200);
  assert.equal((await singleReplay.json()).fingerprint, singleRecord.fingerprint);
  await t.test('pins candidate repeatability to the release and replays the failed gate in the terminal outbox', async () => {
    const clean = comparison([before[1]], [after[1]]);
    function study(source, amounts) {
      const prepared = prepareSystemRepeatability({
        schema: 'open-evals-system-repeatability-plan-v1', sourceFingerprint: source.fingerprint,
        selection: { kind: 'node_output', nodeId: 'approve', path: ['amount'] }, trials: 5,
        valueRange: { minimum: 0, maximum: 100 }, maximumDeviationPercent: 1,
      }, source);
      const trials = amounts.map((amount, index) => systemRepeatabilityTrial(prepared, {
        ...prepared.target.originalReceipt, requestId: `repeat-candidate-${index}`,
        output: { ...prepared.target.originalReceipt.output, amount },
      }));
      return collectSystemRepeatability(prepared, trials);
    }
    const stable = study(after[1], [40, 40, 40, 40, 40]);
    const unstable = study(after[1], [40, 40, 40, 40, 50]);
    const partial = study(after[1], [40, 40]);
    const foreign = study(before[1], [44, 44, 44, 44, 44]);
    assert.deepEqual([stable.decision, unstable.decision, partial.decision, foreign.decision],
      ['stable', 'unstable', null, 'stable']);
    const request = proof => ({
      plan: { ...clean.plan, schema: 'open-evals-system-release-plan-v3', repeatability: [{
        caseId: after[1].request.caseId, planFingerprint: proof.planFingerprint, recordFingerprint: proof.fingerprint,
      }] },
      sources: { ...clean.sources, repeatability: { [proof.planFingerprint]: proof } },
    });
    const passing = request(stable);
    const failing = request(unstable);
    const tested = [
      [passing, 0, 'pass'],
      [failing, 3, 'fail'],
      [request(partial), 3, 'fail'],
      [{ ...passing, sources: clean.sources }, 3, 'missing'],
    ];
    let failed;
    for (const [input, status, decision] of tested) {
      const planned = JSON.parse(offline('release-plan', input.plan).stdout);
      const result = offline('release-compare', input);
      assert.equal(result.status, status, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.planFingerprint, planned.planFingerprint);
      assert.deepEqual(report.report.reasons, status ? ['required_repeatability_not_passed'] : []);
      assert.equal(report.repeatability[0].decision, decision);
      const replay = { record: report, sources: input.sources, expectedPlanFingerprint: planned.planFingerprint };
      const http = await post(origin, compare, input);
      assert.equal(http.status, 200);
      assert.deepEqual(await http.json(), report);
      const verified = await post(origin, verify, replay);
      assert.equal(verified.status, 200);
      assert.equal((await verified.json()).fingerprint, report.fingerprint);
      if (input === failing) failed = replay;
    }
    for (const invalid of [
      request(foreign),
      { ...passing, sources: { ...clean.sources, repeatability: { [stable.planFingerprint]: unstable } } },
      { ...passing, plan: { ...passing.plan, repeatability: [...passing.plan.repeatability, ...passing.plan.repeatability] } },
      { ...passing, plan: { ...passing.plan, repeatability: [{ ...passing.plan.repeatability[0], caseId: 'foreign-case' }] } },
    ]) {
      assert.equal((await post(origin, compare, invalid)).status, 422);
    }
    const wrongReplay = { ...failed, sources: passing.sources };
    assert.equal(offline('release-verify', wrongReplay).status, 2);

    t.diagnostic(verifyTerminalSystemAlert({ envelope: failed, target: failed.record.plan.systemId,
      kind: 'system', trigger: 'repeatability_failed', releaseId: 'repeatability-fixture' }));
  });
  t.diagnostic(`council comparison ${record.fingerprint}, approved plan ${planFingerprint}`);
  t.diagnostic(`single-agent comparison ${singleRecord.fingerprint}`);
});
