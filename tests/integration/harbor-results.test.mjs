import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { stableHash } from '../../packages/core/src/hash.ts';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';

const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const token = 'harbor-test-local-bearer-not-a-credential';
const env = { PATH: process.env.PATH, OPEN_EVALS_SYSTEM_TOKEN: token,
  OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12',
  PYTHONPATH: process.env.OPEN_EVALS_TEST_ENGINE_PATH ?? fileURLToPath(new URL('../../python/open_evals_engine/src', import.meta.url)) };
const id = n => `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const completed = '2026-11-22T00:04:00Z';
const agent = { name: 'oracle', version: '1.0.0', model_info: null };
const plan = { schema: 'open-evals-harbor-plan-v1', suite_id: 'fixture-suite', dataset: 'fixture-tasks', agent,
  reward: { key: 'reward', minimum: 1 }, task_pass_rate: 100, tasks: [
    { id: 'payment-total', task_name: 'sum-amounts', task_checksum: 'a'.repeat(64), trials: 2 },
    { id: 'confirmed-arrival', task_name: 'confirm-arrival', task_checksum: 'b'.repeat(64), trials: 1 },
  ] };
const job = { id: id(0), started_at: '2026-11-22T00:00:00Z', finished_at: completed, n_total_trials: 3,
  stats: { n_running_trials: 0, n_pending_trials: 0, n_completed_trials: 3, n_errored_trials: 0, n_cancelled_trials: 0 } };
function trial(task, number) {
  return { id: id(number), task_name: task.task_name, task_checksum: task.task_checksum, trial_name: `${task.task_name}__${number}`,
    trial_uri: `file:///private/synthetic-harbor-job/${number}`, task_id: { path: '/private/fixture' },
    finished_at: completed, agent_info: agent, verifier_result: { rewards: { reward: 1, style: 0 } },
    agent_result: { metadata: 'private fixture trace' }, exception_info: null, step_results: null,
    config: { env: 'sensitive fixture configuration' } };
}
const nativeTrials = [trial(plan.tasks[0], 1), trial(plan.tasks[0], 2), trial(plan.tasks[1], 3)];
const source = (trials = nativeTrials, summary = job) => ({ job: JSON.stringify(summary), trials: trials.map(trial => JSON.stringify(trial)) });
const run = (operation, value, extraEnv = {}) => spawnSync(process.execPath, [cli, 'system', `harbor-${operation}`, '-'],
  { input: JSON.stringify(value), encoding: 'utf8', timeout: 10_000, env: { ...env, ...extraEnv } });

test('Harbor grading uses the configured system engine', async t => {
  const calls = [];
  const worker = createSystemWorker({ token, harbor: true, engine: {
    runEngine(args, payload) {
      calls.push({ args, plan: JSON.parse(payload) });
      return { error: { code: 2 } };
    },
  } });
  t.after(() => new Promise(resolve => worker.close(resolve)));
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  const archived = source();
  const input = { plan, sources: archived,
    expectedPlanFingerprint: stableHash(plan, 64),
    expectedSourceFingerprint: JSON.parse(run('source-pin', archived).stdout).sourceFingerprint };
  const response = await fetch(`http://127.0.0.1:${worker.address().port}/v1/harbor/results/run`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), { error: 'system_suite_engine_failed' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['suite-run', '-']);
  assert.equal(calls[0].plan.suite_id, plan.suite_id);
});

