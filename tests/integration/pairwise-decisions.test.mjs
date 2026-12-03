import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const project = fileURLToPath(new URL('../../', import.meta.url));
const root = process.env.OPEN_EVALS_TEST_WORKER_ROOT ?? project;
const cli = join(root, 'apps/cli/bin/open-evals.mjs');
const { executePairwiseJudge } = await import(pathToFileURL(join(root, 'apps/cli/src/system/pairwise-judge.mjs')));
const studyModule = pathToFileURL(join(root, 'apps/cli/src/system/pairwise-study.mjs')).href;
const { executePairwiseStudy } = await import(studyModule);
const { stableHash } = await import(pathToFileURL(join(root, 'packages/core/src/hash.ts')));
const python = process.env.OPEN_EVALS_PYTHON ?? 'python3.12';
const testSources = join(project, 'python/open_evals_engine/tests');

function command(executable, args, { input, env = process.env } = {}) {
  const child = spawnSync(executable, args, { input, env, encoding: 'utf8', timeout: 18_000 });
  assert.ifError(child.error);
  return child;
}

const engine = (action, value, status = 0) => {
  const result = command(process.execPath, [cli, 'engine', action, '-'], { input: JSON.stringify(value) });
  assert.equal(result.status, status, result.stderr);
  return JSON.parse(result.stdout);
};

function studyFixture(rows, { captured = false } = {}) {
  const seed = command(python, ['-B', '-c', [
    'import json, sys',
    'from test_blind_review import captured_request_plan, request_plan, prepare_human_review, receipt',
    'rows = sys.argv[2:]',
    'request = captured_request_plan(rows) if sys.argv[1] == "captured" else {**request_plan(), "row_ids": rows}',
    'human = prepare_human_review(request)',
    'item = human["items"][0]',
    'label = next(label for label, pin in item["source_by_label"].items() if pin == human["sources"][0])',
    'print(json.dumps({"request": request, "human": human, "reviews": {item["view"]["id"]: [receipt(item, 1, label), receipt(item, 2, label)]}}))',
  ].join('\n'), captured ? 'captured' : 'native', ...rows], { env: { ...process.env, PYTHONPATH: [testSources, process.env.PYTHONPATH].filter(Boolean).join(delimiter) } });
  assert.equal(seed.status, 0, seed.stderr);
  const { request, human, reviews } = JSON.parse(seed.stdout);
  const scope = { human_plan: human, expected_human_plan_fingerprint: human.fingerprint,
    judge: { provider: 'openai-decisions', model: 'fixture-model', minimum_confidence: 0.8,
      input_token_ceiling: 8192, output_token_ceiling: 0, maximum_calls: rows.length * 2 } };
  const plan = engine('pairwise-judge-plan', scope);
  const study = { ...scope, expected_plan_fingerprint: plan.fingerprint };
  return { request, human, reviews, study };
}

function fixtureTransport(calls) {
  return async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/decisions');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    const { model, input, questions } = JSON.parse(options.body);
    assert.equal(model, 'fixture-model');
    assert.deepEqual(questions[1].choices.map(option => option.value), ['A', 'B', 'tie', 'no_supported_finding']);
    const view = JSON.parse(input);
    assert.deepEqual(Object.keys(view), ['instructions', 'outputs']);
    assert.ok(!input.includes('private gold') && !input.includes('private grader material'));
    const selected = view.outputs.find(option => option.text.startsWith('short answer')).label;
    calls.push(view.outputs.map(option => option.text));
    return Response.json({ model, usage: { input_tokens: 64, output_tokens: 0 },
      answers: [{ type: 'predicate', name: 'all_criteria_met', probability: 0.95 },
        { type: 'choice', name: 'preferred_response', choice: selected, confidence: 0.9 }] },
    { headers: { 'x-request-id': 'req-fixture-' + calls.length } });
  };
}

