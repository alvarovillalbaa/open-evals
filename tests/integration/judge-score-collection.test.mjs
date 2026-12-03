import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL('../..', import.meta.url));
const cli = join(process.env.OPEN_EVALS_TEST_WORKER_ROOT ?? repo, 'apps/cli/bin/open-evals.mjs');
const engine = join(repo, 'python/open_evals_engine');
const enginePath = process.env.OPEN_EVALS_TEST_ENGINE_SITE ?? join(engine, 'src');
const python = process.env.OPEN_EVALS_PYTHON ?? 'python3';
const digest = value => createHash('sha256').update(value).digest('hex');
const driver = `
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';

export function loadDecisionsClient() {
  return { key: 'fixture-only-key', async transport(_url, request) {
    const { model, questions: [question] } = JSON.parse(request.body);
    const probabilities = question.levels.map(({ label }, value, levels) => ({
      label, value, probability: value === levels.length - 1 ? 1 : 0,
    }));
    const id = 'decision_' + randomUUID();
    appendFileSync(process.env.JUDGE_FIXTURE_CALLS, id + '\\n');
    return Response.json({
      model,
      answers: [{ name: question.name, type: 'score', confidence: 1,
        score: probabilities.length - 1, probabilities }],
      usage: { input_tokens: 31, output_tokens: 0 },
    }, { headers: { 'x-request-id': id } });
  }};
}
`;

const interruption = `
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';

const fs = createRequire(import.meta.url)('node:fs/promises');
const { open, link } = fs;
if (process.env.JUDGE_FIXTURE_INTERRUPT) {
  const selected = process.env.JUDGE_FIXTURE_INTERRUPT;
  fs.open = async (path, flags, ...rest) => {
    const handle = await open(path, flags, ...rest);
    const name = basename(path.toString());
    if (flags === 'wx' && (name === selected || name.startsWith('.' + selected + '.'))) {
      handle.writeFile = async bytes => {
        await handle.write(bytes.subarray(0, 7));
        await handle.close();
        process.exit(91);
      };
    }
    return handle;
  };
}
fs.link = async (source, target) => {
  const name = basename(target);
  if (name === process.env.JUDGE_FIXTURE_STOP_BEFORE_LINK) process.exit(92);
  const barrier = process.env.JUDGE_FIXTURE_BARRIER;
  if (barrier && name === process.env.JUDGE_FIXTURE_BARRIER_TARGET) {
    await fs.writeFile(barrier + '/' + process.pid, '', { flag: 'wx' });
    for (let count = 0; (await fs.readdir(barrier)).length < 2; count++) {
      assert.ok(count < 300, 'both collectors must reach publication');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  return link(source, target);
};
syncBuiltinESMExports();
`;

