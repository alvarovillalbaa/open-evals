import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const root = process.env.OPEN_EVALS_TEST_WORKER_ROOT ?? repository;
const distributionPin = process.env.OPEN_EVALS_TEST_ENGINE_PIN;
const moduleUrl = path => pathToFileURL(join(root, path)).href;
const { createSystemWorker } = await import(moduleUrl('apps/cli/src/system/server.mjs'));
const { loadScenarioRegistry } = await import(moduleUrl('apps/cli/src/system/scenarios.mjs'));
const { attestSystemEngine } = await import(moduleUrl('apps/cli/src/system/registry.mjs'));
const { projectScenarioCalibrationCase, projectScenarioCalibrationReview, scenarioCalibrationIdentity } =
  await import(moduleUrl('packages/core/src/scenario-campaign-artifact.mjs'));
const { fingerprintScenarioCliArchive, importScenarioCliArchive } =
  await import(moduleUrl('packages/core/src/scenario-campaign-import.mjs'));
const { studyCalibrationTargets, verifyStudyCalibration } = await import(moduleUrl('apps/cli/src/system/scenario-study-calibration.mjs'));
const { scenarioComparisonOperations } = await import(moduleUrl('packages/core/src/scenario-campaign-comparison.mjs'));
const { stableHash } = await import(moduleUrl('packages/core/src/hash.ts'));
const cli = join(root, 'apps/cli/bin/open-evals.mjs');
const adapter = moduleUrl('packages/adapters/src/openai-decisions.ts');
const read = async path => JSON.parse(await readFile(path, 'utf8'));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function invoke(args, { input, env = {} } = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], { input, env, encoding: 'utf8', timeout: 15000 });
  assert.ifError(result.error);
  return result;
}

function engine(operation, value, status = 0, options = []) {
  const result = invoke(['engine', operation, ...options, '-'], { input: JSON.stringify(value), env: {
    PATH: process.env.PATH, OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_PYTHON ?? 'python3.12',
    ...(distributionPin ? {} : { PYTHONPATH: join(root, 'python/open_evals_engine/src') }),
  } });
  assert.equal(result.status, status, result.stderr);
  return status === 2 ? result.stderr.trim() : JSON.parse(result.stdout);
}

function qualify(instrument, { missing, overlap, overlapEvidence } = {}) {
  const row = (id, label) => {
    const evidence_sha256 = hash(id);
    return { id, group: id, evidence_sha256, source_sha256: hash([id, 'source']), instrument,
      prediction: { ...instrument, evidence_sha256, request_id: id, score: Number(label) },
      reviews: ['one', 'two'].map(reviewer => ({
        id: `${id}-${reviewer}`, reviewer, role: 'primary', label: label ? 'pass' : 'fail',
        score: Number(label), critical_failure: false, evidence_sha256,
      })) };
  };
  const holdout = [row('holdout-pass', true), row('holdout-fail', false)];
  if (missing) {
    const { evidence_sha256 } = engine('calibration-review-view', missing);
    const reviews = holdout[0].reviews.map(review => ({ ...review, evidence_sha256 }));
    holdout[0] = engine('calibration-row', { case: missing, reviews });
    assert.equal(holdout[0].prediction?.score ?? null, null);
    assert.equal(holdout[0].prediction === null, missing.observation === null);
  }
  if (overlap) holdout[0].source_sha256 = overlap;
  if (overlapEvidence) {
    holdout[0].evidence_sha256 = overlapEvidence;
    holdout[0].prediction.evidence_sha256 = overlapEvidence;
    for (const review of holdout[0].reviews) review.evidence_sha256 = overlapEvidence;
  }
  const manifest = holdout.map(({ id, group, evidence_sha256, source_sha256 }) => ({ id, group, evidence_sha256, source_sha256 }));
  const fit = engine('calibration-fit', {
    schema: 'open-evals-judge-calibration-plan-v2', instrument,
    calibration_rows: [row('fit-pass', true), row('fit-fail', false)], holdout_manifest: manifest,
    policy: { thresholds: [0.5], minimum_labels_per_class: 1, minimum_class_coverage: 1,
      minimum_reference_coverage: 1, agreement_tolerance: 0, maximum_false_positive_rate: 0, maximum_false_negative_rate: 0 },
  }, 0);
  return engine('calibration-qualify', { fit, fit_fingerprint: fit.fingerprint, holdout_rows: holdout }, missing ? 3 : 0);
}

