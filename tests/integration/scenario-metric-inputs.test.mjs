import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { projectScenarioMetricInputs } from '../../packages/core/src/scenario-trajectory.mjs';
import { extractPortableCli } from './portable-workspace-cli.mjs';

const studyFile = new URL('../../docs/results/2026/11-26/scenario-reply-trajectory/verify-input.json', import.meta.url);
const study = JSON.parse(await readFile(studyFile, 'utf8')).record;
const { baselineFingerprint, candidateFingerprint } = study.comparison.plan;
const choices = { baseline: baselineFingerprint, candidate: candidateFingerprint };
const request = {
  schema: 'open-evals-scenario-metric-inputs-request-v1',
  sources: Object.entries(choices).map(([rowId, expectedFingerprint]) => {
    const artifact = study.sources[rowId];
    return { artifact, expectedFingerprint, cases: [
      { rowId, runId: artifact.results[0].runId, span: { firstTurn: 1, lastTurn: 2 } },
    ] };
  }),
};
const expected = [
  { rowId: 'baseline', output: 'Verify booking before changing it.\n\nUse Manage booking to choose a date.' },
  { rowId: 'candidate', output: 'Verify booking before changing it.\n\nOur team can help.' },
];
const digest = value => createHash('sha256').update(value).digest('hex');

test('scenario metric projection replays pinned replies and fails closed on unavailable or edited evidence', async () => {
  const projected = await projectScenarioMetricInputs(request);
  assert.deepEqual(projected.outputs, expected);
  assert.deepEqual(projected.evidence, request.sources.map(({ expectedFingerprint, cases: [{ rowId, runId }] }) => ({
    rowId, sourceFingerprint: expectedFingerprint, runId, turns: [{ turn: 1, targetSequence: 6 }, { turn: 2, targetSequence: 10 }],
  })));
  assert.deepEqual(await projectScenarioMetricInputs({ ...request, sources: request.sources.toReversed() }), projected);
  const selected = structuredClone(request);
  selected.sources[0].cases.unshift({ ...selected.sources[0].cases[0], rowId: 'later',
    span: { firstTurn: 3, lastTurn: 3 } });
  assert.deepEqual((await projectScenarioMetricInputs(selected)).outputs, [
    ...expected, { rowId: 'later', output: 'Manage booking can be opened later.' },
  ]);

  const edited = structuredClone(request);
  edited.sources[0].artifact.events.find(event => event.sequence === 10 && event.stage === 'target').output = 'Edited reply';
  await assert.rejects(() => projectScenarioMetricInputs(edited), /differs from replay/);
  const unpinned = structuredClone(request);
  unpinned.sources[0].expectedFingerprint = '0'.repeat(64);
  await assert.rejects(() => projectScenarioMetricInputs(unpinned), /retained fingerprint/);
  const invalid = structuredClone(request);
  invalid.sources[0].cases[0].span.firstTurn = 0;
  await assert.rejects(() => projectScenarioMetricInputs(invalid), /Invalid scenario metric row/);
  const unavailable = structuredClone(request);
  unavailable.sources[0].cases[0].span.lastTurn = 4;
  await assert.rejects(() => projectScenarioMetricInputs(unavailable), /exceeds the recorded target turns/);
  const absent = structuredClone(request);
  absent.sources[0].cases[0].runId = 'other-case';
  await assert.rejects(() => projectScenarioMetricInputs(absent), /needs a scored campaign case/);
  const duplicate = structuredClone(request);
  duplicate.sources[1].cases[0].rowId = 'baseline';
  await assert.rejects(() => projectScenarioMetricInputs(duplicate), /Invalid scenario metric row/);
});

test('portable CLI and authenticated worker produce the same inputs for fuzzy and recorded cosine evaluation',
  { timeout: 30_000 }, async t => {
    const token = 'fixture-scenario-metric-worker-token';
    const worker = createSystemWorker({ token, scenarioRegistry: {} });
    worker.listen(0, '127.0.0.1');
    await once(worker, 'listening');
    t.after(() => new Promise(resolve => { worker.closeAllConnections(); worker.close(resolve); }));
    const endpoint = `http://127.0.0.1:${worker.address().port}/v1/scenario-campaign-runs/trajectory/metric-inputs`;
    const post = (body, authorization = token) => fetch(endpoint, {
      method: 'POST', headers: { Authorization: `Bearer ${authorization}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    assert.equal((await post(request, 'wrong')).status, 401);
    const rejected = await post({ ...request, sources: [] });
    assert.equal(rejected.status, 422);
    assert.deepEqual(await rejected.json(), { error: 'invalid_scenario_metric_inputs' });
    const response = await post(request);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const projected = await response.json();
    assert.deepEqual(projected.outputs, expected);

    const portable = await extractPortableCli(t);
    async function save(name, value) {
      const path = portable.file(name);
      await writeFile(path, JSON.stringify(value), { mode: 0o600 });
      return path;
    }
    const requestPath = await save('projection-request.json', request);
    const cli = await portable.invoke(['system', 'campaign-trajectory-metric-inputs', requestPath]);
    assert.equal(cli.code, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout), projected);

    const binding = { provider: 'fixture', model: 'fixture-vectors', dimensions: 2, revision_sha256: 'a'.repeat(64) };
    const reference = expected[0].output;
    const plan = {
      schema: 'open-evals-engine-plan-v1', dataset: 'scenario-spans', dataset_kind: 'synthetic_seed',
      eval_set: 'booking-wording', threshold: 80,
      evaluators: [
        { name: 'wording', metric_id: 'levenshtein_similarity', threshold: 80 },
        { name: 'cosine', metric_id: 'embedding_cosine_from_vectors', threshold: 80, params: { binding } },
      ],
      rows: projected.outputs.map(({ rowId, output }, index) => ({
        row_id: rowId, input: 'Respond to the booking change request.', output, expected: reference,
        metadata: { embedding_receipt: {
          schema: 'open-evals-embedding-pair-v1', request_id: `local-fixture-${rowId}`, binding,
          input_tokens: 0, output_sha256: digest(output), reference_sha256: digest(reference),
          output_vector: index === 0 ? [0, 5] : [4, 3], reference_vector: [0, 5],
        } },
      })),
    };
    const env = { OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12' };
    const executed = await portable.invoke(['engine', 'run', await save('matrix.json', plan)], env);
    assert.equal(executed.code, 3, executed.stderr);
    const record = JSON.parse(executed.stdout);
    const scores = Object.fromEntries(record.results.map(({ row_id, evaluator_name, value }) => [
      `${row_id}/${evaluator_name}`, value,
    ]));
    assert.equal(scores['baseline/wording'], 100);
    assert.ok(scores['candidate/wording'] < 80);
    assert.equal(scores['baseline/cosine'], 100);
    assert.equal(scores['candidate/cosine'], 60);
    const replayed = await portable.invoke(['engine', 'verify', await save('matrix-record.json', record)], env);
    assert.equal(replayed.code, 0, replayed.stderr);
    assert.deepEqual(JSON.parse(replayed.stdout), { verified: true, decision: record.decision, fingerprint: record.fingerprint });
    t.diagnostic(JSON.stringify({ projection: projected.fingerprint, matrix: record.fingerprint, decision: record.decision, scores }));
  });
