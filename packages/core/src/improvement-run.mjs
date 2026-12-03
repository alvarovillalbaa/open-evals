import { createHash } from 'node:crypto';
import { componentEditing, gradeStructuredAnswer, gradeStructuredFields } from './improvement-plan.mjs';
import { runGepaSearch } from './gepa-search.mjs';
import { runEditCombinationSearch } from './edit-combination-search.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const evaluationKey = (split, promptSha256, rowId) => `${split}/${promptSha256}/${rowId}`;
const componentInstructions = 'Revise the supplied component using only the training diagnostics and the objective. Return only the replacement component text.';
const trainingLesson = (example, result) => ({
  example: example.input, expected: example.expected, output: result.output, cause: result.cause,
});

function grade(text, row) {
  let value;
  try { value = JSON.parse(text); } catch { return { passed: false, cause: 'format' }; }
  if (!value || Object.keys(value).sort().join(',') !== 'outstanding,review' || !Number.isInteger(value.outstanding) || typeof value.review !== 'boolean') {
    return { passed: false, cause: 'format' };
  }
  return { passed: value.outstanding === row.expected.outstanding && value.review === row.expected.review,
    cause: value.review !== row.expected.review ? 'review' : value.outstanding !== row.expected.outstanding ? 'amount' : null };
}

const criticalRegressions = (parent, arm) => parent.evaluations.filter((row, index) =>
  row.critical && row.passed && !arm.evaluations[index].passed).map(row => row.id);
const advances = (arm, parent, fieldGuided) => arm.passes > parent.passes ||
  (fieldGuided && arm.passes === parent.passes && arm.matchedFields > parent.matchedFields);
const compareArms = (a, b, fieldGuided) => b.passes - a.passes || (fieldGuided ? b.matchedFields - a.matchedFields : 0) ||
  a.criticalFailures - b.criticalFailures || a.prompt.length - b.prompt.length;

async function beamSearch(plan, { baseline, component, evaluate }) {
  const { width } = plan.search;
  const fieldGuided = plan.selection === 'field-guided';
  const validation = plan.datasets.validation;
  const seen = new Set([baseline.promptSha256]);
  const rounds = [];
  let frontier = [baseline];
  let incumbent = baseline;
  for (let number = 1; number <= plan.rounds && frontier.length; number++) {
    if (number > plan.minimumRounds && incumbent.passes === validation.length) break;
    const proposals = [];
    for (const parent of frontier) {
      const base = component ? component.read(parent.prompt) : parent.prompt;
      for (const [index, patch] of plan.prompts.ruleEdits.entries()) {
        if (base.includes(patch)) continue;
        const edited = base + patch;
        const prompt = component ? component.render(edited) : edited.length <= 2500 ? edited : null;
        if (prompt !== null) {
          const fingerprint = hash(prompt);
          if (seen.has(fingerprint)) continue;
          seen.add(fingerprint);
        }
        proposals.push({ algorithm: `rule-edit-${index + 1}`, parent, prompt });
      }
    }
    if (!proposals.length) break;
    const settled = await Promise.allSettled(proposals.map(async ({ parent, algorithm, prompt }) => {
      const origin = { algorithm, parentPromptSha256: parent.promptSha256 };
      if (prompt === null) return { arm: { ...origin, status: component ? 'invalid_component' : 'invalid_prompt' } };
      const arm = { ...origin, ...await evaluate(prompt, validation, 'validation'), status: 'scored' };
      return { arm, branchRegressions: criticalRegressions(parent, arm), incumbentRegressions: criticalRegressions(incumbent, arm) };
    }));
    if (settled.some(trial => trial.status === 'rejected')) throw new Error(`Round ${number} has an incomplete validation arm`);
    const trials = settled.map(trial => trial.value);
    const ranked = trials.filter(trial => trial.branchRegressions?.length === 0)
      .sort((a, b) => compareArms(a.arm, b.arm, fieldGuided));
    const winner = ranked.find(({ arm, incumbentRegressions }) =>
      !incumbentRegressions.length && advances(arm, incumbent, fieldGuided));
    const retained = (winner ? [winner, ...ranked.filter(trial => trial !== winner)] : ranked).slice(0, width);
    const nextFrontier = retained.map(trial => trial.arm);
    rounds.push({ number, startPromptSha256: incumbent.promptSha256,
      acceptedPromptSha256: winner?.arm.promptSha256 ?? incumbent.promptSha256, reflection: null,
      frontier: frontier.map(parent => parent.promptSha256), nextFrontier: nextFrontier.map(parent => parent.promptSha256),
      incumbent: { passes: incumbent.passes, matchedFields: incumbent.matchedFields }, arms: trials.map(trial => trial.arm),
      decisions: trials.map(({ arm, branchRegressions, incumbentRegressions }, index) => ({
        algorithm: arm.algorithm, parentPromptSha256: arm.parentPromptSha256,
        ...(arm.status === 'scored' ? { promptSha256: arm.promptSha256, passes: arm.passes, matchedFields: arm.matchedFields,
          criticalRegressions: branchRegressions, incumbentCriticalRegressions: incumbentRegressions } : {}),
        outcome: arm.status !== 'scored' ? arm.status : branchRegressions.length ? 'critical_regression'
          : trials[index] === winner ? 'selected' : retained.includes(trials[index]) ? 'retained' : 'pruned',
      })),
    });
    if (winner) incumbent = winner.arm;
    frontier = nextFrontier;
  }
  return { incumbent, rounds };
}

