import { editSearchTrials } from './improvement-plan.mjs';

const validEdits = (edits, count) => Array.isArray(edits) && edits.length <= count &&
  [...edits].every((index, position) => Number.isSafeInteger(index) && index >= 0 && index < count &&
    (position === 0 || index > edits[position - 1]));

export async function runEditCombinationSearch(plan, { component, engine, recorded, signal, evaluate, criticalRegressions }) {
  const { rounds, prompts, datasets, search } = plan;
  const algorithm = search.algorithm.toUpperCase();
  const expectedTrials = editSearchTrials(plan);
  const { ruleEdits } = prompts;
  const editable = component.read(prompts.baseline);
  const evaluated = new Map();
  const trials = [];
  let baseline;
  let winnerEdits = [];
  let winner;

  async function score(action) {
    signal.throwIfAborted();
    const edits = action?.edits;
    if (action?.op !== 'score' || Object.keys(action).length !== 2 ||
        !validEdits(edits, ruleEdits.length) || trials.length >= expectedTrials ||
        (trials.length === 0 && edits.length !== 0) ||
        (trials.length === 1 && (edits.length !== 1 || edits[0] !== 0))) {
      throw new Error(`${algorithm} trial exceeds its plan or references unapproved edits`);
    }
    const prompt = component.render(editable + edits.map(index => ruleEdits[index]).join(''));
    if (prompt === null) throw new Error(`${algorithm} edits violate the approved component boundary`);
    if (search.algorithm === 'smac' && trials.some(trial => trial.edits.join(',') === edits.join(','))) {
      throw new Error('SMAC trial repeats an evaluated configuration');
    }
    if (!evaluated.has(prompt)) evaluated.set(prompt, await evaluate(prompt));
    const arm = evaluated.get(prompt);
    baseline ??= arm;
    winner ??= baseline;
    const regressions = criticalRegressions(baseline, arm);
    if (!regressions.length && arm.passes > winner.passes) {
      winner = arm;
      winnerEdits = [...edits];
    }
    trials.push({ edits: [...edits], promptSha256: arm.promptSha256, passes: arm.passes, criticalRegressions: regressions });
    return { score: regressions.length ? -1 : arm.passes / datasets.validation.length };
  }

  let engineWinner;
  if (recorded !== undefined) {
    if (!recorded || Object.keys(recorded).length !== 2 || !Array.isArray(recorded.trials) ||
        recorded.trials.length !== expectedTrials || !validEdits(recorded.winner, ruleEdits.length)) {
      throw new Error(`Invalid ${algorithm} trial evidence`);
    }
    for (const edits of recorded.trials) await score({ op: 'score', edits });
    engineWinner = recorded.winner;
  } else {
    if (!engine) throw new Error(`${algorithm} search requires the registered worker runtime`);
    engineWinner = await engine({ engineVersion: search.engineVersion, seed: search.seed, editCount: ruleEdits.length,
      trials: rounds }, score, signal);
  }
  if (trials.length !== expectedTrials || !validEdits(engineWinner, ruleEdits.length) ||
      engineWinner.join(',') !== winnerEdits.join(',')) {
    throw new Error(`${algorithm} winner differs from validation evidence`);
  }
  return { baseline, winner, evidence: { trace: { trials: trials.map(trial => trial.edits), winner: winnerEdits }, trials } };
}
