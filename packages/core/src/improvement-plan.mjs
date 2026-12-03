import { createHash } from 'node:crypto';

const splits = ['train', 'validation', 'holdout'];

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasKeys = (value, keys) => record(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const text = (value, limit) => typeof value === 'string' && Boolean(value.trim()) && value.length <= limit;
const scalar = value => value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isSafeInteger(value);
const safeText = value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0');
const safeComponent = value => safeText(value) && !/<!--|-->/.test(value) && Buffer.byteLength(value) <= 2500;
const maxPromptBytes = 16 * 1024;
const classificationSchema = 'open-evals-improvement-data-classification-v1';
export const groupedClassificationSchema = 'open-evals-improvement-data-classification-v2';
const pin = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const lineageId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);

export function improvementSourceRowKey({ datasetId, rowId }) {
  return JSON.stringify([datasetId, rowId]);
}

function validateDataClassification(classification, datasets, rowIds) {
  if (!hasKeys(classification, ['schema', 'rows']) ||
      ![classificationSchema, groupedClassificationSchema].includes(classification.schema) ||
      !hasKeys(classification.rows, [...rowIds])) {
    throw new Error('Data classification must cover every improvement row exactly once');
  }
  const grouped = classification.schema === groupedClassificationSchema;
  const fields = ['source', 'generationMode', 'sourceProvenance', 'qualityRole', 'evidenceRole', 'sensitivity'];
  if (grouped) fields.push('groupId');
  const origins = new Set();
  const groupSplits = new Map();
  for (const split of splits) {
    for (const { id } of datasets[split]) {
      const entry = classification.rows[id];
      if (!hasKeys(entry, fields) ||
          !hasKeys(entry.source, ['datasetId', 'revisionSha256', 'rowId']) ||
          !lineageId(entry.source.datasetId) || !lineageId(entry.source.rowId) || !pin(entry.source.revisionSha256) ||
          !['live_generated', 'replayed_output', 'synthetic_output', 'imported_observation'].includes(entry.generationMode)) {
        throw new Error('Invalid improvement row provenance');
      }
      if (entry.qualityRole !== split || entry.evidenceRole !== 'evaluated_subject') {
        throw new Error('Improvement row quality and evidence roles must match its use');
      }
      if (!['curated', 'synthetic', 'public_benchmark'].includes(entry.sourceProvenance) ||
          !['public', 'internal'].includes(entry.sensitivity)) {
        throw new Error('Improvement row classification is outside the fixture data boundary');
      }
      const origin = improvementSourceRowKey(entry.source);
      if (origins.has(origin)) throw new Error('Duplicate source row in improvement datasets');
      origins.add(origin);
      if (grouped) {
        if (!lineageId(entry.groupId)) throw new Error('Invalid improvement row group ID');
        const priorSplit = groupSplits.get(entry.groupId);
        if (priorSplit && priorSplit !== split) throw new Error('Improvement row groups must stay in one split');
        groupSplits.set(entry.groupId, split);
      }
    }
  }
}

function validateContinuation(continuation, component) {
  if (!hasKeys(continuation, ['definitionId', 'baselineVersionId', 'history']) ||
      !lineageId(continuation.definitionId) || !lineageId(continuation.baselineVersionId) ||
      !Array.isArray(continuation.history) || continuation.history.length < 1 || continuation.history.length > 8 ||
      !continuation.history.every(entry => {
        const keys = ['artifactFingerprint', 'reportFingerprint'];
        if (entry && Object.hasOwn(entry, 'qualifiedExperimentFingerprint')) keys.push('qualifiedExperimentFingerprint');
        return hasKeys(entry, keys) && keys.every(key => pin(entry[key]));
      }) ||
      ['artifactFingerprint', 'reportFingerprint'].some(key => new Set(continuation.history.map(entry => entry[key])).size !== continuation.history.length) ||
      (component?.source && (component.source.definitionId !== continuation.definitionId ||
        component.source.baselineVersionId !== continuation.baselineVersionId))) {
    throw new Error('Invalid prompt improvement continuation');
  }
}

function validSource(source) {
  return hasKeys(source, ['definitionId', 'baselineVersionId', 'baselineSemanticFingerprint', 'requestId', 'requestFingerprint']) &&
    [source.definitionId, source.baselineVersionId].every(id => safeText(id) && id.length <= 128 && id.trim()) &&
    typeof source.requestId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(source.requestId) &&
    [source.baselineSemanticFingerprint, source.requestFingerprint].every(pin => typeof pin === 'string' && /^[a-f0-9]{64}$/.test(pin));
}

