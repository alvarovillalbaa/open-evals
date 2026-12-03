const fields = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export async function runGepaSearch(plan, { component, score, propose, engine, recorded, signal }) {
  const { train, validation } = plan.datasets;
  const { engineVersion, maxMetricCalls, seed } = plan.search;
  const baseline = component.read(plan.prompts.baseline);
  const allowed = new Map([[baseline, plan.prompts.baseline]]);
  const rows = new Map([
    ...train.map(row => [row.id, { row, split: 'train' }]),
    ...validation.map(row => [row.id, { row, split: 'validation' }]),
  ]);
  const scores = new Map([[baseline, new Map()]]);
  const validated = new Map();
  const actions = [];
  const minibatchSize = Math.min(3, train.length);
  let metricCalls = 0;
  let proposalCalls = 0;

  async function callback(action) {
    signal?.throwIfAborted();
    const isScore = action?.op === 'score';
    if (!fields(action, ['op', 'text', isScore ? 'rowId' : 'rowIds']) || !allowed.has(action.text)) {
      throw new Error('GEPA callback references an unknown component');
    }
    const { text } = action;
    const prompt = allowed.get(text);
    const evidence = scores.get(text);
    if (isScore) {
      const entry = rows.get(action.rowId);
      if (!entry || (++metricCalls > maxMetricCalls) ||
          (!validated.has(baseline) && (text !== baseline || entry.split !== 'validation'))) {
        throw new Error('GEPA metric callback exceeds its plan or references an unavailable row');
      }
      const evaluation = await score(prompt, entry.row, entry.split);
      evidence.set(action.rowId, evaluation);
      if (entry.split === 'validation' && !validated.has(text) && validation.every(row => evidence.has(row.id))) {
        validated.set(text, validation.filter(row => evidence.get(row.id).passed).length);
      }
      actions.push({ op: 'score', text, rowId: action.rowId });
      return { score: Number(evaluation.passed) };
    }
    if (action.op !== 'propose' || (++proposalCalls > plan.rounds) || !validated.has(text) ||
        !Array.isArray(action.rowIds) || action.rowIds.length !== minibatchSize ||
        action.rowIds.some(id => rows.get(id)?.split !== 'train' || !evidence.has(id))) {
      throw new Error('GEPA proposal exceeds its plan or lacks training evidence');
    }
    const replacement = await propose(text, action.rowIds.map(id => ({ row: rows.get(id).row, evaluation: evidence.get(id) })));
    const compiled = component.render(replacement);
    if (compiled === null) throw new Error('GEPA proposed an invalid component replacement');
    if (!allowed.has(replacement)) {
      allowed.set(replacement, compiled);
      scores.set(replacement, new Map());
    }
    actions.push({ op: 'propose', text, rowIds: [...action.rowIds] });
    return { text: replacement };
  }

  let winner;
  if (recorded !== undefined) {
    if (!fields(recorded, ['actions', 'winner']) || !Array.isArray(recorded.actions) ||
        recorded.actions.length > maxMetricCalls + plan.rounds) throw new Error('Invalid GEPA search evidence');
    for (const action of recorded.actions) await callback(action);
    winner = recorded.winner;
  } else {
    if (!engine) throw new Error('GEPA search requires the registered worker runtime');
    winner = await engine({ engineVersion, baseline, componentId: plan.component.id, seed, maxMetricCalls,
      maxProposals: plan.rounds, trainIds: train.map(row => row.id), validationIds: validation.map(row => row.id) }, callback, signal);
  }
  // GEPA selects the first full-validation candidate with the highest mean score.
  let best = baseline;
  for (const [text, passes] of validated) {
    if (passes > validated.get(best)) best = text;
  }
  const partial = [...scores].some(([text, evidence]) => !validated.has(text) && validation.some(row => evidence.has(row.id)));
  if (partial || !validated.has(baseline) || winner !== best) throw new Error('GEPA winner differs from full validation evidence');
  return { receipt: { actions, winner }, prompt: allowed.get(winner), metricCalls, proposalCalls };
}
