import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { openHarborExecutions } from '../../apps/cli/src/system/harbor-executions.mjs';

test('only one worker owns a durable Harbor execution claim', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'harbor-dispatch-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const jobs = join(root, 'jobs');
  const registry = join(root, 'registry.json');
  const python = join(root, 'fixture-runner');
  const started = join(root, 'started');
  const finish = join(root, 'finish');
  await mkdir(jobs, { mode: 0o700 });
  await writeFile(python, '#!/bin/sh\nprintf "started\\n" >> started\nwhile [ ! -f finish ]; do sleep .05; done\nexit 2\n', { mode: 0o700 });
  const entry = { id: 'synthetic-job', managedPlanFingerprint: 'a'.repeat(64),
    catalogFingerprint: 'b'.repeat(64), timeoutMs: 5000 };
  for (const key of ['config', 'draft', 'catalog']) {
    entry[key] = `${key}.json`;
    await writeFile(join(root, entry[key]), '{}');
    entry[`${key}Sha256`] = createHash('sha256').update('{}').digest('hex');
  }
  await writeFile(registry, JSON.stringify({ schema: 'open-evals-harbor-execution-registry-v1', jobs: [entry] }));
  const [first, second] = await Promise.all([openHarborExecutions(registry, jobs, { python }),
    openHarborExecutions(registry, jobs, { python })]);
  const request = { executionId: randomUUID(), registrationId: entry.id, managedPlanFingerprint: entry.managedPlanFingerprint };
  await assert.rejects(first.status(request), { status: 404 });
  await assert.rejects(first.start({ ...request, managedPlanFingerprint: 'f'.repeat(64) }), { status: 409 });
  const claims = await Promise.all([first.start(request), second.start(request)]);
  assert.deepEqual(claims.map(item => item.state).sort(), ['outcome_unavailable', 'running']);
  const owner = claims[0].state === 'running' ? first : second;
  const other = owner === first ? second : first;
  await assert.rejects(owner.start({ ...request, executionId: randomUUID() }), { status: 503 });
  await assert.rejects(other.status({ ...request, registrationId: 'other-job' }), { status: 409 });
  await assert.rejects(owner.sources(request), { status: 409 });
  await writeFile(finish, '');
  let result;
  for (let attempt = 0; attempt < 100; attempt++) {
    result = await owner.status(request);
    if (result.state === 'failed') break;
    await delay(30);
  }
  assert.equal(result.state, 'failed');
  assert.deepEqual(await other.start(request), result);
  assert.equal(await readFile(started, 'utf8'), 'started\n');
});
