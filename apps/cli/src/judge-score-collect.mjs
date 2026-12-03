import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { openAIAgentsRubricJudge, readRubricJudgeOutput } from '../../../packages/adapters/src/openai-agents.ts';
import {
  openAIDecisionsModel, openAIDecisionsRubricJudge, readDecisionsRubricOutput,
} from '../../../packages/adapters/src/openai-decisions.ts';
import { readBytes } from './private-files.ts';
import {
  fields, parseSystemJson, readDriverFileBinding, readFileBytes, reserveDriverImports, runSystemEngine,
} from './system/registry.mjs';

const engineBytes = 4 * 1024 * 1024;
const observationBytes = 8192;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const sha256 = /^[a-f0-9]{64}$/;
const temporarySuffix = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/;
const usage = 'open-evals engine judge-score-collect <dispatch-request.json> --runtime <runtime.json> --execute --max-new-calls <1–128> --out <directory> [--resume]';

const json = value => Buffer.from(JSON.stringify(value) + '\n');
const digest = value => createHash('sha256').update(value).digest('hex');
const boundedInteger = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

async function engine(command, bytes, allowFailure = false) {
  if (bytes.length > engineBytes) throw new Error('Judge score request exceeds 4 MiB');
  const { error, output } = await runSystemEngine([command, '-'], bytes,
    { timeout: 30_000, maxBuffer: engineBytes + 1024 });
  if (error && !(allowFailure && error.code === 3)) {
    throw new Error(`Engine rejected ${command}`);
  }
  return parseSystemJson(output);
}

