import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { fingerprintScenarioCliRecovery, importScenarioCliRecovery } from '../../packages/core/src/scenario-campaign-import.mjs';

test('the scenario CLI resumes partial campaigns and charges inherited reservations', async t => {
  const root = await mkdtemp(join(tmpdir(), 'open-evals-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const module = join(root, 'fixture.mjs');
  const scenarios = join(root, 'scenarios.json');
  const ids = ['first', 'second', 'third'];
  await writeFile(scenarios, JSON.stringify({ scenarios: ids.map(id => ({ id, objective: id,
    simulator: { opening_intent: `Ask about ${id}` }, execution: { channel: 'text', max_user_turns: 3 },
    evaluation: { severity: 'S1', success_criteria: ['Give a short answer'], threshold: 0.8 },
  })) }));
  await writeFile(module, `
    export const eveSessionReservationMicrousd = 10000;
    export function eveRuntime({ model, budgetMicrousd, append }) {
      let reserved = 0;
      let judged = 0;
      return { identity: { provider: 'fixture' }, async call({ role, input, instructions }) {
        if (budgetMicrousd < reserved + eveSessionReservationMicrousd) throw new Error('Fixture exceeded its remaining budget');
        reserved += eveSessionReservationMicrousd;
        await append({ type: 'eve-reservation', model, reserveMicrousd: eveSessionReservationMicrousd, budgetMicrousd });
        if (role === 'planner' && process.env.EXIT_SCENARIO === input.objective) process.exit(75);
        if (role === 'planner' && process.env.FAIL_SCENARIOS.split(',').includes(input.objective)) throw new Error('Fixture interrupted');
        if (role === 'judge' && instructions.includes('each success criterion')) {
          const status = ['met', 'missed', 'input_missing', 'input_missing'][judged++ % 4];
          const numberLines = instructions.includes('evidenceLineIds');
          const quoted = instructions.includes('messageIndex');
          if ((numberLines || quoted) && input.transcript.some((message, index) => message.messageIndex !== index + 1)) {
            throw new Error('The judge must see numbered messages');
          }
          if (numberLines && input.transcript[1].lines[0].text !== 'Fixture target') throw new Error('The judge must see numbered lines');
          const citation = numberLines ? { evidenceLineIds: ['2.1'] } :
            quoted ? { evidence: [{ messageIndex: 2, quote: 'Fixture target' }] } : { evidenceTurns: [2] };
          const text = JSON.stringify({ criteria: [{ criterion: 1, status, rationale: 'Fixture grade.', ...citation }] });
          return { text, requestId: crypto.randomUUID(), usage: [{ inputTokens: 10, outputTokens: 3 }] };
        }
        const text = role === 'judge' ? JSON.stringify({ passed: true,
          score: process.env.THRESHOLD_FIXTURE === 'true' ? [95, 76, 80, 84][judged++] : 90,
          rationale: 'Fixture grade.', evidenceTurns: [2] })
          : role === 'navigator' ? (input.transcript.length ? '[END]' : 'Fixture <navigator> & question') : 'Fixture ' + role;
        return { text, requestId: crypto.randomUUID(), usage: [{ inputTokens: 10, outputTokens: 3 }] };
      } };
    }
  `);
  const cli = fileURLToPath(new URL('../../apps/cli/bin/open-evals.mjs', import.meta.url));
  const run = (args, failed = '', exitScenario = '', thresholdFixture = false) => {
    const result = spawnSync(process.execPath, [cli, 'scenario', ...args], {
      encoding: 'utf8', timeout: 20000, env: { FAIL_SCENARIOS: failed, EXIT_SCENARIO: exitScenario, THRESHOLD_FIXTURE: String(thresholdFixture) },
    });
    assert.ifError(result.error);
    return result;
  };
  const common = ['demo', '--scenarios', scenarios, '--runtime', module, '--model', 'target', '--judge', 'judge', '--budget-usd', '0.5', '--execute'];
  const attempt = async (directory, code, failed, before, extra = []) => {
    const dest = join(root, directory);
    const result = run([...common, ...extra, '--out', dest, ...(before ? ['--resume-from', before] : [])], failed);
    assert.equal(result.status, code, result.stderr);
    return { dir: dest, summary: JSON.parse(result.stdout),
      rows: JSON.parse(await readFile(join(dest, 'results.json'), 'utf8')),
      events: (await readFile(join(dest, 'events.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse) };
  };
  const first = await attempt('original', 3, 'second,third');
  assert.equal(first.summary.scored, 1);
  const bad = run([...common, '--budget-usd', '1', '--out', join(root, 'mismatch'), '--resume-from', first.dir]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /same sealed campaign plan/);

  const second = await attempt('first-recovery', 3, 'third', first.dir);
  assert.equal(second.summary.reused, 1);
  assert.equal(second.summary.previouslyCommittedMicrousd, 70_000);
  assert.deepEqual(second.rows[0], first.rows[0]);
  assert.equal(second.events.find(event => event.type === 'eve-reservation' && event.model === 'judge').budgetMicrousd, 90_000);
  const final = await attempt('second-recovery', 0, '', second.dir);
  assert.equal(final.summary.reused, 2);
  assert.equal(final.summary.previouslyCommittedMicrousd, 130_000);
  assert.deepEqual(final.rows.slice(0, 2), second.rows.slice(0, 2));
  const inherited = await attempt('verified-noop', 0, 'first,second,third', final.dir);
  assert.equal(inherited.events.length, 0);
  assert.equal(inherited.summary.reused, 3);
  assert.equal(inherited.summary.previouslyCommittedMicrousd, 180_000);

  const interrupted = join(root, 'interrupted');
  assert.equal(run([...common, '--out', interrupted], '', 'second').status, 75);
  await assert.rejects(readFile(join(interrupted, 'results.json')), { code: 'ENOENT' });
  const afterExit = await attempt('after-exit', 0, '', interrupted);
  assert.equal(afterExit.summary.reused, 1);
  assert.equal(afterExit.summary.previouslyCommittedMicrousd, 60_000);
  assert.equal(afterExit.summary.scored, 3);

  await t.test('exports a complete recovery chain and checks reused cases and journal-only parents', async () => {
    const system = (args, input) => {
      const result = spawnSync(process.execPath, [cli, 'system', ...args], { input, encoding: 'utf8', timeout: 20000 });
      assert.ifError(result.error);
      return result;
    };
    function success(args) {
      const result = system(args);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout ? JSON.parse(result.stdout) : undefined;
    }
    async function portable(attempt, name) {
      const pin = join(root, name + '.pin.json');
      const file = join(root, name + '.json');
      success(['campaign-source-pin', attempt, '--out', pin]);
      success(['campaign-import', attempt, '--source-pin', pin, '--out', file]);
      const result = JSON.parse(await readFile(file, 'utf8'));
      assert.equal(result.schema, 'open-evals-scenario-campaign-import-v2');
      assert.deepEqual(success(['verify', file]), { verified: true, fingerprint: result.fingerprint, pin: result.pin, ...result.summary });
      return result;
    }
    const chain = await portable(inherited.dir, 'reused-archive');
    assert.equal(chain.pin.schema, 'open-evals-scenario-campaign-source-pin-v2');
    assert.deepEqual(chain.summary, { planned: 3, scored: 3, attempts: 4, reused: 3, reservedMicrousd: 180000 });
    assert.equal(chain.sources.at(-1).journal, '');
    for (const [index, attempt] of [first, second, final, inherited].entries()) {
      assert.equal(chain.sources[index].journal, await readFile(join(attempt.dir, 'events.jsonl'), 'utf8'));
    }
    const journalOnly = await portable(afterExit.dir, 'journal-only-archive');
    assert.equal(journalOnly.sources[0].results, null);
    assert.equal(journalOnly.pin.attempts[0].resultFileSha256, null);
    assert.equal(journalOnly.summary.reused, 1);
    assert.equal(journalOnly.summary.scored, 3);
    assert.ok(journalOnly.summary.reservedMicrousd > afterExit.summary.previouslyCommittedMicrousd);
    const failureReport = system(['campaign-failures', '-'],
      JSON.stringify({ artifact: chain, fingerprint: chain.fingerprint }));
    assert.equal(failureReport.status, 0, failureReport.stderr);
    const priorFailures = [first, second].flatMap(attempt => attempt.events.filter(event => event.type === 'failed'));
    const recorded = JSON.parse(failureReport.stdout).failures;
    assert.deepEqual(recorded.map(item => item.runId).sort(), priorFailures.map(item => item.runId).sort());
    assert.ok(recorded.every(item => item.kind === 'stage_failure' && item.stage === 'planner' && item.superseded));
    const priorReview = system(['campaign-failure-case', '-'],
      JSON.stringify({ artifact: chain, fingerprint: chain.fingerprint, runId: priorFailures[0].runId }));
    assert.equal(priorReview.status, 0, priorReview.stderr);
    assert.deepEqual(JSON.parse(priorReview.stdout).evidence.output, []);
    assert.equal(JSON.parse(priorReview.stdout).evidence.input, priorFailures[0].scenarioId);
    const interruptedReport = system(['campaign-failures', '-'],
      JSON.stringify({ artifact: journalOnly, fingerprint: journalOnly.fingerprint }));
    assert.equal(interruptedReport.status, 0, interruptedReport.stderr);
    assert.deepEqual(JSON.parse(interruptedReport.stdout).failures, []);
    const projection = system(['campaign-calibration-case', join(root, 'journal-only-archive.json'),
      '--fingerprint', journalOnly.fingerprint, '--run', afterExit.rows[0].runId, '--group', 'recovered-review']);
    assert.equal(projection.status, 0, projection.stderr);
    assert.equal(JSON.parse(projection.stdout).observation.score, 0.9);

    for (const [edit, reason] of [
      [sources => { sources[0].journal += '\n'; }, /parent receipt/],
      [sources => {
        const rows = JSON.parse(sources.at(-1).results);
        rows[0].verdict.score -= 1;
        sources.at(-1).results = JSON.stringify(rows);
      }, /verified predecessor/],
      [sources => { sources.at(-1).journal = sources[0].journal; }, /repeated an active or verified case/],
      [sources => {
        const event = first.events.find(item => item.type === 'completed' && item.stage === 'judge');
        sources.at(-1).journal = JSON.stringify(event) + '\n';
      }, /references another attempt/],
      [sources => {
        sources.at(-1).journal = JSON.stringify({ type: 'eve-reservation', model: 'judge', reserveMicrousd: 600000 }) + '\n';
      }, /exceed the sealed reservation/],
      [sources => { sources.at(-1).results = null; }, /requires a sealed root and final results/],
    ]) {
      const changed = structuredClone(chain.sources);
      edit(changed);
      await assert.rejects(importScenarioCliRecovery(fingerprintScenarioCliRecovery(changed), changed), reason);
    }
    const leaf = join(inherited.dir, 'plan.json');
    const original = await readFile(leaf, 'utf8');
    const cycle = JSON.parse(original);
    cycle.recovery.source = '.';
    await writeFile(leaf, JSON.stringify(cycle));
    const invalid = system(['campaign-source-pin', inherited.dir]);
    assert.equal(invalid.status, 2);
    await writeFile(leaf, original);
  });

  const report = join(root, 'replay.json');
  const replay = run(['replay', inherited.dir, report]);
  assert.equal(replay.status, 0, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout), { verified: 3, total: 3 });

  const guarded = await attempt('archive-integrity', 0, '', null);
  const planPath = join(guarded.dir, 'plan.json');
  const originalPlan = await readFile(planPath, 'utf8');
  const changedPlan = JSON.parse(originalPlan);
  changedPlan.scenarios[0].evaluation.threshold = 1;
  await writeFile(planPath, JSON.stringify(changedPlan));
  const invalidPlan = run(['replay', guarded.dir, join(root, 'invalid-plan.json')]);
  assert.equal(invalidPlan.status, 1);
  assert.match(invalidPlan.stderr, /do not match the sealed campaign plan/);
  await writeFile(planPath, originalPlan);

  const guardedResults = join(guarded.dir, 'results.json');
  await writeFile(guardedResults, JSON.stringify([guarded.rows[0], guarded.rows[0], guarded.rows[2]]));
  const duplicate = run(['replay', guarded.dir, join(root, 'duplicate-case.json')]);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /unique case start/);
  await writeFile(guardedResults, JSON.stringify(guarded.rows.slice(0, 2)));
  const omitted = run(['replay', guarded.dir, join(root, 'omitted-case.json')]);
  assert.equal(omitted.status, 1);
  assert.match(omitted.stderr, /do not cover the sealed campaign plan/);

  const [recorded, ...otherRows] = guarded.rows;
  await writeFile(guardedResults, JSON.stringify([{ ...recorded, passed: !recorded.passed }, ...otherRows]));
  const changedResult = join(root, 'changed-result.json');
  const scoreMismatch = run(['replay', guarded.dir, changedResult]);
  assert.equal(scoreMismatch.status, 0, scoreMismatch.stderr);
  assert.deepEqual(JSON.parse(scoreMismatch.stdout), { verified: 2, total: 3 });
  assert.equal(JSON.parse(await readFile(changedResult)).results[0].replay, 'invalid_trace');

  const calibrated = join(root, 'calibrated'), calibrationReport = join(root, 'calibration-replay.json');
  const calibration = run([...common, '--out', calibrated, '--calibrate', '--scenario-id', 'first'], '', '', true);
  assert.equal(calibration.status, 0, calibration.stderr);
  const calibrationReplay = run(['replay', calibrated, calibrationReport]);
  assert.equal(calibrationReplay.status, 0, calibrationReplay.stderr);
  const [calibratedRow] = JSON.parse(await readFile(calibrationReport, 'utf8')).results;
  assert.equal(calibratedRow.passed, true);
  assert.equal(calibratedRow.calibration.replay, 'verified');
  assert.equal(calibratedRow.calibration.stable, false);
  assert.equal(calibratedRow.calibration.scenarioThreshold, 0.8);

  // T2. The recorded rubric and response must survive replay through the public CLI.
  const criteriaMode = ['--judge-protocol', 'criteria-v1', '--calibrate', '--scenario-id', 'first'];
  const criteria = await attempt('criteria', 0, '', null, criteriaMode);
  const sealed = JSON.parse(await readFile(join(criteria.dir, 'plan.json'), 'utf8'));
  assert.equal(sealed.seal.judgeProtocol, 'criteria-v1');
  assert.equal(criteria.rows[0].verdict.score, 100);
  assert.equal(criteria.rows[0].verdict.criteria[0].status, 'met');
  const criteriaReplay = join(root, 'criteria-replay.json');
  assert.equal(run(['replay', criteria.dir, criteriaReplay]).status, 0);
  const [criteriaRow] = JSON.parse(await readFile(criteriaReplay, 'utf8')).results;
  assert.deepEqual(criteriaRow.verdict, criteria.rows[0].verdict);
  assert.equal(criteriaRow.calibration.replay, 'verified');
  assert.equal(criteriaRow.calibration.scoreRange, 0);
  assert.equal(criteriaRow.calibration.agreement, 2 / 3);
  assert.deepEqual(criteriaRow.calibration.criterionAgreement, [2 / 3]);
  assert.equal(criteriaRow.calibration.inputMissingTrials, 2);
  assert.equal(criteriaRow.calibration.stable, false);

  const demo = join(root, 'criteria.html');
  const exportDemo = run(['replay', criteria.dir, demo, '--html']);
  assert.equal(exportDemo.status, 0, exportDemo.stderr);
  assert.deepEqual(JSON.parse(exportDemo.stdout), { verified: 1, total: 1 });
  const markup = await readFile(demo, 'utf8');
  assert.match(markup, /Fixture &lt;navigator&gt; &amp; question/);
  assert.doesNotMatch(markup, /<navigator>/);
  assert.match(markup, /<a href="#case-1-message-2">Message 2<\/a>/);
  assert.match(markup, /<ol[^>]*><li><strong>Give a short answer<\/strong> · met/);
  assert.match(markup, /Repeat judgments · Unstable/);
  assert.match(markup, /<a href="\.\/criteria\/events\.jsonl">Source event journal<\/a>/);
  assert.ok(markup.includes(criteriaRow.judgeRequestId));
  assert.equal((await stat(demo)).mode & 0o777, 0o600);
  assert.equal(run(['replay', criteria.dir, demo, '--html']).status, 1);
  assert.equal(await readFile(demo, 'utf8'), markup);

  const criteriaRecovery = await attempt('criteria-recovery', 0, 'first', criteria.dir, criteriaMode);
  assert.equal(criteriaRecovery.summary.reused, 1);
  assert.deepEqual(criteriaRecovery.rows, criteria.rows);
  const wrongProtocol = run([...common, '--calibrate', '--scenario-id', 'first', '--out',
    join(root, 'wrong-protocol'), '--resume-from', criteria.dir]);
  assert.equal(wrongProtocol.status, 1);
  assert.match(wrongProtocol.stderr, /same sealed campaign plan/);

  criteria.events.find(event => event.type === 'invoked' && event.stage === 'judge').input.rubric.success_criteria = ['Changed rubric'];
  await writeFile(join(criteria.dir, 'events.jsonl'), criteria.events.map(event => JSON.stringify(event)).join('\n') + '\n');
  const altered = join(root, 'altered-rubric.json');
  assert.equal(run(['replay', criteria.dir, altered]).status, 0);
  assert.equal(JSON.parse(await readFile(altered, 'utf8')).results[0].replay, 'invalid_trace');
  const unavailable = join(root, 'unavailable.html');
  assert.equal(run(['replay', criteria.dir, unavailable, '--html']).status, 0);
  const partial = await readFile(unavailable, 'utf8');
  assert.match(partial, /0 of 1 cases verified/);
  assert.match(partial, /Replay unavailable/);
  assert.doesNotMatch(partial, /Fixture target|Fixture grade|Changed rubric/);

  const quotedMode = ['--judge-protocol', 'criteria-v2', '--calibrate', '--scenario-id', 'first'];
  const quoted = await attempt('quoted', 0, '', null, quotedMode);
  const quoteReplay = join(root, 'quoted-replay.json');
  assert.equal(run(['replay', quoted.dir, quoteReplay]).status, 0);
  const [quotedRow] = JSON.parse(await readFile(quoteReplay, 'utf8')).results;
  assert.equal(quotedRow.replay, 'verified');
  assert.equal(quotedRow.calibration.replay, 'verified');
  assert.deepEqual(quotedRow.verdict.criteria[0].evidence, [{ messageIndex: 2, quote: 'Fixture target' }]);
  assert.deepEqual((await attempt('quoted-recovery', 0, 'first', quoted.dir, quotedMode)).rows, quoted.rows);
  const verdictEvent = quoted.events.find(event => event.type === 'completed' && event.stage === 'judge');
  const changedVerdict = JSON.parse(verdictEvent.output);
  changedVerdict.criteria[0].evidence[0].messageIndex = 1;
  verdictEvent.output = JSON.stringify(changedVerdict);
  await writeFile(join(quoted.dir, 'events.jsonl'), quoted.events.map(event => JSON.stringify(event)).join('\n') + '\n');
  const badQuote = join(root, 'misplaced-quote.json');
  assert.equal(run(['replay', quoted.dir, badQuote]).status, 0);
  assert.equal(JSON.parse(await readFile(badQuote, 'utf8')).results[0].replay, 'invalid_verdict');

  const lineMode = ['--judge-protocol', 'criteria-v3', '--calibrate', '--scenario-id', 'first'];
  const lines = await attempt('numbered-lines', 0, '', null, lineMode);
  const lineReplay = join(root, 'lines-replay.json');
  assert.equal(run(['replay', lines.dir, lineReplay]).status, 0);
  const [lineRow] = JSON.parse(await readFile(lineReplay, 'utf8')).results;
  assert.equal(lineRow.replay, 'verified');
  assert.equal(lineRow.calibration.replay, 'verified');
  assert.deepEqual(lineRow.verdict.criteria[0].evidence, [{ messageIndex: 2, lineId: '2.1', quote: 'Fixture target' }]);
  assert.deepEqual((await attempt('lines-recovery', 0, 'first', lines.dir, lineMode)).rows, lines.rows);

  const original = join(first.dir, 'events.jsonl');
  await writeFile(original, (await readFile(original, 'utf8')) + '\n');
  const unreadable = run(['replay', inherited.dir, join(root, 'unverified.json')]);
  assert.equal(unreadable.status, 1);
  assert.match(unreadable.stderr, /no longer matches its receipt/);
});