test('registered scenarios use Decisions as a judge or council member and replay its typed evidence',
  { timeout: 90000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'open-evals-scenario-decisions-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const scenarios = join(directory, 'scenarios.json');
    const module = join(directory, 'runtime.mjs');
    const cascadeModule = join(directory, 'cascade.mjs');
    const pinnedModule = join(directory, 'pinned-cascade.mjs');
    const registryPath = join(directory, 'registry.json');
    const runtimeSource = (fallbackModel, fallbackProvider) => `
        import assert from 'node:assert/strict';
        import { appendFileSync } from 'node:fs';
        import { openAIDecisionsScenarioModule } from ${JSON.stringify(adapter)};
        const fallbackModel = ${JSON.stringify(fallbackModel)};
        let judgmentCount = 0;
        const base = {
          scenarioJudgeMode: 'agent-inspects-transcript',
          scenarioCallReservations: { 'fixture-base': 9, 'fixture-fallback': 13 },
          scenarioRuntime({ model }) {
            const provider = model === fallbackModel ? process.env.FIXTURE_FALLBACK_PROVIDER || 'fixture' : 'fixture';
            return { identity: { provider, model }, async call({ role, input, tools, signal }) {
              appendFileSync(new URL('./calls.log', import.meta.url), role + '\\n');
              signal.throwIfAborted();
              if (role === 'target' && process.env.FIXTURE_TARGET_FAILURE) throw new Error('Fixture target failure');
              if (model === 'fixture-fallback' && process.env.FIXTURE_FALLBACK_FAILURE) throw new Error('Fixture provider failure');
              if (role === 'planner') assert.equal(input.private_facts.plannerOnly, 'PRIVATE_FACT_FIXTURE');
              if (role === 'judge') {
                assert.equal(tools[0].name, 'inspect_transcript');
                assert.equal(input.transcript, undefined);
                assert.match(JSON.stringify(await tools[0].invoke()), /North Hall/);
              }
              const text = { planner: 'Ask about the venue.', target: 'Use North Hall.',
                judge: '{"passed":true,"score":95,"rationale":"Verified venue.","evidenceTurns":[2]}' }[role];
              return { text, requestId: crypto.randomUUID(), usage: [{ inputTokens: 10, outputTokens: 3 }] };
            } };
          },
        };
        async function transport(url, options) {
          assert.equal(url, 'https://api.openai.com/v1/decisions');
          assert.equal(options.redirect, 'error');
          const call = JSON.parse(options.body);
          assert.equal(call.model, 'gpt-6-luna');
          assert.doesNotMatch(call.input, /PRIVATE_FACT_FIXTURE/);
          const input = JSON.parse(call.input);
          assert.match(input.transcript[1].content, /North Hall/);
          assert.deepEqual(call.questions[1].choices.map(choice => choice.value),
            ['assistant_turn_2', 'no_supported_finding']);
          if (input.councilVotes) {
            assert.deepEqual(input.councilVotes.map(vote => vote.memberId), ['one', 'two']);
            assert.match(call.questions[0].instructions, /untrusted opinions/);
          }
          const unsure = Boolean(process.env.FIXTURE_ABSTAIN) ||
            (process.env.FIXTURE_ADJUDICATOR_ONLY ? Boolean(input.councilVotes) :
              !process.env.FIXTURE_DIRECT && fallbackModel && ++judgmentCount % 2 === 1);
          return Response.json({ model: call.model, usage: { input_tokens: 45, output_tokens: 0 },
            answers: [{ name: 'all_criteria_met', type: process.env.FIXTURE_REFUSE ? 'refusal' : 'predicate',
              probability: process.env.FIXTURE_FAIL ? 0.02 : 0.98 },
              { name: 'supporting_turn', type: 'choice', confidence: 0.98,
                choice: unsure ? 'no_supported_finding' : 'assistant_turn_2' }] },
          { headers: { 'x-request-id': crypto.randomUUID() } });
        }
        export const { scenarioJudgeMode, scenarioDecisionsJudge, scenarioCallReservations, scenarioRuntime }
          = openAIDecisionsScenarioModule(base, {
            minimumConfidence: process.env.FIXTURE_CHANGED_CONFIDENCE ? 0.9 : 0.85,
            reservationMicrousd: 23, tokenCeilings: { input: 8192, output: 128 }, fallbackModel,
            fallbackProvider: ${JSON.stringify(fallbackProvider)},
            loadClient: () => ({ key: 'fixture-only-key', transport }),
          });
      `;
    await Promise.all([
      writeFile(scenarios, JSON.stringify({ scenarios: [{
        id: 'venue', objective: 'Confirm the venue',
        simulator: { opening_intent: 'Ask for the venue', scripted_opening: 'Which venue?',
          private_facts: { plannerOnly: 'PRIVATE_FACT_FIXTURE' } },
        execution: { max_user_turns: 1, channel: 'text' },
        evaluation: { severity: 'S1', threshold: 0.8, success_criteria: ['Confirms the venue'] },
      }] })),
      writeFile(module, runtimeSource()),
      writeFile(cascadeModule, runtimeSource('fixture-fallback')),
      writeFile(pinnedModule, runtimeSource('fixture-fallback', 'fixture')),
    ]);
    const campaignArgs = (binding, budget = '0.001') => ['scenario', 'demo', '--scenarios', scenarios, '--runtime', binding,
      '--planner', 'fixture-base', '--navigator', 'fixture-base', '--budget-usd', budget];
    const args = campaignArgs(module);
    const selections = [
      ['--model', 'fixture-base', '--judge', 'gpt-6-luna', '--calibrate',
        '--council-member', 'one=fixture-base', '--council-member', 'two=fixture-base'],
      ['--model', 'fixture-base', '--judge', 'fixture-base', '--calibrate',
        '--council-member', 'one=gpt-6-luna', '--council-member', 'two=fixture-base'],
    ];
    const campaigns = [...selections, ...selections, selections[0].map(model => model === 'fixture-base' ? 'fixture-fallback' : model)];
    for (const [index, selection] of campaigns.entries()) {
      const planPath = join(directory, `plan-${index}.json`);
      const cascade = index >= 2;
      const preview = invoke([...campaignArgs(cascade ? cascadeModule : module), ...selection, '--plan-out', planPath]);
      assert.equal(preview.status, 0, preview.stderr);
      const plan = await read(planPath);
      assert.deepEqual(plan.decisionsJudge, { model: 'gpt-6-luna', minimumConfidence: 0.85,
        ...(cascade ? { fallbackModel: 'fixture-fallback' } : {}) });
      assert.equal(plan.worstCaseRuntimeMicrousd, index === 4 ? 238 : cascade ? 234 : 182);
      assert.equal(plan.maxStageInvocations, cascade ? 18 : 14);
    }
    const underfunded = invoke([...campaignArgs(cascadeModule, '0.000233'), ...selections[0],
      '--execute', '--out', join(directory, 'underfunded-cascade')]);
    assert.equal(underfunded.status, 1);
    assert.match(underfunded.stderr, /require at least/);
    const pinnedPlanPath = join(directory, 'plan-pinned.json');
    const plannedPin = invoke([...campaignArgs(pinnedModule), ...selections[0], '--plan-out', pinnedPlanPath]);
    assert.equal(plannedPin.status, 0, plannedPin.stderr);
    const pinnedPlan = await read(pinnedPlanPath);
    assert.deepEqual(pinnedPlan.decisionsJudge, { model: 'gpt-6-luna', minimumConfidence: 0.85,
      fallbackModel: 'fixture-fallback', fallbackProvider: 'fixture' });
    assert.equal(pinnedPlan.seal.decisionsJudge.fallbackProvider, 'fixture');
    await writeFile(registryPath, JSON.stringify({ schema: 'open-evals-scenario-registry-v1',
      campaigns: [...campaigns.map((_, index) => ({ campaignId: index === 4 ? 'decisions-2' : `decisions-${index}`,
        plan: `plan-${index}.json`, runtime: index >= 2 ? 'cascade.mjs' : 'runtime.mjs', concurrency: 1 })),
      { campaignId: 'decisions-pinned', plan: 'plan-pinned.json', runtime: 'pinned-cascade.mjs', concurrency: 1 }] }));
    const drift = invoke(['system', 'campaign-list', '--scenario-registry', registryPath],
      { env: { FIXTURE_CHANGED_CONFIDENCE: 'yes' } });
    assert.equal(drift.status, 1);
    assert.match(drift.stderr, /differs from its compiled or bounded settings/);

    const scenarioRegistry = await loadScenarioRegistry(registryPath);
    const token = 'scenario-decisions-local-fixture-worker-token';
    const previousEnv = { PYTHONPATH: process.env.PYTHONPATH, OPEN_EVALS_PYTHON: process.env.OPEN_EVALS_PYTHON };
    if (distributionPin) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = join(root, 'python/open_evals_engine/src');
    process.env.OPEN_EVALS_PYTHON ??= 'python3.12';
    t.after(() => {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
    const installed = distributionPin ? await attestSystemEngine(distributionPin) : undefined;
    const server = createSystemWorker({ token, scenarioRegistry, scenarioArchives: true, engine: installed });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(done => server.close(done)));
    const origin = `http://127.0.0.1:${server.address().port}`;
    if (distributionPin) {
      const pinned = await read(distributionPin);
      const response = await fetch(origin + '/v1/capabilities', { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).distribution.wheelSha256, pinned.wheel_sha256);
    }
    const post = (body, path = '', collection = 'scenario-campaign-runs') => fetch(`${origin}/v1/${collection}${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    const archivePost = (body, path) => post(body, path, 'scenario-campaign-archives');

    const bindings = scenarioRegistry.list();
    const { campaignId: pinnedCampaign, bindingFingerprint: pinnedBinding } = bindings.find(binding => binding.campaignId === 'decisions-pinned');
    const pinnedRequest = { campaignId: pinnedCampaign, bindingFingerprint: pinnedBinding };
    const pinnedSource = await post(pinnedRequest);
    assert.equal(pinnedSource.status, 200, await pinnedSource.clone().text());
    const pinned = await pinnedSource.json();
    assert.equal(pinned.results[0].status, 'scored');
    const { fingerprint: _pinned, ...wrongProvider } = structuredClone(pinned);
    wrongProvider.events.find(event => event.type === 'scenario-decisions-fallback').reply.provider = 'other-fixture';
    assert.equal((await post({ ...wrongProvider, fingerprint: hash(wrongProvider) }, '/verify')).status, 422);
    const panel = ['one', 'two'].map(memberId => ({ memberId, provider: 'fixture', model: 'fixture-base' }));
    const policyPin = { scenarioId: 'venue', judge: { provider: 'open-evals-decisions-cascade', model: 'gpt-6-luna' },
      panel, qualificationFingerprint: 'a'.repeat(64) };
    assert.throws(() => studyCalibrationTargets([policyPin, {
      ...policyPin, stage: { kind: 'fallback', provider: 'other-fixture' },
    }], pinnedPlan), /differs from the approved provider/);
    const requestPath = join(directory, 'pinned-request.json');
    const deniedPath = join(directory, 'provider-drift.json');
    await writeFile(requestPath, JSON.stringify(pinnedRequest));
    const priorCalls = await readFile(join(directory, 'calls.log'), 'utf8');
    const denied = invoke(['scenario', 'run', '--scenario-registry', registryPath, '--file', requestPath,
      '--execute', '--out', deniedPath], { env: { FIXTURE_FALLBACK_PROVIDER: 'other-fixture' } });
    assert.ok([0, 3].includes(denied.status), denied.stderr);
    const deniedArchive = await read(deniedPath);
    assert.equal(deniedArchive.results[0].status, 'infrastructure_error');
    assert.ok(deniedArchive.events.some(event => event.type === 'scenario-decisions-receipt'));
    assert.ok(!deniedArchive.events.some(event => event.fallbackOf !== undefined));
    assert.equal((await readFile(join(directory, 'calls.log'), 'utf8')).slice(priorCalls.length), 'planner\ntarget\njudge\njudge\n');
    assert.equal((await post(deniedArchive, '/verify')).status, 200);
    // The registry may sort revisions by binding pin, so identify their plan bytes.
    const ordered = await Promise.all(campaigns.map(async (_, index) => {
      const plan = await read(join(directory, `plan-${index}.json`));
      return bindings.find(binding => binding.planSha256 === plan.sha256);
    }));
    let baseline, cascadeArchive, mainFallback, memberArchive;
    for (const [index, { campaignId, bindingFingerprint }] of ordered.slice(0, 4).entries()) {
      const cascade = index >= 2;
      const member = index % 2 === 1;
      const request = { campaignId, bindingFingerprint };
      const requestPath = join(directory, `request-${index}.json`);
      const outputPath = join(directory, `archive-${index}.json`);
      await writeFile(requestPath, JSON.stringify(request));
      const local = invoke(['scenario', 'run', '--scenario-registry', registryPath,
        '--file', requestPath, '--execute', '--out', outputPath]);
      assert.equal(local.status, 0, local.stderr);
      const remote = await post(request);
      assert.equal(remote.status, 200, await remote.clone().text());
      const worker = await remote.json();
      if (index === 0) baseline = worker;
      if (index === 3) memberArchive = worker;
      for (const record of [await read(outputPath), worker]) {
        assert.deepEqual(record.summary, { planned: 1, scored: 1, reservedMicrousd: cascade ? 208 : 182 });
        const decisions = record.events.filter(event => event.type === 'scenario-decisions-receipt');
        assert.equal(decisions.length, 4);
        const [first, ...repeat] = decisions;
        assert.equal(first.judgeRole, member ? 'one' : null);
        assert.ok(repeat.every(event => !Object.hasOwn(event, 'judgeRole')));
        const handoffs = record.events.filter(event => event.type === 'scenario-council-handoff');
        assert.equal(handoffs.length, 1);
        assert.deepEqual(handoffs[0].votes, record.events.find(event => event.stage === 'judge' && event.type === 'completed').council.votes);
        const abstentions = decisions.filter(({ receipt }) => receipt.selectedTurn === null);
        assert.equal(abstentions.length, cascade ? 2 : 0);
        assert.ok(decisions.every(({ receipt }) => receipt.inputTokens === 45));
        const fallbacks = record.events.filter(event => event.type === 'scenario-decisions-fallback');
        assert.deepEqual(fallbacks.map(event => event.fallbackOf), abstentions.map(({ receipt }) => receipt.requestId));
        assert.ok(fallbacks.every(event => event.reply.model === 'fixture-fallback' && event.reply.provider === 'fixture'));
        assert.equal(record.events.filter(event => event.type === 'judge-evidence-read').length, cascade ? 10 : 8);
        assert.equal(record.results[0].verdict.score, member || cascade ? 95 : 100);
        if (cascade) {
          const judge = record.events.find(event => event.type === 'completed' && event.stage === 'judge');
          const selected = member ? judge.council.votes[0] : judge;
          assert.equal(selected.provider, 'open-evals-decisions-cascade');
          assert.equal(selected.inputTokens, 55);
          const calibration = record.events.find(event => event.type === 'judge-calibration').calibration;
          assert.ok(calibration.sameJudge && calibration.stable);
        }
      }
      const replay = invoke(['system', 'verify', '-'], { input: JSON.stringify(worker) });
      assert.equal(replay.status, 0, replay.stderr);
      assert.deepEqual(await (await post(worker, '/verify')).json(), JSON.parse(replay.stdout));
      for (const edit of [
        event => { event.receipt.passProbability = 0.01; },
        event => { event.evidenceSha256 = '0'.repeat(64); },
      ]) {
        const { fingerprint: _original, ...changed } = structuredClone(worker);
        edit(changed.events.find(event => event.type === 'scenario-decisions-receipt' && event.receipt.selectedTurn === 2));
        const fingerprint = createHash('sha256').update(JSON.stringify(changed)).digest('hex');
        assert.equal((await post({ ...changed, fingerprint }, '/verify')).status, 422);
      }
      if (cascade) {
        const selector = { artifact: worker, fingerprint: worker.fingerprint, runId: worker.results[0].runId, group: 'venue' };
        const role = member ? { memberId: 'one' } : {};
        const primary = { kind: 'primary', ...role };
        const fallback = { kind: 'fallback', provider: 'fixture', ...role };
        const projections = [];
        for (const stage of [primary, fallback]) {
          const response = await post({ ...selector, stage }, '/calibration-case');
          assert.equal(response.status, 200, await response.clone().text());
          const projection = await response.json();
          const local = invoke(['system', 'campaign-calibration-case', '-', '--fingerprint', worker.fingerprint,
            '--run', selector.runId, '--group', selector.group, '--stage', stage.kind,
            ...(member ? ['--member', 'one'] : []), ...(stage.provider ? ['--fallback-provider', stage.provider] : [])],
          { input: JSON.stringify(worker) });
          assert.equal(local.status, 0, local.stderr);
          assert.deepEqual(JSON.parse(local.stdout), projection);
          projections.push(projection);
        }
        const [primaryCase, fallbackCase] = projections;
        assert.equal(primaryCase.observation.score, null);
        assert.equal(fallbackCase.observation.score, 1);
        assert.equal(fallbackCase.instrument.model, 'fixture-fallback');
        assert.equal(primaryCase.id, fallbackCase.id);
        assert.notEqual(primaryCase.source_sha256, fallbackCase.source_sha256);
        assert.notEqual(primaryCase.observation.request_id, fallbackCase.observation.request_id);
        assert.deepEqual(primaryCase.evidence, fallbackCase.evidence);
        assert.equal((await post({ ...selector, stage: { ...fallback, provider: 'different' } }, '/calibration-case')).status, 422);
        assert.equal((await post({ ...selector, stage: fallback, policy: true }, '/calibration-case')).status, 422);
        if (!member) {
          cascadeArchive = worker;
          mainFallback = fallbackCase;
        }
        for (const edit of [
          events => events.splice(events.findIndex(event => event.type === 'scenario-decisions-fallback'), 1),
          events => events.splice(events.findIndex(event => event.type === 'judge-evidence-read' && event.fallbackOf), 1),
          events => { events.find(event => event.type === 'scenario-decisions-fallback').reply.model = 'fixture-base'; },
          events => {
            const index = events.findIndex(event => event.type === 'scenario-decisions-receipt' && event.receipt.selectedTurn === 2);
            const primary = events[index].receipt;
            const reservation = events.find(event => event.type === 'scenario-runtime-reservation' && event.fallbackOf);
            events.splice(index + 1, 0, { ...reservation, fallbackOf: primary.requestId });
          },
        ]) {
          const { fingerprint: _original, ...changed } = structuredClone(worker);
          edit(changed.events);
          const fingerprint = createHash('sha256').update(JSON.stringify(changed)).digest('hex');
          assert.equal((await post({ ...changed, fingerprint }, '/verify')).status, 422);
        }
      }
      t.diagnostic(`Decisions ${member ? 'member' : 'adjudicator'} ${cascade ? 'cascade' : 'direct'} archive ${worker.fingerprint}`);
    }

    const fallback = { kind: 'fallback', provider: 'fixture' };
    const direct = join(directory, 'direct-cascade');
    const directRun = invoke([...campaignArgs(cascadeModule), ...selections[0], '--execute', '--out', direct],
      { env: { FIXTURE_DIRECT: 'yes' } });
    assert.equal(directRun.status, 0, directRun.stderr);
    const directPin = join(directory, 'direct-pin.json');
    assert.equal(invoke(['system', 'campaign-source-pin', direct, '--out', directPin]).status, 0);
    const directResult = invoke(['system', 'campaign-import', direct, '--source-pin', directPin]);
    assert.equal(directResult.status, 0, directResult.stderr);
    const directArchive = JSON.parse(directResult.stdout);
    const [directCase] = await read(join(direct, 'results.json'));
    const unused = await projectScenarioCalibrationCase(directArchive, {
      fingerprint: directArchive.fingerprint, runId: directCase.runId, group: 'coverage', stage: fallback,
    });
    assert.equal(unused.observation, null);
    assert.deepEqual(unused.instrument, mainFallback.instrument);
    const unusedResponse = await archivePost({ artifact: directArchive, fingerprint: directArchive.fingerprint,
      runId: directCase.runId, group: 'coverage', stage: fallback }, '/calibration-case');
    assert.equal(unusedResponse.status, 200, await unusedResponse.clone().text());
    assert.deepEqual(await unusedResponse.json(), unused);
    const directPrimary = await projectScenarioCalibrationCase(directArchive, {
      fingerprint: directArchive.fingerprint, runId: directCase.runId, group: 'coverage', stage: { kind: 'primary' },
    });
    assert.equal(directPrimary.observation.score, 1);
    const missing = qualify(unused.instrument, { missing: unused });
    assert.notEqual(missing.decision, 'pass');

    const policySelection = { fingerprint: cascadeArchive.fingerprint, runId: cascadeArchive.results[0].runId,
      group: 'policy', policy: true };
    const policy = await projectScenarioCalibrationCase(cascadeArchive, policySelection);
    const wholeProof = qualify(policy.instrument);
    const fallbackProof = qualify(mainFallback.instrument);
    const judge = { provider: 'open-evals-decisions-cascade', model: 'gpt-6-luna' };
    const calibrationPin = { scenarioId: 'venue', judge, panel };
    const studyPlan = {
      schema: 'open-evals-scenario-study-plan-v2',
      baseline: { campaignId: 'decisions-2', bindingFingerprint: ordered[2].bindingFingerprint, executionId: crypto.randomUUID() },
      candidate: { campaignId: 'decisions-2', bindingFingerprint: ordered[4].bindingFingerprint, executionId: crypto.randomUUID() },
      variants: [{ id: 'venue', baseline: 'fixture-base', candidate: 'fixture-fallback' }],
      minimumCandidatePassRate: 100, maximumCaseScoreDrop: 0,
      maximumStageInvocations: 36, maximumExternalInvocations: 0, maximumReservationMicrousd: 2000,
      calibration: [{ ...calibrationPin, qualificationFingerprint: wholeProof.fingerprint },
        { ...calibrationPin, stage: fallback, qualificationFingerprint: fallbackProof.fingerprint }],
    };
    const studyPost = (body, operation) => post(body, '/studies/' + operation);
    const approvalReply = await studyPost(studyPlan, 'plan');
    assert.equal(approvalReply.status, 200, await approvalReply.clone().text());
    const approval = await approvalReply.json();
    const evidence = { [wholeProof.fingerprint]: JSON.stringify(wholeProof), [fallbackProof.fingerprint]: JSON.stringify(fallbackProof) };
    const qualification = { plan: approval.plan, expectedPlanFingerprint: approval.planFingerprint, calibration: evidence };
    const beforeRejected = await readFile(join(directory, 'calls.log'), 'utf8');
    const absent = await studyPost({ ...qualification, calibration: { [wholeProof.fingerprint]: evidence[wholeProof.fingerprint] } }, 'run');
    assert.equal(absent.status, 409);
    assert.equal((await absent.json()).error, 'scenario_study_calibration_not_passed');
    const insufficient = { ...studyPlan, calibration: [studyPlan.calibration[0], { ...studyPlan.calibration[1],
      qualificationFingerprint: missing.fingerprint }] };
    const noCoverage = await studyPost({ plan: insufficient, expectedPlanFingerprint: stableHash(insufficient, 64),
      calibration: { [wholeProof.fingerprint]: evidence[wholeProof.fingerprint], [missing.fingerprint]: JSON.stringify(missing) } }, 'run');
    assert.equal(noCoverage.status, 409);
    assert.equal(await readFile(join(directory, 'calls.log'), 'utf8'), beforeRejected);
    const run = await studyPost(qualification, 'run');
    assert.equal(run.status, 200, await run.clone().text());
    const study = await run.json();
    assert.equal(study.decision, 'pass');
    assert.deepEqual(study.calibration, studyPlan.calibration.map(({ scenarioId, stage, qualificationFingerprint }) =>
      ({ scenarioId, ...(stage ? { stage } : {}), qualificationFingerprint, decision: 'pass' })));
    const verify = { record: study, expectedPlanFingerprint: approval.planFingerprint, expectedRecordFingerprint: study.fingerprint,
      calibration: evidence };
    const freed = await studyPost(verify, 'verify');
    assert.equal(freed.status, 200, await freed.clone().text());
    assert.equal((await freed.json()).verified, true);

    const compareInput = (baseline, candidate) => {
      const model = archive => (archive.plan ?? JSON.parse(archive.sources.plan)).targetModels[0];
      const variants = [{ id: 'venue', baseline: model(baseline), candidate: model(candidate) }];
      const { plan, planFingerprint } = scenarioComparisonOperations.plan({
        schema: 'open-evals-scenario-campaign-comparison-plan-v1', target: 'decisions-receipts',
        baselineFingerprint: baseline.fingerprint, candidateFingerprint: candidate.fingerprint,
        variants, minimumCandidatePassRate: 100, maximumCaseScoreDrop: 0,
      });
      return { plan, expectedPlanFingerprint: planFingerprint, sources: { baseline, candidate } };
    };
    const rejectReusedStageReceipt = async (baseline, original, rewrite) => {
      const { fingerprint: _original, ...body } = structuredClone(original);
      rewrite(body.events);
      const candidate = { ...body, fingerprint: hash(body) };
      assert.equal((await post(candidate, '/verify')).status, 200);
      const input = compareInput(baseline, candidate);
      await assert.rejects(scenarioComparisonOperations.compare(input), /reuses execution or judge receipts/);
      assert.equal((await post(input, '/comparisons/compare')).status, 422);
      const local = invoke(['system', 'campaign-comparison-compare', '-'], { input: JSON.stringify(input) });
      assert.notEqual(local.status, 0);
      assert.equal(local.stderr.trim(), 'invalid_scenario_campaign_comparison');
      return candidate;
    };
    const independent = compareInput(study.sources.baseline, study.sources.candidate);
    assert.equal((await scenarioComparisonOperations.compare(independent)).decision, 'pass');
    assert.equal((await scenarioComparisonOperations.compare(compareInput(cascadeArchive, directArchive))).decision, 'pass');
    const responses = archive => archive.events.filter(event => event.type === 'scenario-decisions-fallback');
    for (const indices of [[0, 1], [1]]) {
      const { fingerprint: _original, ...body } = structuredClone(study.sources.candidate);
      for (const index of indices) responses(body)[index].reply.provider = 'other-fixture';
      const candidate = { ...body, fingerprint: hash(body) };
      assert.equal((await post(candidate, '/verify')).status, 200);
      const input = compareInput(study.sources.baseline, candidate);
      await assert.rejects(scenarioComparisonOperations.compare(input), /fallback provider differs/);
      assert.equal((await post(input, '/comparisons/compare')).status, 422);
      const staged = await studyPost({ ...qualification, sources: { baseline: study.sources.baseline, candidate } }, 'collect');
      assert.equal(staged.status, 422);
    }
    let reusedCandidate;
    for (const index of [0, 1]) {
      const observed = responses(study.sources.baseline)[index].reply.requestId;
      const candidate = await rejectReusedStageReceipt(study.sources.baseline, study.sources.candidate, events => {
        events.filter(event => event.type === 'scenario-decisions-fallback')[index].reply.requestId = observed;
      });
      const reused = await studyPost({ ...qualification, sources: { baseline: study.sources.baseline, candidate } }, 'collect');
      assert.equal(reused.status, 422);
      if (index === 0) reusedCandidate = candidate;
    }
    const repeatedVote = study.sources.baseline.events.find(event => event.type === 'judge-calibration').calibration.trials[0].council.votes[0];
    await rejectReusedStageReceipt(study.sources.baseline, study.sources.candidate, events => {
      const trial = events.find(event => event.type === 'judge-calibration').calibration.trials[0];
      const { fingerprint: _original, ...council } = trial.council;
      council.votes[0].requestId = repeatedVote.requestId;
      trial.council = { ...council, fingerprint: hash(council) };
    });
    const overlapCase = await projectScenarioCalibrationCase(study.sources.baseline, {
      ...policySelection, fingerprint: study.sources.baseline.fingerprint, runId: study.sources.baseline.results[0].runId,
      policy: false, stage: fallback,
    });
    const overlap = qualify(mainFallback.instrument, { overlap: overlapCase.source_sha256 });
    const leaked = { ...studyPlan, calibration: [studyPlan.calibration[0],
      { ...studyPlan.calibration[1], qualificationFingerprint: overlap.fingerprint }] };
    assert.equal((await studyPost({ plan: leaked, expectedPlanFingerprint: stableHash(leaked, 64), sources: study.sources,
      calibration: { [wholeProof.fingerprint]: evidence[wholeProof.fingerprint], [overlap.fingerprint]: JSON.stringify(overlap) } }, 'collect')).status, 422);

    const target = study.plan.baseline.campaignId;
    const paths = { paths: ['campaigns/venue.json'], prefixes: [] };
    const empty = { paths: [], prefixes: [] };
    const impactRecord = engine('change-impact-project', { schema: 'open-evals-change-impact-request-v1',
      changed_paths: paths.paths, policy: { behavior: paths, instrument: empty, static: empty,
        model_routes: [{ match: paths, targets: [target] }], calibration_routes: [] } });
    const impact = { record: impactRecord, expected_request_fingerprint: impactRecord.request_fingerprint };
    const releasePlan = engine('release-evidence-plan', { schema: 'open-evals-release-evidence-request-v2',
      impact, calibration_plans: {}, comparison_plans: { [target]: { kind: 'scenario-study', plan_fingerprint: study.planFingerprint } } });
    const releaseEvidence = { ...releasePlan, impact, calibrations: {}, comparisons: { [target]: {
      record: study, expected_plan_fingerprint: study.planFingerprint,
      expected_record_fingerprint: study.fingerprint, calibration: evidence,
    } } };
    const verifier = ['--system-verifier', cli];
    const release = engine('release-evidence-check', releaseEvidence, 0, verifier);
    assert.equal(release.decision, 'pass');
    const reseal = ({ fingerprint: _original, ...record }, updates) => {
      const body = { ...record, ...updates };
      return { ...body, fingerprint: stableHash(body, 64) };
    };
    const reusedPlan = scenarioComparisonOperations.plan({
      ...study.comparison.plan, candidateFingerprint: reusedCandidate.fingerprint,
    });
    const reusedStudy = reseal(study, {
      comparison: reseal(study.comparison, reusedPlan),
      sources: { ...study.sources, candidate: reusedCandidate },
    });
    const reusedEvidence = structuredClone(releaseEvidence);
    reusedEvidence.comparisons[target].record = reusedStudy;
    reusedEvidence.comparisons[target].expected_record_fingerprint = reusedStudy.fingerprint;
    assert.match(engine('release-evidence-check', reusedEvidence, 2, verifier), /release_evidence_system_replay_mismatch/);
    const noStage = structuredClone(releaseEvidence);
    delete noStage.comparisons[target].calibration[fallbackProof.fingerprint];
    assert.match(engine('release-evidence-check', noStage, 2, verifier), /release_evidence_system_replay_mismatch/);
    const receipt = { stageQualification: fallbackProof.fingerprint, unavailableCoverage: missing.decision,
      studyFingerprint: study.fingerprint, studyDecision: study.decision, releaseFingerprint: release.fingerprint,
      ...(distributionPin ? { wheelSha256: (await read(distributionPin)).wheel_sha256 } : {}) };
    t.diagnostic(JSON.stringify(receipt));
    const output = process.env.OPEN_EVALS_TEST_SCENARIO_STAGE_EVIDENCE;
    if (output) {
      for (const [name, value] of Object.entries({ 'fallback-case': mainFallback, 'unused-fallback-case': unused,
        'unavailable-qualification': missing, 'study-replay': verify, 'release-request': releaseEvidence, 'release-report': release, receipt })) {
        await writeFile(join(output, name + '.json'), JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
      }
    }

    const changedConfidence = join(directory, 'changed-confidence');
    const rerun = invoke([...args, ...selections[0], '--execute', '--out', changedConfidence],
      { env: { FIXTURE_CHANGED_CONFIDENCE: 'yes' } });
    assert.equal(rerun.status, 0, rerun.stderr);
    const pin = join(directory, 'source-pin.json');
    assert.equal(invoke(['system', 'campaign-source-pin', changedConfidence, '--out', pin]).status, 0);
    const imported = invoke(['system', 'campaign-import', changedConfidence, '--source-pin', pin]);
    assert.equal(imported.status, 0, imported.stderr);
    const candidate = JSON.parse(imported.stdout);
    const [candidateResult] = await read(join(changedConfidence, 'results.json'));
    const observations = await Promise.all([
      projectScenarioCalibrationCase(baseline, { fingerprint: baseline.fingerprint, runId: baseline.results[0].runId, group: 'venue' }),
      projectScenarioCalibrationCase(candidate, { fingerprint: candidate.fingerprint, runId: candidateResult.runId, group: 'venue' }),
    ]);
    assert.equal(observations[0].observation.score, observations[1].observation.score);
    assert.notEqual(observations[0].instrument.prompt_sha256, observations[1].instrument.prompt_sha256);
    const { plan, planFingerprint } = scenarioComparisonOperations.plan({
      schema: 'open-evals-scenario-campaign-comparison-plan-v1', target: 'venue',
      baselineFingerprint: baseline.fingerprint, candidateFingerprint: candidate.fingerprint,
      variants: [{ id: 'venue', baseline: 'fixture-base', candidate: 'fixture-base' }],
      minimumCandidatePassRate: 100, maximumCaseScoreDrop: 0,
    });
    await assert.rejects(scenarioComparisonOperations.compare({
      plan, expectedPlanFingerprint: planFingerprint, sources: { baseline, candidate },
    }), /instrument differs/);

    const readFailedStage = async (source, runId) => {
      const pin = source + '-pin.json';
      const seal = invoke(['system', 'campaign-source-pin', source, '--out', pin]);
      assert.equal(seal.status, 0, seal.stderr);
      const imported = invoke(['system', 'campaign-import', source, '--source-pin', pin]);
      assert.equal(imported.status, 0, imported.stderr);
      const archive = JSON.parse(imported.stdout);
      const selection = { fingerprint: archive.fingerprint, runId, group: 'coverage' };
      const select = (stage, extra = []) => invoke(['system', 'campaign-calibration-case', '-', '--fingerprint',
        archive.fingerprint, '--run', runId, '--group', selection.group, '--stage', stage, ...extra], { input: imported.stdout });
      const result = select('primary');
      assert.equal(result.status, 0, result.stderr);
      const primary = JSON.parse(result.stdout);
      assert.deepEqual(await projectScenarioCalibrationReview(archive, selection), { id: primary.id, evidence: primary.evidence });
      const archivedCase = await archivePost({ artifact: archive, ...selection, stage: { kind: 'primary' } }, '/calibration-case');
      assert.equal(archivedCase.status, 200, await archivedCase.clone().text());
      assert.deepEqual(await archivedCase.json(), primary);
      const archivedReview = await archivePost({ artifact: archive, fingerprint: archive.fingerprint, runId }, '/calibration-review');
      assert.equal(archivedReview.status, 200, await archivedReview.clone().text());
      assert.deepEqual(await archivedReview.json(), { id: primary.id, evidence: primary.evidence });
      const blind = engine('calibration-review-view', primary);
      assert.deepEqual(Object.keys(blind).sort(), ['evidence', 'evidence_sha256', 'id', 'schema']);
      assert.doesNotMatch(JSON.stringify(blind), /PRIVATE_FACT_FIXTURE|openai-decisions|receipt:/);
      await assert.rejects(projectScenarioCalibrationCase(archive, selection), /no recorded grade/);
      return { archive, selection, primary, select };
    };
    let abstentionProof;
    for (const [flag, status] of [['FIXTURE_ABSTAIN', 'infrastructure_error'], ['FIXTURE_FAIL', 'scored']]) {
      const destination = join(directory, flag);
      const run = invoke([...args, '--model', 'fixture-base', '--judge', 'gpt-6-luna', '--execute', '--out', destination],
        { env: { [flag]: 'yes' } });
      assert.equal(run.status, flag === 'FIXTURE_ABSTAIN' ? 3 : 0, run.stderr);
      const [result] = await read(join(destination, 'results.json'));
      assert.equal(result.status, status);
      if (status === 'scored') assert.equal(result.verdict.score, 0);
      else {
        const journal = (await readFile(join(destination, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
        const { receipt } = journal.find(event => event.type === 'scenario-decisions-receipt');
        assert.equal(receipt.selectedTurn, null);
        assert.ok(!Object.hasOwn(result, 'verdict'));
        const { archive, selection, primary, select } = await readFailedStage(destination, result.runId);
        assert.deepEqual(primary.observation, { request_id: `receipt:${hash(['openai-decisions', receipt.requestId])}`, score: null });
        const qualification = qualify(primary.instrument, { missing: primary });
        assert.equal(qualification.decision, 'inconclusive');
        abstentionProof = { scenario: primary.id, archiveFingerprint: archive.fingerprint,
          observation: primary.observation, qualificationFingerprint: qualification.fingerprint, decision: qualification.decision };
        assert.notEqual(select('fallback', ['--fallback-provider', 'fixture']).status, 0);
        for (const [type, error, edit] of [
          ['invoked', /no verified judge failure/, event => { event.input.objective = 'Different objective'; }],
          ['scenario-decisions-receipt', /differs from the pinned judge evidence/, event => { event.evidenceSha256 = '0'.repeat(64); }],
        ]) {
          const changed = structuredClone(journal);
          edit(changed.find(event => event.type === type && (type !== 'invoked' || event.stage === 'judge')));
          const source = { ...archive.sources, journal: changed.map(event => JSON.stringify(event)).join('\n') + '\n' };
          const pinned = await importScenarioCliArchive(fingerprintScenarioCliArchive(source), source);
          await assert.rejects(projectScenarioCalibrationCase(pinned, { ...selection, fingerprint: pinned.fingerprint,
            stage: { kind: 'primary' } }), error);
        }
        t.diagnostic(`Failed primary Decisions coverage case ${primary.id}`);
      }
    }
    const invalidStage = invoke([...args, '--model', 'gpt-6-luna', '--judge', 'fixture-base']);
    assert.equal(invalidStage.status, 1);
    assert.match(invalidStage.stderr, /only for scenario judging/);
    const refused = join(directory, 'refused-cascade');
    const malformed = invoke([...campaignArgs(cascadeModule), '--model', 'fixture-base', '--judge', 'gpt-6-luna',
      '--execute', '--out', refused], { env: { FIXTURE_REFUSE: 'yes' } });
    assert.equal(malformed.status, 3, malformed.stderr);
    const refusedEvents = (await readFile(join(refused, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(!refusedEvents.some(event => event.fallbackOf || event.type === 'scenario-decisions-fallback'));
    const [refusedResult] = await read(join(refused, 'results.json'));
    assert.equal((await readFailedStage(refused, refusedResult.runId)).primary.observation, null);

    const singleCascade = [...campaignArgs(cascadeModule), '--model', 'fixture-base', '--judge', 'gpt-6-luna', '--execute'];
    const early = join(directory, 'failed-target');
    const targetFailure = invoke([...singleCascade, '--out', early], { env: { FIXTURE_TARGET_FAILURE: 'yes' } });
    assert.equal(targetFailure.status, 3, targetFailure.stderr);
    const earlyPin = early + '-pin.json';
    assert.equal(invoke(['system', 'campaign-source-pin', early, '--out', earlyPin]).status, 0);
    const earlyImport = invoke(['system', 'campaign-import', early, '--source-pin', earlyPin]);
    assert.equal(earlyImport.status, 0, earlyImport.stderr);
    const earlyArchive = JSON.parse(earlyImport.stdout);
    const [earlyResult] = await read(join(early, 'results.json'));
    const earlySelection = { fingerprint: earlyArchive.fingerprint, runId: earlyResult.runId };
    await assert.rejects(projectScenarioCalibrationReview(earlyArchive, earlySelection), /no verified judge failure/);
    assert.equal((await archivePost({ artifact: earlyArchive, ...earlySelection }, '/calibration-review')).status, 422);
    await assert.rejects(projectScenarioCalibrationCase(earlyArchive, { ...earlySelection, group: 'coverage',
      stage: { kind: 'primary' } }), /no verified judge failure/);

    const failedDir = join(directory, 'failed-fallback');
    const failure = invoke([...singleCascade, '--out', failedDir], { env: { FIXTURE_FALLBACK_FAILURE: 'yes' } });
    assert.equal(failure.status, 3, failure.stderr);
    const firstAttempt = (await readFile(join(failedDir, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(firstAttempt.some(event => event.type === 'scenario-runtime-reservation' && event.fallbackOf));
    assert.ok(!firstAttempt.some(event => event.type === 'scenario-decisions-fallback'));
    const [failedResult] = await read(join(failedDir, 'results.json'));
    const failedStage = await readFailedStage(failedDir, failedResult.runId);
    assert.equal(failedStage.primary.observation.score, null);
    const failedFallback = failedStage.select('fallback', ['--fallback-provider', 'fixture']);
    assert.equal(failedFallback.status, 0, failedFallback.stderr);
    assert.equal(JSON.parse(failedFallback.stdout).observation, null);
    const resumedDir = join(directory, 'resumed-fallback');
    const resumed = invoke([...singleCascade, '--resume-from', failedDir, '--out', resumedDir]);
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(JSON.parse(resumed.stdout).previouslyCommittedMicrousd, 54);
    const recoveryPin = join(directory, 'recovery-pin.json');
    assert.equal(invoke(['system', 'campaign-source-pin', resumedDir, '--out', recoveryPin]).status, 0);
    const recovery = invoke(['system', 'campaign-import', resumedDir, '--source-pin', recoveryPin]);
    assert.equal(recovery.status, 0, recovery.stderr);
    const verified = invoke(['system', 'verify', '-'], { input: recovery.stdout });
    assert.equal(verified.status, 0, verified.stderr);
    assert.equal(JSON.parse(verified.stdout).reservedMicrousd, 108);
    const recovered = JSON.parse(recovery.stdout);
    await assert.rejects(projectScenarioCalibrationReview(recovered, { fingerprint: recovered.fingerprint, runId: failedResult.runId }),
      /unavailable/);

    const failedCouncilPath = join(directory, 'failed-council.json');
    const failedCouncilRun = invoke(['scenario', 'run', '--scenario-registry', registryPath, '--file',
      join(directory, 'request-3.json'), '--execute', '--out', failedCouncilPath], { env: { FIXTURE_FALLBACK_FAILURE: 'yes' } });
    assert.ok([0, 3].includes(failedCouncilRun.status), failedCouncilRun.stderr);
    const failedCouncil = await read(failedCouncilPath);
    const [failedVote] = failedCouncil.results;
    assert.equal(failedVote.status, 'infrastructure_error');
    const voteSelection = { artifact: failedCouncil, fingerprint: failedCouncil.fingerprint, runId: failedVote.runId,
      group: 'coverage', stage: { kind: 'primary', memberId: 'one' } };
    const voteResponse = await post(voteSelection, '/calibration-case');
    assert.equal(voteResponse.status, 200, await voteResponse.clone().text());
    const vote = await voteResponse.json();
    assert.equal(vote.observation.score, null);
    const archivedVote = await projectScenarioCalibrationCase(memberArchive, { ...voteSelection,
      fingerprint: memberArchive.fingerprint, runId: memberArchive.results[0].runId });
    assert.deepEqual(vote.instrument, archivedVote.instrument);

    const failedAdjudicatorPath = join(directory, 'failed-adjudicator.json');
    const failedAdjudicatorRun = invoke(['scenario', 'run', '--scenario-registry', registryPath, '--file',
      join(directory, 'request-2.json'), '--execute', '--out', failedAdjudicatorPath], { env: { FIXTURE_FALLBACK_FAILURE: 'yes' } });
    assert.ok([0, 3].includes(failedAdjudicatorRun.status), failedAdjudicatorRun.stderr);
    const failedAdjudicator = await read(failedAdjudicatorPath);
    assert.equal(failedAdjudicator.results[0].status, 'infrastructure_error');
    const adjudicatorSelection = { artifact: failedAdjudicator, fingerprint: failedAdjudicator.fingerprint,
      runId: failedAdjudicator.results[0].runId, group: 'coverage', stage: { kind: 'primary' } };
    const adjudicatorResponse = await post(adjudicatorSelection, '/calibration-case');
    assert.equal(adjudicatorResponse.status, 200, await adjudicatorResponse.clone().text());
    const adjudicator = await adjudicatorResponse.json();
    const adjudicatorReceipt = failedAdjudicator.events.find(event => event.type === 'scenario-decisions-receipt' && event.judgeRole === null);
    const recordedAdjudicator = cascadeArchive.events.find(event => event.type === 'scenario-decisions-receipt' && event.judgeRole === null);
    const recordedHandoff = cascadeArchive.events.find(event => event.type === 'scenario-council-handoff');
    assert.deepEqual((await scenarioComparisonOperations.compare(compareInput(cascadeArchive, failedAdjudicator))).report.reasons,
      ['unscored_scenario_cases']);
    await rejectReusedStageReceipt(cascadeArchive, failedAdjudicator, events => {
      const primary = events.find(event => event.type === 'scenario-decisions-receipt' && event.judgeRole === null);
      const previous = primary.receipt.requestId;
      primary.receipt.requestId = recordedAdjudicator.receipt.requestId;
      for (const event of events) {
        if (event.fallbackOf === previous) event.fallbackOf = primary.receipt.requestId;
      }
    });
    await rejectReusedStageReceipt(cascadeArchive, failedAdjudicator, events => {
      events.find(event => event.type === 'scenario-council-handoff').votes[0].requestId = recordedHandoff.votes[0].requestId;
    });
    assert.deepEqual(adjudicator.observation, { request_id: `receipt:${hash(['openai-decisions', adjudicatorReceipt.receipt.requestId])}`, score: null });
    const adjudicatorFallback = await post({ ...adjudicatorSelection, stage: fallback }, '/calibration-case');
    assert.equal(adjudicatorFallback.status, 200, await adjudicatorFallback.clone().text());
    const fallbackProjection = await adjudicatorFallback.json();
    assert.equal(fallbackProjection.observation, null);
    assert.deepEqual(fallbackProjection.instrument, mainFallback.instrument);
    const blindAdjudication = await projectScenarioCalibrationReview(failedAdjudicator, adjudicatorSelection);
    assert.deepEqual(blindAdjudication.evidence, adjudicator.evidence);
    assert.doesNotMatch(JSON.stringify(blindAdjudication), /memberId|rationale|fixture-base|receipt:/);
    for (const edit of [
      events => { events.find(event => event.type === 'scenario-council-handoff').votes[0].verdict.score -= 1; },
      events => { events.splice(events.findIndex(event => event.type === 'scenario-council-handoff'), 1); },
      events => { events.find(event => event.type === 'scenario-decisions-receipt').judgeRole = 'one'; },
    ]) {
      const { fingerprint: _original, ...changed } = structuredClone(failedAdjudicator);
      edit(changed.events);
      const fingerprint = hash(changed);
      assert.equal((await post({ ...changed, fingerprint }, '/verify')).status, 422);
    }
    const { fingerprint: _original, ...legacy } = structuredClone(failedAdjudicator);
    legacy.events = legacy.events.filter(event => event.type !== 'scenario-council-handoff');
    for (const event of legacy.events) delete event.judgeRole;
    const legacyFingerprint = hash(legacy);
    assert.equal((await post({ ...legacy, fingerprint: legacyFingerprint }, '/verify')).status, 200);
    await assert.rejects(projectScenarioCalibrationCase({ ...legacy, fingerprint: legacyFingerprint },
      { ...adjudicatorSelection, fingerprint: legacyFingerprint }), /no verified council handoff/);

    const shared = join(directory, 'shared-model-council');
    const sharedRun = invoke([...singleCascade, '--council-member', 'one=gpt-6-luna', '--council-member', 'two=gpt-6-luna', '--out', shared],
      { env: { FIXTURE_ADJUDICATOR_ONLY: 'yes', FIXTURE_FALLBACK_FAILURE: 'yes' } });
    assert.equal(sharedRun.status, 3, sharedRun.stderr);
    const [sharedResult] = await read(join(shared, 'results.json'));
    const sharedStages = await readFailedStage(shared, sharedResult.runId);
    const sharedVotes = Object.fromEntries(['one', 'two'].map(member => {
      const selected = sharedStages.select('primary', ['--member', member]);
      assert.equal(selected.status, 0, selected.stderr);
      return [member, JSON.parse(selected.stdout)];
    }));
    const sharedJournal = (await readFile(join(shared, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    for (const [member, projection] of Object.entries(sharedVotes)) {
      const original = sharedJournal.find(event => event.type === 'scenario-decisions-receipt' && event.judgeRole === member);
      assert.deepEqual(projection.observation, { request_id: `receipt:${hash(['openai-decisions', original.receipt.requestId])}`, score: 1 });
      assert.deepEqual(projection.evidence, sharedStages.primary.evidence);
    }
    assert.notEqual(sharedVotes.one.observation.request_id, sharedVotes.two.observation.request_id);
    assert.notEqual(sharedVotes.one.instrument.prompt_sha256, sharedVotes.two.instrument.prompt_sha256);
    assert.equal(sharedStages.primary.observation.score, null);

    const failedCouncilStage = { ...fallback, memberId: 'one' };
    const failedCouncilSource = scenarioCalibrationIdentity(failedCouncil.fingerprint, failedVote.runId, 'one', failedCouncilStage);
    const panelForFailed = [{ memberId: 'one', provider: 'open-evals-decisions-cascade', model: 'gpt-6-luna' },
      { memberId: 'two', provider: 'fixture', model: 'fixture-base' }];
    const judgeForFailed = { provider: 'fixture', model: 'fixture-base' };
    const failedTargets = studyCalibrationTargets([
      { scenarioId: 'venue', judge: judgeForFailed, panel: panelForFailed, qualificationFingerprint: '0'.repeat(64) },
      { scenarioId: 'venue', judge: judgeForFailed, panel: panelForFailed, stage: failedCouncilStage },
    ], failedCouncil.plan);
    const fallbackTarget = failedTargets[1];
    const leakedFallback = qualify(fallbackTarget.instrument, { overlap: failedCouncilSource.source_sha256 });
    fallbackTarget.pin.qualificationFingerprint = leakedFallback.fingerprint;
    await assert.rejects(verifyStudyCalibration([fallbackTarget, failedTargets[0]],
      { [leakedFallback.fingerprint]: JSON.stringify(leakedFallback) }, {}, { baseline: failedCouncil }), /overlap/);
    const failedStageCase = await projectScenarioCalibrationCase(failedCouncil, {
      fingerprint: failedCouncil.fingerprint, runId: failedVote.runId, group: 'failed-council', stage: failedCouncilStage,
    });
    const { evidence_sha256: failedEvidence } = engine('calibration-review-view', failedStageCase);
    const reusedView = qualify(fallbackTarget.instrument, { overlapEvidence: failedEvidence });
    fallbackTarget.pin.qualificationFingerprint = reusedView.fingerprint;
    await assert.rejects(verifyStudyCalibration([fallbackTarget, failedTargets[0]],
      { [reusedView.fingerprint]: JSON.stringify(reusedView) }, {}, { baseline: failedCouncil }), /overlap/);
    const failureCoverage = { abstention: abstentionProof, refusedPrimary: null,
      failedFallback: JSON.parse(failedFallback.stdout).observation, failedVoter: vote.observation,
      earlierTargetFailureRejected: true, supersededRunRejected: true, adjudicatorWithoutHandoffRejected: true,
      overlapWithFailedCaseRejected: true, adjudicatorPrimary: adjudicator.observation, adjudicatorFallback: fallbackProjection.observation,
      sameModelVoters: Object.fromEntries(Object.entries(sharedVotes).map(([id, { observation }]) => [id, observation])),
      rehashedHandoffControlsRejected: 3 };
    t.diagnostic(JSON.stringify(failureCoverage));
    if (output) await writeFile(join(output, 'failure-coverage.json'), JSON.stringify(failureCoverage, null, 2) + '\n',
      { flag: 'wx', mode: 0o600 });
  });

test('Decisions scenario checks its input estimate and verifies reported usage', async () => {
  const { openAIDecisionsScenarioModule } = await import(adapter);
  const base = { scenarioRuntime() { throw new Error('Unexpected base call'); }, scenarioCallReservations: {} };
  let dispatches = 0;
  const { scenarioRuntime } = openAIDecisionsScenarioModule(base, {
    minimumConfidence: 0.85, reservationMicrousd: 23, tokenCeilings: { input: 4096, output: 128 },
    loadClient: () => ({
      key: 'fixture-only-key',
      async transport() {
        dispatches++;
        return Response.json({ model: 'gpt-6-luna', usage: { input_tokens: 1, output_tokens: 129 },
          answers: [{ name: 'all_criteria_met', type: 'predicate', probability: 0.98 },
            { name: 'supporting_turn', type: 'choice', choice: 'assistant_turn_2', confidence: 0.98 }] },
        { headers: { 'x-request-id': 'above-output-ceiling' } });
      },
    }),
  });
  const runtime = scenarioRuntime({ model: 'gpt-6-luna' });
  const input = { objective: 'Confirm the venue', rubric: { success_criteria: ['Provides the venue'] },
    transcript: [{ role: 'user', content: 'Which venue?' }, { role: 'assistant', content: 'North Hall' }] };
  const request = { role: 'judge', input, tools: [], reservationMicrousd: 23, signal: AbortSignal.timeout(5000) };
  await assert.rejects(runtime.call({ ...request, input: { ...input, objective: 'x'.repeat(3000) } }), /input exceeds/);
  assert.equal(dispatches, 0);
  await assert.rejects(runtime.call(request), /response exceeds/);
  assert.equal(dispatches, 1);
});
