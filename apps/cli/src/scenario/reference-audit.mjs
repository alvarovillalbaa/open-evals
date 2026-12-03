import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const statuses = new Set(['met', 'missed', 'input_missing']);

function agreement(pairs) {
  return {
    compared: pairs.length,
    agreed: pairs.filter(({ reference, judgment }) => reference === judgment).length,
    passedDespiteReferenceFail: pairs.filter(({ reference, judgment }) => !reference && judgment).length,
    failedDespiteReferencePass: pairs.filter(({ reference, judgment }) => reference && !judgment).length,
  };
}

export function compareReferenceLabels(labels, scenarios, replays, judged) {
  if (labels?.protocol !== 'scenario-reference-labels-v1' || typeof labels.source !== 'string' ||
      !labels.source.trim() || !Array.isArray(labels.cases) || labels.cases.length !== judged.length) {
    throw new Error('Reference labels must cover the exact reviewed cohort');
  }
  const byRun = new Map(labels.cases.map(label => [label?.runId, label]));
  if (byRun.size !== judged.length) throw new Error('Duplicate reference label run IDs');
  const referenceCases = judged.map(row => {
    const label = byRun.get(row.runId);
    const replay = replays.get(row.runId);
    const scenario = scenarios.find(item => item.id === row.scenarioId);
    if (!label || !scenario || replay?.replay !== 'verified' || label.scenarioId !== row.scenarioId ||
        label.scenarioSha256 !== replay.scenarioHash || label.scenarioSha256 !== digest(scenario) ||
        label.transcriptSha256 !== digest(replay.transcript)) throw new Error('Reference label does not match the replayed trace');
    const rubric = scenario.evaluation.success_criteria;
    if (!Array.isArray(label.criteria) || label.criteria.length !== rubric.length || label.criteria.some((item, index) =>
      !item || item.criterion !== index + 1 || !statuses.has(item.status) || typeof item.note !== 'string' || !item.note.trim() ||
      !Array.isArray(item.turns) || !item.turns.length || new Set(item.turns).size !== item.turns.length ||
      item.turns.some(turn => !Number.isSafeInteger(turn) || turn < 1 || turn > replay.transcript.length))) {
      throw new Error('Invalid reference criterion or evidence turn');
    }
    const inputMissing = label.criteria.some(item => item.status === 'input_missing');
    const referencePassed = inputMissing ? null : label.criteria.every(item => item.status === 'met');
    return { runId: row.runId, scenarioId: row.scenarioId, transcriptSha256: label.transcriptSha256, referencePassed,
      criteria: label.criteria.map((item, index) => ({ ...item, expected: rubric[index] })) };
  });
  const comparable = referenceCases.flatMap((item, index) => item.referencePassed === null ? [] : [{
    reference: item.referencePassed, row: judged[index],
  }]);
  const summary = {
    comparableCases: comparable.length,
    missingInput: referenceCases.length - comparable.length,
    referencePasses: comparable.filter(item => item.reference).length,
    original: agreement(comparable.map(({ reference, row }) => ({ reference, judgment: row.original.passed }))),
    repeated: agreement(comparable.flatMap(({ reference, row }) => row.repeats.outcomes.map(judgment => ({ reference, judgment: judgment.passed })))),
    stableRepeats: agreement(comparable.filter(({ row }) => row.repeats.stable)
      .map(({ reference, row }) => ({ reference, judgment: row.repeats.outcomes[0].passed }))),
    cascade: agreement(comparable.map(({ reference, row }) => ({ reference, judgment: row.cascade.passed }))),
  };
  return { source: labels.source, summary, cases: referenceCases };
}