function geneticProposals(population, baseline, geneCount, seed, generation) {
  const genes = Array.from({ length: geneCount }, (_, index) => 1 << index);
  if (generation === 1) return genes.map(genome => ({ genome, algorithm: 'seed', parents: [baseline] }));

  const crossovers = population.flatMap((left, index) => population.slice(index + 1).map(right => ({
    genome: left.genome | right.genome, algorithm: 'crossover', parents: [left, right],
  })));
  const mutations = population.flatMap(parent => genes.map(gene => ({
    genome: parent.genome ^ gene, algorithm: 'mutation', parents: [parent],
  })));
  const ordered = proposals => proposals.map(proposal => ({ proposal, order: hash([seed, generation, proposal.genome]) }))
    .sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : 0).map(({ proposal }) => proposal);
  const crossing = ordered(crossovers);
  const mutating = ordered(mutations);
  return Array.from({ length: Math.max(crossing.length, mutating.length) }, (_, index) => [crossing[index], mutating[index]])
    .flat().filter(Boolean);
}

async function geneticSearch(plan, { baseline, component, evaluate }) {
  const { population: populationSize, offspring, seed } = plan.search;
  const { ruleEdits } = plan.prompts;
  const validation = plan.datasets.validation;
  const fieldGuided = plan.selection === 'field-guided';
  const base = component?.read(baseline.prompt) ?? baseline.prompt;
  const seenGenomes = new Set([0]);
  const seenPrompts = new Set([baseline.promptSha256]);
  const rounds = [];
  const rank = (left, right) => compareArms(left, right, fieldGuided) || left.genome - right.genome;
  const populationReceipt = arms => arms.map(({ genome, promptSha256 }) => ({ genome, promptSha256 }));
  let incumbent = baseline;
  let population = [];
  for (let number = 1; number <= plan.rounds; number++) {
    if (number > plan.minimumRounds && incumbent.passes === validation.length) break;
    const maximum = number === 1 ? ruleEdits.length : offspring;
    const proposals = [];
    for (const proposal of geneticProposals(population, baseline, ruleEdits.length, seed, number)) {
      const { genome } = proposal;
      if (seenGenomes.has(genome)) continue;
      seenGenomes.add(genome);
      const edited = base + ruleEdits.filter((_, index) => genome & (1 << index)).join('');
      const prompt = component ? component.render(edited) : edited.length <= 2500 ? edited : null;
      if (prompt !== null) {
        const fingerprint = hash(prompt);
        if (seenPrompts.has(fingerprint)) continue;
        seenPrompts.add(fingerprint);
      }
      proposals.push({ ...proposal, prompt });
      if (proposals.length === maximum) break;
    }
    if (!proposals.length) break;

    const settled = await Promise.allSettled(proposals.map(async ({ genome, algorithm, parents, prompt }) => {
      const origin = { genome, algorithm, parentPromptSha256s: parents.map(parent => parent.promptSha256) };
      if (prompt === null) return { arm: { ...origin, status: component ? 'invalid_component' : 'invalid_prompt' } };
      const arm = { ...origin, ...await evaluate(prompt, validation, 'validation'), status: 'scored' };
      const regressions = [...new Set([incumbent, ...parents].flatMap(parent => criticalRegressions(parent, arm)))];
      return { arm, regressions };
    }));
    if (settled.some(trial => trial.status === 'rejected')) throw new Error(`Round ${number} has an incomplete validation arm`);
    const trials = settled.map(trial => trial.value);
    const viable = trials.filter(trial => trial.regressions?.length === 0).map(trial => trial.arm).sort(rank);
    const winner = viable.find(arm => advances(arm, incumbent, fieldGuided));
    const retained = [...population, ...viable].filter(arm => !criticalRegressions(winner ?? incumbent, arm).length)
      .sort(rank).slice(0, populationSize);
    rounds.push({ number, startPromptSha256: incumbent.promptSha256,
      acceptedPromptSha256: winner?.promptSha256 ?? incumbent.promptSha256, reflection: null,
      population: populationReceipt(population), nextPopulation: populationReceipt(retained),
      incumbent: { passes: incumbent.passes, matchedFields: incumbent.matchedFields }, arms: trials.map(trial => trial.arm),
      decisions: trials.map(({ arm, regressions }) => ({
        genome: arm.genome, algorithm: arm.algorithm, parentPromptSha256s: arm.parentPromptSha256s,
        ...(arm.status === 'scored' ? { promptSha256: arm.promptSha256, passes: arm.passes, criticalRegressions: regressions } : {}),
        outcome: arm.status !== 'scored' ? arm.status : regressions.length ? 'critical_regression'
          : arm === winner ? 'selected' : retained.includes(arm) ? 'retained' : 'pruned',
      })),
    });
    if (winner) incumbent = winner;
    population = retained;
  }
  return { incumbent, rounds };
}

