import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadImprovementRegistry } from '../../apps/cli/src/system/improvement.mjs';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { improvementBinding } from '../../packages/core/src/improvement-evidence.mjs';
import { prepareImprovementContinuation } from '../../packages/core/src/prompt-improvement-continuation.mjs';
import { prepareMultiArmExperimentAssignment, preparePromptExperimentAssignment } from '../../packages/core/src/prompt-experiment.mjs';
import { preparePromptExperimentSystemOutcome } from '../../packages/core/src/prompt-experiment-system.mjs';
import { readSystemPlan, runSystemArtifact, systemBindingReference } from '../../packages/core/src/system-run.ts';
import { stableHash } from '../../packages/core/src/hash.ts';
import { distinctOptimizerStudy, multiArmOptimizerTemplate } from './distinct-optimizer-study.mjs';
import { extractPortableCli } from './portable-workspace-cli.mjs';

const workerRoot = process.env.OPEN_EVALS_TEST_WORKER_ROOT;
const cli = workerRoot ? join(workerRoot, 'apps/cli/bin/open-evals.mjs')
  : fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const token = 'a-local-test-token-that-is-not-a-credential';
const auth = { Authorization: `Bearer ${token}` };
const runs = '/v1/prompt-improvement/runs';
const digest = value => createHash('sha256').update(value).digest('hex');

async function http(origin, path, { value, headers = auth } = {}) {
  const response = await fetch(origin + path, {
    headers: value === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
    ...(value === undefined ? {} : { method: 'POST', body: JSON.stringify(value) }),
    signal: AbortSignal.timeout(6000),
  });
  return { status: response.status, body: await response.json() };
}

const source = `
  import { appendFile } from 'node:fs/promises';
  export function openaiRuntime({ model, budgetMicrousd, append }) {
    let liability = 0, count = 0;
    return {
      get liabilityMicrousd() { return liability; },
      async call({ role, instructions, input, maxOutputTokens, signal }) {
        signal.throwIfAborted();
        const id = String(++count);
        if (maxOutputTokens !== (role === 'optimizer' ? 128 : 64) || budgetMicrousd !== 400) {
          throw new Error('Unexpected runtime limits');
        }
        const requestId = 'fixture-' + id;
        liability += 10;
        await append({ type: 'provider-reservation', id, model, amount: 10, liability });
        if (role === 'candidate') {
          await appendFile(process.env.OPTIMIZER_TEST_JOURNAL, JSON.stringify({ instructions, input }) + '\\n');
          if (instructions.includes('Broken') && input === 'validation-ordinary') throw new Error('Unavailable arm');
        } else if (input.lessons.length !== 1 || input.lessons[0].example !== 'training-ordinary') {
          throw new Error('Unexpected reflection evidence');
        }
        const text = role === 'optimizer' ? 'Repaired' : JSON.stringify({ value: Number(instructions.includes('BeamFixture')
          ? input.endsWith('critical') ? !instructions.includes('Unsafe') && !(input.startsWith('shifted-') && instructions.includes('RepairA'))
            : ['RepairA', 'RepairB'].every(part => instructions.includes(part))
          : input.startsWith('next-') ? instructions.includes('StageTwo') || input.endsWith('critical')
            : instructions.includes('Repaired') || (input.endsWith('critical') !== instructions.includes('Regression'))) });
        liability -= 5;
        await append({ type: 'provider-usage', id, model, responseId: requestId, estimatedMicrousd: 5, liability });
        return { text, requestId };
      },
    };
  }
`;

const rows = (split, critical) => (critical ? ['critical', 'ordinary'] : ['ordinary'])
  .map(name => ({ id: `${split}-${name}`, input: `${split}-${name}`, expected: { value: 1 }, critical: name === 'critical' }));
const plan = { version: 6, model: 'fixture-model', budgetMicrousd: 400, rounds: 2, minimumRounds: 1,
  reflection: true, selection: 'strict', tokenCaps: { candidate: 64, reflection: 128 },
  prompts: { baseline: 'Baseline', ruleEdits: [' Regression'] },
  datasets: { train: rows('training', false), validation: rows('validation', true), holdout: rows('holdout', true) } };

const beamFrame = { prefix: 'Pinned prefix\n', component: 'BeamFixture', suffix: '\nPinned suffix' };
const plateau = { ...plan, version: 7, reflection: false,
  prompts: { baseline: Object.values(beamFrame).join(''), ruleEdits: [' RepairA', ' RepairB', ' Unsafe'] },
  component: { id: 'rules', start: beamFrame.prefix.length, end: beamFrame.prefix.length + beamFrame.component.length,
    objective: 'Fix both missing rules without changing the protected frame' },
};
const beam = { ...plateau, version: 9, search: { algorithm: 'beam', width: 2 } };
const genetic = { ...plateau, version: 10, search: { algorithm: 'genetic', population: 2, offspring: 3, seed: 7 } };

function classifyData(value, grouped = false) {
  return { ...value, dataClassification: {
    schema: `open-evals-improvement-data-classification-v${grouped ? 2 : 1}`,
    rows: Object.fromEntries(Object.entries(value.datasets).flatMap(([split, cohort]) => cohort.map(({ id }) => [id, {
      source: { datasetId: 'fixture-dataset', rowId: `original:${id}`, revisionSha256: digest('fixture revision') },
      generationMode: 'synthetic_output', sourceProvenance: 'synthetic', qualityRole: split,
      evidenceRole: 'evaluated_subject', sensitivity: 'internal',
      ...(grouped ? { groupId: `family:${id}` } : {}),
    }]))),
  } };
}

test('classified optimizer cohorts require complete roles and disjoint source records', () => {
  const bind = value => improvementBinding('classified', value, digest(source));
  const classified = classifyData(plan);
  const training = plan.datasets.train[0].id;
  const holdout = plan.datasets.holdout[0].id;
  assert.notEqual(bind(classified).planSha256, bind(plan).planSha256);
  const revised = structuredClone(classified);
  revised.dataClassification.rows[training].source.revisionSha256 = digest('new revision');
  assert.notEqual(bind(revised).bindingFingerprint, bind(classified).bindingFingerprint);
  const alias = structuredClone(revised);
  alias.dataClassification.rows[training].source.rowId = classified.dataClassification.rows[holdout].source.rowId;
  assert.throws(() => bind(alias), /Duplicate source row/);
  for (const [change, error] of [
    [{ qualityRole: 'holdout' }, /roles must match/],
    [{ evidenceRole: 'hidden_oracle' }, /roles must match/],
    [{ sourceProvenance: 'real_client' }, /outside the fixture data boundary/],
    [{ sensitivity: 'restricted_personal' }, /outside the fixture data boundary/],
    [{ generationMode: 'unknown' }, /Invalid improvement row provenance/],
  ]) {
    const value = structuredClone(classified);
    Object.assign(value.dataClassification.rows[training], change);
    assert.throws(() => bind(value), error);
  }
  const incomplete = structuredClone(classified);
  delete incomplete.dataClassification.rows[holdout];
  assert.throws(() => bind(incomplete), /must cover every improvement row/);
});

test('grouped optimizer cohorts keep every logical case in a single split', () => {
  const bind = value => improvementBinding('grouped', value, digest(source));
  const grouped = classifyData(plan, true);
  const entries = grouped.dataClassification.rows;
  const [holdout, sibling] = plan.datasets.holdout.map(row => entries[row.id]);
  assert.notEqual(bind(grouped).planSha256, bind(classifyData(plan)).planSha256);
  sibling.groupId = holdout.groupId;
  assert.doesNotThrow(() => bind(grouped));
  for (const split of ['train', 'validation']) {
    const conflicting = structuredClone(grouped);
    const row = conflicting.dataClassification.rows[plan.datasets[split][0].id];
    row.source.datasetId = 'another-source';
    row.groupId = holdout.groupId;
    assert.throws(() => bind(conflicting), /row groups must stay in one split/);
  }
  for (const groupId of ['', 'wrong group', null, 'x'.repeat(129)]) {
    sibling.groupId = groupId;
    assert.throws(() => bind(grouped), /Invalid improvement row group ID/);
  }
  delete sibling.groupId;
  assert.throws(() => bind(grouped), /Invalid improvement row provenance/);
});

