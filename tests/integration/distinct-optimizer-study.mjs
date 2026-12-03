import { createHash } from 'node:crypto';
import { improvementBinding, runImprovementArtifact } from '../../packages/core/src/improvement-evidence.mjs';
import { collectImprovementStudy, improvementStudyArmExecutionId, improvementStudyPlanFingerprint }
  from '../../packages/core/src/improvement-study.mjs';

export const digest = value => createHash('sha256').update(value).digest('hex');
export const optimizerRows = prefix => ['first', 'second'].map(field => ({
  id: prefix + '-' + field, input: prefix + '-' + field, expected: { value: 1 }, critical: false,
}));

export function multiArmOptimizerTemplate(prefix, baseline = 'Header\nInitial\nFooter') {
  return { version: 7, model: 'fixture-model', budgetMicrousd: 100, rounds: 2, minimumRounds: 1, reflection: false,
    selection: 'strict', tokenCaps: { candidate: 64, reflection: 64 }, prompts: { baseline, ruleEdits: [' Alpha', ' Beta'] },
    component: { id: 'rule', start: 'Header\n'.length, end: baseline.indexOf('\nFooter'), objective: 'Improve the rule' },
    datasets: { train: optimizerRows(prefix + '-train'), validation: optimizerRows(prefix + '-validation'),
      holdout: optimizerRows(prefix + '-holdout') } };
}

export async function distinctOptimizerStudy(executionId, prefix = 'offline', templates) {
  const control = multiArmOptimizerTemplate(prefix);
  const bindings = Object.entries(templates ?? { control, beam: { ...control, version: 9, search: { algorithm: 'beam', width: 2 } } })
    .map(([arm, plan]) => [arm, plan, improvementBinding(prefix + '-' + arm, plan, digest('synthetic scoring driver ' + prefix))]);
  const requests = Object.fromEntries(bindings.map(([arm, , { campaignId, bindingFingerprint }]) => [arm, { campaignId, bindingFingerprint }]));
  const plan = { schema: 'open-evals-improvement-study-plan-v2', arms: requests,
    maximumInvocations: bindings.reduce((sum, [, , reference]) => sum + reference.maxCalls, 0), maximumBudgetMicrousd: 200 };
  const expectedStudyFingerprint = improvementStudyPlanFingerprint(plan);
  const sources = {};
  for (const [arm, optimizer, reference] of bindings) {
    const request = { ...requests[arm], ...(executionId ? {
      executionId: improvementStudyArmExecutionId(executionId, expectedStudyFingerprint, arm),
    } : {}) };
    const baseline = optimizer.prompts.baseline.slice(optimizer.component.start, optimizer.component.end);
    const [left, right] = optimizer.prompts.ruleEdits;
    sources[arm] = await runImprovementArtifact({ plan: optimizer, reference, openaiRuntime({ model, append }) {
      let liability = 0;
      return { get liabilityMicrousd() { return liability; }, async call({ instructions, input }) {
        const id = prefix + '-' + arm + '-' + (++liability);
        await append({ type: 'provider-reservation', id, model, amount: 1, liability });
        await append({ type: 'provider-usage', id, model, responseId: id, estimatedMicrousd: 1, liability });
        const edit = instructions.slice(optimizer.component.start + baseline.length, instructions.indexOf('\nFooter'));
        const passed = edit === left + right || (input.includes('-holdout-') ? edit === right
          : input.endsWith('-first') && [left, right].includes(edit));
        return { text: JSON.stringify({ value: Number(passed) }), requestId: id };
      } };
    } }, request);
  }
  const record = await collectImprovementStudy(plan, sources);
  return { record, expectedStudyFingerprint, expectedRecordFingerprint: record.fingerprint };
}
