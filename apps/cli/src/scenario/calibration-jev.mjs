import { open, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { openAIDecisionsDecider, openAIDecisionsModel } from '../../../../packages/adapters/src/openai-decisions.ts';
import { criterionJudgeInstructions, holisticJudgeInstructions, jevJudge, parseVerdict,
  scenarioJudgeEvidence } from '../../../../packages/core/src/scenario-run.ts';
import { readCampaign, replayCampaign } from './archive.mjs';
import { gatewayJev } from './jev.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  'jev-model': { type: 'string' }, 'fallback-model': { type: 'string' },
  decisions: { type: 'boolean' }, execute: { type: 'boolean' },
} });
const [runDirectory, runtimeModule, out] = positionals;
if (positionals.length !== 3 || !runDirectory || !runtimeModule || !out) throw new Error('Pass trace directory, Agents SDK runtime module, and new output file');
if (values.execute && !values.decisions) throw new Error('--execute applies only to --decisions');
if (values.decisions && (values['jev-model'] || !values['fallback-model']?.trim())) {
  throw new Error('For --decisions provide --fallback-model and omit --jev-model');
}

const threshold = 0.85;
const fallbackBudgetMicrousd = 2_000_000;
const judgeInvocations = events => events.filter(row => row.type === 'invoked' && row.stage === 'judge');
const archive = values.decisions ? await readCampaign(runDirectory) : null;
const journal = archive ? null : await readFile(join(runDirectory, 'events.jsonl'), 'utf8');
const rows = judgeInvocations(archive?.events ?? journal.trim().split('\n').map(JSON.parse));
if (rows.length < 1 || rows.length > 18) throw new Error('Select 1–18 authored synthetic traces');
if (rows.some(row => Object.values(criterionJudgeInstructions).includes(row.instructions))) {
  throw new Error('Cascade calibration requires holistic judge traces');
}
const sourceJournalSha256 = archive?.fingerprints.journalSha256 ?? createHash('sha256').update(journal).digest('hex');

async function verifySource() {
  if (archive.plan.recovery || archive.fingerprints.resultFileSha256 === null) {
    throw new Error('Decisions calibration requires an original campaign with completed results');
  }
  const verified = new Map((await replayCampaign(archive)).map(row => [row.runId, row]));
  const original = new Map(archive.original.map(row => [row.runId, row]));
  if (rows.length !== archive.original.length || original.size !== rows.length ||
      new Set(rows.map(row => row.runId)).size !== rows.length) {
    throw new Error('Decisions calibration requires one judge invocation per archived case');
  }
  for (const invocation of rows) {
    const row = verified.get(invocation.runId);
    const recorded = original.get(invocation.runId);
    const scenario = archive.plan.scenarios.find(item => item.id === invocation.scenarioId);
    if (row?.replay !== 'verified' || row.originalStatus !== 'scored' || !scenario || row.scenarioId !== scenario.id ||
        recorded.passed !== row.passed || !isDeepStrictEqual(recorded.transcript, row.transcript) ||
        !isDeepStrictEqual(recorded.verdict, row.verdict) || invocation.instructions !== holisticJudgeInstructions ||
        !isDeepStrictEqual(invocation.input, scenarioJudgeEvidence(scenario, row.transcript))) {
      throw new Error('Decisions calibration could not verify the archived judge evidence');
    }
  }
}

async function main() {
  const provider = values.decisions ? 'openai-decisions' : 'gateway-jev';
  const metadata = { sourceJournalSha256,
    ...(archive ? { provider, sourceCampaign: archive.fingerprints, requestedDecisionsModel: openAIDecisionsModel } : {}),
    ...(values['jev-model'] ? { requestedJevModel: values['jev-model'] } : {}),
    ...(values['fallback-model'] ? { requestedFallbackModel: values['fallback-model'] } : {}),
    threshold };
  if (archive) {
    await verifySource();
    if (!values.execute) {
      console.log(JSON.stringify({ ...metadata, maximumDecisionRequests: rows.length, fallbackBudgetMicrousd,
        cases: rows.map(({ runId, scenarioId }) => ({ runId, scenarioId })) }, null, 2));
      return;
    }
  }
  const receipts = [];
  const append = async event => { receipts.push(event); };
  const decisionIds = new Set();
  const decide = archive ? openAIDecisionsDecider({ key: process.env.OPENAI_API_KEY, threshold, onUsage: event => {
    if (decisionIds.has(event.requestId)) throw new Error('Duplicate Decisions request ID');
    decisionIds.add(event.requestId);
    return append(event);
  } }) : gatewayJev({ key: process.env.AI_GATEWAY_API_KEY, model: values['jev-model'], append });
  const { openaiRuntime } = await import(pathToFileURL(resolve(runtimeModule)));
  const fallback = openaiRuntime({ model: values['fallback-model'] ?? 'gpt-5.4-mini-2026-03-17',
    budgetMicrousd: fallbackBudgetMicrousd, append });
  const judge = jevJudge({ decide, threshold, onDecision: append,
    ...(archive ? { decisionLabel: 'OpenAI Decisions' } : {}),
    fallback: async ({ stage, instructions, input, signal }) => {
      const result = await fallback.call({ role: stage, instructions, input, signal });
      return { output: result.text, provider: fallback.identity.provider, model: fallback.identity.model, requestId: result.requestId };
    },
  });
  const output = archive ? await open(out, 'wx', 0o600) : null;
  const results = [];
  try {
    for (const row of rows) {
      const request = { stage: 'judge', input: row.input, instructions: row.instructions, signal: AbortSignal.timeout(70_000) };
      try {
        const result = await judge(request);
        results.push({ runId: row.runId, scenarioId: row.scenarioId, status: 'scored', provider: result.provider, model: result.model,
          requestId: result.requestId, verdict: parseVerdict(result.output, row.input.transcript.length) });
      } catch {
        results.push({ runId: row.runId, scenarioId: row.scenarioId, status: 'infrastructure_error' });
      }
    }
    const report = JSON.stringify({ ...metadata, results, receipts }, null, 2) + '\n';
    if (output) await output.writeFile(report);
    else await writeFile(out, report, { flag: 'wx', mode: 0o600 });
  } finally {
    await output?.close();
  }
  const scored = results.filter(result => result.status === 'scored').length;
  console.log(JSON.stringify({ scored, total: results.length, escalated: receipts.filter(receipt => receipt.escalate).length }));
  if (scored !== results.length) process.exitCode = 3;
}

await main();