function paretoFrontier(pool, incumbent, rows, fieldGuided) {
  const viable = pool.filter(arm => !criticalRegressions(incumbent, arm).length);
  const vectors = viable.map(arm => {
    const scores = new Map(arm.evaluations.map(row => [row.id, fieldGuided ? row.matchedFields : Number(row.passed)]));
    return { arm, values: rows.map(row => scores.get(row.id)) };
  });
  const best = rows.map((_, i) => Math.max(...vectors.map(({ values }) => values[i])));
  return vectors.filter(({ values }) =>
    !vectors.some(other => values.every((value, i) => other.values[i] >= value) &&
      values.some((value, i) => other.values[i] > value)))
    .map(({ arm, values }) => ({ arm, leadingRowIds: rows.filter((_, i) => values[i] === best[i]).map(row => row.id) }))
    .filter(entry => entry.leadingRowIds.length);
}

function sampleParetoParents(frontier, { parents, seed }, round) {
  const remaining = [...frontier];
  const selected = [];
  while (remaining.length && selected.length < parents) {
    const total = remaining.reduce((sum, entry) => sum + entry.leadingRowIds.length, 0);
    const draw = Number.parseInt(hash([seed, round, selected.length]).slice(0, 8), 16) / 2 ** 32;
    let position = Math.floor(draw * total);
    const index = remaining.findIndex(entry => (position -= entry.leadingRowIds.length) < 0);
    selected.push(remaining.splice(index, 1)[0].arm);
  }
  return selected;
}