test('the Decisions judge sees both blinded orders and the sealed report counts human agreement', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'open-evals-pairwise-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { human, reviews, study } = studyFixture(['first']);
  const calls = [];
  const transport = fixtureTransport(calls);
  const machine = {};
  for (const order of ['original', 'reversed']) {
    const view = { ...study, row_id: 'first', order };
    const file = join(dir, order + '.json');
    const out = join(dir, order + '-receipt.json');
    await writeFile(file, JSON.stringify(view), { mode: 0o600 });
    const job = engine('pairwise-judge-view', view);
    const args = [file, '--execute', '--out', out];
    const refused = command(process.execPath, [cli, 'system', 'pairwise-judge', file, '--out', out]);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /--execute/);
    await assert.rejects(executePairwiseJudge([file, '--out', out], { key: 'fixture-only-key', transport }), /--execute/);
    assert.equal(await executePairwiseJudge(args, { key: 'fixture-only-key', transport }), 0);
    assert.equal((await stat(out)).mode & 0o777, 0o600);
    machine[job.view.id] = JSON.parse(await readFile(out));
    await assert.rejects(executePairwiseJudge(args, { key: 'fixture-only-key', transport }), { code: 'EEXIST' });
  }
  assert.deepEqual(calls[0], [...calls[1]].reverse());
  assert.equal(calls.length, 2);
  const result = engine('pairwise-judge-resolve', { ...study, receipts: machine, human_reviews: reviews });
  assert.equal(result.rows[0].preference, human.sources[0]);
  assert.deepEqual(result.human_agreement, { human_resolved: 1, compared: 1, agreed: 1, disagreed: 0 });
});

async function studyInvocation(args, transport) {
  let output = '';
  const status = await executePairwiseStudy(args, {
    key: 'fixture-only-key', transport, stdout: text => { output += text; },
  });
  return { status, progress: JSON.parse(output) };
}