function validateComponent(component, baseline, edits) {
  const keys = ['id', 'start', 'end', 'objective'];
  if (component?.source !== undefined) keys.push('source');
  if (!hasKeys(component, keys) || (keys.length === 5 && !validSource(component.source)) ||
      typeof component.id !== 'string' || !/^[\w.-]{1,128}$/.test(component.id) ||
      !Number.isSafeInteger(component.start) || !Number.isSafeInteger(component.end) ||
      component.start < 0 || component.end < component.start || component.end > baseline.length ||
      !safeText(component.objective) || !component.objective.trim() ||
      Buffer.byteLength(component.objective) > 2048 ||
      !safeComponent(baseline.slice(component.start, component.end)) ||
      !safeText(baseline.slice(0, component.start)) || !safeText(baseline.slice(component.end)) ||
      !edits.every(safeComponent)) {
    throw new Error('Invalid editable component boundary, objective, or rule edit');
  }
}

export function componentEditing(plan) {
  if (!plan.component) return null;
  const { start, end } = plan.component;
  const { baseline } = plan.prompts;
  const prefix = baseline.slice(0, start);
  const suffix = baseline.slice(end);
  return {
    read: prompt => prompt.slice(prefix.length, prompt.length - suffix.length),
    render(replacement) {
      if (!safeComponent(replacement) || !replacement.trim()) return null;
      const prompt = prefix + replacement + suffix;
      return Buffer.byteLength(prompt) <= maxPromptBytes ? prompt : null;
    },
  };
}

function validateFixedComponent(plan) {
  const { search, component, datasets } = plan;
  if (!hasKeys(search, ['algorithm', 'componentId', 'baselineComponentSha256', 'trainInputSha256', 'validationInputSha256', 'replacement']) ||
      search.algorithm !== 'fixed-component' || !component || search.componentId !== component.id ||
      plan.reflection || plan.rounds !== 1 || plan.prompts.ruleEdits.length !== 0) {
    throw new Error('A fixed component campaign requires one round and one pinned editable component');
  }
  const editor = componentEditing(plan);
  const baseline = editor.read(plan.prompts.baseline);
  if (search.baselineComponentSha256 !== sha256(baseline) || search.replacement === baseline || editor.render(search.replacement) === null) {
    throw new Error('Fixed replacement differs from the pinned component or is invalid');
  }
  for (const [split, expected] of [['train', search.trainInputSha256], ['validation', search.validationInputSha256]]) {
    const rows = datasets[split];
    if (!rows.every(row => safeText(row.input)) || sha256(JSON.stringify(rows.map(({ id, input }) => [id, input]))) !== expected) {
      throw new Error(`Fixed replacement differs from the pinned ${split} inputs`);
    }
  }
}

export function editSearchTrials(plan) {
  const maximum = 1 + plan.rounds;
  return plan.search.algorithm === 'smac' ? Math.min(maximum, 2 ** plan.prompts.ruleEdits.length) : maximum;
}

export function improvementCallCeiling(plan) {
  const { train, validation, holdout } = plan.datasets;
  if (plan.search?.algorithm === 'gepa') return plan.search.maxMetricCalls + plan.rounds + 2 * holdout.length;
  if (['tpe', 'smac'].includes(plan.search?.algorithm)) return editSearchTrials(plan) * validation.length + 2 * holdout.length;
  if (plan.search?.algorithm === 'fixed-component') return 2 * (validation.length + holdout.length);
  if (plan.search?.algorithm === 'genetic') {
    const candidates = plan.prompts.ruleEdits.length + (plan.rounds - 1) * plan.search.offspring;
    return (1 + candidates) * validation.length + 2 * holdout.length;
  }
  if (plan.search?.algorithm === 'pareto-reflection') {
    const reflections = 1 + (plan.rounds - 1) * plan.search.parents;
    return (1 + plan.prompts.ruleEdits.length) * validation.length +
      reflections * (train.length + 1 + validation.length) + 2 * holdout.length;
  }
  const reflection = plan.reflection ? validation.length + train.length + 1 : 0;
  const parents = plan.search ? 1 + (plan.rounds - 1) * plan.search.width : plan.rounds;
  return validation.length + parents * plan.prompts.ruleEdits.length * validation.length +
    plan.rounds * reflection + 2 * holdout.length;
}