async function paretoReflectionSearch(plan, { baseline, component, evaluate, reflect }) {
  const { validation } = plan.datasets;
  const fieldGuided = plan.selection === 'field-guided';
  const pool = [baseline];
  const seen = new Set([baseline.promptSha256]);
  const rounds = [];
  let incumbent = baseline;
  let frontier = paretoFrontier(pool, incumbent, validation, fieldGuided);
  const receipt = entries => entries.map(({ arm, leadingRowIds }) => ({ promptSha256: arm.promptSha256, leadingRowIds }));
  const render = text => {
    if (component) return component.render(text);
    return text.trim() && text.length <= 2500 && text.isWellFormed() && !text.includes('\0') ? text : null;
  };
  for (let number = 1; number <= plan.rounds; number++) {
    if (number > plan.minimumRounds && incumbent.passes === validation.length) break;
    const parents = sampleParetoParents(frontier, plan.search, number);
    const reflected = await Promise.allSettled(parents.map(parent => reflect(parent, number)));
    if (reflected.some(trial => trial.status === 'rejected')) throw new Error(`Round ${number} has incomplete reflection evidence`);
    const reflections = parents.map((parent, index) => ({ parentPromptSha256: parent.promptSha256, ...reflected[index].value }));
    const proposals = [];
    if (number === 1) {
      const original = component?.read(baseline.prompt) ?? baseline.prompt;
      for (const [index, edit] of plan.prompts.ruleEdits.entries()) {
        if (!original.includes(edit)) proposals.push({ algorithm: `rule-edit-${index + 1}`, parent: baseline, text: original + edit });
      }
    }
    for (const [index, parent] of parents.entries()) {
      proposals.push({ algorithm: 'reflection', parent, text: reflections[index].output.trim() });
    }
    const settled = await Promise.allSettled(proposals.map(async ({ algorithm, parent, text }) => {
      const origin = { algorithm, parentPromptSha256: parent.promptSha256 };
      const prompt = render(text);
      if (prompt === null) return { arm: { ...origin, status: component ? 'invalid_component' : 'invalid_prompt' } };
      const promptSha256 = hash(prompt);
      if (seen.has(promptSha256)) return { arm: { ...origin, status: 'unchanged_or_seen', promptSha256 } };
      seen.add(promptSha256);
      const arm = { ...origin, ...await evaluate(prompt, validation, 'validation'), status: 'scored' };
      const regressions = [...new Set([parent, incumbent].flatMap(reference => criticalRegressions(reference, arm)))];
      return { arm, regressions };
    }));
    if (settled.some(trial => trial.status === 'rejected')) throw new Error(`Round ${number} has an incomplete validation arm`);
    const trials = settled.map(trial => trial.value);
    const eligible = trials.filter(({ regressions }) => regressions?.length === 0).map(({ arm }) => arm);
    const ranked = [...eligible].sort((a, b) => compareArms(a, b, fieldGuided));
    const winner = ranked.find(arm => advances(arm, incumbent, fieldGuided));
    pool.push(...eligible);
    const next = paretoFrontier(pool, winner ?? incumbent, validation, fieldGuided);
    const retained = new Set(next.map(({ arm }) => arm));
    rounds.push({ number, startPromptSha256: incumbent.promptSha256,
      acceptedPromptSha256: winner?.promptSha256 ?? incumbent.promptSha256, parents: parents.map(arm => arm.promptSha256),
      frontier: receipt(frontier), nextFrontier: receipt(next), reflections, arms: trials.map(({ arm }) => arm),
      incumbent: { passes: incumbent.passes, matchedFields: incumbent.matchedFields },
      decisions: trials.map(({ arm, regressions }) => ({
        algorithm: arm.algorithm, parentPromptSha256: arm.parentPromptSha256,
        ...(arm.promptSha256 ? { promptSha256: arm.promptSha256 } : {}),
        ...(arm.status === 'scored' ? { passes: arm.passes, matchedFields: arm.matchedFields, criticalRegressions: regressions } : {}),
        outcome: arm.status !== 'scored' ? arm.status : regressions.length ? 'critical_regression'
          : arm === winner ? 'selected' : retained.has(arm) ? 'retained' : 'pruned',
      })),
    });
    incumbent = winner ?? incumbent;
    frontier = next;
  }
  return { incumbent, rounds };
}