test('replay exports private qualification evidence that a release can use', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'open-evals-pairwise-export-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { request, study, reviews } = studyFixture(['first'], { captured: true });
  const input = join(dir, 'study.json');
  const archive = join(dir, 'archive');
  const original = join(dir, 'review.json');
  const planPath = join(dir, 'qualification.json');
  const out = join(dir, 'qualification-evidence.json');
  await writeFile(input, JSON.stringify({ ...study, human_reviews: reviews }), { mode: 0o600 });
  const qualificationRequest = {
    schema: 'open-evals-pairwise-qualification-request-v1', study, groups: { first: 'source' },
    policy: { confidence_level: 0.95, minimum_comparable_groups: 1, minimum_comparable_fraction: 1,
      minimum_agreement_lower_bound: 0, maximum_position_sensitive_fraction: 0 },
  };
  const plan = engine('pairwise-judge-qualification-plan', qualificationRequest);
  const calls = [];
  const args = [input, '--archive', archive];
  const transport = fixtureTransport(calls);
  const { fingerprint: _previousPin, ...oldPlan } = plan;
  oldPlan.policy = { ...oldPlan.policy, minimum_agreement_lower_bound: 0.5 };
  const oldPin = stableHash(oldPlan, 64);
  await writeFile(planPath, JSON.stringify({ ...oldPlan, fingerprint: oldPin }));
  const execute = (pin, ...options) => studyInvocation([
    ...args, '--execute', '--qualification-plan', planPath, '--qualification-fingerprint', pin, ...options,
  ], transport);
  await assert.rejects(execute(oldPin), /invalid_pairwise_judge_request/);
  await assert.rejects(stat(archive), { code: 'ENOENT' });
  await writeFile(planPath, JSON.stringify(plan));
  await assert.rejects(execute('0'.repeat(64)), /pairwise_qualification_plan_pin_mismatch/);
  await assert.rejects(stat(archive), { code: 'ENOENT' });
  assert.equal(calls.length, 0);

  const first = await execute(plan.fingerprint, '--max-new-calls', '1');
  assert.equal(first.status, 3);
  assert.equal(first.progress.received, 1);
  const markerPath = join(archive, 'study.json');
  const marker = await readFile(markerPath);
  assert.deepEqual(JSON.parse(marker), {
    schema: 'open-evals-pairwise-study-state-v2',
    plan_fingerprint: study.expected_plan_fingerprint,
    manifest_fingerprint: first.progress.manifest_fingerprint,
    qualification_plan_fingerprint: plan.fingerprint,
  });
  const saved = await readdir(archive);
  const alternate = engine('pairwise-judge-qualification-plan', {
    ...qualificationRequest, policy: { ...qualificationRequest.policy, minimum_comparable_fraction: 0.5 },
  });
  await writeFile(planPath, JSON.stringify(alternate));
  await assert.rejects(execute(alternate.fingerprint), /pairwise_study_qualification_pin_mismatch/);
  await assert.rejects(studyInvocation([...args, '--execute'], transport), /pairwise_study_qualification_pin_mismatch/);
  await assert.rejects(studyInvocation([
    ...args, '--replay', '--qualification-plan', planPath, '--qualification-fingerprint', alternate.fingerprint,
    '--human-review-request', original, '--qualification-evidence-out', out,
  ]), /pairwise_study_qualification_pin_mismatch/);
  await assert.rejects(stat(out), { code: 'ENOENT' });
  assert.deepEqual(await studyInvocation([...args, '--replay']), first);
  assert.deepEqual(await readFile(markerPath), marker);
  assert.deepEqual((await readdir(archive)).sort(), saved.sort());
  assert.equal(calls.length, 1);

  await writeFile(planPath, JSON.stringify(plan));
  const resumed = await Promise.all([execute(plan.fingerprint), execute(plan.fingerprint)]);
  assert.ok(resumed.some(result => result.status === 0));
  await assert.rejects(studyInvocation([...args, '--replay', '--qualification-evidence-out', out]), /--human-review-request/);
  const qualify = () => command(process.execPath, [
    cli, 'system', 'pairwise-study', ...args, '--replay', '--qualification-plan', planPath,
    '--qualification-fingerprint', plan.fingerprint, '--human-review-request', original,
    '--qualification-evidence-out', out,
  ], { env: { ...process.env, OPENAI_API_KEY: '' } });
  await writeFile(original, JSON.stringify({ ...request, blind_seed: 'f'.repeat(64) }), { mode: 0o600 });
  const changed = qualify();
  assert.equal(changed.status, 2);
  assert.match(changed.stderr, /calibration_suite_pairwise_review_source_mismatch/);
  await assert.rejects(stat(out), { code: 'ENOENT' });

  await writeFile(original, JSON.stringify(request));
  const result = qualify();
  assert.equal(result.status, 0, result.stderr);
  const bytes = await readFile(out);
  assert.equal((await stat(out)).mode & 0o777, 0o600);
  const evidence = JSON.parse(bytes);
  assert.deepEqual(JSON.parse(result.stdout), evidence.record);
  assert.equal(evidence.record.decision, 'qualified');
  assert.equal(evidence.fingerprint, evidence.record.fingerprint);

  const suite = engine('calibration-suite-plan', {
    schema: 'open-evals-calibration-suite-plan-v2', target: 'judge-a',
    checks: { preferences: { kind: 'pairwise-qualification', plan_fingerprint: plan.fingerprint } },
  });
  const releaseFixture = command(python, ['-B', '-c', [
    'import json, sys',
    'from test_release_evidence import fixture',
    'from open_evals_engine.comparison.release_evidence import prepare_release_evidence',
    'suite = json.load(sys.stdin)',
    'draft, inputs = fixture()',
    'draft["calibration_plans"]["judge-a"] = suite["plan_fingerprint"]',
    'inputs.update(prepare_release_evidence(draft))',
    'inputs["calibrations"]["judge-a"] = suite',
    'print(json.dumps(inputs))',
  ].join('\n')], {
    input: JSON.stringify({ plan: suite.plan, plan_fingerprint: suite.fingerprint, results: { preferences: evidence } }),
    env: { ...process.env, PYTHONPATH: [testSources, process.env.PYTHONPATH].filter(Boolean).join(delimiter) },
  });
  assert.equal(releaseFixture.status, 0, releaseFixture.stderr);
  const report = engine('release-evidence-check', JSON.parse(releaseFixture.stdout));
  assert.equal(report.decision, 'pass');
  assert.equal(report.calibrations['judge-a'].decision, 'pass');

  const projection = engine('pairwise-release-project', { study, plan, human_review_request: request });
  const projectionFile = join(dir, 'projection.json');
  const portableFile = join(dir, 'portable-evidence.json');
  await writeFile(projectionFile, JSON.stringify(projection));
  const portableReplay = pin => command(process.execPath, [
    cli, 'system', 'pairwise-study', ...args, '--replay', '--qualification-plan', planPath,
    '--qualification-fingerprint', plan.fingerprint, '--release-projection', projectionFile,
    '--projection-fingerprint', pin, '--qualification-evidence-out', portableFile,
  ], { env: { ...process.env, OPENAI_API_KEY: '' } });
  assert.equal(portableReplay('0'.repeat(64)).status, 2);
  await assert.rejects(stat(portableFile), { code: 'ENOENT' });
  assert.equal(portableReplay(projection.fingerprint).status, 0);
  const portable = await readFile(portableFile, 'utf8');
  assert.ok(!portable.includes('short answer') && !portable.includes('human_review_request'));
  assert.deepEqual(JSON.parse(portable).record, evidence.record);

  const replay = qualify();
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(replay.stdout, result.stdout);
  assert.deepEqual(await readFile(out), bytes);
  await chmod(out, 0o644);
  const publicOutput = qualify();
  assert.equal(publicOutput.status, 1);
  assert.match(publicOutput.stderr, /prompt_file_read_failed/);
  await writeFile(out, 'existing evidence');
  const existing = qualify();
  assert.equal(existing.status, 1);
  assert.match(existing.stderr, /prompt_file_exists/);
  assert.equal(await readFile(out, 'utf8'), 'existing evidence');
  assert.equal(calls.length, 2);
});