test('self-hosted prompt improvement executes pinned plans and verifies held-out evidence without a runtime', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-improvement-worker-'));
  const journal = join(directory, 'invocations.jsonl');
  const module = join(directory, 'driver.mjs');
  const registry = join(directory, 'registry.json');
  const driver = { module: 'driver.mjs', sha256: digest(source) };
  const classifiedPlan = classifyData(plan, true);
  const preparationFingerprint = digest('fixture preparation');
  const engineCohorts = {
    schema: 'open-evals-improvement-cohort-export-v1',
    planFields: { datasets: plan.datasets, dataClassification: classifiedPlan.dataClassification },
    sources: [{ sourceSha256: digest('fixture revision'), preparationFingerprint }],
  };
  const workspaceCohorts = {
    schemaVersion: 'open-evals-workspace-fixture-cohorts-v1', workspaceId: 'fixture-workspace',
    sources: [{ datasetId: 'fixture-dataset', versionId: 'fixture-version', datasetVersionId: 'fixture-version-storage',
      recordFingerprint: digest('fixture record'), preparationFingerprint }],
    cohorts: { ...engineCohorts, fingerprint: stableHash(engineCohorts, 64) },
  };
  const workspaceFixtureFingerprint = stableHash(workspaceCohorts, 64);
  const workspaceFixtures = { file: 'workspace-fixtures.json' };
  await writeFile(join(directory, workspaceFixtures.file), JSON.stringify({ ...workspaceCohorts, fingerprint: workspaceFixtureFingerprint }));
  await writeFile(module, source);
  await writeFile(registry, JSON.stringify({ schema: 'open-evals-improvement-registry-v1', campaigns: [
    { campaignId: 'fixture', plan, driver },
    { campaignId: 'failed-arm', driver, plan: { ...plan,
      prompts: { ...plan.prompts, ruleEdits: [' Broken'] } } },
    { campaignId: 'plateau', driver, plan: plateau },
    { campaignId: 'beam', driver, plan: beam },
    { campaignId: 'beam-holdout-regression', driver, plan: { ...beam,
      datasets: { ...beam.datasets, holdout: rows('shifted-holdout', true) } } },
    { campaignId: 'classified', driver, plan: { ...classifiedPlan, workspaceFixtureFingerprint }, workspaceFixtures },
  ] }));
  const child = spawn(process.execPath, [cli, 'system', 'serve', '--improvement-registry', registry, '--experiments', '--port', '0'], {
    env: { ...process.env, OPEN_EVALS_SYSTEM_TOKEN: token, OPTIMIZER_TEST_JOURNAL: journal },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  t.after(async () => {
    child.kill();
    await exited;
    lines.close();
    await rm(directory, { recursive: true, force: true });
  });
  const url = await Promise.race([once(lines, 'line').then(([line]) => line.match(/listening on (.+)$/)?.[1]),
    exited.then(() => { throw new Error(errors); })]);
  const fetchFromWorker = (path, options) => http(`http://${url}`, path, options);
  assert.equal((await fetchFromWorker('/v1/prompt-improvement/plans', { headers: {} })).status, 401);
  assert.equal((await fetchFromWorker('/v1/system-plans')).status, 404);
  const listed = await fetchFromWorker('/v1/prompt-improvement/plans');
  assert.equal(listed.status, 200);
  const [registered, failing, greedy, wide, shifted] = listed.body.campaigns;
  const request = { campaignId: registered.campaignId, bindingFingerprint: registered.bindingFingerprint };
  assert.equal(registered.driverSha256, driver.sha256);
  assert.equal((await fetchFromWorker(runs, { value: { ...request, bindingFingerprint: '0'.repeat(64) } })).status, 409);
  assert.equal((await fetchFromWorker(runs, { value: { ...request, model: 'unregistered-model' } })).status, 422);

  const failed = await fetchFromWorker(runs, { value: { campaignId: failing.campaignId, bindingFingerprint: failing.bindingFingerprint } });
  assert.equal(failed.status, 500);
  assert.equal((await readFile(journal, 'utf8')).includes('holdout-'), false);
  const { status, body: artifact } = await fetchFromWorker(runs, { value: request });
  assert.equal(status, 200, JSON.stringify(artifact));
  assert.equal(artifact.result.improved, true);
  assert.equal(artifact.result.rounds.length, 1);
  assert.deepEqual(artifact.result.rounds[0].decisions.map(({ outcome }) => outcome), ['critical_regression', 'selected']);
  assert.deepEqual(artifact.result.rounds[0].decisions[0].criticalRegressions, ['validation-critical']);
  assert.equal(artifact.result.holdoutBaseline.passes, 1);
  assert.equal(artifact.result.holdoutCandidate.passes, 2);
  assert.equal(artifact.calls.length, 12);
  assert.equal(artifact.result.liabilityMicrousd, 60);
  const verify = await fetchFromWorker(`${runs}/verify`, { value: artifact });
  assert.deepEqual(verify, { status: 200, body: { verified: true,
    bindingFingerprint: registered.bindingFingerprint, improved: true, fingerprint: artifact.fingerprint } });
  const classified = listed.body.campaigns.find(item => item.campaignId === 'classified');
  const { status: classifiedStatus, body: classifiedArtifact } = await fetchFromWorker(runs, { value: {
    campaignId: classified.campaignId, bindingFingerprint: classified.bindingFingerprint,
  } });
  assert.equal(classifiedStatus, 200, JSON.stringify(classifiedArtifact));
  assert.deepEqual(classifiedArtifact.plan.dataClassification, classifiedPlan.dataClassification);
  const callPayloads = record => record.calls
    .map(({ callSha256, text }) => [callSha256, text])
    .sort(([left], [right]) => left.localeCompare(right));
  assert.deepEqual(callPayloads(classifiedArtifact), callPayloads(artifact));
  assert.equal((await fetchFromWorker(`${runs}/verify`, { value: classifiedArtifact })).status, 200);

  const tampered = structuredClone(artifact);
  delete tampered.fingerprint;
  tampered.result.holdoutCandidate.passes++;
  assert.equal((await fetchFromWorker(`${runs}/verify`, { value: { ...tampered, fingerprint: digest(JSON.stringify(tampered)) } })).status, 422);
  const missingUsage = structuredClone(artifact);
  delete missingUsage.fingerprint;
  missingUsage.accounting.pop();
  assert.equal((await fetchFromWorker(`${runs}/verify`, { value: {
    ...missingUsage, fingerprint: digest(JSON.stringify(missingUsage)),
  } })).status, 422);

  await t.test('beam search crosses a plateau, seals its holdout and prepares paired A/B evidence', async sub => {
    const requestFor = entry => ({ campaignId: entry.campaignId, bindingFingerprint: entry.bindingFingerprint });
    const control = await fetchFromWorker(runs, { value: requestFor(greedy) });
    assert.equal(control.status, 200);
    assert.equal(control.body.result.improved, false);
    assert.equal(control.body.result.rounds.length, 1);
    const before = await readFile(journal, 'utf8');
    const executed = await fetchFromWorker(runs, { value: requestFor(wide) });
    assert.equal(executed.status, 200, JSON.stringify(executed.body));
    const { calls, result } = executed.body;
    assert.equal(wide.maxCalls, 24);
    assert.equal(calls.length, 20);
    assert.equal(result.improved, true);
    assert.equal(result.rounds.length, 2);
    assert.deepEqual(result.rounds[0].decisions.map(({ outcome }) => outcome), ['retained', 'retained', 'critical_regression']);
    assert.equal(result.rounds[0].acceptedPromptSha256, result.selection.baseline);
    assert.deepEqual(result.rounds[1].frontier, result.rounds[0].nextFrontier);
    assert.deepEqual(result.rounds[1].decisions.map(({ outcome }) => outcome),
      ['selected', 'critical_regression', 'retained', 'critical_regression']);
    assert.equal(result.rounds[1].acceptedPromptSha256, result.selection.candidate);
    assert.equal(result.holdoutBaseline.passes, 1);
    assert.equal(result.holdoutCandidate.passes, 2);
    const candidate = 'BeamFixture RepairA RepairB';
    assert.equal(result.component.candidate, candidate);
    assert.equal(result.holdoutCandidate.prompt, beamFrame.prefix + candidate + beamFrame.suffix);
    const observed = (await readFile(journal, 'utf8')).slice(before.length).trim().split('\n').map(JSON.parse);
    assert.equal(observed.length, 20);
    assert.ok(observed.slice(0, -4).every(call => call.input.startsWith('validation-')));
    assert.ok(observed.slice(-4).every(call => call.input.startsWith('holdout-')));
    const local = spawnSync(process.execPath, [cli, 'system', 'improve', '-', '--improvement-registry', registry], {
      input: JSON.stringify(requestFor(wide)), encoding: 'utf8', timeout: 8000,
      env: { ...process.env, OPTIMIZER_TEST_JOURNAL: journal },
    });
    assert.equal(local.status, 0, local.stderr);
    const localArtifact = JSON.parse(local.stdout);
    assert.deepEqual(localArtifact.reference, executed.body.reference);
    assert.deepEqual(localArtifact.result.selection, result.selection);
    assert.deepEqual(localArtifact.result.rounds.map(round => round.decisions), result.rounds.map(round => round.decisions));
    assert.equal((await fetchFromWorker(`${runs}/verify`, { value: localArtifact })).status, 200);
    const standalonePlan = join(directory, 'beam-plan.json');
    await writeFile(standalonePlan, JSON.stringify(beam));
    const standalone = join(directory, 'beam-journal');
    const resume = join(directory, 'beam-journal-resumed');
    for (const args of [[standalone, '--plan', standalonePlan], [resume, standalone]]) {
      const run = spawnSync(process.execPath, [cli, 'scenario', 'improve', module, ...args], {
        encoding: 'utf8', timeout: 8000, env: { ...process.env, OPTIMIZER_TEST_JOURNAL: journal },
      });
      assert.equal(run.status, 0, run.stderr);
      const outcome = JSON.parse(await readFile(join(args[0], 'results.json'), 'utf8'));
      assert.deepEqual(outcome.selection, result.selection);
      assert.equal(outcome.liabilityMicrousd, result.liabilityMicrousd);
    }
    const resumedPlan = JSON.parse(await readFile(join(resume, 'plan.json'), 'utf8'));
    assert.equal(resumedPlan.recoveredEvaluations, calls.length);

    const mutated = structuredClone(executed.body);
    delete mutated.fingerprint;
    mutated.result.rounds[0].nextFrontier.reverse();
    assert.equal((await fetchFromWorker(`${runs}/verify`, { value: { ...mutated, fingerprint: digest(JSON.stringify(mutated)) } })).status, 422);
    const confirmed = await fetchFromWorker(`${runs}/verify`, { value: executed.body });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.improved, true);
    const design = { id: 'beam-ab', startsAt: '2026-11-01T00:00:00.000Z',
      assignmentEndsAt: '2026-11-08T00:00:00.000Z', outcomeEndsAt: '2026-11-09T00:00:00.000Z',
      candidateWeightBps: 5000, evaluatorFingerprint: digest('beam fixture evaluator'),
      minUnitsPerArm: 16, minQualityDeltaBps: 1000, alphaBps: 500, maxCostIncreaseBps: 0, maxLatencyIncreaseBps: 0 };
    const experiment = {
      artifact: executed.body, artifactFingerprint: executed.body.fingerprint, definitionId: 'beam-fixture',
      baseline: { versionId: 'beam-before', compiledText: result.holdoutBaseline.prompt },
      candidate: { versionId: 'beam-after', compiledText: result.holdoutCandidate.prompt }, design,
    };
    const prepared = await fetchFromWorker('/v1/prompt-experiments/plan', { value: experiment });
    assert.equal(prepared.status, 200);
    assert.equal(prepared.body.source.artifactFingerprint, executed.body.fingerprint);
    assert.equal(prepared.body.candidate.promptSha256, digest(result.holdoutCandidate.prompt));
    const blocked = await fetchFromWorker(runs, { value: requestFor(shifted) });
    assert.equal(blocked.status, 200);
    assert.deepEqual(blocked.body.result.selection, result.selection);
    assert.equal(blocked.body.result.improved, false);
    assert.equal(blocked.body.result.holdoutCandidate.criticalFailures, 1);
    assert.equal((await fetchFromWorker('/v1/prompt-experiments/plan', {
      value: { ...experiment, artifact: blocked.body, artifactFingerprint: blocked.body.fingerprint },
    })).status, 422);
    sub.diagnostic(`Beam artifact ${executed.body.fingerprint}; paired A/B plan ${prepared.body.fingerprint}`);
  });

  await writeFile(module, 'throw new Error("Verification must never import the driver");');
  await assert.rejects(loadImprovementRegistry(registry), /Runtime bytes differ/);
  const replay = spawnSync(process.execPath, [cli, 'system', 'verify', '-'], {
    input: JSON.stringify(artifact), encoding: 'utf8', timeout: 8000,
  });
  assert.equal(replay.status, 0, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout), verify.body);

  await t.test('a qualified prompt becomes a pinned A/B plan with reproducible decisions', async sub => {
    const before = await readFile(journal, 'utf8');
    const execute = (action, value) => spawnSync(process.execPath, [cli, 'system', `experiment-${action}`, '-'], {
      input: JSON.stringify(value), encoding: 'utf8', timeout: 8000,
    });
    const post = (action, value, headers) => fetchFromWorker(`/v1/prompt-experiments/${action}`, { value, headers });
    const times = { startsAt: '2026-11-01T00:00:00.000Z', assignmentEndsAt: '2026-11-08T00:00:00.000Z',
      outcomeEndsAt: '2026-11-09T00:00:00.000Z' };
    const definitionId = 'fixture-definition';
    const runtimePin = digest('local graph fixture');
    const graph = (instructions, quality = true) => ({
      schema: 'open-evals-system-plan-v2', id: 'fixture-ab-target', concurrency: 1,
      nodes: [{ id: 'answer', kind: 'llm', adapter: 'fixture', provider: 'local', model: 'fixture-model', instructions,
        dependsOn: [], reads: [], receiveInput: true, output: { type: 'object' } }],
      outputs: ['answer'], checks: [['quality', quality], ['policy', true]].map(([id, expected]) => ({
        id, kind: 'equals', severity: 'required', source: { kind: 'node_output', node: 'answer', path: [id] }, expected,
      })),
    });
    const selection = { promptNodeId: 'answer', criticalCheckIds: ['policy'] };
    const instrument = { ...selection, systemPlan: graph(plan.prompts.baseline), driverSha256: runtimePin };
    const pinned = await post('system-instrument', instrument);
    assert.equal(pinned.status, 200);
    assert.equal(execute('system-instrument', instrument).stdout, JSON.stringify(pinned.body) + '\n');
    assert.deepEqual(await post('system-instrument', { ...instrument, systemPlan: graph('New prompt') }), pinned);
    assert.equal((await post('system-instrument', { ...instrument, criticalCheckIds: ['unknown'] })).status, 422);
    const { evaluatorFingerprint } = pinned.body;
    const design = { id: 'fixture-ab', ...times, candidateWeightBps: 5000, evaluatorFingerprint,
      minUnitsPerArm: 16, minQualityDeltaBps: 3000, alphaBps: 500, maxCostIncreaseBps: 1000, maxLatencyIncreaseBps: 500 };
    const prepare = { artifact, artifactFingerprint: artifact.fingerprint, definitionId,
      baseline: { versionId: 'baseline-v1', compiledText: artifact.result.holdoutBaseline.prompt },
      candidate: { versionId: 'candidate-v2', compiledText: artifact.result.holdoutCandidate.prompt }, design };
    assert.equal((await post('plan', prepare, {})).status, 401);
    assert.equal((await post('plan', { ...prepare, artifactFingerprint: '0'.repeat(64) })).status, 422);
    assert.equal((await post('plan', { ...prepare, candidate: { ...prepare.candidate, compiledText: 'Altered prompt' } })).status, 422);
    const prepared = execute('plan', prepare);
    assert.equal(prepared.status, 0, prepared.stderr);
    const trial = JSON.parse(prepared.stdout);
    assert.deepEqual(await post('plan', prepare), { status: 200, body: trial });
    assert.equal(trial.candidate.promptSha256, digest(prepare.candidate.compiledText));
    assert.equal(trial.source.artifactFingerprint, artifact.fingerprint);
    assert.doesNotMatch(prepared.stdout, /compiledText|training-ordinary/);

    const planInput = { plan: trial, planFingerprint: trial.fingerprint };
    const assign = assignmentUnitId => preparePromptExperimentAssignment({ ...planInput, assignmentUnitId, assignedAt: times.startsAt });
    assert.equal((await post('assign', { ...planInput, assignmentUnitId: 'early', assignedAt: times.assignmentEndsAt })).status, 422);
    assert.deepEqual((await post('assign', { ...planInput, assignmentUnitId: 'unit-0', assignedAt: times.startsAt })).body, assign('unit-0'));
    const counts = { baseline: 0, candidate: 0 };
    const exposures = [];
    for (let index = 0; index < 200 && exposures.length < 32; index++) {
      const receipt = assign(`unit-${index}`);
      if (counts[receipt.arm] === 16) continue;
      counts[receipt.arm]++;
      exposures.push({ requestId: `req-${index}`, ...receipt });
    }
    assert.deepEqual(counts, { baseline: 16, candidate: 16 });
    const repeat = exposures.find(receipt => receipt.arm === 'candidate');
    exposures.push({ ...repeat, requestId: 'req-repeat' });
    const seal = { ...planInput, sealedAt: times.assignmentEndsAt, exposures };
    assert.equal((await post('seal', { ...seal, sealedAt: times.startsAt })).status, 422);
    assert.equal((await post('seal', { ...seal, exposures: [...exposures, repeat] })).status, 422);
    assert.equal((await post('seal', { ...seal, exposures: [{ ...repeat, arm: 'baseline' }] })).status, 422);
    const sealed = await post('seal', seal);
    assert.equal(sealed.status, 200);
    assert.equal(execute('seal', seal).stdout, JSON.stringify(sealed.body) + '\n');
    async function graphOutcome(exposure, { nodePrompt = prepare[exposure.arm].compiledText, caseId = exposure.requestId,
      changedEvaluator = false, failed = false, policy = true } = {}) {
      const system = readSystemPlan(graph(nodePrompt, !changedEvaluator));
      const binding = systemBindingReference(system, runtimePin);
      const quality = exposure.arm === 'candidate' && exposure.requestId !== 'req-repeat';
      const systemArtifact = await runSystemArtifact(system, runtimePin, { systemId: system.id,
        bindingFingerprint: binding.bindingFingerprint, caseId, input: { fixed: 'local fixture' } }, { async invoke({ node }) {
        if (failed) throw new Error('Fixture provider unavailable');
        return { adapter: node.adapter, provider: node.provider, model: node.model, requestId: caseId, output: { quality, policy } };
      } });
      return { ...planInput, ...selection, exposure, artifact: systemArtifact, artifactFingerprint: systemArtifact.fingerprint,
        recordedAt: times.assignmentEndsAt, costMicrousd: exposure.arm === 'candidate' ? 110 : 100, latencyMs: 100 };
    }
    const graphInputs = await Promise.all(exposures.map(exposure => graphOutcome(exposure)));
    const outcomes = graphInputs.map(preparePromptExperimentSystemOutcome);
    const baselineExposure = exposures.find(exposure => exposure.arm === 'baseline');
    const sample = graphInputs[0];
    const replayed = await post('system-outcome', sample);
    assert.deepEqual(replayed, { status: 200, body: outcomes[0] });
    assert.equal(execute('system-outcome', sample).stdout, JSON.stringify(replayed.body) + '\n');
    assert.equal((await post('system-outcome', { ...sample, artifactFingerprint: '0'.repeat(64) })).status, 422);
    for (const wrong of [{ nodePrompt: 'Different prompt' }, { caseId: 'other-case' }, { changedEvaluator: true }, { failed: true }]) {
      assert.equal((await post('system-outcome', await graphOutcome(baselineExposure, wrong))).status, 422);
    }
    const failedPolicy = await post('system-outcome', await graphOutcome(repeat, { policy: false }));
    assert.equal(failedPolicy.status, 200);
    assert.equal(failedPolicy.body.criticalFailure, true);
    const analysis = { cohort: sealed.body, cohortFingerprint: sealed.body.fingerprint, analyzedAt: times.outcomeEndsAt, outcomes };
    assert.equal((await post('analyze', { ...analysis, analyzedAt: times.assignmentEndsAt })).status, 422);
    const { status: analyzed, body: report } = await post('analyze', analysis);
    assert.equal(analyzed, 200);
    assert.equal(report.decision, 'candidate_eligible');
    assert.equal(report.candidate.units, 16);
    assert.equal(report.candidate.exposures, 17);
    assert.equal(report.qualityEffect.delta, 15.5 / 16);
    assert.ok(report.qualityEffect.lower > 0.3);
    const analyzedLocally = execute('analyze', { ...analysis, outcomes: outcomes.toReversed() });
    assert.equal(analyzedLocally.status, 0, analyzedLocally.stderr);
    assert.equal(analyzedLocally.stdout, JSON.stringify(report) + '\n');
    assert.deepEqual(await post('verify', report), { status: 200, body: { verified: true, fingerprint: report.fingerprint,
      decision: 'candidate_eligible' } });

    const sources = graphInputs.map(({ artifact, artifactFingerprint }) => ({ artifact, artifactFingerprint }));
    const proof = { ...selection, report, reportFingerprint: report.fingerprint, sources };
    const verifiedGraph = await post('system-verify', proof);
    assert.deepEqual(verifiedGraph, { status: 200, body: { verified: true, fingerprint: report.fingerprint,
      decision: 'candidate_eligible', verifiedGraphOutcomes: 33 } });
    assert.equal(execute('system-verify', proof).stdout, JSON.stringify(verifiedGraph.body) + '\n');
    assert.equal((await post('system-verify', { ...proof, sources: [...sources.slice(0, -1), sources[0]] })).status, 422);
    const edited = outcomes.map(row => row.requestId === 'req-repeat' ? { ...row, passed: true } : row);
    const recomputed = await post('analyze', { ...analysis, outcomes: edited });
    assert.equal(recomputed.status, 200);
    assert.equal((await post('system-verify', { ...proof, report: recomputed.body,
      reportFingerprint: recomputed.body.fingerprint })).status, 422);
    t.diagnostic(`Graph A/B verified 33 outcomes with report ${report.fingerprint}`);

    const update = (requestId, change) => outcomes.map(row => row.requestId === requestId ? { ...row, ...change } : row);
    for (const invalid of [
      update(repeat.requestId, { promptSha256: trial.baseline.promptSha256 }),
      update(repeat.requestId, { evaluatorFingerprint: 'f'.repeat(64) }),
      update(repeat.requestId, { recordedAt: times.outcomeEndsAt }),
      update('req-repeat', { evidenceFingerprint: outcomes.find(row => row.requestId === repeat.requestId).evidenceFingerprint }),
    ]) assert.equal((await post('analyze', { ...analysis, outcomes: invalid })).status, 422);
    for (const [edited, decision, reason] of [
      [outcomes.slice(1), 'inconclusive', 'missing_outcomes'],
      [update(repeat.requestId, { criticalFailure: true }), 'no_winner', 'candidate_critical_failure'],
      [update(repeat.requestId, { costMicrousd: 111 }), 'no_winner', 'cost_guardrail_exceeded'],
      [outcomes.map(row => ({ ...row, passed: true })), 'no_winner', 'quality_lower_bound_below_minimum'],
    ]) {
      const control = execute('analyze', { ...analysis, outcomes: edited });
      assert.equal(control.status, 3, control.stderr);
      const result = JSON.parse(control.stdout);
      assert.equal(result.decision, decision);
      assert.ok(result.reasons.includes(reason));
    }
    const changed = structuredClone(report);
    delete changed.fingerprint;
    changed.qualityEffect.lower = 0.99;
    assert.equal((await post('verify', { ...changed, fingerprint: stableHash(changed, 64) })).status, 422);

    await sub.test('a terminal release replays graph A/B evidence and routes budget violations', gate => {
      const preparedGraph = execute('plan', { ...prepare,
        design: { ...design, outcomeEvidence: { kind: 'system', ...selection } } });
      assert.equal(preparedGraph.status, 0, preparedGraph.stderr);
      const graphPlan = JSON.parse(preparedGraph.stdout);
      assert.equal(graphPlan.schema, 'open-evals-prompt-ab-plan-v3');
      const sealedGraph = execute('seal', { plan: graphPlan, planFingerprint: graphPlan.fingerprint,
        sealedAt: times.assignmentEndsAt,
        exposures: exposures.map(row => ({ ...row, experimentFingerprint: graphPlan.fingerprint })) });
      assert.equal(sealedGraph.status, 0, sealedGraph.stderr);
      const cohort = JSON.parse(sealedGraph.stdout);
      const cases = [
        ['eligible', outcomes, 0, 'candidate_eligible'],
        ['cost', update(repeat.requestId, { costMicrousd: 111 }), 3, 'no_winner'],
        ['latency', update(repeat.requestId, { latencyMs: 200 }), 3, 'no_winner'],
        ['unmeasured', [], 3, 'inconclusive'],
      ].map(([id, measured, status, decision]) => {
        const result = execute('analyze', { cohort, cohortFingerprint: cohort.fingerprint,
          analyzedAt: times.outcomeEndsAt, outcomes: measured });
        assert.equal(result.status, status, result.stderr);
        const report = JSON.parse(result.stdout);
        assert.equal(report.decision, decision);
        const verified = measured.length
          ? execute('system-verify', { ...selection, report, reportFingerprint: report.fingerprint, sources })
          : execute('verify', report);
        assert.equal(verified.status, 0, verified.stderr);
        return { id, report, sources: measured.length ? sources : [] };
      });
      cases.push({ id: 'legacy', report });
      const project = new URL('../../python/open_evals_engine/', import.meta.url);
      const pythonPath = (workerRoot ? ['tests'] : ['src', 'tests'])
        .map(folder => fileURLToPath(new URL(folder, project))).join(delimiter);
      const script = fileURLToPath(new URL('tests/check_prompt_experiment_release.py', project));
      const result = spawnSync(process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12', ['-B', script], {
        input: JSON.stringify({ target: definitionId, cases }), encoding: 'utf8', timeout: 25000,
        env: { ...process.env, PYTHONPATH: pythonPath },
      });
      assert.equal(result.status, 0, result.stderr || result.error);
      gate.diagnostic(result.stdout.trim());
    });

    const childJournal = join(directory, 'successor-invocations.jsonl');
    const childModule = 'successor.mjs';
    const childSource = source.replace('process.env.OPTIMIZER_TEST_JOURNAL', JSON.stringify(childJournal));
    const childDriver = { module: childModule, sha256: digest(childSource) };
    const nextPlan = { ...plan, reflection: false, selection: 'field-guided', prompts: {
      baseline: prepare.candidate.compiledText, ruleEdits: [' StageTwo'],
    }, datasets: { train: rows('next-training', false), validation: rows('next-validation', true), holdout: rows('next-holdout', true) } };
    const parent = { artifact, artifactFingerprint: artifact.fingerprint, report, reportFingerprint: report.fingerprint };
    const systemEvidence = { ...selection, sources };
    const input = { history: [{ ...parent, systemEvidence }], campaignId: 'successor', driverSha256: childDriver.sha256, plan: nextPlan };
    await sub.test('classified successors protect source rows and related case families', async classifiedCheck => {
      const { status: preparedStatus, body: preparedClassified } = await post('plan', {
        ...prepare, artifact: classifiedArtifact, artifactFingerprint: classifiedArtifact.fingerprint,
      });
      assert.equal(preparedStatus, 200);
      const sealedClassified = await post('seal', {
        ...seal, plan: preparedClassified, planFingerprint: preparedClassified.fingerprint,
        exposures: exposures.map(exposure => ({ ...exposure, experimentFingerprint: preparedClassified.fingerprint })),
      });
      assert.equal(sealedClassified.status, 200);
      const result = await post('analyze', {
        ...analysis, cohort: sealedClassified.body, cohortFingerprint: sealedClassified.body.fingerprint,
      });
      assert.equal(result.status, 200);
      assert.equal(result.body.decision, 'candidate_eligible');
      const nextClassified = { ...classifyData(nextPlan, true), workspaceFixtureFingerprint: digest('successor workspace evidence') };
      const [nextHeld, nextSibling] = nextPlan.datasets.holdout.map(({ id }) => nextClassified.dataClassification.rows[id]);
      nextSibling.groupId = nextHeld.groupId;
      const request = { ...input, campaignId: 'classified-successor', plan: nextClassified, history: [{
        artifact: classifiedArtifact, artifactFingerprint: classifiedArtifact.fingerprint,
        report: result.body, reportFingerprint: result.body.fingerprint,
      }] };
      const admissible = await post('continue', request);
      assert.equal(admissible.status, 200);
      assert.equal(execute('continue', request).stdout, JSON.stringify(admissible.body) + '\n');
      assert.deepEqual(admissible.body.plan.dataClassification, request.plan.dataClassification);
      assert.equal(admissible.body.plan.workspaceFixtureFingerprint, nextClassified.workspaceFixtureFingerprint);
      assert.equal((await post('continue', { ...request, plan: nextPlan })).status, 422);
      const downgraded = { ...request, plan: { ...classifyData(nextPlan),
        workspaceFixtureFingerprint: nextClassified.workspaceFixtureFingerprint } };
      await assert.rejects(prepareImprovementContinuation(downgraded), /must retain improvement row group IDs/);
      assert.equal((await post('continue', downgraded)).status, 422);
      const dropped = { ...request, plan: classifyData(nextPlan, true) };
      await assert.rejects(prepareImprovementContinuation(dropped), /must retain workspace fixture evidence/);
      assert.equal((await post('continue', dropped)).status, 422);
      for (const [previousSplit, nextSplit] of [['holdout', 'train'], ['train', 'holdout']]) {
        const reused = structuredClone(request);
        const previousId = plan.datasets[previousSplit][0].id;
        const nextId = nextPlan.datasets[nextSplit][0].id;
        reused.plan.dataClassification.rows[nextId].source = {
          ...classifiedArtifact.plan.dataClassification.rows[previousId].source,
          revisionSha256: digest('subsequent source revision'),
        };
        await assert.rejects(prepareImprovementContinuation(reused), /Holdout cases must stay disjoint/);
        assert.equal((await post('continue', reused)).status, 422);
        const rejected = execute('continue', reused);
        assert.notEqual(rejected.status, 0);
        assert.match(rejected.stderr, /invalid_prompt_experiment_continue/);
      }
      for (const [previousSplit, nextSplit] of [
        ['holdout', 'train'], ['holdout', 'validation'], ['holdout', 'holdout'], ['train', 'holdout'],
      ]) {
        const reused = structuredClone(request);
        const previousId = plan.datasets[previousSplit][0].id;
        const nextId = nextPlan.datasets[nextSplit][0].id;
        const row = reused.plan.dataClassification.rows[nextId];
        row.source.datasetId = 'alias-dataset';
        row.groupId = classifiedArtifact.plan.dataClassification.rows[previousId].groupId;
        await assert.rejects(prepareImprovementContinuation(reused), /Holdout row groups must stay disjoint/);
        assert.equal((await post('continue', reused)).status, 422);
        const rejected = execute('continue', reused);
        assert.notEqual(rejected.status, 0);
        assert.match(rejected.stderr, /invalid_prompt_experiment_continue/);
      }
      const remapped = structuredClone(request);
      const previouslyTrained = classifiedArtifact.plan.dataClassification.rows[plan.datasets.train[0].id];
      const nextTraining = remapped.plan.dataClassification.rows[nextPlan.datasets.train[0].id];
      nextTraining.source = { ...previouslyTrained.source, revisionSha256: digest('source revised within train') };
      await assert.rejects(prepareImprovementContinuation(remapped), /must retain the group ID of each reused source row/);
      nextTraining.groupId = previouslyTrained.groupId;
      assert.equal((await post('continue', remapped)).status, 200);
      classifiedCheck.diagnostic(`Classified successor ${admissible.body.reference.bindingFingerprint}`);
    });
    const substitutedHistory = [{ ...parent, report: recomputed.body, reportFingerprint: recomputed.body.fingerprint, systemEvidence }];
    assert.equal((await post('continue', { ...input, history: substitutedHistory })).status, 422);
    const continued = await post('continue', input);
    assert.equal(continued.status, 200);
    assert.equal(execute('continue', input).stdout, JSON.stringify(continued.body) + '\n');
    const next = continued.body;
    assert.equal(next.plan.version, 8);
    assert.deepEqual(next.plan.continuation, { definitionId, baselineVersionId: 'candidate-v2',
      history: [{ artifactFingerprint: artifact.fingerprint, reportFingerprint: report.fingerprint }] });
    await assert.rejects(readFile(childJournal), { code: 'ENOENT' });
    assert.equal((await post('continue', input, {})).status, 401);
    assert.equal((await post('continue', { ...input, history: [{ ...parent, reportFingerprint: '0'.repeat(64) }] })).status, 422);
    const noWinner = (await post('analyze', { ...analysis, outcomes: outcomes.map(row => ({ ...row, passed: true })) })).body;
    assert.equal(noWinner.decision, 'no_winner');
    const noWinnerParent = { ...parent, report: noWinner, reportFingerprint: noWinner.fingerprint };
    const retry = { ...input, campaignId: 'retained-baseline', history: [noWinnerParent], plan: {
      ...nextPlan, prompts: { ...nextPlan.prompts, baseline: prepare.baseline.compiledText },
    } };
    const retried = await post('continue', retry);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(execute('continue', retry).stdout, JSON.stringify(retried.body) + '\n');
    assert.equal(retried.body.plan.continuation.baselineVersionId, prepare.baseline.versionId);
    assert.equal(retried.body.plan.continuation.history[0].reportFingerprint, noWinner.fingerprint);
    assert.equal((await post('continue', { ...retry, plan: nextPlan })).status, 422);
    for (const [edited, decision] of [
      [outcomes.slice(1), 'inconclusive'],
      [update('req-repeat', { criticalFailure: true }).slice(1), 'no_winner'],
    ]) {
      const incomplete = (await post('analyze', { ...analysis, outcomes: edited })).body;
      assert.equal(incomplete.decision, decision);
      assert.equal(incomplete.qualityEffect, null);
      assert.equal((await post('continue', { ...retry, history: [
        { ...parent, report: incomplete, reportFingerprint: incomplete.fingerprint },
      ] })).status, 422);
    }
    const omitted = exposures.find(receipt => receipt.arm === 'baseline').requestId;
    const undersized = (await post('seal', { ...seal, exposures: exposures.filter(row => row.requestId !== omitted) })).body;
    const undersizedReport = (await post('analyze', { ...analysis, cohort: undersized, cohortFingerprint: undersized.fingerprint,
      outcomes: outcomes.filter(row => row.requestId !== omitted) })).body;
    assert.deepEqual(undersizedReport.reasons, ['insufficient_assignment_units']);
    assert.equal((await post('continue', { ...retry, history: [
      { ...parent, report: undersizedReport, reportFingerprint: undersizedReport.fingerprint },
    ] })).status, 422);
    assert.equal((await post('continue', { ...input, plan: { ...nextPlan, prompts: { ...nextPlan.prompts, baseline: 'Old prompt' } } })).status, 422);
    for (const [split, change] of [
      ['train', { id: plan.datasets.holdout[0].id }],
      ['holdout', { input: ' ' + plan.datasets.train[0].input }],
    ]) {
      const reused = structuredClone(input);
      Object.assign(reused.plan.datasets[split][0], change);
      assert.equal((await post('continue', reused)).status, 422);
    }

    const continuationFile = 'continuation.json';
    const bundle = JSON.stringify(input);
    const nextRegistry = join(directory, 'successor-registry.json');
    const entry = { campaignId: next.reference.campaignId, plan: next.plan, driver: childDriver,
      continuation: { file: continuationFile, sha256: digest(bundle) } };
    const register = campaign => writeFile(nextRegistry, JSON.stringify({ schema: 'open-evals-improvement-registry-v1', campaigns: [campaign] }));
    await writeFile(join(directory, childModule), childSource);
    await writeFile(join(directory, continuationFile), bundle);
    await register({ ...entry, continuation: { ...entry.continuation, sha256: '0'.repeat(64) } });
    await assert.rejects(loadImprovementRegistry(nextRegistry), /bytes differ/);
    await register({ ...entry, plan: { ...entry.plan, selection: 'strict' } });
    await assert.rejects(loadImprovementRegistry(nextRegistry), /differs from the registered plan/);
    await register(entry);
    const childRequest = { campaignId: next.reference.campaignId, bindingFingerprint: next.reference.bindingFingerprint };
    const localRun = spawnSync(process.execPath, [cli, 'system', 'improve', '-', '--improvement-registry', nextRegistry], {
      input: JSON.stringify(childRequest), encoding: 'utf8', timeout: 8000,
    });
    assert.equal(localRun.status, 0, localRun.stderr);
    const childArtifact = JSON.parse(localRun.stdout);
    assert.equal(childArtifact.result.holdoutCandidate.prompt, 'Repaired StageTwo');
    assert.equal(childArtifact.result.holdoutCandidate.passes, 2);

    const childWorker = createSystemWorker({ token, improvementRegistry: await loadImprovementRegistry(nextRegistry) });
    childWorker.listen(0, '127.0.0.1');
    await once(childWorker, 'listening');
    t.after(() => new Promise(resolve => childWorker.close(resolve)));
    const reproduced = await http(`http://127.0.0.1:${childWorker.address().port}`, runs, { value: childRequest });
    assert.deepEqual(reproduced, { status: 200, body: childArtifact });

    const beamInput = { ...input, campaignId: 'beam-successor',
      plan: { ...nextPlan, version: 9, search: { algorithm: 'beam', width: 2 } } };
    const beamNext = await post('continue', beamInput);
    assert.equal(beamNext.status, 200);
    assert.equal(beamNext.body.plan.version, 9);
    assert.deepEqual(beamNext.body.plan.continuation, next.plan.continuation);
    const beamBundle = JSON.stringify(beamInput);
    await writeFile(join(directory, continuationFile), beamBundle);
    await register({ ...entry, campaignId: beamInput.campaignId, plan: beamNext.body.plan,
      continuation: { file: continuationFile, sha256: digest(beamBundle) } });
    const beamRequest = { campaignId: beamInput.campaignId, bindingFingerprint: beamNext.body.reference.bindingFingerprint };
    const beamRun = spawnSync(process.execPath, [cli, 'system', 'improve', '-', '--improvement-registry', nextRegistry], {
      input: JSON.stringify(beamRequest), encoding: 'utf8', timeout: 8000,
    });
    assert.equal(beamRun.status, 0, beamRun.stderr);
    const beamArtifact = JSON.parse(beamRun.stdout);
    assert.equal(beamArtifact.result.holdoutCandidate.prompt, 'Repaired StageTwo');
    assert.equal(beamArtifact.result.improved, true);

    const retryBundle = JSON.stringify(retry);
    await writeFile(join(directory, continuationFile), retryBundle);
    await register({ ...entry, campaignId: retry.campaignId, plan: retried.body.plan,
      continuation: { file: continuationFile, sha256: digest(retryBundle) } });
    const retryRequest = { campaignId: retry.campaignId, bindingFingerprint: retried.body.reference.bindingFingerprint };
    const retryRun = spawnSync(process.execPath, [cli, 'system', 'improve', '-', '--improvement-registry', nextRegistry], {
      input: JSON.stringify(retryRequest), encoding: 'utf8', timeout: 8000,
    });
    assert.equal(retryRun.status, 0, retryRun.stderr);
    const retryArtifact = JSON.parse(retryRun.stdout);
    assert.equal(retryArtifact.result.holdoutBaseline.prompt, prepare.baseline.compiledText);
    assert.equal(retryArtifact.result.holdoutCandidate.prompt, 'Baseline StageTwo');

    const secondDesign = { ...design, id: 'next-ab', startsAt: '2026-11-10T00:00:00.000Z',
      assignmentEndsAt: '2026-11-11T00:00:00.000Z', outcomeEndsAt: '2026-11-12T00:00:00.000Z' };
    const secondInput = { artifact: beamArtifact, artifactFingerprint: beamArtifact.fingerprint, definitionId,
      baseline: prepare.candidate, candidate: { versionId: 'candidate-v3', compiledText: 'Repaired StageTwo' }, design: secondDesign };
    assert.equal((await post('plan', { ...secondInput, definitionId: 'other-definition' })).status, 422);
    const second = (await post('plan', secondInput)).body;
    const secondCounts = { baseline: 0, candidate: 0 };
    const secondExposures = [];
    for (let index = 0; index < 200 && secondExposures.length < 32; index++) {
      const assignment = preparePromptExperimentAssignment({ plan: second, planFingerprint: second.fingerprint,
        assignmentUnitId: `next-unit-${index}`, assignedAt: secondDesign.startsAt });
      if (secondCounts[assignment.arm]++ < 16) secondExposures.push({ requestId: `next-req-${index}`, ...assignment });
    }
    const secondCohort = (await post('seal', { plan: second, planFingerprint: second.fingerprint,
      exposures: secondExposures, sealedAt: secondDesign.assignmentEndsAt })).body;
    const secondAnalysis = { cohort: secondCohort, cohortFingerprint: secondCohort.fingerprint,
      analyzedAt: secondDesign.outcomeEndsAt, outcomes: secondExposures.map(({ requestId, arm, promptSha256 }) => ({
        requestId, promptSha256, passed: arm === 'candidate', criticalFailure: false, costMicrousd: 100, latencyMs: 100,
        recordedAt: secondDesign.assignmentEndsAt, evaluatorFingerprint: design.evaluatorFingerprint, evidenceFingerprint: digest(requestId),
      })) };
    const secondReport = (await post('analyze', secondAnalysis)).body;
    assert.equal(secondReport.decision, 'candidate_eligible');
    const grandchild = { ...input, history: [parent, { artifact: beamArtifact, artifactFingerprint: beamArtifact.fingerprint,
      report: secondReport, reportFingerprint: secondReport.fingerprint }], plan: { ...nextPlan,
      prompts: { baseline: 'Repaired StageTwo', ruleEdits: [' StageThree'] }, datasets: { train: rows('third-training', false),
        validation: rows('third-validation', true), holdout: rows('third-holdout', true) } } };
    const preparedThird = await post('continue', grandchild);
    assert.equal(preparedThird.status, 200);
    assert.equal(preparedThird.body.plan.continuation.baselineVersionId, 'candidate-v3');
    const secondNoWinner = (await post('analyze', { ...secondAnalysis,
      outcomes: secondAnalysis.outcomes.map(row => ({ ...row, passed: true })) })).body;
    assert.equal(secondNoWinner.decision, 'no_winner');
    const thirdFromIncumbent = await post('continue', { ...grandchild, history: [parent, {
      ...grandchild.history[1], report: secondNoWinner, reportFingerprint: secondNoWinner.fingerprint,
    }], plan: { ...grandchild.plan, prompts: { ...grandchild.plan.prompts, baseline: prepare.candidate.compiledText } } });
    assert.equal(thirdFromIncumbent.status, 200);
    assert.equal(thirdFromIncumbent.body.plan.continuation.baselineVersionId, 'candidate-v2');
    assert.equal((await post('continue', { ...grandchild, history: grandchild.history.slice(1) })).status, 422);
    grandchild.plan.datasets.train[0].input = plan.datasets.holdout[0].input;
    assert.equal((await post('continue', grandchild)).status, 422);
    assert.equal(await readFile(journal, 'utf8'), before);
    t.diagnostic(`Second beam campaign ${beamArtifact.fingerprint}; third binding ${preparedThird.body.reference.bindingFingerprint}`);
    t.diagnostic(`No-winner report ${noWinner.fingerprint}; retry artifact ${retryArtifact.fingerprint}; third incumbent binding ${thirdFromIncumbent.body.reference.bindingFingerprint}`);
  });
});