export function validateImprovementPlan(plan) {
  const fields = ['version', 'model', 'budgetMicrousd', 'rounds', 'prompts', 'datasets'];
  const version = plan?.version;
  const classified = version >= 6 && Object.hasOwn(plan, 'dataClassification');
  if (classified) fields.push('dataClassification');
  if (version >= 6 && Object.hasOwn(plan, 'workspaceFixtureFingerprint')) {
    fields.push('workspaceFixtureFingerprint');
    if (!classified || !pin(plan.workspaceFixtureFingerprint)) {
      throw new Error('Workspace fixture evidence requires a pinned export and classified rows');
    }
  }
  if (version >= 4) fields.push('reflection');
  if (version >= 5) fields.push('minimumRounds');
  if (version >= 6) fields.push('selection', 'tokenCaps');
  const scoped = version === 7 || (version >= 8 && Object.hasOwn(plan, 'component'));
  if (scoped) fields.push('component');
  const continued = version === 8 || (version >= 9 && Object.hasOwn(plan, 'continuation'));
  if (continued) fields.push('continuation');
  if (version >= 9) fields.push('search');
  const maxRounds = version >= 6 ? 6 : 3;
  if (!hasKeys(plan, fields) || ![3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].includes(version) ||
      (version >= 4 && typeof plan.reflection !== 'boolean') ||
      (version >= 5 && (!Number.isSafeInteger(plan.minimumRounds) || plan.minimumRounds < 1 || plan.minimumRounds > plan.rounds)) ||
      !text(plan.model, 120) ||
      !Number.isSafeInteger(plan.budgetMicrousd) || plan.budgetMicrousd < 1 || plan.budgetMicrousd > 12_000_000 ||
      !Number.isSafeInteger(plan.rounds) || plan.rounds < 1 || plan.rounds > maxRounds) {
    throw new Error('Invalid improvement plan version, model, budget, or round limits');
  }
  if (version >= 6 && (!['strict', 'field-guided'].includes(plan.selection) ||
      !hasKeys(plan.tokenCaps, ['candidate', 'reflection']) ||
      Object.values(plan.tokenCaps).some(cap => !Number.isSafeInteger(cap) || cap < 32 || cap > 2048))) {
    throw new Error('Version 6 and later require a selection method and valid output token caps');
  }
  if (version === 9 && (!hasKeys(plan.search, ['algorithm', 'width']) || plan.search.algorithm !== 'beam' ||
      !Number.isSafeInteger(plan.search.width) || plan.search.width < 2 || plan.search.width > 4 || plan.reflection)) {
    throw new Error('Beam search requires a width of 2–4 and authored edits without reflection');
  }
  if (version === 10) {
    const boundedInteger = (value, minimum, maximum) => Number.isSafeInteger(value) && value >= minimum && value <= maximum;
    if (!hasKeys(plan.search, ['algorithm', 'population', 'offspring', 'seed']) || plan.search.algorithm !== 'genetic' ||
        !boundedInteger(plan.search.population, 2, 4) || !boundedInteger(plan.search.offspring, 1, 12) ||
        !boundedInteger(plan.search.seed, 0, 0xffff_ffff) || plan.reflection) {
      throw new Error('Genetic search requires a population of 2–4, 1–12 offspring, an unsigned 32-bit seed and authored edits without reflection');
    }
  }
  if (version === 11 && (!hasKeys(plan.search, ['algorithm', 'parents', 'seed']) ||
      plan.search.algorithm !== 'pareto-reflection' || !plan.reflection ||
      !Number.isSafeInteger(plan.search.parents) || plan.search.parents < 1 || plan.search.parents > 3 ||
      !Number.isSafeInteger(plan.search.seed) || plan.search.seed < 0 || plan.search.seed > 0xffff_ffff)) {
    throw new Error('Pareto reflection requires 1–3 parents per round, an unsigned 32-bit seed and reflection enabled');
  }
  const { prompts, datasets } = plan;
  const minEdits = version >= 11 ? 0 : 1;
  const maxEdits = version >= 6 ? 6 : 4;
  if (!hasKeys(prompts, ['baseline', 'ruleEdits']) || !text(prompts.baseline, scoped ? maxPromptBytes : 2500) ||
      !Array.isArray(prompts.ruleEdits) || prompts.ruleEdits.length < minEdits || prompts.ruleEdits.length > maxEdits ||
      !prompts.ruleEdits.every(edit => text(edit, 500)) || new Set(prompts.ruleEdits).size !== prompts.ruleEdits.length) {
    throw new Error(`Supply a baseline prompt and ${minEdits === 0 ? 'zero' : 'one'} to ${maxEdits} distinct rule edits`);
  }
  if (scoped) {
    if (!safeText(prompts.baseline) || Buffer.byteLength(prompts.baseline) > maxPromptBytes) {
      throw new Error('Invalid or oversized component campaign baseline');
    }
    validateComponent(plan.component, prompts.baseline, prompts.ruleEdits);
  }
  if (version >= 9 && !scoped && ![prompts.baseline, ...prompts.ruleEdits].every(safeText)) {
    throw new Error('Search prompts and edits must be well-formed text');
  }
  if (continued) validateContinuation(plan.continuation, plan.component);
  if (!hasKeys(datasets, splits)) throw new Error('Supply train, validation, and holdout datasets');
  const ids = new Set();
  const inputs = new Set();
  for (const split of splits) {
    const rows = datasets[split];
    if (!Array.isArray(rows) || rows.length === 0) throw new Error(`The ${split} dataset must have rows`);
    for (const row of rows) {
      if (!hasKeys(row, ['id', 'input', 'expected', 'critical']) ||
          typeof row.id !== 'string' || !/^[\w.-]{1,80}$/.test(row.id) ||
          !text(row.input, 8000) || typeof row.critical !== 'boolean' ||
          !record(row.expected) || Object.keys(row.expected).length === 0 || !Object.values(row.expected).every(scalar)) {
        throw new Error(`Invalid row in the ${split} dataset`);
      }
      const input = row.input.trim();
      if (ids.has(row.id) || inputs.has(input)) throw new Error(`Duplicate row ID or input in the ${split} dataset`);
      ids.add(row.id);
      inputs.add(input);
    }
  }
  if (classified) validateDataClassification(plan.dataClassification, datasets, ids);
  if (version === 12) validateFixedComponent(plan);
  if (version === 13) {
    const { search } = plan;
    const minimumCalls = 2 * (Math.min(3, datasets.train.length) + datasets.validation.length);
    if (!hasKeys(search, ['algorithm', 'engineVersion', 'maxMetricCalls', 'seed']) ||
        search.algorithm !== 'gepa' || search.engineVersion !== '0.0.27' ||
        !Number.isSafeInteger(search.maxMetricCalls) || search.maxMetricCalls < minimumCalls ||
        !Number.isSafeInteger(search.seed) || search.seed < 0 || search.seed > 0xffff_ffff ||
        !scoped || !componentEditing(plan).read(prompts.baseline).trim() ||
        prompts.ruleEdits.length !== 0 || !plan.reflection || plan.selection !== 'strict' || plan.minimumRounds !== 1) {
      throw new Error('GEPA requires one editable component, strict selection, a pinned engine, and a funded search round');
    }
  }
  if (version === 14 || version === 15) {
    const { search } = plan;
    const [algorithm, engineVersion] = version === 14 ? ['tpe', '4.9.0'] : ['smac', '2.4.1'];
    if (!hasKeys(search, ['algorithm', 'engineVersion', 'seed']) ||
        search.algorithm !== algorithm || search.engineVersion !== engineVersion ||
        !Number.isSafeInteger(search.seed) || search.seed < 0 || search.seed > 0xffff_ffff ||
        !scoped || plan.reflection || plan.selection !== 'strict' || plan.rounds < 3 ||
        plan.minimumRounds !== plan.rounds || prompts.ruleEdits.length < 1) {
      throw new Error(`${algorithm.toUpperCase()} requires one editable component, authored edits, strict selection, and 3–6 pinned trials`);
    }
    const editor = componentEditing(plan);
    const base = editor.read(prompts.baseline);
    if (!base.trim() || editor.render(base + prompts.ruleEdits.join('')) === null ||
        prompts.ruleEdits.some(edit => base.includes(edit))) {
      throw new Error(`${algorithm.toUpperCase()} edits must fit the approved component and differ from its baseline`);
    }
  }
  if (version >= 9 && improvementCallCeiling(plan) > 256) {
    throw new Error('An improvement campaign can make at most 256 logical calls');
  }
  return plan;
}

export function gradeStructuredFields(output, { expected }) {
  let answer;
  const invalid = { passed: false, cause: 'format', matchedFields: 0 };
  try { answer = JSON.parse(output); } catch { return invalid; }
  const keys = Object.keys(expected);
  // With flat values, each colon outside a JSON string must introduce one distinct property.
  const separators = [...output.matchAll(/"(?:[^"\\]|\\.)*"|:/gs)].filter(token => token[0] === ':').length;
  if (separators !== keys.length || !hasKeys(answer, keys) ||
      !keys.every(key => scalar(answer[key]) && typeof answer[key] === typeof expected[key] &&
      (answer[key] === null) === (expected[key] === null))) {
    return invalid;
  }
  const matchedFields = keys.filter(key => answer[key] === expected[key]).length;
  const passed = matchedFields === keys.length;
  return { passed, cause: passed ? null : 'value', matchedFields };
}

export function gradeStructuredAnswer(output, row) {
  const { passed, cause } = gradeStructuredFields(output, row);
  return { passed, cause };
}
