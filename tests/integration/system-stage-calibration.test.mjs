import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSystemWorker } from '../../apps/cli/src/system/server.mjs';
import { collectSystemStudy, readSystemPlan, readSystemStudyPlan, systemBindingReference } from '../../packages/core/src/system-run.ts';

const token = 'fixture-stage-calibration-token-0001';
const runs = '/v1/system-runs';
const suites = '/v1/system-suite-comparisons';
const python = process.env.OPEN_EVALS_TEST_PYTHON ?? 'python3.12';
const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
const digest = value => createHash('sha256').update(value).digest('hex');
const decision = { adapter: 'decisions-fixture', provider: 'openai-decisions',
  model: 'fixture-decision', minimumConfidence: 0.9 };
const scoring = { adapter: 'score-fixture', provider: 'openai', model: 'fixture-score' };
const checkId = 'quality';

function fitQualification(instrument, name, threshold, env, { split, source } = {}) {
  const row = (index, pass) => {
    const id = `${name}-label-${index}`;
    const evidence_sha256 = digest(id);
    return { id, group: id, evidence_sha256, source_sha256: digest(id + ':source'), instrument,
      prediction: { ...instrument, evidence_sha256, request_id: id, score: Number(pass) },
      reviews: [1, 2].map(reviewer => ({ id: `${id}-review-${reviewer}`, reviewer: 'reviewer-' + reviewer,
        role: 'primary', label: pass ? 'pass' : 'fail', score: Number(pass), critical_failure: false, evidence_sha256 })) };
  };
  const fitRows = [row(1, true), row(2, false)];
  const holdout_rows = [row(3, true), row(4, false)];
  const engine = (command, input) => {
    const result = spawnSync(python, ['-P', '-B', '-m', 'open_evals_engine', command, '-'],
      { env, input: JSON.stringify(input), encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr || result.error);
    return JSON.parse(result.stdout);
  };
  if (source) {
    const view = engine('calibration-review-view', source);
    const selected = split === 'fit' ? fitRows[0] : holdout_rows[0];
    Object.assign(selected, { id: source.id, source_sha256: source.source_sha256, evidence_sha256: view.evidence_sha256 });
    selected.prediction.evidence_sha256 = view.evidence_sha256;
    for (const receipt of selected.reviews) receipt.evidence_sha256 = view.evidence_sha256;
  }
  const fit = engine('calibration-fit', { schema: 'open-evals-judge-calibration-plan-v2', instrument,
    calibration_rows: fitRows,
    holdout_manifest: holdout_rows.map(({ id, group, evidence_sha256, source_sha256 }) =>
      ({ id, group, evidence_sha256, source_sha256 })),
    policy: { thresholds: [threshold], minimum_labels_per_class: 1, minimum_class_coverage: 1,
      minimum_reference_coverage: 1, agreement_tolerance: 0, maximum_false_positive_rate: 0, maximum_false_negative_rate: 0 },
  });
  const qualification = engine('calibration-qualify', { fit, fit_fingerprint: fit.fingerprint, holdout_rows });
  assert.equal(qualification.decision, 'pass');
  return qualification;
}

test('component qualifications gate a council study, release and paired suite through CLI and HTTP',
  { timeout: 210000 }, async t => {
    const engineEnv = { OPEN_EVALS_PYTHON: python,
      PYTHONPATH: fileURLToPath(new URL('../../python/open_evals_engine/src', import.meta.url)),
      PYTHONDONTWRITEBYTECODE: '1' };
    const env = { ...engineEnv, PATH: process.env.PATH };
    const previous = Object.fromEntries(Object.keys(engineEnv).map(name => [name, process.env[name]]));
    Object.assign(process.env, engineEnv);
    t.after(() => {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    });

    const plan = readSystemPlan({ schema: 'open-evals-system-plan-v9', id: 'release-council', concurrency: 2,
      nodes: [{ id: 'target', kind: 'llm', adapter: 'fixture', provider: 'fixture', model: 'fixture-target',
        instructions: 'Return the synthetic answer.', dependsOn: [], reads: [], receiveInput: true, output: { type: 'string' } }],
      outputs: ['target'], checks: [{ id: checkId, kind: 'semantic', severity: 'required', minimumScore: 80,
        rubric: 'Judge the synthetic answer.', judge: decision, fallbackJudge: scoring,
        council: [{ id: 'decision-vote', ...decision }, { id: 'score-vote', ...scoring }],
        evidence: [{ id: 'answer', source: { kind: 'node_output', node: 'target', path: [] } },
          { id: 'context', source: { kind: 'case_input', path: ['context'] } }],
      }] });
    let calls = 0;
    const bindings = ['baseline', 'candidate'].map(arm => ({
      plan, reference: systemBindingReference(plan, digest(arm), digest('same judge')),
      async driver({ node, evidence }) {
        calls++;
        return { adapter: node.adapter, provider: node.provider, model: node.model,
          requestId: 'target', output: evidence.input.answer };
      },
      async judge({ judge, evidence, council }) {
        calls++;
        const [{ id, value }] = evidence;
        const requestId = council?.phase === 'member' ? council.memberId : 'final';
        const { adapter, provider, model } = judge;
        const identity = { adapter, provider, model, requestId };
        if (provider === decision.provider) {
          const abstain = council.phase === 'adjudicator' && value === 'escalate';
          return { ...identity, usage: { inputTokens: 10, outputTokens: 1 },
            decision: { passProbability: 0.95, evidenceConfidence: abstain ? 0.3 : 0.99, selectedEvidenceId: id } };
        }
        return { ...identity, score: 95, rationale: 'Fixture grade.', citations: [{ evidenceId: id, quote: value }] };
      },
    }));
    const [baseline, candidate] = bindings.map(binding => binding.reference);
    const server = createSystemWorker({ token, registry: {
      list: () => [baseline, candidate],
      get(systemId, pin) {
        const binding = bindings.find(item => item.reference.systemId === systemId && item.reference.bindingFingerprint === pin);
        assert.ok(binding);
        return binding;
      },
    } });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(done => server.close(done)));
    const post = async (path, input, status = 200) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        method: 'POST', body: JSON.stringify(input), signal: AbortSignal.timeout(30000),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      }).catch(error => {
        throw new Error(`POST ${path} failed`, { cause: error });
      });
      const result = await response.json();
      assert.equal(response.status, status, `POST ${path}: ${JSON.stringify(result)}`);
      return result;
    };
    const caseId = 'release-case';
    const context = { '𐀀': 1e-7, '\ue000': [1.25, { offset: 1e-6 }] };
    const input = { answer: 'escalate', context };
    const observation = answer => post(runs, {
      systemId: plan.id, bindingFingerprint: candidate.bindingFingerprint, caseId: 'instrument-projection', input: { answer, context },
    });
    const scored = await observation('scored');
    const escalated = await observation('escalate');
    const targets = [
      { stage: { kind: 'member', memberId: 'decision-vote' }, artifact: scored },
      { stage: { kind: 'member', memberId: 'score-vote' }, artifact: scored },
      { stage: { kind: 'adjudicator' }, artifact: scored },
      { stage: { kind: 'fallback' }, artifact: escalated },
      { selection: { policy: true }, artifact: escalated },
    ];
    const calibration = {}, suiteEvidence = {}, pins = [];
    let firstInstrument;
    for (const [index, { stage, selection, artifact }] of targets.entries()) {
      const projected = await post(runs + '/calibration-case', {
        artifact, fingerprint: artifact.fingerprint, checkId, group: 'fixture', ...(stage ? { stage } : selection),
      });
      assert.equal(projected.observation.score, 1);
      if (!index) {
        firstInstrument = projected.instrument;
        const command = spawnSync(process.execPath, [cli, 'system', 'calibration-case', '-', '--fingerprint',
          artifact.fingerprint, '--check', checkId, '--group', 'fixture', '--stage', 'member:decision-vote'],
        { env, input: JSON.stringify(artifact), encoding: 'utf8', timeout: 15000 });
        assert.equal(command.status, 0, command.stderr || command.error);
        assert.deepEqual(JSON.parse(command.stdout), projected);
      }
      const qualification = fitQualification(projected.instrument, 'stage-' + index, 0.5, env);
      const qualificationFingerprint = qualification.fingerprint;
      pins.push({ checkId, qualificationFingerprint, ...(stage ? { stage } : {}) });
      const raw = JSON.stringify(qualification);
      calibration[stage ? qualificationFingerprint : checkId] = raw;
      suiteEvidence[qualificationFingerprint] = raw;
    }
    const chairAbstention = await post(runs + '/calibration-case', {
      artifact: escalated, fingerprint: escalated.fingerprint, checkId, group: 'fixture', stage: { kind: 'adjudicator' },
    });
    assert.equal(chairAbstention.observation.score, null);
    const study = { schema: 'open-evals-system-study-plan-v3', systemId: plan.id,
      baselineBindingFingerprint: baseline.bindingFingerprint, candidateBindingFingerprint: candidate.bindingFingerprint,
      absoluteThreshold: 100, maximumRegression: 0, maximumInvocations: 10, cases: [{ caseId, input }], calibration: pins };
    const approve = async plan => ({ plan, expectedStudyFingerprint: (await post(runs + '/study/plan', plan)).studyFingerprint });
    const approved = await approve(study);
    await post(runs + '/study/plan', { ...study, calibration: [pins[0], pins[0]] }, 422);
    await post(runs + '/study/plan', { ...study, calibration: [{ ...pins[0], stage: { kind: 'member' } }] }, 422);
    const called = calls;
    const missing = { ...calibration };
    delete missing[pins[3].qualificationFingerprint];
    assert.deepEqual(await post(runs + '/study/run', { ...approved, calibration: missing }, 409),
      { error: 'system_study_calibration_not_passed' });
    const swapped = await approve({ ...study, calibration: [{ ...pins[0], stage: pins[2].stage }] });
    await post(runs + '/study/run', { ...swapped, calibration: {
      [pins[0].qualificationFingerprint]: calibration[pins[0].qualificationFingerprint] } }, 422);
    const unknown = await approve({ ...study, calibration: [{ ...pins[0], stage: { kind: 'primary' } }] });
    await post(runs + '/study/run', { ...unknown, calibration: {
      [pins[0].qualificationFingerprint]: calibration[pins[0].qualificationFingerprint] } }, 422);
    const wrongThreshold = fitQualification(firstInstrument, 'wrong-threshold', 0.8, env);
    const wrong = await approve({ ...study, calibration: [{ ...pins[0], qualificationFingerprint: wrongThreshold.fingerprint }] });
    await post(runs + '/study/run', { ...wrong, calibration: {
      [wrongThreshold.fingerprint]: JSON.stringify(wrongThreshold) } }, 422);
    assert.equal(calls, called);

    const record = await post(runs + '/study/run', { ...approved, calibration });
    assert.equal(calls, called + 10);
    const independent = { plan: record.plan, sources: record.sources, calibration };
    const comparison = await post(runs + '/release/compare', independent);
    assert.equal(comparison.decision, 'pass');
    const evidenceDirectory = process.env.OPEN_EVALS_TEST_GRAPH_CALIBRATION_EVIDENCE;
    if (evidenceDirectory) await writeFile(join(evidenceDirectory, 'independent.json'), JSON.stringify(independent));
    const closing = { record, expectedStudyFingerprint: record.studyFingerprint, expectedRecordFingerprint: record.fingerprint };
    assert.equal((await post(runs + '/study/release', { ...closing, calibration: missing })).decision, 'fail');
    const release = await post(runs + '/study/release', { ...closing, calibration });
    assert.deepEqual(release.calibration, pins.map(pin => ({ ...pin, decision: 'pass' })));
    assert.equal(release.decision, 'pass');
    assert.equal(release.comparisonFingerprint, comparison.fingerprint);
    const replay = { record: release, sources: { study: record }, expectedPlanFingerprint: record.studyFingerprint, calibration };
    const verified = await post(runs + '/study/release/verify', replay);
    const offline = spawnSync(process.execPath, [cli, 'system', 'study-release-verify', '-'],
      { env, input: JSON.stringify(replay), encoding: 'utf8', timeout: 30000 });
    assert.equal(offline.status, 0, offline.stderr || offline.error);
    assert.deepEqual(JSON.parse(offline.stdout), verified);

    const suiteSources = {};
    const suitePlan = { schema: 'open-evals-system-suite-comparison-plan-v2',
      maximumHarborRegressionRate: 0, calibration: pins.map(pin => ({ systemId: plan.id, ...pin })) };
    for (const arm of ['baseline', 'candidate']) {
      const [artifact] = record.sources[arm];
      const suite = { schema: 'open-evals-system-suite-plan-v1', suite_id: arm,
        policy: { overall_threshold: 100, ci_threshold: 100, criticality_thresholds: {} },
        agents: [{ id: plan.id, binding_fingerprint: artifact.reference.bindingFingerprint,
          risk_profile: 'low_medium_risk_default', eval_set_threshold: 100, dataset_pass_rate_threshold: 100,
          datasets: [{ id: 'captured', threshold: 100, cases: [{ case_id: caseId,
            input_hash: artifact.run.inputHash, artifact_fingerprint: artifact.fingerprint }] }],
        }] };
      const { planFingerprint } = await post('/v1/system-suites/plan', suite);
      suitePlan[arm] = { plan: suite, expectedPlanFingerprint: planFingerprint };
      suiteSources[arm] = { [artifact.fingerprint]: artifact };
    }
    const { comparisonFingerprint } = await post(suites + '/plan', suitePlan);
    const paired = await post(suites + '/compare', {
      plan: suitePlan, expectedComparisonFingerprint: comparisonFingerprint, sources: suiteSources, calibration: suiteEvidence,
    });
    assert.equal(paired.decision, 'pass');
    assert.deepEqual(paired.calibration.map(({ stage, decision }) => ({ stage, decision })),
      targets.map(({ stage }) => ({ stage, decision: 'pass' })));
    const pairedReplay = await post(suites + '/verify', {
      record: paired, expectedComparisonFingerprint: comparisonFingerprint, sources: suiteSources, calibration: suiteEvidence,
    });
    assert.equal(pairedReplay.fingerprint, paired.fingerprint);
    const priorView = await post(runs + '/calibration-case', {
      artifact: escalated, fingerprint: escalated.fingerprint, checkId, group: 'fixture', policy: true,
    });
    const releaseArtifact = record.sources.candidate[0];
    const releaseView = await post(runs + '/calibration-case', {
      artifact: releaseArtifact, fingerprint: releaseArtifact.fingerprint, checkId, group: 'release', policy: true,
    });
    assert.deepEqual(releaseView.evidence, priorView.evidence);
    assert.notEqual(releaseView.id, priorView.id);
    assert.notEqual(releaseView.source_sha256, priorView.source_sha256);
    for (const split of ['fit', 'holdout']) {
      const reused = fitQualification(priorView.instrument, 'overlap-' + split, 0.5, env, { split, source: priorView });
      const qualificationFingerprint = reused.fingerprint;
      const { qualificationFingerprint: originalPin } = pins.find(pin => !pin.stage);
      const leakedPins = pins.map(pin => pin.stage ? pin : { checkId, qualificationFingerprint });
      const leakedCalibration = { ...calibration, [checkId]: JSON.stringify(reused) };
      const archived = collectSystemStudy(readSystemStudyPlan({ ...study, calibration: leakedPins }), record.sources);
      const { plan: leakedPlan } = archived;
      const compare = { plan: leakedPlan, sources: archived.sources, calibration: leakedCalibration };
      if (evidenceDirectory) await writeFile(join(evidenceDirectory, split + '.json'), JSON.stringify(compare));
      await post(runs + '/release/compare', compare, 422);
      const cliRejected = spawnSync(process.execPath, [cli, 'system', 'release-compare', '-'],
        { env, input: JSON.stringify(compare), encoding: 'utf8', timeout: 30000 });
      assert.equal(cliRejected.status, 2, cliRejected.stderr || cliRejected.error);
      await post(runs + '/study/release', { record: archived, expectedStudyFingerprint: archived.studyFingerprint,
        expectedRecordFingerprint: archived.fingerprint, calibration: leakedCalibration }, 422);
      const leakedSuite = { ...suitePlan, calibration: leakedPins.map(pin => ({ systemId: plan.id, ...pin })) };
      const sealed = await post(suites + '/plan', leakedSuite);
      const { [originalPin]: _old, ...proof } = suiteEvidence;
      await post(suites + '/compare', { plan: leakedSuite, expectedComparisonFingerprint: sealed.comparisonFingerprint,
        sources: suiteSources, calibration: { ...proof, [qualificationFingerprint]: JSON.stringify(reused) } }, 422);
    }
    assert.equal(calls, called + 10);
    t.diagnostic(`Stage-qualified study ${release.fingerprint}; suite ${paired.fingerprint}`);
  });