async function readOptional(path, maximum = engineBytes) {
  try { return await readFileBytes(path, maximum); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function syncDirectory(directory) {
  const dir = await open(directory, 'r');
  try { await dir.sync(); } finally { await dir.close(); }
}

async function writeOnce(directory, name, bytes) {
  const temporary = join(directory, `.${name}.${randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally { await file.close(); }
    await link(temporary, join(directory, name));
  } finally { await unlink(temporary); }
  await syncDirectory(directory);
}

async function publish(directory, name, bytes) {
  const path = join(directory, name);
  let existing = await readOptional(path);
  if (existing === null) {
    try {
      await writeOnce(directory, name, bytes);
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    existing = await readOptional(path);
  }
  if (!existing?.equals(bytes)) throw new Error(`Stored ${name} differs from replay`);
}

function validateObservation(value, job, dispatch, config, responses) {
  if (!fields(value, ['observation', 'usage']) ||
      !fields(value.observation, ['row_id', 'case_fingerprint', 'response_id', 'output']) ||
      !fields(value.usage, ['inputTokens', 'outputTokens'])) {
    throw new Error('Invalid stored rubric observation');
  }
  const { observation, usage } = value;
  if (observation.row_id !== job.row_id || observation.case_fingerprint !== job.case_fingerprint ||
      typeof observation.response_id !== 'string' || !identifier.test(observation.response_id) ||
      responses.has(observation.response_id) ||
      !boundedInteger(usage.inputTokens, 0, config.max_input_tokens) ||
      !boundedInteger(usage.outputTokens, 0, config.max_output_tokens)) {
    throw new Error('Stored rubric observation does not match the admitted row');
  }
  const output = dispatch.decisions_levels
    ? readDecisionsRubricOutput(observation.output, dispatch.decisions_levels)
    : readRubricJudgeOutput(observation.output, dispatch.score_mode, dispatch.metric);
  if (!json(output).equals(json(observation.output))) throw new Error('Stored rubric observation is not normalized');
  return observation;
}

async function recoverObservation(directory, name, job, dispatch, config, responses) {
  const prefix = `.${name}.`;
  let recovered;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.startsWith(prefix) ||
        !temporarySuffix.test(entry.name.slice(prefix.length))) continue;
    const bytes = await readBytes(join(directory, entry.name), observationBytes, true).catch(() => null);
    if (bytes === null) continue;
    try {
      const value = parseSystemJson(bytes);
      if (!json(value).equals(bytes)) continue;
      validateObservation(value, job, dispatch, config, responses);
    } catch { continue; }
    if (recovered && !recovered.equals(bytes)) {
      throw new Error(`Conflicting staged rubric observations for row ${job.row_id}`);
    }
    recovered = bytes;
  }
  if (recovered) await publish(directory, name, recovered);
  return readOptional(join(directory, name), observationBytes);
}

export async function collectJudgeScores(args) {
  const { values, positionals, tokens } = parseArgs({
    args, allowPositionals: true, tokens: true,
    options: {
      runtime: { type: 'string' }, out: { type: 'string' }, execute: { type: 'boolean' },
      resume: { type: 'boolean' }, 'max-new-calls': { type: 'string' },
    },
  });
  const flags = tokens.filter(token => token.kind === 'option').map(token => token.name);
  const maximum = Number(values['max-new-calls']);
  if (positionals.length !== 1 || !values.execute || !values.out || !values.runtime ||
      !boundedInteger(maximum, 1, 128) || new Set(flags).size !== flags.length) {
    throw new Error(usage);
  }
  const requestBytes = await readFileBytes(positionals[0], engineBytes);
  const original = parseSystemJson(requestBytes);
  const dispatch = await engine('judge-score-dispatch', requestBytes);
  const ordinal = dispatch.provider?.id === 'openai-decisions' && Array.isArray(dispatch.decisions_levels);
  if (dispatch.schema !== 'open-evals-judge-score-dispatch-v1' ||
      dispatch.plan_fingerprint !== original.expected_plan_fingerprint ||
      !(dispatch.provider.id === 'openai-agents' || (ordinal && dispatch.provider.model === openAIDecisionsModel))) {
    throw new Error('Select the OpenAI Agents rubric adapter or a pinned Decisions rubric plan');
  }
  if (json(original).length + dispatch.jobs.length * (ordinal ? 2048 : 1024) + 128 > engineBytes) {
    throw new Error('The admitted cases leave insufficient space for the score archive');
  }
  const configFile = resolve(values.runtime);
  const configBytes = await readFileBytes(configFile, 128 * 1024);
  if (digest(configBytes) !== dispatch.provider.configuration_sha256) {
    throw new Error('The runtime configuration differs from the admitted plan');
  }
  const config = parseSystemJson(configBytes);
  if (!fields(config, ['schema', 'driver', 'max_input_tokens', 'max_output_tokens', 'timeout_ms']) ||
      config.schema !== (ordinal ? 'open-evals-decisions-rubric-runtime-v1' : 'open-evals-agents-rubric-runtime-v1') ||
      !boundedInteger(config.max_input_tokens, 2049, 512 * 1024 + 2048) ||
      !boundedInteger(config.max_output_tokens, ordinal ? 0 : 1, 2048) ||
      !boundedInteger(config.timeout_ms, 1, 120_000)) {
    throw new Error('Invalid rubric runtime configuration for the admitted provider');
  }
  const binding = await readDriverFileBinding(dirname(configFile), config.driver, 'rubric judge');
  const directory = resolve(values.out);
  const admission = json({
    schema: 'open-evals-judge-score-collection-v1',
    plan_fingerprint: dispatch.plan_fingerprint,
    instrument_sha256: dispatch.instrument_sha256,
  });
  if (values.resume) {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 ||
        !(await readOptional(join(directory, 'admission.json'), 4096))?.equals(admission)) {
      throw new Error('The collection directory does not match the admitted plan');
    }
  } else {
    await mkdir(directory, { mode: 0o700 });
    await writeOnce(directory, 'admission.json', admission);
    await syncDirectory(dirname(directory));
  }

  const observations = [], responses = new Set();
  let judge, dispatched = 0;
  for (const [index, job] of dispatch.jobs.entries()) {
    if (!identifier.test(job.row_id) || !sha256.test(job.case_fingerprint)) throw new Error('Invalid admitted row');
    const filename = String(index + 1).padStart(3, '0');
    const reservationName = `${filename}-dispatch.json`;
    const observationName = `${filename}-observation.json`;
    const reservation = json({ row_id: job.row_id, case_fingerprint: job.case_fingerprint });
    const existing = await readOptional(join(directory, reservationName), 4096);
    let settled = await readOptional(join(directory, observationName), observationBytes);
    if (existing && !existing.equals(reservation)) throw new Error('Stored dispatch differs from the admitted row');
    if (values.resume && existing && !settled) {
      settled = await recoverObservation(directory, observationName, job, dispatch, config, responses);
    }
    if (existing && !settled) throw new Error(`Unsettled rubric dispatch for row ${job.row_id}; reconcile the provider call before resuming`);
    if (settled) {
      if (!existing) throw new Error('Stored rubric observation has no dispatch reservation');
      const observation = validateObservation(parseSystemJson(settled), job, dispatch, config, responses);
      responses.add(observation.response_id);
      observations.push(observation);
      continue;
    }
    if (dispatched >= maximum) break;
    const signal = AbortSignal.timeout(config.timeout_ms);
    await binding.verify(signal);
    if (!judge) {
      reserveDriverImports([binding]);
      const { loadAgentClient, loadDecisionsClient } = await import(pathToFileURL(binding.module).href);
      const loadClient = ordinal ? loadDecisionsClient : loadAgentClient;
      if (typeof loadClient !== 'function') {
        throw new Error(ordinal ? 'The runtime must export loadDecisionsClient' : 'The runtime must export loadAgentClient');
      }
      const options = {
        ...await loadClient(), model: dispatch.provider.model,
        maxInputTokens: config.max_input_tokens, maxOutputTokens: config.max_output_tokens,
      };
      judge = ordinal
        ? openAIDecisionsRubricJudge({ ...options, levels: dispatch.decisions_levels, question: dispatch.decisions_question })
        : openAIAgentsRubricJudge(options);
    }
    await writeOnce(directory, reservationName, reservation);
    let result;
    try {
      result = await judge({ instructions: dispatch.instructions, input: job.input, mode: dispatch.score_mode,
        metric: dispatch.metric, signal });
    } catch {
      throw new Error(`Rubric dispatch for row ${job.row_id} did not settle; reconcile the provider call before resuming`);
    }
    const stored = json({
      observation: { row_id: job.row_id, case_fingerprint: job.case_fingerprint, response_id: result.responseId, output: result.output },
      usage: result.usage,
    });
    const normalized = validateObservation(parseSystemJson(stored), job, dispatch, config, responses);
    await publish(directory, observationName, stored);
    responses.add(normalized.response_id);
    observations.push(normalized);
    dispatched++;
  }
  if (observations.length !== dispatch.jobs.length) {
    process.stdout.write(json({ status: 'pending', completed: observations.length, total: dispatch.jobs.length, dispatched }));
    return 0;
  }
  const archive = json({
    ...original, instrument_sha256: dispatch.instrument_sha256, observations,
  });
  const report = await engine('judge-score-import', archive, true);
  await publish(directory, 'archive.json', archive);
  await publish(directory, 'report.json', json(report));
  process.stdout.write(json({ status: 'completed', decision: report.decision, fingerprint: report.fingerprint, dispatched }));
  return report.decision === 'pass' ? 0 : 3;
}