test('optimizer studies wait for every selection before holdout and replay the original runs', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'open-evals-improvement-study-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const journal = join(directory, 'study.jsonl');
  const runtime = source.replace('process.env.OPTIMIZER_TEST_JOURNAL', JSON.stringify(journal))
    .replace("'fixture-' + id", 'crypto.randomUUID()')
    .replace('budgetMicrousd !== 400', 'budgetMicrousd > 400 || liability >= budgetMicrousd')
    .replace('{ instructions, input })', '{ instructions, input, budgetMicrousd })')
    .replace("export function openaiRuntime", "let instance = 0; export function openaiRuntime")
    .replace("let liability = 0, count = 0;", "const arm = instance++; let liability = 0, count = 0;")
    .replace("const text = role", `
      if (process.env.STUDY_MODE === 'fail' && instructions.includes('RepairA RepairB') &&
          input.startsWith('validation-')) throw new Error('Incomplete validation');
      const text = process.env.STUDY_MODE === 'drift' && arm % 2 === 0 &&
        instructions === ${JSON.stringify(plateau.prompts.baseline)} && input === 'holdout-ordinary'
          ? '{"value":1}' : role`);
  const module = join(directory, 'driver.mjs');
  const registryPath = join(directory, 'registry.json');
  const driver = { module: 'driver.mjs', sha256: digest(runtime) };
  await Promise.all([
    writeFile(module, runtime),
    writeFile(registryPath, JSON.stringify({ schema: 'open-evals-improvement-registry-v1', campaigns: [
      { campaignId: 'control', driver, plan: plateau },
      { campaignId: 'treatment', driver, plan: beam },
      { campaignId: 'same-policy', driver, plan: plateau },
      { campaignId: 'changed-cohort', driver, plan: { ...beam, datasets: { ...beam.datasets, holdout: rows('unmatched', true) } } },
      { campaignId: 'guided', driver, plan: { ...plateau, selection: 'field-guided' } },
      { campaignId: 'wide', driver, plan: { ...beam, search: { ...beam.search, width: 3 } } },
      { campaignId: 'genetic', driver, plan: genetic },
      { campaignId: 'genetic-shifted', driver, plan: { ...genetic,
        datasets: { ...genetic.datasets, holdout: rows('shifted-holdout', true) } } },
    ] })),
  ]);
  const improvementRegistry = await loadImprovementRegistry(registryPath);
  const [control, treatment, same, mismatched, guided, wide, evolutionary, shiftedGenetic] = improvementRegistry.list();
  const pin = ({ campaignId, bindingFingerprint }) => ({ campaignId, bindingFingerprint });
  const study = { schema: 'open-evals-improvement-study-plan-v1', control: pin(control), treatment: pin(treatment),
    maximumInvocations: 42, maximumBudgetMicrousd: 800 };
  const exec = (action, value, extras = []) => spawnSync(process.execPath, [cli, 'system', `improvement-study-${action}`, '-', ...extras], {
    input: JSON.stringify(value), encoding: 'utf8', timeout: 8000,
  });
  const server = createSystemWorker({ token, improvementRegistry, experiments: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => server.close(done)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (action, value, headers) => http(origin, `/v1/prompt-improvement/studies/${action}`, { value, headers });
  const experiment = (action, value, headers) => http(origin, `/v1/prompt-experiments/${action}`, { value, headers });
  const experimentCli = (action, value) => spawnSync(process.execPath, [cli, 'system', `experiment-${action}`, '-'], {
    input: JSON.stringify(value), encoding: 'utf8', timeout: 8000,
  });
  const sealed = exec('plan', study);
  assert.equal(sealed.status, 0, sealed.stderr);
  const { studyFingerprint } = JSON.parse(sealed.stdout);
  assert.deepEqual(await post('plan', study), { status: 200, body: { studyFingerprint } });
  const request = { plan: study, expectedStudyFingerprint: studyFingerprint };
  assert.equal((await post('run', request, {})).status, 401);
  assert.equal((await post('run', { ...request, expectedStudyFingerprint: '0'.repeat(64) })).status, 422);
  for (const invalid of [{ ...study, maximumInvocations: 41 }, { ...study, maximumBudgetMicrousd: 799 },
    { ...study, treatment: pin(same) }, { ...study, treatment: pin(mismatched) }]) {
    const sealed = (await post('plan', invalid)).body;
    assert.equal((await post('run', { plan: invalid, expectedStudyFingerprint: sealed.studyFingerprint })).status, 422);
  }
  await assert.rejects(readFile(journal), { code: 'ENOENT' });

  const completed = await post('run', request);
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  const record = completed.body;
  assert.equal(record.report.decision, 'treatment');
  assert.deepEqual([record.report.control.candidatePasses, record.report.treatment.candidatePasses], [1, 2]);
  assert.equal(record.report.control.policy.algorithm, 'hill-climb');
  assert.equal(record.report.treatment.policy.algorithm, 'beam');
  assert.deepEqual(record.report.baselineDisagreements, []);
  assert.equal(record.report.treatmentOnlyPasses, 1);
  assert.deepEqual([record.report.control.logicalCalls, record.report.treatment.logicalCalls], [10, 20]);
  const journalText = await readFile(journal, 'utf8');
  const observed = journalText.trim().split('\n').map(JSON.parse);
  assert.equal(observed.findIndex(row => row.input.startsWith('holdout-')), 24);
  assert.ok(observed.slice(24).every(row => row.input.startsWith('holdout-')));
  const local = exec('run', request, ['--improvement-registry', registryPath]);
  assert.equal(local.status, 0, local.stderr);
  assert.deepEqual(JSON.parse(local.stdout).report, record.report);

  const stagedStart = await readFile(journal, 'utf8');
  const registryArgs = ['--improvement-registry', registryPath];
  const frozen = exec('select', request, registryArgs);
  assert.equal(frozen.status, 0, frozen.stderr);
  const checkpoint = JSON.parse(frozen.stdout);
  assert.equal(checkpoint.studyFingerprint, studyFingerprint);
  assert.deepEqual(
    [checkpoint.sources.control.calls.length, checkpoint.sources.treatment.calls.length], [8, 16]);
  const selected = await post('select', request);
  assert.equal(selected.status, 200, JSON.stringify(selected.body));
  const beforeQualification = await readFile(journal, 'utf8');
  const searchCalls = beforeQualification.slice(stagedStart.length).trim().split('\n').map(JSON.parse);
  assert.equal(searchCalls.length, 48);
  assert.ok(searchCalls.every(row => row.input.startsWith('validation-') && row.budgetMicrousd === 400));

  const continuation = { checkpoint, expectedStudyFingerprint: studyFingerprint, expectedCheckpointFingerprint: checkpoint.fingerprint };
  assert.equal((await post('qualify', continuation, {})).status, 401);
  assert.equal((await post('qualify', { ...continuation, expectedCheckpointFingerprint: '0'.repeat(64) })).status, 422);
  const editedCheckpoint = structuredClone(checkpoint);
  editedCheckpoint.sources.control.result.selection.candidate = '0'.repeat(64);
  const rehash = ({ fingerprint: _fingerprint, ...payload }) => ({ ...payload, fingerprint: digest(JSON.stringify(payload)) });
  editedCheckpoint.sources.control = rehash(editedCheckpoint.sources.control);
  const repinned = rehash(editedCheckpoint);
  assert.equal((await post('qualify', { ...continuation, checkpoint: repinned,
    expectedCheckpointFingerprint: repinned.fingerprint })).status, 422);
  assert.equal(await readFile(journal, 'utf8'), beforeQualification);

  const qualified = await post('qualify', continuation);
  assert.equal(qualified.status, 200, JSON.stringify(qualified.body));
  assert.deepEqual(qualified.body.report, record.report);
  const afterQualification = await readFile(journal, 'utf8');
  const holdoutCalls = afterQualification.slice(beforeQualification.length).trim().split('\n').map(JSON.parse);
  assert.equal(holdoutCalls.length, 6);
  assert.ok(holdoutCalls.every(row => row.input.startsWith('holdout-')));
  assert.deepEqual(holdoutCalls.map(row => row.budgetMicrousd).sort((a, b) => a - b), [320, 320, 320, 320, 360, 360]);
  const cliQualified = exec('qualify', { ...continuation, checkpoint: selected.body,
    expectedCheckpointFingerprint: selected.body.fingerprint }, registryArgs);
  assert.equal(cliQualified.status, 0, cliQualified.stderr);
  assert.deepEqual(JSON.parse(cliQualified.stdout).report, record.report);

  const beforeSteps = await readFile(journal, 'utf8');
  const controlStep = { ...continuation, arm: 'control', progress: null, expectedProgressFingerprint: null };
  const savedProgress = join(directory, 'control-first-step.json');
  assert.equal((await post('step', controlStep, {})).status, 401);
  const firstControl = exec('step', controlStep, [...registryArgs, '--out', savedProgress]);
  assert.equal(firstControl.status, 0, firstControl.stderr);
  const first = JSON.parse(await readFile(savedProgress));
  assert.equal(first.status, 'pending');
  assert.equal(first.progress.calls.length, 1);
  const resumedControl = { ...controlStep, progress: first.progress, expectedProgressFingerprint: first.progress.fingerprint };
  const journalAfterFirst = await readFile(journal, 'utf8');
  assert.equal(journalAfterFirst.slice(beforeSteps.length).trim().split('\n').length, 1);
  assert.equal((await post('step', { ...resumedControl, arm: 'treatment' })).status, 422);
  assert.equal((await post('step', { ...resumedControl, expectedProgressFingerprint: '0'.repeat(64) })).status, 422);
  const brokenProgress = structuredClone(first.progress);
  brokenProgress.calls[0].callSha256 = '0'.repeat(64);
  const repinnedProgress = rehash(brokenProgress);
  assert.equal((await post('step', { ...resumedControl, progress: repinnedProgress,
    expectedProgressFingerprint: repinnedProgress.fingerprint })).status, 422);
  assert.equal(await readFile(journal, 'utf8'), journalAfterFirst);
  const controlDone = await post('step', resumedControl);
  assert.equal(controlDone.status, 200, JSON.stringify(controlDone.body));
  assert.equal(controlDone.body.status, 'complete');
  assert.deepEqual(controlDone.body.artifact.calls.slice(-2)[0], first.progress.calls[0]);

  let treatmentProgress = null;
  let treatmentDone;
  for (let index = 0; index < 4; index++) {
    const input = { ...continuation, arm: 'treatment', progress: treatmentProgress,
      expectedProgressFingerprint: treatmentProgress?.fingerprint ?? null };
    const step = index % 2 === 0 ? await post('step', input) : exec('step', input, registryArgs);
    assert.equal(step.status, index % 2 === 0 ? 200 : 0, step.stderr ?? JSON.stringify(step.body));
    const output = step.body ?? JSON.parse(step.stdout);
    assert.equal(output.status, index === 3 ? 'complete' : 'pending');
    if (index !== 3) {
      assert.equal(output.progress.calls.length, index + 1);
      treatmentProgress = output.progress;
    } else {
      treatmentDone = output.artifact;
      assert.deepEqual(treatmentDone.calls.slice(-4, -1), treatmentProgress.calls);
    }
  }
  const afterSteps = await readFile(journal, 'utf8');
  const stagedCalls = afterSteps.slice(beforeSteps.length).trim().split('\n').map(JSON.parse);
  assert.equal(stagedCalls.length, 6);
  assert.ok(stagedCalls.every(row => row.input.startsWith('holdout-')));
  assert.deepEqual(stagedCalls.map(row => row.budgetMicrousd), [360, 355, 320, 315, 310, 305]);
  const armReceipt = artifact => ({ artifact, expectedFingerprint: artifact.fingerprint });
  const collection = { ...continuation, arms: {
    control: armReceipt(controlDone.body.artifact), treatment: armReceipt(treatmentDone),
  } };
  assert.equal((await post('collect', { ...collection, arms: { ...collection.arms,
    control: { ...collection.arms.control, expectedFingerprint: '0'.repeat(64) } } })).status, 422);
  assert.equal((await post('collect', { ...collection, arms: {
    control: armReceipt(record.sources.control), treatment: collection.arms.treatment,
  } })).status, 422);
  const collected = await post('collect', collection);
  assert.equal(collected.status, 200, JSON.stringify(collected.body));
  assert.deepEqual(collected.body.report, record.report);
  assert.equal(await readFile(journal, 'utf8'), afterSteps);

  const previous = process.env.STUDY_MODE;
  try {
    process.env.STUDY_MODE = 'drift';
    const repeated = await post('run', request);
    assert.equal(repeated.status, 200);
    assert.equal(repeated.body.report.decision, 'inconclusive');
    assert.deepEqual(repeated.body.report.baselineDisagreements, ['holdout-ordinary']);
    const localDrift = exec('run', request, ['--improvement-registry', registryPath]);
    assert.equal(localDrift.status, 3, localDrift.stderr);
    const driftReport = JSON.parse(localDrift.stdout).report;
    assert.equal(driftReport.decision, 'inconclusive');
    assert.deepEqual(driftReport.baselineDisagreements, repeated.body.report.baselineDisagreements);
    const preceding = await readFile(journal, 'utf8');
    process.env.STUDY_MODE = 'fail';
    const failed = await post('run', request);
    assert.equal(failed.status, 500);
    const calls = (await readFile(journal, 'utf8')).slice(preceding.length).trim().split('\n').map(JSON.parse);
    assert.ok(calls.some(row => row.input.startsWith('validation-')));
    assert.ok(calls.every(row => row.input.startsWith('validation-')));
  } finally {
    if (previous === undefined) delete process.env.STUDY_MODE;
    else process.env.STUDY_MODE = previous;
  }

  await t.test('a three-arm comparison seals every selection and resumes each named arm', async sub => {
    const multi = {
      schema: 'open-evals-improvement-study-plan-v2',
      arms: { control: pin(control), guided: pin(guided), beam: pin(treatment) },
      maximumInvocations: [control, guided, treatment].reduce((sum, arm) => sum + arm.maxCalls, 0),
      maximumBudgetMicrousd: 1200,
    };
    const approve = async plan => {
      const sealed = await post('plan', plan);
      assert.equal(sealed.status, 200);
      return { plan, expectedStudyFingerprint: sealed.body.studyFingerprint };
    };
    const approved = await approve(multi);
    const reordered = { ...multi, arms: { beam: multi.arms.beam, control: multi.arms.control, guided: multi.arms.guided } };
    assert.equal((await approve(reordered)).expectedStudyFingerprint, approved.expectedStudyFingerprint);
    const localPlan = exec('plan', multi);
    assert.equal(localPlan.status, 0, localPlan.stderr);
    assert.equal(JSON.parse(localPlan.stdout).studyFingerprint, approved.expectedStudyFingerprint);
    const prior = await readFile(journal, 'utf8');
    for (const invalid of [{ ...multi, arms: { ...multi.arms, guided: pin(same) } },
      { ...multi, arms: { ...multi.arms, guided: pin(mismatched) } },
      { ...multi, maximumBudgetMicrousd: 1199 }, { ...multi, maximumInvocations: multi.maximumInvocations - 1 }]) {
      assert.equal((await post('run', await approve(invalid))).status, 422);
    }
    assert.equal((await post('plan', { ...multi, arms: { beam: pin(treatment), guided: pin(guided) } })).status, 422);
    assert.equal((await post('plan', { ...multi, arms: { ...multi.arms, extra: pin(guided) } })).status, 422);
    assert.equal(await readFile(journal, 'utf8'), prior);

    const completed = await post('run', approved);
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    const full = completed.body;
    assert.equal(full.schema, 'open-evals-improvement-study-v2');
    assert.equal(full.report.decision, 'winner');
    assert.equal(full.report.winner, 'beam');
    assert.deepEqual(full.report.leaders, ['beam']);
    assert.deepEqual(full.report.baselineDisagreements, []);
    assert.deepEqual(full.report.rows.find(row => row.id === 'holdout-ordinary').arms, {
      beam: { baseline: false, candidate: true }, control: { baseline: false, candidate: false },
      guided: { baseline: false, candidate: false },
    });
    const runLog = await readFile(journal, 'utf8');
    const batch = runLog.slice(prior.length).trim().split('\n').map(JSON.parse);
    assert.equal(batch.findIndex(row => row.input.startsWith('holdout-')), 32);
    assert.ok(batch.slice(32).every(row => row.input.startsWith('holdout-')));
    const local = exec('run', approved, registryArgs);
    assert.equal(local.status, 0, local.stderr);
    assert.deepEqual(JSON.parse(local.stdout).report, full.report);

    const atSelection = await readFile(journal, 'utf8');
    const frozen = await post('select', approved);
    assert.equal(frozen.status, 200, JSON.stringify(frozen.body));
    assert.equal(frozen.body.schema, 'open-evals-improvement-study-checkpoint-v2');
    assert.deepEqual(Object.keys(frozen.body.sources), ['beam', 'control', 'guided']);
    const frozenLog = await readFile(journal, 'utf8');
    assert.equal(frozenLog.slice(atSelection.length).trim().split('\n').length, 32);
    assert.doesNotMatch(frozenLog.slice(atSelection.length), /holdout-/);
    const resume = { checkpoint: frozen.body, expectedStudyFingerprint: approved.expectedStudyFingerprint,
      expectedCheckpointFingerprint: frozen.body.fingerprint };
    const qualify = exec('qualify', resume, registryArgs);
    assert.equal(qualify.status, 0, qualify.stderr);
    assert.deepEqual(JSON.parse(qualify.stdout).report, full.report);
    const beforeSteps = await readFile(journal, 'utf8');
    const initialStep = { ...resume, arm: 'unregistered', progress: null, expectedProgressFingerprint: null };
    assert.equal((await post('step', initialStep)).status, 422);
    assert.equal(await readFile(journal, 'utf8'), beforeSteps);
    const receipts = {};
    for (const arm of ['guided', 'beam', 'control']) {
      let progress = null;
      const steps = arm === 'beam' ? 4 : 2;
      for (let index = 0; index < steps; index++) {
        const value = { ...initialStep, arm, progress, expectedProgressFingerprint: progress?.fingerprint ?? null };
        const step = await post('step', value);
        assert.equal(step.status, 200, JSON.stringify(step.body));
        if (index === steps - 1) {
          assert.equal(step.body.status, 'complete');
          receipts[arm] = armReceipt(step.body.artifact);
        } else {
          assert.equal(step.body.status, 'pending');
          assert.equal(step.body.progress.calls.length, index + 1);
          progress = step.body.progress;
        }
      }
    }
    const stepped = await readFile(journal, 'utf8');
    assert.equal(stepped.slice(beforeSteps.length).trim().split('\n').length, 8);
    assert.doesNotMatch(stepped.slice(beforeSteps.length), /validation-/);
    const collect = { ...resume, arms: receipts };
    assert.equal((await post('collect', { ...collect, arms: { control: receipts.control, beam: receipts.beam } })).status, 422);
    assert.equal((await post('collect', { ...collect, arms: { ...receipts, guided: armReceipt(full.sources.guided) } })).status, 422);
    const archived = await post('collect', collect);
    assert.equal(archived.status, 200, JSON.stringify(archived.body));
    const offline = exec('collect', collect);
    assert.equal(offline.status, 0, offline.stderr);
    assert.deepEqual(JSON.parse(offline.stdout), archived.body);
    assert.deepEqual(archived.body.report, full.report);
    const proof = { ...resume, record: archived.body };
    const verifiedMulti = exec('verify', proof);
    assert.equal(verifiedMulti.status, 0, verifiedMulti.stderr);
    assert.deepEqual(await post('verify', proof), { status: 200, body: JSON.parse(verifiedMulti.stdout) });
    assert.equal(await readFile(journal, 'utf8'), stepped);

    const winner = archived.body.sources[archived.body.report.winner];
    const studyProof = record => ({ record, expectedStudyFingerprint: record.studyFingerprint,
      expectedRecordFingerprint: record.fingerprint });
    const abRequest = {
      study: studyProof(archived.body), definitionId: 'optimizer-study',
      baseline: { versionId: 'initial', compiledText: winner.result.holdoutBaseline.prompt },
      candidate: { versionId: 'beam-winner', compiledText: winner.result.holdoutCandidate.prompt },
      design: { id: 'winner-ab', startsAt: '2026-11-01T00:00:00.000Z', assignmentEndsAt: '2026-11-08T00:00:00.000Z',
        outcomeEndsAt: '2026-11-09T00:00:00.000Z', candidateWeightBps: 5000, evaluatorFingerprint: digest('optimizer study evaluator'),
        minUnitsPerArm: 16, minQualityDeltaBps: 1000, alphaBps: 500, maxCostIncreaseBps: 0, maxLatencyIncreaseBps: 0 },
    };
    const ab = experimentCli('plan', abRequest);
    assert.equal(ab.status, 0, ab.stderr);
    const abPlan = JSON.parse(ab.stdout);
    assert.equal(abPlan.schema, 'open-evals-prompt-ab-plan-v2');
    assert.deepEqual(abPlan.source.study, {
      studyFingerprint: archived.body.studyFingerprint, recordFingerprint: archived.body.fingerprint, winner: 'beam',
    });
    assert.equal(abPlan.source.artifactFingerprint, winner.fingerprint);
    assert.equal(abPlan.candidate.promptSha256, digest(winner.result.holdoutCandidate.prompt));
    assert.equal((await experiment('plan', abRequest, {})).status, 401);
    assert.deepEqual(await experiment('plan', abRequest), { status: 200, body: abPlan });
    const capability = await http(origin, '/v1/capabilities');
    assert.equal(capability.body.routes.find(({ path }) => path === '/v1/prompt-experiments/continue').maxRequestBytes, 24 * 1024 * 1024);
    for (const key of ['expectedRecordFingerprint', 'expectedStudyFingerprint']) {
      assert.equal((await experiment('plan', { ...abRequest, study: { ...abRequest.study, [key]: '0'.repeat(64) } })).status, 422);
    }
    const changedWinner = structuredClone(archived.body);
    changedWinner.report.winner = 'guided';
    assert.equal((await experiment('plan', { ...abRequest, study: studyProof(rehash(changedWinner)) })).status, 422);
    assert.equal((await experiment('plan', { ...abRequest,
      candidate: { ...abRequest.candidate, compiledText: 'Substituted prompt' } })).status, 422);
    const fromPair = await experiment('plan', { ...abRequest, study: studyProof(record) });
    assert.equal(fromPair.status, 200, JSON.stringify(fromPair.body));
    assert.equal(fromPair.body.source.study.winner, 'treatment');
    assert.equal(fromPair.body.source.artifactFingerprint, record.sources.treatment.fingerprint);

    const exposureCounts = { baseline: 0, candidate: 0 };
    const exposures = [];
    for (let index = 0; index < 300 && exposures.length < 32; index++) {
      const exposure = preparePromptExperimentAssignment({ plan: abPlan, planFingerprint: abPlan.fingerprint,
        assignmentUnitId: `multi-unit-${index}`, assignedAt: abPlan.design.startsAt });
      if (exposureCounts[exposure.arm]++ < 16) exposures.push({ ...exposure, requestId: `multi-request-${index}` });
    }
    assert.equal(exposures.length, 32);
    const sealedCohort = await experiment('seal', {
      plan: abPlan, planFingerprint: abPlan.fingerprint, sealedAt: abPlan.design.assignmentEndsAt, exposures,
    });
    assert.equal(sealedCohort.status, 200, JSON.stringify(sealedCohort.body));
    const analysis = { cohort: sealedCohort.body, cohortFingerprint: sealedCohort.body.fingerprint,
      analyzedAt: abPlan.design.outcomeEndsAt, outcomes: exposures.map(({ requestId, promptSha256, arm }) => ({
        requestId, promptSha256, passed: arm === 'candidate', criticalFailure: false, costMicrousd: 100, latencyMs: 100,
        recordedAt: abPlan.design.assignmentEndsAt, evaluatorFingerprint: abPlan.design.evaluatorFingerprint,
        evidenceFingerprint: digest(requestId),
      })) };
    const analyzed = await experiment('analyze', analysis);
    assert.equal(analyzed.status, 200, JSON.stringify(analyzed.body));
    const abReport = analyzed.body;
    assert.equal(abReport.decision, 'candidate_eligible');
    assert.equal(abReport.cohort.plan.source.study.recordFingerprint, archived.body.fingerprint);
    assert.deepEqual(await experiment('verify', abReport), {
      status: 200, body: { verified: true, fingerprint: abReport.fingerprint, decision: 'candidate_eligible' },
    });
    const entry = { study: abRequest.study, report: abReport, reportFingerprint: abReport.fingerprint };
    const next = {
      campaignId: 'optimizer-study-successor', history: [entry], driverSha256: driver.sha256,
      plan: { ...genetic, prompts: { baseline: abRequest.candidate.compiledText, ruleEdits: [' Additional'] },
        component: { ...beam.component, end: beamFrame.prefix.length + winner.result.component.candidate.length },
        datasets: { train: rows('next-study-train', false), validation: rows('next-study-validation', true),
          holdout: rows('next-study-holdout', true) } },
    };
    const continued = await experiment('continue', next);
    assert.equal(continued.status, 200, JSON.stringify(continued.body));
    assert.equal(continued.body.plan.version, 10);
    assert.deepEqual(continued.body.plan.search, genetic.search);
    assert.deepEqual(continued.body.plan.continuation, { definitionId: abPlan.definitionId, baselineVersionId: abPlan.candidate.versionId,
      history: [{ artifactFingerprint: winner.fingerprint, reportFingerprint: abReport.fingerprint }] });
    const localContinuation = experimentCli('continue', next);
    assert.equal(localContinuation.status, 0, localContinuation.stderr);
    assert.deepEqual(JSON.parse(localContinuation.stdout), continued.body);
    const reflective = { algorithm: 'pareto-reflection', parents: 2, seed: 9 };
    const reflectiveContinuation = await experiment('continue', { ...next,
      plan: { ...next.plan, version: 11, search: reflective, reflection: true } });
    assert.equal(reflectiveContinuation.status, 200, JSON.stringify(reflectiveContinuation.body));
    assert.equal(reflectiveContinuation.body.plan.version, 11);
    assert.deepEqual(reflectiveContinuation.body.plan.search, reflective);
    assert.deepEqual(reflectiveContinuation.body.plan.continuation, continued.body.plan.continuation);
    assert.equal((await experiment('continue', { ...next, history: [{ ...entry, study: studyProof(full) }] })).status, 422);
    assert.equal((await experiment('continue', { ...next, history: [{
      artifact: winner, artifactFingerprint: winner.fingerprint, report: abReport, reportFingerprint: abReport.fingerprint,
    }] })).status, 422);
    const reusedRows = structuredClone(next);
    reusedRows.plan.datasets.validation[0] = winner.plan.datasets.holdout[0];
    assert.equal((await experiment('continue', reusedRows)).status, 422);
    const retained = await experiment('analyze', { ...analysis, outcomes: analysis.outcomes.map(row => ({ ...row, passed: true })) });
    assert.equal(retained.status, 200);
    assert.equal(retained.body.decision, 'no_winner');
    const nextFromBaseline = await experiment('continue', {
      ...next, history: [{ ...entry, report: retained.body, reportFingerprint: retained.body.fingerprint }],
      plan: { ...next.plan, component: beam.component,
        prompts: { ...next.plan.prompts, baseline: abRequest.baseline.compiledText } },
    });
    assert.equal(nextFromBaseline.status, 200, JSON.stringify(nextFromBaseline.body));
    assert.equal(nextFromBaseline.body.plan.continuation.baselineVersionId, abPlan.baseline.versionId);

    const savedContinuation = JSON.stringify(next).padEnd(12 * 1024 * 1024 + 1, ' ');
    const successorPath = join(directory, 'study-successor-registry.json');
    await writeFile(join(directory, 'study-continuation.json'), savedContinuation);
    await writeFile(successorPath, JSON.stringify({ schema: 'open-evals-improvement-registry-v1', campaigns: [{
      campaignId: next.campaignId, plan: continued.body.plan, driver,
      continuation: { file: 'study-continuation.json', sha256: digest(savedContinuation) },
    }] }));
    assert.deepEqual((await loadImprovementRegistry(successorPath)).list(), [continued.body.reference]);
    assert.equal(await readFile(journal, 'utf8'), stepped);

    const tied = await approve({ ...multi, arms: { control: pin(control), beam: pin(treatment), wide: pin(wide) },
      maximumInvocations: multi.maximumInvocations - guided.maxCalls + wide.maxCalls });
    const tie = exec('run', tied, registryArgs);
    assert.equal(tie.status, 3, tie.stderr);
    const tiedArtifact = JSON.parse(tie.stdout);
    const tiedReport = tiedArtifact.report;
    assert.equal(tiedReport.decision, 'tie');
    assert.equal(tiedReport.winner, null);
    assert.deepEqual(tiedReport.leaders, ['beam', 'wide']);
    assert.equal((await experiment('plan', { ...abRequest, study: studyProof(tiedArtifact) })).status, 422);
    try {
      process.env.STUDY_MODE = 'drift';
      const drift = await post('run', approved);
      assert.equal(drift.status, 200, JSON.stringify(drift.body));
      assert.equal(drift.body.report.decision, 'inconclusive');
      assert.equal(drift.body.report.winner, null);
      assert.deepEqual(drift.body.report.baselineDisagreements, ['holdout-ordinary']);
      const beforeFailure = await readFile(journal, 'utf8');
      process.env.STUDY_MODE = 'fail';
      assert.equal((await post('run', approved)).status, 500);
      assert.doesNotMatch((await readFile(journal, 'utf8')).slice(beforeFailure.length), /holdout-/);
    } finally {
      if (previous === undefined) delete process.env.STUDY_MODE;
      else process.env.STUDY_MODE = previous;
    }
    sub.diagnostic(`Multi-arm optimizer study ${full.studyFingerprint}; checkpoint ${frozen.body.fingerprint}; replayed report ${archived.body.fingerprint}`);
    sub.diagnostic(`Study winner ${winner.fingerprint}; A/B plan ${abPlan.fingerprint}`);
    sub.diagnostic(`Study-backed A/B report ${abReport.fingerprint}; successor ${continued.body.reference.bindingFingerprint}`);
  });

  await t.test('genetic search compares with greedy and beam policies and replays crossover and mutations', async sub => {
    assert.equal(evolutionary.maxCalls, 18);
    for (const search of [
      { ...genetic.search, seed: -1 }, { ...genetic.search, offspring: 13 }, { ...genetic.search, population: 1 },
    ]) assert.throws(() => improvementBinding('bad', { ...genetic, search }, driver.sha256), /Genetic search/);
    const oversized = { ...genetic, rounds: 6, search: { ...genetic.search, offspring: 12 },
      datasets: { ...genetic.datasets, validation: Array.from({ length: 5 }, (_, index) => rows(`over-${index}`, false)[0]) } };
    assert.throws(() => improvementBinding('oversized', oversized, driver.sha256), /256 logical calls/);

    const plan = { schema: 'open-evals-improvement-study-plan-v2',
      arms: { control: pin(control), beam: pin(treatment), genetic: pin(evolutionary) },
      maximumInvocations: control.maxCalls + treatment.maxCalls + evolutionary.maxCalls, maximumBudgetMicrousd: 1200 };
    const sealed = await post('plan', plan);
    assert.equal(sealed.status, 200);
    const { studyFingerprint } = sealed.body;
    const input = { plan, expectedStudyFingerprint: studyFingerprint };
    const run = await post('run', input);
    assert.equal(run.status, 200, JSON.stringify(run.body));
    assert.equal(run.body.report.decision, 'tie');
    assert.deepEqual(run.body.report.leaders, ['beam', 'genetic']);
    assert.deepEqual(run.body.report.arms.genetic.policy, { algorithm: 'genetic', selection: 'strict', reflection: false,
      population: 2, offspring: 3, seed: 7 });
    const artifact = run.body.sources.genetic;
    const [first, second] = artifact.result.rounds;
    assert.equal(first.acceptedPromptSha256, first.startPromptSha256);
    assert.deepEqual(first.nextPopulation.map(arm => arm.genome), [1, 2]);
    assert.deepEqual(second.population, first.nextPopulation);
    const winner = second.decisions.find(decision => decision.outcome === 'selected');
    assert.equal(winner.algorithm, 'crossover');
    assert.equal(winner.genome, 3);
    assert.deepEqual(winner.parentPromptSha256s, first.nextPopulation.map(arm => arm.promptSha256));
    const mutated = second.decisions.filter(decision => decision.algorithm === 'mutation');
    assert.deepEqual(mutated.map(decision => decision.genome).sort(), [5, 6]);
    assert.ok(mutated.every(decision => decision.outcome === 'critical_regression' &&
      decision.criticalRegressions.includes('validation-critical')));
    assert.equal(artifact.result.component.candidate, 'BeamFixture RepairA RepairB');
    assert.equal(artifact.result.holdoutCandidate.passes, 2);
    assert.equal(artifact.calls.length, 18);
    assert.equal(artifact.result.improved, true);
    const replay = exec('verify', { record: run.body, expectedStudyFingerprint: studyFingerprint });
    assert.equal(replay.status, 0, replay.stderr);
    assert.equal(JSON.parse(replay.stdout).fingerprint, run.body.fingerprint);
    const local = exec('run', input, registryArgs);
    assert.equal(local.status, 3, local.stderr);
    assert.deepEqual(JSON.parse(local.stdout).report, run.body.report);

    const edited = structuredClone(artifact);
    edited.result.rounds[1].decisions.find(decision => decision.outcome === 'selected').parentPromptSha256s.reverse();
    assert.equal((await http(origin, runs + '/verify', { value: rehash(edited) })).status, 422);
    const shifted = await http(origin, runs, { value: pin(shiftedGenetic) });
    assert.equal(shifted.status, 200);
    assert.deepEqual(shifted.body.result.selection, artifact.result.selection);
    assert.equal(shifted.body.result.holdoutCandidate.criticalFailures, 1);
    assert.equal(shifted.body.result.improved, false);

    const planFile = join(directory, 'genetic-plan.json');
    const original = join(directory, 'genetic-first');
    const resumed = join(directory, 'genetic-resumed');
    await writeFile(planFile, JSON.stringify(genetic));
    for (const args of [[original, '--plan', planFile], [resumed, original]]) {
      const replayJournal = spawnSync(process.execPath, [cli, 'scenario', 'improve', module, ...args],
        { encoding: 'utf8', timeout: 8000 });
      assert.equal(replayJournal.status, 0, replayJournal.stderr);
      const result = JSON.parse(await readFile(join(args[0], 'results.json'), 'utf8'));
      assert.deepEqual(result.selection, artifact.result.selection);
      assert.equal(result.liabilityMicrousd, artifact.result.liabilityMicrousd);
    }
    const recovered = JSON.parse(await readFile(join(resumed, 'plan.json'), 'utf8'));
    assert.equal(recovered.recoveredEvaluations, artifact.calls.length);
    const stagedPlan = { ...plan, arms: { control: pin(control), genetic: pin(evolutionary) },
      maximumBudgetMicrousd: 800, maximumInvocations: control.maxCalls + evolutionary.maxCalls };
    const planned = await post('plan', stagedPlan);
    const staged = await post('select', { plan: stagedPlan, expectedStudyFingerprint: planned.body.studyFingerprint });
    assert.equal(staged.status, 200, JSON.stringify(staged.body));
    assert.equal(staged.body.sources.genetic.calls.length, 14);
    const qualified = await post('qualify', { checkpoint: staged.body,
      expectedStudyFingerprint: staged.body.studyFingerprint, expectedCheckpointFingerprint: staged.body.fingerprint });
    assert.equal(qualified.status, 200, JSON.stringify(qualified.body));
    assert.equal(qualified.body.report.winner, 'genetic');
    const selected = qualified.body.sources.genetic;
    const experimentPlan = await experiment('plan', {
      study: { record: qualified.body, expectedStudyFingerprint: staged.body.studyFingerprint,
        expectedRecordFingerprint: qualified.body.fingerprint },
      definitionId: 'genetic-study',
      baseline: { versionId: 'before', compiledText: selected.result.holdoutBaseline.prompt },
      candidate: { versionId: 'after', compiledText: selected.result.holdoutCandidate.prompt },
      design: { id: 'genetic-ab', startsAt: '2026-11-01T00:00:00.000Z', assignmentEndsAt: '2026-11-08T00:00:00.000Z',
        outcomeEndsAt: '2026-11-09T00:00:00.000Z', candidateWeightBps: 5000, evaluatorFingerprint: digest('genetic evaluator'),
        minUnitsPerArm: 16, minQualityDeltaBps: 1000, alphaBps: 500, maxCostIncreaseBps: 0, maxLatencyIncreaseBps: 0 },
    });
    assert.equal(experimentPlan.status, 200, JSON.stringify(experimentPlan.body));
    assert.equal(experimentPlan.body.source.study.winner, 'genetic');
    assert.equal(experimentPlan.body.source.artifactFingerprint, selected.fingerprint);
    await sub.test('pinned optimizer tie leads to a measured multi-arm successor', async check => {
      const design = {
        id: 'optimizer-multi-arm', startsAt: '2026-11-01T00:00:00.000Z',
        assignmentEndsAt: '2026-11-02T00:00:00.000Z', outcomeEndsAt: '2026-11-03T00:00:00.000Z',
        evaluatorFingerprint: digest('multi-arm evaluator'), minUnitsPerArm: 16, minQualityDeltaBps: 1000,
        alphaBps: 500, maxCostIncreaseBps: 0, maxLatencyIncreaseBps: 0,
      };
      const study = await distinctOptimizerStudy();
      const { record: retained, expectedStudyFingerprint: sourceFingerprint } = study;
      const winner = retained.sources.beam;
      assert.equal(retained.report.decision, 'tie');
      const arms = [
        { id: 'incumbent', versionId: 'before', weightBps: 3400, compiledText: winner.result.holdoutBaseline.prompt },
        ...['control', 'beam'].map(id => ({ id, versionId: id + '-after', weightBps: 3300,
          compiledText: retained.sources[id].result.holdoutCandidate.prompt })),
      ];
      const prepare = { study, definitionId: 'genetic-study', design, controlArm: 'incumbent', arms };
      const before = await readFile(journal, 'utf8');
      const launch = await experiment('multi-arm-study-plan', prepare);
      assert.equal(launch.status, 200, JSON.stringify(launch.body));
      const frozen = launch.body;
      assert.equal(frozen.schema, 'open-evals-prompt-multi-arm-study-plan-v1');
      assert.deepEqual(frozen.source, { studyFingerprint: sourceFingerprint, recordFingerprint: retained.fingerprint });
      const localPlan = experimentCli('multi-arm-study-plan', prepare);
      assert.equal(localPlan.status, 0, localPlan.stderr);
      assert.deepEqual(JSON.parse(localPlan.stdout), frozen);
      assert.equal((await experiment('multi-arm-study-plan', prepare, {})).status, 401);
      assert.equal((await experiment('multi-arm-study-plan', { ...prepare,
        arms: [arms[0], arms[1], { ...arms[2], compiledText: 'Unrelated variant' }] })).status, 422);
      assert.equal((await experiment('multi-arm-study-plan', { ...prepare,
        arms: [arms[0], arms[1], { ...arms[2], id: 'unknown' }] })).status, 422);
      async function measure(plan, evaluate) {
        const { id, startsAt, assignmentEndsAt, outcomeEndsAt, evaluatorFingerprint } = plan.design;
        const planPin = { plan, planFingerprint: plan.fingerprint };
        const exposures = [];
        const units = new Map(plan.arms.map(arm => [arm.id, 0]));
        for (let index = 0; index < 400 && exposures.length < 48; index++) {
          const exposure = prepareMultiArmExperimentAssignment({ ...planPin, assignmentUnitId: `${id}-unit-${index}`, assignedAt: startsAt });
          const count = units.get(exposure.arm);
          if (count >= 16) continue;
          units.set(exposure.arm, count + 1);
          exposures.push({ ...exposure, requestId: `${id}-request-${index}` });
        }
        assert.equal(exposures.length, 48);
        const sealed = await experiment('multi-arm-seal', { ...planPin, exposures, sealedAt: assignmentEndsAt });
        assert.equal(sealed.status, 200, JSON.stringify(sealed.body));
        return { cohort: sealed.body, cohortFingerprint: sealed.body.fingerprint, analyzedAt: outcomeEndsAt,
          outcomes: exposures.map(({ requestId, promptSha256, arm }) => ({ requestId, promptSha256,
            recordedAt: assignmentEndsAt, evaluatorFingerprint, evidenceFingerprint: digest(requestId),
            criticalFailure: false, latencyMs: 100, ...evaluate(arm),
          })) };
      }
      const analysis = await measure(frozen, arm => ({ passed: arm !== 'incumbent', costMicrousd: arm === 'control' ? 101 : 100 }));
      const measured = await experiment('multi-arm-analyze', analysis);
      assert.equal(measured.status, 200, JSON.stringify(measured.body));
      assert.equal(measured.body.selectedArm, 'beam');
      const round = { study, planFingerprint: frozen.fingerprint, report: measured.body, reportFingerprint: measured.body.fingerprint };
      const template = multiArmOptimizerTemplate('followup', arms[2].compiledText);
      template.prompts.ruleEdits = [' Later', ' Go'];
      const { component, datasets } = template;
      const draft = { campaignId: 'followup-beam', driverSha256: digest('synthetic scoring driver followup'), history: [round],
        plan: { ...template, version: 9, search: { algorithm: 'beam', width: 2 } } };
      const next = await experiment('continue', draft);
      assert.equal(next.status, 200, JSON.stringify(next.body));
      assert.deepEqual(next.body.plan.continuation, { definitionId: frozen.definitionId, baselineVersionId: arms[2].versionId,
        history: [{ artifactFingerprint: winner.fingerprint, reportFingerprint: measured.body.fingerprint }] });
      const local = experimentCli('continue', draft);
      assert.equal(local.status, 0, local.stderr);
      assert.deepEqual(JSON.parse(local.stdout), next.body);
      assert.equal((await experiment('continue', { ...draft, history: [{ ...round, planFingerprint: '0'.repeat(64) }] })).status, 422);
      assert.equal((await experiment('continue', { ...draft, history: [{ ...round,
        study: { ...study, expectedRecordFingerprint: qualified.body.fingerprint } }] })).status, 422);
      assert.equal((await experiment('continue', { ...draft, plan: { ...draft.plan,
        datasets: { ...datasets, train: [{ ...datasets.train[0], input: winner.plan.datasets.holdout[0].input }] } } })).status, 422);
      assert.equal((await experiment('continue', { ...draft, plan: { ...draft.plan,
        component: { ...component, end: component.end - 1 } } })).status, 422);
      const tie = await experiment('multi-arm-analyze', { ...analysis,
        outcomes: analysis.outcomes.map(row => ({ ...row, costMicrousd: 100 })) });
      assert.equal(tie.body.decision, 'no_winner');
      const incumbentPlan = { ...draft.plan, component: winner.plan.component,
        prompts: { ...draft.plan.prompts, baseline: arms[0].compiledText } };
      const retainedSeed = await experiment('continue', { ...draft, plan: incumbentPlan,
        history: [{ ...round, report: tie.body, reportFingerprint: tie.body.fingerprint }] });
      assert.equal(retainedSeed.status, 200, JSON.stringify(retainedSeed.body));
      assert.equal(retainedSeed.body.plan.continuation.baselineVersionId, arms[0].versionId);
      const incomplete = await experiment('multi-arm-analyze', { ...analysis, outcomes: analysis.outcomes.slice(1) });
      assert.equal(incomplete.body.decision, 'inconclusive');
      assert.equal((await experiment('continue', { ...draft,
        history: [{ ...round, report: incomplete.body, reportFingerprint: incomplete.body.fingerprint }] })).status, 422);
      const continuedControl = await experiment('continue', { ...draft, campaignId: 'followup-control', plan: template });
      assert.equal(continuedControl.status, 200, JSON.stringify(continuedControl.body));
      const followup = await distinctOptimizerStudy(undefined, 'followup', { control: continuedControl.body.plan, beam: next.body.plan });
      assert.deepEqual(followup.record.sources.beam.reference, next.body.reference);
      const second = await experiment('multi-arm-study-plan', { ...prepare, study: followup,
        design: { ...design, id: 'optimizer-multi-arm-followup', startsAt: '2026-11-04T00:00:00.000Z',
          assignmentEndsAt: '2026-11-05T00:00:00.000Z', outcomeEndsAt: '2026-11-06T00:00:00.000Z' },
        arms: [{ ...arms[0], versionId: arms[2].versionId, compiledText: arms[2].compiledText },
          ...arms.slice(1).map(arm => ({ ...arm, versionId: arm.id + '-next',
            compiledText: followup.record.sources[arm.id].result.holdoutCandidate.prompt }))] });
      assert.equal(second.status, 200, JSON.stringify(second.body));
      const secondReport = await experiment('multi-arm-analyze', await measure(second.body, () => ({ passed: true, costMicrousd: 100 })));
      assert.equal(secondReport.body.decision, 'no_winner');
      const secondRound = { study: followup, planFingerprint: second.body.fingerprint, report: secondReport.body,
        reportFingerprint: secondReport.body.fingerprint };
      const third = { campaignId: 'third-iteration', driverSha256: draft.driverSha256, history: [round, secondRound],
        plan: multiArmOptimizerTemplate('third-iteration', arms[2].compiledText) };
      const thirdPrepared = await experiment('continue', third);
      assert.equal(thirdPrepared.status, 200, JSON.stringify(thirdPrepared.body));
      assert.equal(thirdPrepared.body.plan.continuation.baselineVersionId, arms[2].versionId);
      assert.deepEqual(thirdPrepared.body.plan.continuation.history, [...next.body.plan.continuation.history,
        { artifactFingerprint: followup.record.sources.control.fingerprint, reportFingerprint: secondReport.body.fingerprint }]);
      assert.equal((await experiment('continue', { ...third, history: [secondRound] })).status, 422);
      const portable = await extractPortableCli(check);
      for (const [operation, input, expected] of [['multi-arm-study-plan', prepare, frozen], ['continue', third, thirdPrepared.body]]) {
        const path = portable.file(operation + '.json');
        await writeFile(path, JSON.stringify(input), { mode: 0o600 });
        const replay = await portable.invoke(['system', 'experiment-' + operation, path]);
        assert.equal(replay.code, 0, replay.stderr);
        assert.deepEqual(JSON.parse(replay.stdout), expected);
      }
      assert.equal(await readFile(journal, 'utf8'), before);
      check.diagnostic(JSON.stringify({ optimizerStudy: retained.fingerprint, plan: frozen.fingerprint,
        report: measured.body.fingerprint, successor: next.body.reference.bindingFingerprint, incumbent: retainedSeed.body.reference.bindingFingerprint,
        followupStudy: followup.record.fingerprint, followupReport: secondReport.body.fingerprint, third: thirdPrepared.body.reference.bindingFingerprint,
        archiveSha256: digest(await readFile(portable.archive)) }));
    });
    sub.diagnostic(`Genetic optimizer artifact ${artifact.fingerprint}; three-policy report ${run.body.fingerprint}`);
    sub.diagnostic(`Genetic study checkpoint ${staged.body.fingerprint}; qualified study ${qualified.body.fingerprint}; A/B plan ${experimentPlan.body.fingerprint}`);
  });

  await writeFile(module, 'throw new Error("Replay must not import the driver");');
  const offlineCollection = exec('collect', collection);
  assert.equal(offlineCollection.status, 0, offlineCollection.stderr);
  assert.deepEqual(JSON.parse(offlineCollection.stdout), collected.body);
  const collectedProof = exec('verify', { ...continuation, record: collected.body });
  assert.equal(collectedProof.status, 0, collectedProof.stderr);
  assert.equal(JSON.parse(collectedProof.stdout).checkpointFingerprint, checkpoint.fingerprint);
  const replay = { record, expectedStudyFingerprint: studyFingerprint };
  const verified = exec('verify', replay);
  assert.equal(verified.status, 0, verified.stderr);
  assert.deepEqual(await post('verify', replay), { status: 200, body: JSON.parse(verified.stdout) });
  const stagedProof = { ...continuation, record: qualified.body };
  const stagedReplay = exec('verify', stagedProof);
  assert.equal(stagedReplay.status, 0, stagedReplay.stderr);
  assert.deepEqual(await post('verify', stagedProof), { status: 200, body: JSON.parse(stagedReplay.stdout) });
  assert.equal(JSON.parse(stagedReplay.stdout).checkpointFingerprint, checkpoint.fingerprint);
  assert.equal((await post('verify', { ...stagedProof, record })).status, 422);
  const { fingerprint: _fingerprint, ...edited } = structuredClone(record);
  edited.report.treatment.candidatePasses = 0;
  assert.equal((await post('verify', { ...replay, record: { ...edited, fingerprint: digest(JSON.stringify(edited)) } })).status, 422);
  assert.equal((await post('verify', { ...replay, expectedStudyFingerprint: '0'.repeat(64) })).status, 422);
  t.diagnostic(`Paired improvement study ${record.studyFingerprint}; live fixture artifact ${record.fingerprint}`);
  t.diagnostic(`Frozen optimizer selections ${checkpoint.fingerprint}; resumed fixture artifact ${qualified.body.fingerprint}`);
  t.diagnostic(`Stepped optimizer outcome ${collected.body.fingerprint}; remaining budgets ${stagedCalls.map(row => row.budgetMicrousd).join(',')}`);
});

test('prompt improvement holds capacity for a timed-out adapter and does not reach holdout', { timeout: 10000 }, async t => {
  const { promise: delayed, resolve: finishCall } = Promise.withResolvers();
  const startedInputs = [];
  const reference = { model: plan.model, budgetMicrousd: plan.budgetMicrousd, maxCalls: 10 };
  const improvementRegistry = {
    get: () => ({ plan, reference, openaiRuntime: () => ({
      call({ input }) {
        startedInputs.push(input);
        return delayed;
      },
    }) }),
  };
  const worker = createSystemWorker({ token, improvementRegistry, runTimeoutMs: 300 });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(async () => {
    finishCall({ text: '{}', requestId: 'late-response' });
    worker.close();
    await once(worker, 'close');
  });
  const origin = `http://127.0.0.1:${worker.address().port}`;
  const value = { campaignId: 'timeout', bindingFingerprint: '0'.repeat(64) };
  assert.equal((await http(origin, runs, { value })).status, 504);
  assert.equal((await http(origin, runs, { value })).status, 503);
  finishCall({ text: '{}', requestId: 'late-response' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(startedInputs, ['validation-critical']);
});