test('Harbor archives bind exact trials to stable tasks and replay through CLI and standalone worker', { timeout: 60000 }, async t => {
  const worker = spawn(process.execPath, [cli, 'system', 'serve', '--harbor', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(worker, 'exit');
  const lines = createInterface(worker.stdout);
  t.after(async () => {
    lines.close();
    if (worker.exitCode === null) worker.kill();
    await exited;
  });
  const line = await Promise.race([once(lines, 'line').then(([line]) => line), exited.then(() => assert.fail('Harbor worker exited'))]);
  const address = line.match(/\b127\.0\.0\.1:\d+$/)?.[0];
  assert.ok(address, line);
  const origin = 'http://' + address;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const route = '/v1/harbor/results/';
  const call = async (operation, body, status = 200, auth = headers) => {
    const reply = await fetch(origin + route + operation, { method: 'POST', headers: auth, body: JSON.stringify(body) });
    const value = await reply.json();
    assert.equal(reply.status, status, JSON.stringify(value));
    return value;
  };
  const offline = (operation, value, exitCode = 0, environment = {}) => {
    const result = run(operation, value, environment);
    assert.equal(result.status, exitCode, result.stderr);
    return JSON.parse(result.stdout);
  };
  const capability = await (await fetch(origin + '/v1/capabilities', { headers })).json();
  assert.deepEqual(capability.routes.filter(item => item.method === 'POST').map(item => item.path),
    ['plan', 'source-pin', 'run', 'verify', 'comparison-plan', 'compare', 'comparison-verify', 'lock-plan', 'catalog-pin'].map(item => route + item));
  assert.equal(capability.routes.find(item => item.path === route + 'compare').maxRequestBytes, 24 * 1024 * 1024);
  await call('plan', plan, 401, { 'Content-Type': 'application/json' });
  const { planFingerprint } = await call('plan', plan);
  const archived = source();
  const pinned = await call('source-pin', archived);
  assert.deepEqual(offline('plan', plan), { planFingerprint });
  assert.deepEqual(offline('source-pin', archived), pinned);
  const input = { plan, expectedPlanFingerprint: planFingerprint, sources: archived, expectedSourceFingerprint: pinned.sourceFingerprint };
  const result = await call('run', input);
  assert.equal(result.decision, 'pass');
  assert.deepEqual(result.tasks.map(task => [task.task_id, task.passed, task.trials.length]),
    [['payment-total', true, 2], ['confirmed-arrival', true, 1]]);
  assert.deepEqual(result.source_manifest, pinned.manifest);
  assert.equal(result.engine_suite.decision, 'pass');
  assert.doesNotMatch(JSON.stringify(result), /private fixture|sensitive fixture|file:\/\/\/private/);
  assert.deepEqual(offline('run', input), result);
  const native = spawnSync(process.execPath, [cli, 'benchmark', 'run', '--file', '-', '--kind', 'harbor'],
    { input: JSON.stringify(input), encoding: 'utf8', timeout: 10000, env: { ...env, OPEN_EVALS_URL: 'http://127.0.0.1:1' } });
  assert.equal(native.status, 0, native.stderr);
  assert.equal(native.stdout, run('run', input).stdout);
  const verification = { record: result, expectedPlanFingerprint: planFingerprint, sources: archived,
    expectedSourceFingerprint: pinned.sourceFingerprint };
  const verified = await call('verify', { ...verification, sources: source([...nativeTrials].reverse()) });
  assert.deepEqual(verified, { verified: true, fingerprint: result.fingerprint, decision: 'pass' });
  assert.deepEqual(offline('verify', verification), verified);

  assert.deepEqual(await call('run', { ...input, sources: { ...archived, job: archived.job + ' ' } }, 422),
    { error: 'harbor_source_pin_mismatch' });
  assert.deepEqual(await call('run', { ...input, plan: { ...plan, task_pass_rate: 60 } }, 422),
    { error: 'harbor_plan_pin_mismatch' });
  assert.deepEqual(await call('verify', { ...verification, record: { ...result, decision: 'hard_fail' } }, 422),
    { error: 'harbor_record_replay_mismatch' });
  assert.deepEqual(await call('source-pin', source(nativeTrials.slice(0, 2)), 422), { error: 'harbor_job_incomplete' });
  assert.deepEqual(await call('source-pin', source([nativeTrials[0], nativeTrials[0], nativeTrials[2]]), 422),
    { error: 'harbor_trial_invalid' });
  assert.deepEqual(await call('source-pin', { ...archived, trials: [archived.trials[0].replace('{', '{"id":null,'), ...archived.trials.slice(1)] }, 422),
    { error: 'harbor_source_json_invalid' });

  const derived = async (trials, policy = plan) => {
    const sources = source(trials);
    const { sourceFingerprint } = await call('source-pin', sources);
    const { planFingerprint } = await call('plan', policy);
    return { plan: policy, sources, expectedSourceFingerprint: sourceFingerprint, expectedPlanFingerprint: planFingerprint };
  };
  const badTask = [{ ...nativeTrials[0], task_checksum: 'f'.repeat(64) }, ...nativeTrials.slice(1)];
  assert.deepEqual(await call('run', await derived(badTask), 422), { error: 'harbor_task_pin_mismatch' });
  const badAgent = [{ ...nativeTrials[0], agent_info: { ...agent, version: '2.0.0' } }, ...nativeTrials.slice(1)];
  assert.deepEqual(await call('run', await derived(badAgent), 422), { error: 'harbor_agent_pin_mismatch' });
  const failed = [{ ...nativeTrials[0], verifier_result: { rewards: { reward: 0 } } }, ...nativeTrials.slice(1)];
  const failing = await derived(failed);
  const failedResult = await call('run', failing);
  assert.notEqual(failedResult.decision, 'pass');
  assert.equal(failedResult.tasks[0].trials[0].status, 'fail');
  assert.deepEqual(offline('run', failing, 3), failedResult);
  const thresholdResult = await call('run', await derived(failed, { ...plan, task_pass_rate: 50 }));
  assert.equal(thresholdResult.decision, 'pass');
  const incomplete = [nativeTrials[0], { ...nativeTrials[1], verifier_result: { rewards: {} } },
    { ...nativeTrials[2], step_results: [{ step_name: 'verify', exception_info: { exception_message: 'private error content' } }] }];
  const incompleteInput = await derived(incomplete, { ...plan, task_pass_rate: 0 });
  const incompleteResult = await call('run', incompleteInput);
  assert.equal(incompleteResult.decision, 'hard_fail');
  assert.deepEqual(incompleteResult.tasks.flatMap(task => task.trials.map(trial => trial.status)), ['pass', 'reward_unavailable', 'exception']);
  assert.doesNotMatch(JSON.stringify(incompleteResult), /private error content/);
  assert.deepEqual(offline('run', incompleteInput, 3), incompleteResult);
  t.diagnostic(`Harbor approved plan ${planFingerprint}, source ${pinned.sourceFingerprint}, record ${result.fingerprint}`);

  await t.test('imports the Harbor job directory and checks recorded job and trial locks', async sub => {
    const root = await mkdtemp(join(tmpdir(), 'open-evals-harbor-archive-'));
    sub.after(() => rm(root, { recursive: true, force: true }));
    const directory = join(root, 'job');
    await mkdir(directory);
    await mkdir(join(directory, '.sources'));
    const locks = nativeTrials.map((trial, index) => ({ schema_version: 2,
      task: { name: trial.task_name, type: 'local', path: '/private/tasks/' + trial.task_name,
        digest: 'sha256:' + (index < 2 ? 'c' : 'd').repeat(64), source: 'fixture-dataset' },
      agent: { name: 'oracle', env: { REFERENCE: 'private fixture lock configuration' } },
      environment: { type: 'docker' }, verifier: { disable: false },
    }));
    const jobLock = JSON.stringify({ schema_version: 3, harbor: { version: '0.22.0' }, n_concurrent_trials: 2,
      retry: { max_retries: 0 }, trials: [...locks].reverse() }, null, 2) + '\n';
    await writeFile(join(directory, 'result.json'), archived.job);
    await writeFile(join(directory, 'lock.json'), jobLock);
    const expectedTrials = new Map();
    for (const [index, trial] of nativeTrials.entries()) {
      const lock = locks[index];
      const folder = join(directory, trial.trial_name);
      await mkdir(folder);
      const body = JSON.stringify({ ...trial,
        config: { job_id: job.id, trial_name: trial.trial_name, task: { path: lock.task.path, source: lock.task.source } },
      }, null, 2) + '\n';
      const lockBody = JSON.stringify(lock, null, 2) + '\n';
      await writeFile(join(folder, 'result.json'), body);
      await writeFile(join(folder, 'lock.json'), lockBody);
      expectedTrials.set(trial.trial_name, { id: trial.id, result: body, lock: lockBody });
    }
    const archiveCommand = (path = directory, args = []) => spawnSync(process.execPath,
      [cli, 'system', 'harbor-job-source', path, ...args], { env, encoding: 'utf8', timeout: 10_000 });
    const output = join(root, 'sources.json');
    const collected = archiveCommand(directory, ['--out', output]);
    assert.equal(collected.status, 0, collected.stderr);
    const bundled = await readFile(output, 'utf8');
    assert.equal(archiveCommand().stdout, bundled);
    const lockedSources = JSON.parse(bundled);
    const sorted = [...expectedTrials.keys()].sort().map(name => expectedTrials.get(name));
    assert.deepEqual(lockedSources, { job: archived.job, jobLock, trials: sorted.map(item => item.result),
      trialLocks: Object.fromEntries(sorted.map(item => [item.id, item.lock])) });
    const locked = await call('source-pin', lockedSources);
    assert.deepEqual(offline('source-pin', lockedSources), locked);
    assert.notEqual(locked.sourceFingerprint, pinned.sourceFingerprint);
    assert.match(locked.manifest.job_lock_sha256, /^[a-f0-9]{64}$/);
    assert.ok(locked.manifest.trials.every(trial => /^[a-f0-9]{64}$/.test(trial.lock_sha256)));

    const request = { ...input, sources: lockedSources, expectedSourceFingerprint: locked.sourceFingerprint };
    const report = await call('run', request);
    assert.equal(report.decision, 'pass');
    assert.deepEqual(report.tasks, result.tasks);
    assert.deepEqual(report.source_manifest, locked.manifest);
    assert.doesNotMatch(JSON.stringify(report), /private fixture lock configuration|private\/tasks/);
    assert.deepEqual(await call('verify', { ...verification, record: report, sources: lockedSources,
      expectedSourceFingerprint: locked.sourceFingerprint }), { verified: true, fingerprint: report.fingerprint, decision: 'pass' });

    await sub.test('binds a resolved lock to an independently approved task catalog', async () => {
      const nativeLock = { ...JSON.parse(jobLock), created_at: completed };
      nativeLock.retry.exclude_exceptions = ['VerifierTimeoutError', 'AgentTimeoutError'];
      const draft = { ...plan, schema: 'open-evals-harbor-lock-draft-v1',
        tasks: plan.tasks.map(({ id, task_name }) => ({ id, task_name })) };
      const catalog = {
        schema: 'open-evals-harbor-task-catalog-v1',
        tasks: draft.tasks.map(task => ({ ...task,
          task_digest: locks.find(lock => lock.task.name === task.task_name).task.digest })),
      };
      const approved = await call('catalog-pin', catalog);
      await call('catalog-pin', catalog, 401, { 'Content-Type': 'application/json' });
      assert.deepEqual(offline('catalog-pin', catalog), approved);
      assert.deepEqual(await call('catalog-pin', { ...catalog, tasks: [...catalog.tasks].reverse() }), approved);
      const approval = { draft, jobLock: JSON.stringify(nativeLock), catalog,
        expectedCatalogFingerprint: approved.catalogFingerprint };
      const verified = await call('lock-plan', approval);
      assert.deepEqual(offline('lock-plan', approval), verified);
      assert.equal(verified.catalogFingerprint, approved.catalogFingerprint);
      const reorderedLock = structuredClone(nativeLock);
      reorderedLock.retry.exclude_exceptions.reverse();
      assert.deepEqual(await call('lock-plan', { ...approval, jobLock: JSON.stringify(reorderedLock) }), verified);
      const changedRetry = structuredClone(reorderedLock);
      changedRetry.retry.exclude_exceptions.pop();
      const changedRetryPlan = await call('lock-plan', { ...approval, jobLock: JSON.stringify(changedRetry) });
      assert.notEqual(changedRetryPlan.planFingerprint, verified.planFingerprint);
      const { catalogFingerprint, ...legacyPlan } = verified;
      assert.deepEqual(await call('lock-plan', { draft, jobLock: approval.jobLock }), legacyPlan);

      // Older receipts pin the original retry list order. Their exact evidence remains valid.
      const { created_at, trials, ...jobConfiguration } = nativeLock;
      const oldPlan = { ...verified.plan, job_lock_fingerprint: stableHash({
        ...jobConfiguration, trials: trials.map(trial => stableHash(trial, 64)).sort(),
      }, 64) };
      assert.notEqual(oldPlan.job_lock_fingerprint, verified.plan.job_lock_fingerprint);
      const olderSources = { ...lockedSources, jobLock: approval.jobLock };
      const olderPin = await call('source-pin', olderSources);
      const oldResult = await call('run', {
        plan: oldPlan, expectedPlanFingerprint: stableHash(oldPlan, 64),
        sources: olderSources, expectedSourceFingerprint: olderPin.sourceFingerprint,
      });
      assert.equal(oldResult.decision, 'pass');

      const wrongCatalog = structuredClone(catalog);
      wrongCatalog.tasks[0].task_digest = 'sha256:' + '0'.repeat(64);
      assert.deepEqual(await call('lock-plan', { ...approval, catalog: wrongCatalog }, 422),
        { error: 'harbor_catalog_pin_mismatch' });
      assert.deepEqual(await call('catalog-pin', { ...catalog, tasks: [catalog.tasks[0], catalog.tasks[0]] }, 422),
        { error: 'harbor_catalog_task_invalid' });
      const changedLock = structuredClone(nativeLock);
      for (const { task } of changedLock.trials) {
        if (task.name === catalog.tasks[0].task_name) task.digest = wrongCatalog.tasks[0].task_digest;
      }
      assert.deepEqual(await call('lock-plan', { ...approval, jobLock: JSON.stringify(changedLock) }, 422),
        { error: 'harbor_catalog_lock_task_mismatch' });
      const swappedNames = draft.tasks.map((task, index) => ({ ...task, task_name: draft.tasks[1 - index].task_name }));
      assert.deepEqual(await call('lock-plan', { ...approval, draft: { ...draft, tasks: swappedNames } }, 422),
        { error: 'harbor_catalog_lock_task_mismatch' });
      assert.deepEqual(await call('lock-plan', { draft, jobLock: approval.jobLock, catalog }, 422),
        { error: 'harbor_lock_plan_draft_invalid' });
    });

    await sub.test('pins Harbor 0.20 locks and rejects cross-version trial locks', async () => {
      const historicalJobLock = { ...JSON.parse(jobLock), schema_version: 2, created_at: completed,
        harbor: { version: '0.20.0' }, trials: [...locks].reverse().map(lock => ({ ...lock, schema_version: 1 })) };
      const historical = { ...lockedSources, jobLock: JSON.stringify(historicalJobLock),
        trialLocks: Object.fromEntries(Object.entries(lockedSources.trialLocks)
          .map(([key, raw]) => [key, JSON.stringify({ ...JSON.parse(raw), schema_version: 1 })])) };
      const draft = { ...plan, schema: 'open-evals-harbor-lock-draft-v1',
        tasks: plan.tasks.map(({ id, task_name }) => ({ id, task_name })) };
      const approval = await call('lock-plan', { draft, jobLock: historical.jobLock });
      const source = await call('source-pin', historical);
      const input = { plan: approval.plan, sources: historical, expectedPlanFingerprint: approval.planFingerprint,
        expectedSourceFingerprint: source.sourceFingerprint };
      const verifiedReport = await call('run', input);
      assert.equal(verifiedReport.decision, 'pass');
      assert.deepEqual(verifiedReport.tasks, report.tasks);
      assert.deepEqual(offline('run', input), verifiedReport);
      assert.deepEqual(await call('source-pin', { ...historical, trialLocks: lockedSources.trialLocks }, 422),
        { error: 'harbor_trial_lock_invalid' });
      assert.deepEqual(await call('source-pin', { ...lockedSources, trialLocks: historical.trialLocks }, 422),
        { error: 'harbor_trial_lock_invalid' });
      const mismatchedJob = { ...historicalJobLock, trials: locks };
      assert.deepEqual(await call('lock-plan', { draft, jobLock: JSON.stringify(mismatchedJob) }, 422),
        { error: 'harbor_trial_lock_invalid' });
      const unknownJob = { ...historicalJobLock, schema_version: 4 };
      assert.deepEqual(await call('lock-plan', { draft, jobLock: JSON.stringify(unknownJob) }, 422),
        { error: 'harbor_job_lock_invalid' });
    });

    const first = nativeTrials[0], third = nativeTrials[2];
    const wrongJob = structuredClone(lockedSources);
    wrongJob.trials = wrongJob.trials.map(raw => raw.replace(job.id, id(7)));
    assert.deepEqual(await call('source-pin', wrongJob, 422), { error: 'harbor_trial_job_mismatch' });
    const swapped = structuredClone(lockedSources);
    [swapped.trialLocks[first.id], swapped.trialLocks[third.id]] = [swapped.trialLocks[third.id], swapped.trialLocks[first.id]];
    assert.deepEqual(await call('source-pin', swapped, 422), { error: 'harbor_trial_lock_task_mismatch' });
    const changed = structuredClone(lockedSources);
    const altered = JSON.parse(changed.trialLocks[first.id]);
    altered.verifier.disable = true;
    changed.trialLocks[first.id] = JSON.stringify(altered);
    assert.deepEqual(await call('source-pin', changed, 422), { error: 'harbor_trial_lock_mismatch' });
    assert.deepEqual(await call('run', { ...request, sources: { ...lockedSources, jobLock: jobLock + ' ' } }, 422),
      { error: 'harbor_source_pin_mismatch' });
    assert.deepEqual(await call('run', { ...request, sources: { job: lockedSources.job, trials: lockedSources.trials } }, 422),
      { error: 'harbor_source_pin_mismatch' });

    const trialFolder = join(directory, first.trial_name);
    const trialResultPath = join(trialFolder, 'result.json');
    const expected = expectedTrials.get(first.trial_name);
    const outside = join(root, 'result.json');
    await writeFile(outside, expected.result);
    await unlink(trialResultPath);
    await symlink(outside, trialResultPath);
    const symlinkedFile = archiveCommand();
    assert.equal(symlinkedFile.status, 2);
    assert.match(symlinkedFile.stderr, /harbor_archive_file_invalid/);
    assert.equal(symlinkedFile.stdout, '');
    await unlink(trialResultPath);
    await writeFile(trialResultPath, expected.result);
    const renamed = join(directory, 'wrong-trial-name');
    await rename(trialFolder, renamed);
    const wrongDirectoryName = archiveCommand();
    assert.equal(wrongDirectoryName.status, 2);
    assert.match(wrongDirectoryName.stderr, /harbor_archive_trial_identity_invalid/);
    await rename(renamed, trialFolder);
    await symlink(root, join(directory, 'not-a-trial'));
    const symlinkedDirectory = archiveCommand();
    assert.equal(symlinkedDirectory.status, 2);
    assert.match(symlinkedDirectory.stderr, /harbor_archive_directory_entries_invalid/);
    sub.diagnostic(`Locked Harbor archive ${locked.sourceFingerprint}, report ${report.fingerprint}`);

    await sub.test('compares pinned Harbor archives by task with a fixed verifier and environment', async comparison => {
      const baseline = { ...request, plan: { ...plan, task_pass_rate: 50 } };
      const candidateAgent = { ...agent, version: '2.0.0' };
      const candidatePlan = { ...baseline.plan, agent: candidateAgent, tasks: [...plan.tasks].reverse() };
      const candidateJob = id(10);
      const newCandidateSources = (editTrial = () => {}, editLock = () => {}, jobId = candidateJob) => {
        const records = lockedSources.trials.map(raw => {
          const trial = JSON.parse(raw);
          const lock = JSON.parse(lockedSources.trialLocks[trial.id]);
          trial.id = id(20 + Number(trial.id.slice(-2)));
          trial.config.job_id = jobId;
          trial.config.task.path = '/separate-runner/' + trial.task_name;
          trial.agent_info = candidateAgent;
          if (trial.task_name === plan.tasks[0].task_name) trial.verifier_result.rewards.reward = 0;
          lock.task.path = trial.config.task.path;
          lock.agent.env.REFERENCE = 'changed private agent configuration';
          editTrial(trial);
          editLock(lock);
          return { trial, lock };
        }).reverse();
        return { job: JSON.stringify({ ...job, id: jobId }),
          jobLock: JSON.stringify({ schema_version: 3, trials: records.map(({ lock }) => lock) }),
          trials: records.map(({ trial }) => JSON.stringify(trial)),
          trialLocks: Object.fromEntries(records.map(({ trial, lock }) => [trial.id, JSON.stringify(lock)])) };
      };
      const candidate = { plan: candidatePlan, sources: newCandidateSources() };
      const pins = async arm => ({
        expectedPlanFingerprint: (await call('plan', arm.plan)).planFingerprint,
        expectedSourceFingerprint: (await call('source-pin', arm.sources)).sourceFingerprint,
      });
      const approve = async (before, after, maximumRegressionRate = 49) => {
        const plan = { schema: 'open-evals-harbor-comparison-plan-v1', baseline: await pins(before), candidate: await pins(after),
          maximumRegressionRate };
        const { comparisonFingerprint } = await call('comparison-plan', plan);
        return { plan, expectedComparisonFingerprint: comparisonFingerprint,
          sources: { baseline: { plan: before.plan, sources: before.sources }, candidate: { plan: after.plan, sources: after.sources } } };
      };
      const compare = await approve(baseline, candidate);
      assert.deepEqual(offline('comparison-plan', compare.plan), { comparisonFingerprint: compare.expectedComparisonFingerprint });
      await call('compare', compare, 401, { 'Content-Type': 'application/json' });
      const paired = await call('compare', compare);
      assert.equal(paired.decision, 'fail');
      assert.equal(paired.baseline.decision, 'pass');
      assert.equal(paired.candidate.decision, 'pass');
      assert.deepEqual(paired.report, { baselinePassed: 2, candidatePassed: 1,
        cases: [{ taskId: 'confirmed-arrival', baseline: true, candidate: true },
          { taskId: 'payment-total', baseline: true, candidate: false }],
        missing: [], regressions: ['payment-total'], improvements: [], regressionRate: 50,
        reasons: ['maximum_regression_rate_exceeded'] });
      assert.doesNotMatch(JSON.stringify(paired), /private agent|separate-runner|private\/tasks|agent_info/);
      assert.deepEqual(offline('compare', compare, 3), paired);
      const verify = { record: paired, expectedComparisonFingerprint: compare.expectedComparisonFingerprint, sources: compare.sources };
      const receipt = { verified: true, fingerprint: paired.fingerprint, decision: 'fail' };
      assert.deepEqual(await call('comparison-verify', verify), receipt);
      assert.deepEqual(offline('comparison-verify', verify), receipt);
      assert.deepEqual(await call('comparison-verify', { ...verify, record: { ...paired, decision: 'pass' } }, 422),
        { error: 'harbor_record_replay_mismatch' });
      assert.deepEqual(await call('compare', { ...compare, plan: { ...compare.plan, maximumRegressionRate: 100 } }, 422),
        { error: 'harbor_comparison_pin_mismatch' });
      const altered = structuredClone(compare);
      altered.sources.candidate.sources.job += ' ';
      assert.deepEqual(await call('compare', altered, 422), { error: 'harbor_source_pin_mismatch' });

      const permitted = await approve(baseline, candidate, 50);
      const passed = await call('compare', permitted);
      assert.equal(passed.decision, 'pass');
      assert.equal(passed.workloadFingerprint, paired.workloadFingerprint);
      assert.deepEqual(offline('compare', permitted), passed);
      const stricterCandidate = { ...candidate, plan: { ...candidatePlan, reward: { ...plan.reward, minimum: 0 } } };
      const changedVerifier = { ...candidate, sources: newCandidateSources(undefined, lock => { lock.verifier.disable = true; }) };
      const changedEnvironment = { ...candidate, sources: newCandidateSources(undefined, lock => { lock.environment.type = 'podman'; }) };
      const changedFixture = { ...candidate, sources: newCandidateSources(undefined, lock => { lock.task.digest = 'sha256:' + 'e'.repeat(64); }) };
      for (const other of [stricterCandidate, changedVerifier, changedEnvironment, changedFixture]) {
        assert.deepEqual(await call('compare', await approve(baseline, other), 422), { error: 'harbor_comparison_workload_mismatch' });
      }
      const absentLocks = { ...baseline, sources: archived };
      assert.deepEqual(await call('compare', await approve(absentLocks, candidate), 422), { error: 'harbor_comparison_requires_locks' });
      const sameJob = { ...candidate, sources: newCandidateSources(undefined, undefined, job.id) };
      assert.deepEqual(await call('compare', await approve(baseline, sameJob), 422), { error: 'harbor_comparison_overlapping_jobs' });
      const regrade = { ...candidate, sources: newCandidateSources(undefined, lock => { lock.source_trial = { action: 'regrade' }; }) };
      assert.deepEqual(await call('compare', await approve(baseline, regrade), 422), { error: 'harbor_comparison_requires_agent_trials' });

      const missing = { ...candidate, sources: newCandidateSources(trial => {
        if (trial.task_name === plan.tasks[1].task_name) trial.verifier_result.rewards = {};
      }) };
      const unscored = await call('compare', await approve(baseline, missing, 100));
      assert.equal(unscored.decision, 'fail');
      assert.deepEqual(unscored.report.missing, ['confirmed-arrival']);
      assert.equal(unscored.report.regressionRate, null);
      assert.deepEqual(unscored.report.reasons, ['unscored_tasks', 'candidate_gate_failed']);
      const baselineWithFailure = structuredClone(baseline);
      baselineWithFailure.sources.trials = baseline.sources.trials.map(raw => {
        const trial = JSON.parse(raw);
        if (trial.task_name === plan.tasks[1].task_name) trial.verifier_result.rewards.reward = 0;
        return JSON.stringify(trial);
      });
      const equalRates = await call('compare', await approve(baselineWithFailure, candidate, 0));
      assert.equal(equalRates.report.baselinePassed, equalRates.report.candidatePassed);
      assert.equal(equalRates.decision, 'fail');
      assert.deepEqual(equalRates.report.improvements, ['confirmed-arrival']);
      assert.deepEqual(equalRates.report.regressions, ['payment-total']);
      assert.equal(equalRates.report.regressionRate, 100);
      const onlyFailedTasks = { ...baseline, sources: { ...baseline.sources, trials: baseline.sources.trials.map(raw => {
        const trial = JSON.parse(raw);
        trial.verifier_result.rewards.reward = 0;
        return JSON.stringify(trial);
      }) } };
      const gained = await call('compare', await approve(onlyFailedTasks, candidate, 0));
      assert.equal(gained.decision, 'pass');
      assert.equal(gained.report.regressionRate, null);
      assert.deepEqual(gained.report.improvements, ['confirmed-arrival']);
      const allFailed = { ...candidate, sources: newCandidateSources(trial => { trial.verifier_result.rewards.reward = 0; }) };
      const absoluteFailure = await call('compare', await approve(onlyFailedTasks, allFailed, 0));
      assert.equal(absoluteFailure.decision, 'fail');
      assert.deepEqual(absoluteFailure.report.reasons, ['candidate_gate_failed']);
      comparison.diagnostic(`Harbor comparison pin ${compare.expectedComparisonFingerprint}, workload ${paired.workloadFingerprint}, report ${paired.fingerprint}`);

      await comparison.test('approves resolved workload ahead of grading and binds Harbor package identities', async proof => {
        function withJobMetadata(sources) {
          const trials = sources.trials.map(raw => JSON.parse(raw));
          const trialLocks = Object.fromEntries(Object.entries(sources.trialLocks).map(([id, raw]) => [id, JSON.parse(raw)]));
          for (const trial of trials) {
            const lock = trialLocks[trial.id];
            if (lock.task.name === 'confirm-arrival') {
              lock.task = { ...lock.task, type: 'package', name: 'bench/confirm-arrival', path: null };
              trial.config.task = { ...trial.config.task, path: null, name: lock.task.name };
              trial.task_name = 'arrival-display-name';
            }
          }
          return { ...sources, trials: trials.map(trial => JSON.stringify(trial)),
            trialLocks: Object.fromEntries(Object.entries(trialLocks).map(([id, lock]) => [id, JSON.stringify(lock)])),
            jobLock: JSON.stringify({ schema_version: 3, created_at: completed, harbor: { version: '0.22.0' },
              n_concurrent_trials: 2, retry: { max_retries: 0 }, trials: Object.values(trialLocks).reverse() }) };
        }
        const baselineArchive = withJobMetadata(lockedSources);
        const candidateArchive = withJobMetadata(candidate.sources);
        const draft = { ...baseline.plan, schema: 'open-evals-harbor-lock-draft-v1',
          tasks: [{ id: 'payment-total', task_name: 'sum-amounts' }, { id: 'confirmed-arrival', task_name: 'bench/confirm-arrival' }] };
        const lockRequest = { draft, jobLock: baselineArchive.jobLock };
        await call('lock-plan', lockRequest, 401, { 'Content-Type': 'application/json' });
        const approval = await call('lock-plan', lockRequest);
        assert.deepEqual(offline('lock-plan', lockRequest), approval);
        assert.equal(approval.plan.schema, 'open-evals-harbor-plan-v2');
        assert.deepEqual(await call('plan', approval.plan), { planFingerprint: approval.planFingerprint });
        assert.deepEqual(approval.plan.tasks.map(({ id, task_digest, trials }) => [id, task_digest, trials]), [
          ['payment-total', 'sha256:' + 'c'.repeat(64), 2], ['confirmed-arrival', 'sha256:' + 'd'.repeat(64), 1],
        ]);
        assert.doesNotMatch(JSON.stringify(approval), /private fixture|private\/tasks|created_at|REFERENCE/);
        const regenerated = JSON.parse(baselineArchive.jobLock);
        regenerated.created_at = '2026-11-23T00:04:00Z';
        regenerated.trials.reverse();
        const reordered = { ...baselineArchive, jobLock: JSON.stringify(regenerated, null, 2) };
        assert.deepEqual(await call('lock-plan', { ...lockRequest, jobLock: reordered.jobLock }), approval);
        const { sourceFingerprint: beforePin } = await call('source-pin', baselineArchive);
        const { sourceFingerprint: afterPin } = await call('source-pin', reordered);
        assert.notEqual(beforePin, afterPin);
        const v2Request = { plan: approval.plan, expectedPlanFingerprint: approval.planFingerprint,
          sources: reordered, expectedSourceFingerprint: afterPin };
        const lockedReport = await call('run', v2Request);
        assert.equal(lockedReport.decision, 'pass');
        assert.deepEqual(lockedReport.tasks, report.tasks);
        assert.deepEqual(offline('run', v2Request), lockedReport);
        const proofRequest = { record: lockedReport, expectedPlanFingerprint: approval.planFingerprint,
          sources: reordered, expectedSourceFingerprint: afterPin };
        const checked = { verified: true, fingerprint: lockedReport.fingerprint, decision: 'pass' };
        assert.deepEqual(offline('verify', proofRequest), checked);
        assert.deepEqual(await call('verify', proofRequest), checked);
        assert.deepEqual(await call('run', { ...v2Request, sources: archived, expectedSourceFingerprint: pinned.sourceFingerprint }, 422),
          { error: 'harbor_locked_plan_requires_locks' });

        const retryChanged = { ...regenerated, retry: { max_retries: 1 } };
        const changed = async (sources, expectedError) => {
          const pin = await call('source-pin', sources);
          assert.deepEqual(await call('run', { ...v2Request, sources, expectedSourceFingerprint: pin.sourceFingerprint }, 422),
            { error: expectedError });
        };
        await changed({ ...reordered, jobLock: JSON.stringify(retryChanged) }, 'harbor_job_lock_pin_mismatch');
        const driftedTrialLocks = Object.fromEntries(Object.entries(reordered.trialLocks).map(([id, raw]) => {
          const lock = JSON.parse(raw);
          lock.agent.env.REFERENCE = 'different resolved agent value';
          return [id, JSON.stringify(lock)];
        }));
        await changed({ ...reordered, trialLocks: driftedTrialLocks, jobLock: JSON.stringify({
          ...regenerated, trials: Object.values(driftedTrialLocks).map(raw => JSON.parse(raw)),
        }) }, 'harbor_job_lock_pin_mismatch');
        const reskinned = { ...reordered, trials: reordered.trials.map(raw => {
          const trial = JSON.parse(raw);
          trial.config.install_only = true;
          return JSON.stringify(trial);
        }) };
        await changed(reskinned, 'harbor_lock_plan_requires_verifier_trials');
        const badSettings = structuredClone(regenerated);
        badSettings.trials[0].verifier.disable = true;
        assert.deepEqual(await call('lock-plan', { draft, jobLock: JSON.stringify(badSettings) }, 422),
          { error: 'harbor_lock_plan_requires_verifier_trials' });
        const ambiguous = structuredClone(regenerated);
        ambiguous.trials.find(lock => lock.task.name === 'sum-amounts').task.digest = 'sha256:' + 'f'.repeat(64);
        assert.deepEqual(await call('lock-plan', { draft, jobLock: JSON.stringify(ambiguous) }, 422),
          { error: 'harbor_lock_task_name_ambiguous' });
        assert.deepEqual(await call('lock-plan', { ...lockRequest, draft: { ...draft, tasks: draft.tasks.slice(0, 1) } }, 422),
          { error: 'harbor_lock_task_coverage_mismatch' });

        const candidateDraft = { ...draft, agent: candidateAgent };
        const candidateV2 = (await call('lock-plan', { draft: candidateDraft, jobLock: candidateArchive.jobLock })).plan;
        const v2Comparison = await approve({ plan: approval.plan, sources: reordered }, { plan: candidateV2, sources: candidateArchive }, 50);
        const compared = await call('compare', v2Comparison);
        assert.equal(compared.decision, 'pass');
        assert.equal(compared.report.regressionRate, 50);
        const shiftedJob = JSON.parse(candidateArchive.jobLock);
        shiftedJob.n_concurrent_trials = 3;
        const shiftedArchive = { ...candidateArchive, jobLock: JSON.stringify(shiftedJob) };
        const shiftedPlan = (await call('lock-plan', { draft: candidateDraft, jobLock: shiftedArchive.jobLock })).plan;
        assert.deepEqual(await call('compare', await approve({ plan: approval.plan, sources: reordered },
          { plan: shiftedPlan, sources: shiftedArchive }, 50), 422), { error: 'harbor_comparison_workload_mismatch' });

        const retryArm = async (sources, draft, retry) => {
          const jobLock = JSON.stringify({ ...JSON.parse(sources.jobLock), retry });
          const { plan } = await call('lock-plan', { draft, jobLock });
          return { plan, sources: { ...sources, jobLock } };
        };
        const retry = { max_retries: 0, include_exceptions: ['FirstError', 'SecondError'],
          exclude_exceptions: ['TimeoutError', 'AuthenticationError'] };
        const orderedArm = await retryArm(reordered, draft, retry);
        const reorderedArm = await retryArm(candidateArchive, candidateDraft, { ...retry,
          include_exceptions: [...retry.include_exceptions].reverse(),
          exclude_exceptions: [...retry.exclude_exceptions].reverse() });
        const reorderedComparison = await approve(orderedArm, reorderedArm, 50);
        const equivalent = await call('compare', reorderedComparison);
        assert.equal(equivalent.decision, 'pass');
        assert.deepEqual(offline('compare', reorderedComparison), equivalent);
        const changedMembers = await retryArm(candidateArchive, candidateDraft, { ...retry,
          exclude_exceptions: ['TimeoutError', 'UnexpectedError'] });
        assert.deepEqual(await call('compare', await approve(orderedArm, changedMembers, 50), 422),
          { error: 'harbor_comparison_workload_mismatch' });
        proof.diagnostic(`Harbor v2 workload lock ${approval.plan.job_lock_fingerprint}, plan ${approval.planFingerprint}, run ${lockedReport.fingerprint}, comparison ${compared.fingerprint}`);
      });
    });
  });
});
