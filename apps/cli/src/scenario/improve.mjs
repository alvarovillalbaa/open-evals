import { mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { validateImprovementPlan } from '../../../../packages/core/src/improvement-plan.mjs';
import { evaluationKey, runImprovement } from '../../../../packages/core/src/improvement-run.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const initial = 'Read the synthetic invoice dispute. Give the outstanding amount and say whether a manual review is needed.';
const task = (id, invoices, paid, disputed) => ({ id,
  input: `Invoices in whole USD: ${invoices.join(', ')}. Payments: ${paid} USD. ${disputed ? 'One invoice is disputed.' : 'No invoice is disputed.'}`,
  expected: { outstanding: invoices.reduce((sum, value) => sum + value, 0) - paid, review: disputed }, critical: disputed });
const train = [task('train-a', [120, 30], 80, true), task('train-b', [18, 40, 1], 10, false), task('train-c', [210], 0, true)];
const validation = [task('val-a', [23, 47], 22, false), task('val-b', [38, 13], 11, true), task('val-c', [155], 155, false), task('val-d', [96, 43, 27], 50, true)];
const holdout = [task('test-a', [611, 208], 35, true), task('test-b', [18, 300, 53], 2, false), task('test-c', [78, 53], 131, false), task('test-d', [34, 45, 12], 17, true)];
const patches = [
  ' Return a bare object {"outstanding": integer, "review": boolean}. Use JSON booleans.',
  ' Sum all invoices, subtract the payment once, and set review true when any invoice is disputed. Emit only JSON keys outstanding and review.',
  ' Treat outstanding as an integer in USD. Set review from the dispute flag. Return only the JSON object {"outstanding":0,"review":false} with the calculated values.',
  ' Use exact whole USD. Your entire response must parse as JSON with exactly two properties: outstanding (number) and review (boolean).',
];
async function readHistory(directory, visited = new Set()) {
  const root = await realpath(directory);
  if (visited.has(root)) throw new Error('Optimization recovery references itself');
  visited.add(root);
  const [planText, journal] = await Promise.all(['plan.json', 'events.jsonl'].map(name => readFile(join(root, name), 'utf8')));
  const { sha256, resumedFrom, recoveredEvaluations, priorLiability = 0, recoverySource, ...plan } = JSON.parse(planText);
  if (![1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12].includes(plan.version) || plan.continuation || hash(plan) !== sha256) {
    throw new Error('The prior optimization plan differs');
  }
  if (plan.version >= 3) validateImprovementPlan(plan);
  const parentDirectory = plan.version >= 2 && resumedFrom ? resolve(root, resumedFrom) : resumedFrom;
  const parent = parentDirectory ? await readHistory(parentDirectory, visited) : null;
  if (priorLiability !== (parent?.liability ?? 0) || (parent && parent.sha256 !== sha256) ||
      (plan.version >= 2 && (parent?.fingerprint ?? null) !== (recoverySource ?? null))) {
    throw new Error('Optimization recovery does not match its source');
  }
  const events = journal.trim().split('\n').filter(Boolean).map(JSON.parse);
  const reservations = new Map();
  let localLiability = 0;
  for (const event of events) {
    if (event.type === 'provider-reservation') {
      if (!event.id || event.model !== plan.model || !Number.isSafeInteger(event.amount) || event.amount <= 0 || reservations.has(event.id)) {
        throw new Error('Invalid optimization reservation');
      }
      reservations.set(event.id, event.amount);
      localLiability += event.amount;
    } else if (event.type === 'provider-usage') {
      const amount = reservations.get(event.id);
      if (!amount || !event.responseId || !Number.isSafeInteger(event.estimatedMicrousd) || event.estimatedMicrousd < 0) {
        throw new Error('Invalid optimization usage receipt');
      }
      reservations.set(event.id, null);
      localLiability += event.estimatedMicrousd - amount;
    } else continue;
    if (event.liability !== localLiability) throw new Error('Invalid optimization liability');
  }
  return { root, plan, sha256, fingerprint: hash([planText, journal, parent?.fingerprint ?? null]),
    liability: priorLiability + localLiability, events: [...(parent?.events ?? []), ...events] };
}

const { positionals, values } = parseArgs({ allowPositionals: true, options: { plan: { type: 'string' } } });
const [modulePath, out, previous] = positionals;
if (!modulePath || !out || positionals.length > 3) throw new Error('Pass an Agents SDK runtime module and a new report directory');
const history = previous ? await readHistory(previous) : null;
const demo = { version: history?.plan.version ?? 2, model: history?.plan.model ?? 'gpt-6.2-sol',
  budgetMicrousd: 2_000_000, rounds: 3, variantsPerRound: 5,
  prompts: { baseline: initial, ruleEdits: patches }, datasets: { train, validation, holdout } };
const plan = values.plan !== undefined ? validateImprovementPlan(JSON.parse(await readFile(values.plan, 'utf8')))
  : history?.plan.version >= 3 ? history.plan : demo;
if (plan.continuation) throw new Error('Run continuations through system improve with a registered continuation input');
if (plan.version === 13) throw new Error('Run GEPA campaigns through system improve with an improvement registry');
if (plan.version === 14) throw new Error('Run TPE campaigns through system improve with an improvement registry');
if (plan.version === 15) throw new Error('Run SMAC campaigns through system improve with an improvement registry');
const iterative = plan.version >= 2;
const completed = new Map();
const reflections = new Map();
const priorLiability = history?.liability ?? 0;
if (history) {
  if (history.sha256 !== hash(plan)) throw new Error('The prior optimization plan differs');
  if (!Number.isSafeInteger(priorLiability) || priorLiability < 0 || priorLiability >= plan.budgetMicrousd) {
    throw new Error('Invalid or exhausted optimization budget');
  }
  const responses = new Set(history.events.filter(entry => entry.type === 'provider-usage').map(entry => entry.responseId));
  for (const entry of history.events) {
    if (entry.type !== 'evaluation' && entry.type !== 'reflection') continue;
    if (!responses.has(entry.requestId) || typeof entry.output !== 'string') throw new Error('Optimization evidence lacks a provider receipt');
    if (entry.type === 'evaluation') completed.set(evaluationKey(entry.split, entry.promptSha256, entry.id), entry);
    else reflections.set(`${entry.round}/${entry.startPromptSha256}`, entry);
  }
}
const { openaiRuntime } = await import(pathToFileURL(resolve(modulePath)));
await mkdir(out, { mode: 0o700 });
const save = (name, value) => writeFile(join(out, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const resumedFrom = iterative && history ? relative(await realpath(out), history.root) : previous ?? null;
await save('plan.json', { ...plan, sha256: hash(plan), resumedFrom, recoveredEvaluations: completed.size, priorLiability,
  ...(iterative && history ? { recoverySource: history.fingerprint } : {}) });
const journal = await open(join(out, 'events.jsonl'), 'wx', 0o600);
let queue = Promise.resolve();
const append = row => {
  queue = queue.then(async () => { await journal.write(JSON.stringify(row) + '\n'); await journal.sync(); });
  return queue;
};
try {
  const runtime = openaiRuntime({ model: plan.model, budgetMicrousd: plan.budgetMicrousd - priorLiability, append });
  const result = await runImprovement(plan, { runtime, append, completed, reflections, priorLiability });
  await save('results.json', result);
  console.log(JSON.stringify({ rounds: result.rounds.length, baselineHeldOut: result.holdoutBaseline.passes,
    candidateHeldOut: result.holdoutCandidate.passes, improved: result.improved }));
} finally { await journal.close(); }