test('a bounded batch resumes and concurrent writers cannot repeat a reserved presentation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'open-evals-pairwise-study-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { study, reviews } = studyFixture(['first', 'second'], { captured: true });
  const input = join(dir, 'request.json');
  const archive = join(dir, 'archive');
  await writeFile(input, JSON.stringify({ ...study, human_reviews: reviews }));
  const args = [input, '--archive', archive];
  const calls = [];
  const fixture = fixtureTransport(calls);
  let inFlight = 0;
  let peakInFlight = 0;
  const transport = async (...value) => {
    peakInFlight = Math.max(peakInFlight, ++inFlight);
    try {
      const response = await fixture(...value);
      await delay(30);
      return response;
    } finally { inFlight--; }
  };
  const batch = await studyInvocation([...args, '--execute', '--concurrency', '4', '--max-new-calls', '2'], transport);
  assert.equal(batch.status, 3);
  assert.equal(peakInFlight, 2);
  assert.equal(batch.progress.reserved, 2);
  assert.equal(batch.progress.received, 2);
  assert.equal(batch.progress.planned, 4);
  const qualificationPath = join(dir, 'qualification.json');
  const planForQualification = engine('pairwise-judge-qualification-plan', {
    schema: 'open-evals-pairwise-qualification-request-v1', study,
    groups: { first: 'source', second: 'source' },
    policy: { confidence_level: 0.95, minimum_comparable_groups: 1,
      minimum_comparable_fraction: 0.9, minimum_agreement_lower_bound: 0,
      maximum_position_sensitive_fraction: 0.05 },
  });
  await writeFile(qualificationPath, JSON.stringify(planForQualification));
  const qualificationOptions = [
    '--qualification-plan', qualificationPath, '--qualification-fingerprint', planForQualification.fingerprint,
  ];
  const markerPath = join(archive, 'study.json');
  const marker = await readFile(markerPath);
  assert.equal(JSON.parse(marker).schema, 'open-evals-pairwise-study-state-v1');
  await assert.rejects(studyInvocation([...args, '--execute', ...qualificationOptions], transport),
    /pairwise_study_qualification_not_preregistered/);
  assert.equal(calls.length, 2);
  assert.deepEqual(await readFile(markerPath), marker);

  const offline = command(process.execPath, [cli, 'system', 'pairwise-study', ...args, '--replay'],
    { env: { ...process.env, OPENAI_API_KEY: '' } });
  assert.equal(offline.status, 3, offline.stderr);
  assert.deepEqual(JSON.parse(offline.stdout), batch.progress);

  const resumed = await Promise.all([
    studyInvocation([...args, '--execute', '--max-new-calls', '20'], transport),
    studyInvocation([...args, '--execute'], transport),
  ]);
  assert.ok(resumed.some(outcome => outcome.status === 0));
  assert.deepEqual(calls[0], [...calls[1]].reverse());
  assert.deepEqual(calls[2], [...calls[3]].reverse());
  assert.equal(calls.length, 4);
  const complete = await studyInvocation([...args, '--execute'], transport);
  assert.equal(complete.status, 0);
  assert.equal(complete.progress.received, 4);
  assert.deepEqual(complete.progress.in_doubt_view_ids, []);
  assert.deepEqual(complete.progress.report.human_agreement, {
    human_resolved: 1, compared: 1, agreed: 1, disagreed: 0,
  });
  const qualification = command(process.execPath, [cli, 'system', 'pairwise-study', ...args, '--replay',
    ...qualificationOptions],
  { env: { ...process.env, OPENAI_API_KEY: '' } });
  assert.equal(qualification.status, 3, qualification.stderr);
  const gate = JSON.parse(qualification.stdout);
  assert.equal(gate.decision, 'inconclusive');
  assert.equal(gate.study_report_fingerprint, complete.progress.report.fingerprint);
  assert.equal(gate.group_agreement.estimate, 0.5);
  assert.equal(gate.group_agreement.groups, 1);
  assert.equal(gate.comparable_fraction, 0.5);
  assert.equal(calls.length, 4);
  const names = await readdir(archive);
  assert.equal(names.filter(name => name.endsWith('.reserved.json')).length, 4);
  assert.equal(names.filter(name => name.endsWith('.receipt.json')).length, 4);
  for (const name of names) assert.equal((await stat(join(archive, name))).mode & 0o777, 0o600);

  const { expected_plan_fingerprint: _, ...scope } = study;
  const changed = { ...scope, judge: { ...scope.judge, minimum_confidence: 0.85 } };
  const plan = engine('pairwise-judge-plan', changed);
  await writeFile(input, JSON.stringify({ ...changed, expected_plan_fingerprint: plan.fingerprint, human_reviews: reviews }));
  await assert.rejects(studyInvocation([...args, '--execute'], transport), /invalid_pairwise_study_archive/);
  assert.equal(calls.length, 4);
});

