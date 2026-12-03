import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { openAIDecisionsPreferenceJudge } from '../../../../packages/adapters/src/openai-decisions.ts';
import { parseSystemJson, readBounded, runSystemEngine, SystemWorkerError } from './registry.mjs';

const requestLimit = 2 * 4_194_304 + 4096;
const qualificationExtra = 131_072;
const usage = 'open-evals system pairwise-judge <view-request.json|-> --execute --out <new-receipt.json>';

export function readPairwiseRequest(source) {
  return readBounded(source === '-' ? process.stdin : createReadStream(source), requestLimit);
}

export async function runPairwiseEngine(command, request) {
  const bytes = Buffer.isBuffer(request) ? request : Buffer.from(JSON.stringify(request));
  const extended = ['pairwise-judge-qualify', 'pairwise-judge-qualification-plan'].includes(command);
  const limit = requestLimit + (extended ? qualificationExtra : 0);
  if (bytes.length > limit) throw new SystemWorkerError(422, 'pairwise_judge_request_too_large');
  const maxBuffer = ['pairwise-judge-views', 'human-review-plan'].includes(command)
    ? 2 * 4_194_304 + 65_537 : 2_097_152;
  const { error, output } = await runSystemEngine([command, '-'], bytes,
    { timeout: 15_000, maxBuffer });
  if (error && !(['pairwise-judge-resolve', 'pairwise-judge-qualify', 'pairwise-release-replay'].includes(command) && error.code === 3)) {
    throw new SystemWorkerError(422, 'invalid_pairwise_judge_request');
  }
  return parseSystemJson(output);
}

export async function executePairwiseJudge(args, { key = process.env.OPENAI_API_KEY, transport } = {}) {
  const { values, positionals, tokens } = parseArgs({ args, allowPositionals: true, tokens: true,
    options: { execute: { type: 'boolean' }, out: { type: 'string' } } });
  if (positionals.length !== 1 || !values.execute || !values.out ||
      tokens.filter(token => token.kind === 'option').length !== 2) {
    throw new SystemWorkerError(422, usage);
  }
  if (!key?.trim()) throw new SystemWorkerError(422, 'Set OPENAI_API_KEY for OpenAI Decisions');
  const [source] = positionals;
  const job = await runPairwiseEngine('pairwise-judge-view', await readPairwiseRequest(source));
  const execute = openAIDecisionsPreferenceJudge({ key, transport });
  const file = await open(values.out, 'wx', 0o600);
  try {
    // A failed or interrupted dispatch keeps the reservation. A retry needs an explicit new destination.
    const receipt = await execute(job, AbortSignal.timeout(60_000));
    await file.writeFile(JSON.stringify(receipt) + '\n');
  } finally {
    await file.close();
  }
  return 0;
}