async function fixture(t) {
  const scratch = await mkdtemp(join(tmpdir(), 'open-evals-score-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const runtime = join(scratch, 'runtime.json');
  const approval = join(scratch, 'approval.json');
  const preload = join(scratch, 'interruption.mjs');
  const calls = join(scratch, 'call-log');
  const config = JSON.stringify({
    schema: 'open-evals-decisions-rubric-runtime-v1',
    driver: { module: 'runtime.mjs', sha256: digest(driver) },
    max_input_tokens: 16384, max_output_tokens: 0, timeout_ms: 15000,
  });
  await Promise.all([
    writeFile(runtime, config), writeFile(preload, interruption),
    writeFile(join(scratch, 'runtime.mjs'), driver), writeFile(calls, ''),
  ]);
  const env = {
    PATH: process.env.PATH, OPEN_EVALS_PYTHON: python,
    PYTHONPATH: [enginePath, join(engine, 'tests')].join(delimiter),
    PYTHONDONTWRITEBYTECODE: '1', JUDGE_FIXTURE_CALLS: calls,
  };
  const source = execFileSync(python, ['-B', '-c', `
import json, sys
from open_evals_engine.judge_scores import prepare_judge_score_plan
from test_judge_scores import archive_fixture

request = archive_fixture()["request"]
request["provider"] = {
    "id": "openai-decisions", "model": "gpt-6-luna",
    "configuration_sha256": sys.argv[1],
    "decisions": {"minimum_confidence": 0.8},
}
plan = prepare_judge_score_plan(request)
print(json.dumps({"request": request, "expected_plan_fingerprint": plan["plan_fingerprint"]}))
`, digest(config)], { env });
  await writeFile(approval, source);
  return {
    scratch,
    countCalls: async () => (await readFile(calls, 'utf8')).split('\n').filter(Boolean).length,
    collect: (directory, args = [], controls = {}) => exec(process.execPath, [
      '--import', preload, cli, 'engine', 'judge-score-collect', approval,
      '--runtime', runtime, '--execute', '--max-new-calls', String(controls.limit ?? 128),
      '--out', directory, ...args,
    ], { env: { ...env, ...controls.env }, timeout: 20000 }),
  };
}

test('interrupted final publication resumes without scoring any row again', async t => {
  const { scratch, collect, countCalls } = await fixture(t);
  const directory = join(scratch, 'collection');
  await assert.rejects(collect(directory, [], {
    env: { JUDGE_FIXTURE_INTERRUPT: 'archive.json' },
  }), { code: 91 });
  await assert.rejects(readFile(join(directory, 'archive.json')), { code: 'ENOENT' });
  assert.equal(await countCalls(), 2);

  const barrier = join(scratch, 'publication-barrier');
  await mkdir(barrier);
  const resume = () => collect(directory, ['--resume'], { env: {
    JUDGE_FIXTURE_BARRIER: barrier, JUDGE_FIXTURE_BARRIER_TARGET: 'archive.json',
  } });
  const results = await Promise.all([resume(), resume()]);
  const first = JSON.parse(results[0].stdout);
  assert.deepEqual(JSON.parse(results[1].stdout), first);
  assert.equal(first.status, 'completed');
  assert.equal(first.dispatched, 0);
  assert.equal(await countCalls(), 2);
  assert.equal(JSON.parse(await readFile(join(directory, 'report.json'))).fingerprint, first.fingerprint);
});

test('interrupted observation stays unsettled and cannot dispatch again', async t => {
  const { scratch, collect, countCalls } = await fixture(t);
  const directory = join(scratch, 'collection');
  await assert.rejects(collect(directory, [], {
    env: { JUDGE_FIXTURE_INTERRUPT: '001-observation.json' },
  }), { code: 91 });
  await assert.rejects(readFile(join(directory, '001-observation.json')), { code: 'ENOENT' });
  assert.equal(await countCalls(), 1);
  await assert.rejects(collect(directory, ['--resume']), { stderr: /Unsettled rubric dispatch/ });
  assert.equal(await countCalls(), 1);
});

test('resume recovers a complete staged observation and refuses conflicting evidence', async t => {
  const { scratch, collect, countCalls } = await fixture(t);
  const directory = join(scratch, 'collection');
  const observation = '002-observation.json';
  const first = await collect(directory, [], { limit: 1 });
  assert.equal(JSON.parse(first.stdout).status, 'pending');
  await assert.rejects(collect(directory, ['--resume'], {
    env: { JUDGE_FIXTURE_STOP_BEFORE_LINK: observation },
  }), { code: 92 });
  await assert.rejects(readFile(join(directory, observation)), { code: 'ENOENT' });
  const [staged] = (await readdir(directory)).filter(name => name.startsWith(`.${observation}.`));
  const bytes = await readFile(join(directory, staged));
  const writeCandidate = async edit => {
    const candidate = JSON.parse(bytes);
    edit(candidate.observation);
    const path = join(directory, `.${observation}.${randomUUID()}.tmp`);
    await writeFile(path, JSON.stringify(candidate) + '\n', { mode: 0o600, flag: 'wx' });
    return path;
  };
  await writeCandidate(item => { item.case_fingerprint = '0'.repeat(64); });
  const conflict = await writeCandidate(item => { item.response_id = 'conflicting-response'; });
  await assert.rejects(collect(directory, ['--resume']), { stderr: /Conflicting staged rubric observations/ });
  await assert.rejects(readFile(join(directory, observation)), { code: 'ENOENT' });
  assert.equal(await countCalls(), 2);
  await unlink(conflict);

  const result = JSON.parse((await collect(directory, ['--resume'])).stdout);
  assert.equal(result.status, 'completed');
  assert.equal(result.dispatched, 0);
  assert.equal(await countCalls(), 2);
  assert.deepEqual(await readFile(join(directory, observation)), bytes);
});

test('concurrent collectors reserve a pending row only once', async t => {
  const { scratch, collect, countCalls } = await fixture(t);
  const directory = join(scratch, 'collection');
  const initial = await collect(directory, [], { limit: 1 });
  assert.equal(JSON.parse(initial.stdout).status, 'pending');
  const barrier = join(scratch, 'dispatch-barrier');
  await mkdir(barrier);
  const resume = () => collect(directory, ['--resume'], { env: {
    JUDGE_FIXTURE_BARRIER: barrier, JUDGE_FIXTURE_BARRIER_TARGET: '002-dispatch.json',
  } });
  const results = await Promise.allSettled([resume(), resume()]);
  const completed = results.filter(result => result.status === 'fulfilled');
  const rejected = results.filter(result => result.status === 'rejected');
  assert.equal(completed.length, 1);
  assert.equal(JSON.parse(completed[0].value.stdout).dispatched, 1);
  assert.match(rejected[0].reason.stderr, /EEXIST/);
  assert.equal(await countCalls(), 2);
  const replay = JSON.parse((await collect(directory, ['--resume'])).stdout);
  assert.equal(replay.status, 'completed');
  assert.equal(replay.dispatched, 0);
});