test('a failed parallel wave keeps successful siblings and halts the next wave', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'open-evals-pairwise-wave-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { study } = studyFixture(['first', 'second']);
  const manifest = engine('pairwise-judge-manifest', study);
  const input = join(dir, 'request.json');
  const archive = join(dir, 'archive');
  await writeFile(input, JSON.stringify(study));
  const args = [input, '--archive', archive];
  await assert.rejects(studyInvocation([...args, '--execute', '--concurrency', '9']), /--concurrency/);
  await assert.rejects(studyInvocation([...args, '--replay', '--concurrency', '2']), /--concurrency/);

  const calls = [];
  const fixture = fixtureTransport(calls);
  let dispatches = 0;
  const attempt = await studyInvocation([...args, '--execute', '--concurrency', '2'], async (...value) => {
    const index = dispatches++;
    const files = await readdir(archive);
    assert.ok(manifest.jobs.slice(0, 2).every(job => files.includes(job.view_id + '.reserved.json')));
    if (index === 0) return new Response(null, { status: 503 });
    await delay(30);
    return fixture(...value);
  });
  assert.equal(dispatches, 2);
  assert.equal(attempt.status, 3);
  assert.equal(attempt.progress.reserved, 2);
  assert.equal(attempt.progress.received, 1);
  assert.deepEqual(attempt.progress.in_doubt_view_ids, [manifest.jobs[0].view_id]);

  const resumed = await studyInvocation([...args, '--execute', '--concurrency', '2'], fixture);
  assert.equal(resumed.status, 3);
  assert.equal(resumed.progress.received, 3);
  assert.deepEqual(resumed.progress.in_doubt_view_ids, [manifest.jobs[0].view_id]);
  assert.equal(calls.length, 3);
  assert.ok(calls[0].every(answer => answer.endsWith('first')));
  assert.ok(calls.slice(1).flat().every(answer => answer.endsWith('second')));
  const replay = command(process.execPath, [cli, 'system', 'pairwise-study', ...args, '--replay'],
    { env: { ...process.env, OPENAI_API_KEY: '' } });
  assert.equal(replay.status, 3, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout), resumed.progress);
});