export async function runImprovement(plan, { runtime, append, completed = new Map(), reflections = new Map(),
  priorLiability = 0, signal, beforeHoldout, selectionOnly = false, gepaEngine, gepaTrace,
  tpeEngine, tpeTrace, smacEngine, smacTrace }) {
  const iterative = plan.version >= 2;
  const recordDecisions = plan.version >= 6;
  const fieldGuided = plan.selection === 'field-guided';
  const gradeAnswer = recordDecisions ? gradeStructuredFields : plan.version >= 3 ? gradeStructuredAnswer : grade;
  const { baseline: baselinePrompt, ruleEdits } = plan.prompts;
  const component = componentEditing(plan);
  const { train: trainRows, validation: validationRows, holdout: holdoutRows } = plan.datasets;
  async function infer(role, instructions, input, abort = signal) {
    const maxOutputTokens = role === 'optimizer' ? plan.tokenCaps?.reflection : plan.tokenCaps?.candidate;
    const callSignal = AbortSignal.any([AbortSignal.timeout(60_000), ...(abort ? [abort] : [])]);
    callSignal.throwIfAborted();
    const result = await runtime.call({ role, instructions, input, signal: callSignal,
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }) });
    callSignal.throwIfAborted();
    return { output: result.text, requestId: result.requestId };
  }
  const activeEvaluations = new Map();
  function evaluate(prompt, rows, split) {
    const promptSha256 = hash(prompt);
    if (!iterative) return scoreRows(prompt, promptSha256, rows, split);
    const key = `${split}/${promptSha256}`;
    if (!activeEvaluations.has(key)) {
      activeEvaluations.set(key, scoreRows(prompt, promptSha256, rows, split).finally(() => activeEvaluations.delete(key)));
    }
    return activeEvaluations.get(key);
  }
  async function scoreRows(prompt, promptSha256, rows, split, abort) {
    const evaluations = [];
    for (const row of rows) {
      const key = evaluationKey(split, promptSha256, row.id);
      const cached = completed.get(key);
      const response = cached ? { output: cached.output, requestId: cached.requestId } : await infer('candidate', prompt, row.input, abort);
      const result = { id: row.id, ...response, ...gradeAnswer(response.output, row), critical: row.critical };
      evaluations.push(result);
      await append({ type: 'evaluation', split, promptSha256, ...result, recovered: Boolean(cached) });
      if (iterative) completed.set(key, result);
    }
    return { prompt, promptSha256, evaluations, passes: evaluations.filter(item => item.passed).length,
      criticalFailures: evaluations.filter(item => item.critical && !item.passed).length,
      ...(recordDecisions ? { matchedFields: evaluations.reduce((sum, item) => sum + item.matchedFields, 0) } : {}) };
  }
  async function reflect(parent, number) {
    const { prompt, promptSha256 } = parent;
    const diagnostic = await evaluate(prompt, trainRows, 'train');
    const prior = reflections.get(`${number}/${promptSha256}`);
    const lessons = diagnostic.evaluations.map(row => trainingLesson(trainRows.find(item => item.id === row.id), row));
    const instructions = component
      ? componentInstructions
      : 'Revise the supplied prompt using only the training diagnostics. Return only the replacement prompt. Preserve the task, remove ambiguity and specify the output format.';
    const input = component ? { component: component.read(prompt), objective: plan.component.objective, lessons } : { prompt, lessons };
    const reflection = prior ? { output: prior.output, requestId: prior.requestId }
      : await infer('optimizer', instructions, input);
    if (iterative) await append({ type: 'reflection', round: number, startPromptSha256: promptSha256, ...reflection });
    return reflection;
  }
  async function qualify(baseline, incumbent, rounds, searchEvidence = {}) {
    const selected = { planSha256: hash(plan), selection: { baseline: baseline.promptSha256, candidate: incumbent.promptSha256 }, rounds,
      ...searchEvidence,
      ...(component ? { component: { id: plan.component.id, baseline: component.read(baselinePrompt), candidate: component.read(incumbent.prompt) } } : {}) };
    if (selectionOnly) return { ...selected, liabilityMicrousd: runtime.liabilityMicrousd + priorLiability };
    await beforeHoldout?.(selected);
    signal?.throwIfAborted();
    const holdoutBaseline = await evaluate(baselinePrompt, holdoutRows, 'holdout');
    const holdoutCandidate = incumbent.prompt === baselinePrompt ? holdoutBaseline : await evaluate(incumbent.prompt, holdoutRows, 'holdout');
    const improved = holdoutCandidate.passes > holdoutBaseline.passes && !criticalRegressions(holdoutBaseline, holdoutCandidate).length;
    return { ...selected, holdoutBaseline, holdoutCandidate, improved, liabilityMicrousd: runtime.liabilityMicrousd + priorLiability };
  }
  if (plan.search?.algorithm === 'gepa') {
    const searchSignal = AbortSignal.any([AbortSignal.timeout(90_000), ...(signal ? [signal] : [])]);
    const searched = await runGepaSearch(plan, {
      component, engine: gepaEngine, recorded: gepaTrace, signal: searchSignal,
      async score(prompt, row, split) {
        const result = await scoreRows(prompt, hash(prompt), [row], split, searchSignal);
        return result.evaluations[0];
      },
      async propose(text, diagnostics) {
        const result = await infer('optimizer', componentInstructions, {
          component: text, objective: plan.component.objective,
          lessons: diagnostics.map(({ row, evaluation }) => trainingLesson(row, evaluation)),
        }, searchSignal);
        return result.output;
      },
    });
    const baseline = await evaluate(baselinePrompt, validationRows, 'validation');
    const winner = await evaluate(searched.prompt, validationRows, 'validation');
    const regressions = criticalRegressions(baseline, winner);
    const decision = regressions.length ? 'critical_regression' : advances(winner, baseline, false) ? 'selected' : 'no_progress';
    return qualify(baseline, decision === 'selected' ? winner : baseline, [], { gepa: {
      trace: searched.receipt, metricCalls: searched.metricCalls, proposalCalls: searched.proposalCalls,
      validation: { baselinePasses: baseline.passes, candidatePasses: winner.passes, criticalRegressions: regressions, decision },
    } });
  }
  const algorithm = plan.search?.algorithm;
  if (algorithm === 'tpe' || algorithm === 'smac') {
    const searchSignal = AbortSignal.any([AbortSignal.timeout(90_000), ...(signal ? [signal] : [])]);
    const [engine, recorded] = algorithm === 'tpe' ? [tpeEngine, tpeTrace] : [smacEngine, smacTrace];
    const { baseline, winner, evidence } = await runEditCombinationSearch(plan, {
      component, engine, recorded, signal: searchSignal, criticalRegressions,
      evaluate: prompt => scoreRows(prompt, hash(prompt), validationRows, 'validation', searchSignal),
    });
    return qualify(baseline, winner, [], { [algorithm]: evidence });
  }
  const baseline = await evaluate(baselinePrompt, validationRows, 'validation');
  const fixed = plan.search?.algorithm === 'fixed-component';
  if (plan.search && !fixed) {
    const searches = { beam: beamSearch, genetic: geneticSearch, 'pareto-reflection': paretoReflectionSearch };
    const { incumbent, rounds } = await searches[plan.search.algorithm](plan, { baseline, component, evaluate, reflect });
    return qualify(baseline, incumbent, rounds);
  }
  let incumbent = baseline;
  const rounds = [];
  for (let number = 1; number <= plan.rounds; number++) {
    if (iterative && number > (plan.minimumRounds ?? 0) && incumbent.passes === validationRows.length) break;
    const original = incumbent.prompt;
    const startPromptSha256 = incumbent.promptSha256;
    const base = iterative ? (component?.read(original) ?? original) : baselinePrompt;
    const proposals = ruleEdits.map((patch, index) => ({ algorithm: `rule-edit-${index + 1}`, patch }))
      .filter(({ patch }) => !recordDecisions || !base.includes(patch))
      .map(({ algorithm, patch }) => ({ algorithm, prompt: component ? component.render(base + patch) : base + patch }));
    if (fixed) proposals.push({ algorithm: 'fixed-component', prompt: component.render(plan.search.replacement) });
    let reflection = null;
    if (plan.reflection !== false) {
      reflection = await reflect(incumbent, number);
      proposals.push({ algorithm: 'reflection', prompt: component ? component.render(reflection.output) : reflection.output.trim().slice(0, 2500) });
    }
    const settled = await Promise.allSettled(proposals.map(async proposal => proposal.prompt === null
      ? { algorithm: proposal.algorithm, status: 'invalid_component' }
      : { ...proposal, ...await evaluate(proposal.prompt, validationRows, 'validation'), status: 'scored' }));
    if (iterative && settled.some(arm => arm.status === 'rejected')) throw new Error(`Round ${number} has an incomplete validation arm`);
    const arms = settled.map((arm, index) => arm.status === 'fulfilled' ? arm.value
      : { ...proposals[index], status: 'infrastructure_error' });
    const decisions = arms.map(arm => {
      if (arm.status !== 'scored') return { arm, outcome: arm.status };
      const regressions = criticalRegressions(incumbent, arm);
      const advanced = advances(arm, incumbent, fieldGuided);
      return { arm, criticalRegressions: regressions, outcome: regressions.length ? 'critical_regression' : advanced ? 'eligible' : 'no_progress' };
    });
    const eligible = decisions.filter(item => item.outcome === 'eligible').map(item => item.arm);
    eligible.sort((a, b) => compareArms(a, b, fieldGuided));
    const selected = eligible[0];
    const decisionLog = recordDecisions ? {
      incumbent: { passes: incumbent.passes, matchedFields: incumbent.matchedFields },
      decisions: decisions.map(({ arm, outcome, criticalRegressions }) => ({ algorithm: arm.algorithm,
        ...(arm.status === 'scored' ? { promptSha256: arm.promptSha256, passes: arm.passes, matchedFields: arm.matchedFields, criticalRegressions } : {}),
        outcome: arm === selected ? 'selected' : outcome === 'eligible' ? 'lower_ranked' : outcome })),
    } : {};
    if (selected) incumbent = selected;
    rounds.push({ number, startPromptSha256, acceptedPromptSha256: incumbent.promptSha256, reflection, arms, ...decisionLog });
    if (recordDecisions && !selected && !plan.reflection && number >= plan.minimumRounds) break;
    if (!iterative && (incumbent.passes === validationRows.length || incumbent.prompt === original)) break;
  }
  return qualify(baseline, incumbent, rounds);
}
