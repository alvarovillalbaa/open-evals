import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const fromRepo = path => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const cli = fromRepo('apps/cli/bin/open-evals.mjs');
const campaign = fromRepo('docs/results/2026/11-17/gen-3660-openai-industry-demos');
const cascade = fromRepo('docs/results/2026/11-17/gen-3660-jev.json');
const labels = fromRepo('docs/results/2026/11-18/gen-3660-scenario-reference-labels.json');
const originalAudit = fromRepo('docs/results/2026/11-18/gen-3660-judge-audit.json');
const audit = (output, ...options) => exec(process.execPath, [cli, 'scenario', 'audit-judges', campaign, cascade, output, ...options], { env: {} });

// T2. The archived provider requests and reference labels use authored fictional scenarios.
test('judge audit compares only answerable references and preserves legacy replay', async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-reference-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = join(root, 'legacy.json');
  const annotated = join(root, 'reference.json');
  await audit(legacy);
  assert.deepEqual(await readFile(legacy), await readFile(originalAudit));
  await audit(annotated, '--reference-labels', labels);
  const result = JSON.parse(await readFile(annotated, 'utf8'));
  assert.equal(result.protocol, 'scenario-judge-audit-reference-v1');
  assert.deepEqual(result.rows, JSON.parse(await readFile(legacy, 'utf8')).rows);
  assert.equal(result.reference.cases.length, 9);
  assert.equal(result.reference.cases.filter(item => item.referencePassed === null).length, 4);
  const summary = result.reference.summary;
  assert.deepEqual([summary.original.compared, summary.original.agreed], [5, 3]);
  assert.deepEqual([summary.repeated.compared, summary.repeated.agreed], [15, 11]);
  assert.deepEqual([summary.stableRepeats.compared, summary.stableRepeats.agreed], [4, 3]);
  assert.deepEqual([summary.cascade.compared, summary.cascade.agreed], [5, 5]);
});

test('judge audit refuses reference annotations with changed transcript hashes or invalid evidence turns', async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-reference-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const edited = join(root, 'labels.json');
  const output = join(root, 'result.json');
  const reference = JSON.parse(await readFile(labels, 'utf8'));
  const clone = structuredClone(reference);
  clone.cases[0].transcriptSha256 = '0'.repeat(64);
  await writeFile(edited, JSON.stringify(clone));
  await assert.rejects(audit(output, '--reference-labels', edited), /does not match the replayed trace/);
  reference.cases[0].criteria[0].turns = [7];
  await writeFile(edited, JSON.stringify(reference));
  await assert.rejects(audit(output, '--reference-labels', edited), /Invalid reference criterion or evidence turn/);
  await assert.rejects(stat(output), { code: 'ENOENT' });
});