test('a hard interruption or a provider failure keeps uncertain calls reserved on resume', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'open-evals-pairwise-loss-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { study } = studyFixture(['first', 'second']);
  const manifest = engine('pairwise-judge-manifest', study);
  const input = join(dir, 'request.json');
  const archive = join(dir, 'archive');
  await writeFile(input, JSON.stringify(study));
  const args = [input, '--archive', archive];
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { executePairwiseStudy } from ${JSON.stringify(studyModule)};
    await executePairwiseStudy(process.argv.slice(1), {
      key: "fixture-only-key",
      transport: async () => {
        process.stdout.write("dispatch-started\\n");
        await new Promise(resolve => setTimeout(resolve, 60_000));
      },
    });
  `, '--', ...args, '--execute'], { env: process.env });
  const exited = once(child, 'exit');
  try {
    const [started] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(12_000) });
    assert.match(String(started), /dispatch-started/);
    assert.deepEqual((await readdir(archive)).sort(),
      [manifest.jobs[0].view_id + '.reserved.json', 'study.json']);
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  assert.equal(child.signalCode, 'SIGKILL');
  let failures = 0;
  const refused = await studyInvocation([...args, '--execute'], async () => {
    failures++;
    return new Response(null, { status: 503 });
  });
  assert.equal(refused.status, 3);
  assert.equal(failures, 1);
  assert.equal(refused.progress.received, 0);
  assert.deepEqual(refused.progress.in_doubt_view_ids, manifest.jobs.slice(0, 2).map(job => job.view_id));

  const calls = [];
  const continued = await studyInvocation([...args, '--execute'], fixtureTransport(calls));
  assert.equal(continued.status, 3);
  assert.equal(continued.progress.reserved, 4);
  assert.equal(continued.progress.received, 2);
  assert.deepEqual(continued.progress.report.counts, { pending: 1, preferred: 1 });
  assert.equal(calls.length, 2);
  assert.ok(calls.flat().every(answer => answer.endsWith('second')));
  assert.deepEqual(await studyInvocation([...args, '--execute'], fixtureTransport(calls)), continued);
  assert.equal(calls.length, 2);
  const replay = command(process.execPath, [cli, 'system', 'pairwise-study', ...args, '--replay'],
    { env: { ...process.env, OPENAI_API_KEY: '' } });
  assert.equal(replay.status, 3, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout), continued.progress);
});
