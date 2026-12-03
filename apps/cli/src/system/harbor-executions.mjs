import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stableHash, stableStringify } from '../../../../packages/core/src/hash.ts';
import { HARBOR_EXECUTION_REQUEST_BYTES, readHarborExecutionRequest as parseRequest,
  readHarborExecutionReceipt as parseReceipt, readHarborRunRecord } from '../../../../packages/core/src/harbor-execution.ts';
import { PromptFileError, readBytes, writePrivateBytes } from '../private-files.ts';
import { readHarborJobArchive } from './harbor-archive.mjs';
import { executeHarbor } from './harbor.mjs';
import { fields, parseSystemJson, SYSTEM_ARTIFACT_BYTES, SystemWorkerError } from './registry.mjs';

export const HARBOR_EXECUTIONS_PATH = '/v1/harbor/executions';
export { HARBOR_EXECUTION_REQUEST_BYTES };
const sha = /^[a-f0-9]{64}$/;
const label = /^[a-z0-9][a-z0-9-]{0,79}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const inputKinds = ['config', 'draft', 'catalog'];
const runner = fileURLToPath(new URL('../../../../python/open_evals_engine/examples/harbor_managed_job.py', import.meta.url));
const cli = fileURLToPath(new URL('../../bin/open-evals.mjs', import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const problem = (status, code) => new SystemWorkerError(status, `harbor_execution_${code}`);

export function readHarborExecutionRequest(value) {
  try { return parseRequest(value); }
  catch { throw problem(422, 'request_invalid'); }
}

export function readHarborExecutionReceipt(value, input) {
  try { return parseReceipt(value, input); }
  catch { throw problem(500, 'receipt_invalid'); }
}

async function readOptional(path, maximum) {
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  return info && readBytes(path, maximum, true);
}

async function approvedInput(root, entry, kind) {
  const file = entry[kind];
  if (typeof file !== 'string' || !file || isAbsolute(file) || file.split('/').includes('..')) throw new Error('Invalid Harbor input path');
  const path = await realpath(join(root, file));
  const scoped = relative(root, path);
  if (!scoped || scoped.startsWith('../') || scoped === '..' || isAbsolute(scoped)) throw new Error('Invalid Harbor input path');
  const expected = entry[`${kind}Sha256`];
  if (typeof expected !== 'string' || !sha.test(expected) || digest(await readBytes(path, 1024 * 1024)) !== expected) {
    throw new Error('Harbor input differs from its registry pin');
  }
  return path;
}

function runNative(python, env, root, entry, files, directory) {
  const args = ['-I', '-B', runner, 'run', '--open-evals-cli', cli, '--job-directory', directory,
    '--expected-catalog-fingerprint', entry.catalogFingerprint,
    '--expected-managed-plan-fingerprint', entry.managedPlanFingerprint];
  for (const [index, kind] of inputKinds.entries()) args.push(`--${kind}`, files[index], `--expected-${kind}-sha256`, entry[`${kind}Sha256`]);
  return new Promise((resolve, reject) => {
    execFile(python, args, { cwd: root, env, timeout: entry.timeoutMs, killSignal: 'SIGKILL',
      maxBuffer: SYSTEM_ARTIFACT_BYTES, encoding: 'buffer' }, (error, output) => {
      try {
        if (error && error.code !== 3) throw error;
        const value = parseSystemJson(output);
        const record = readHarborRunRecord(value?.record);
        if (value.managedPlanFingerprint !== entry.managedPlanFingerprint ||
            stableHash(value.managedPlan, 64) !== entry.managedPlanFingerprint || value.catalogFingerprint !== entry.catalogFingerprint ||
            value.jobDirectory !== directory || value.jobId !== record.job_id || !uuid.test(value.jobId) ||
            (record.decision === 'pass') !== !error || value.planFingerprint !== record.plan_fingerprint) {
          throw new Error('Harbor result differs from its approval');
        }
        resolve(record);
      } catch (cause) { reject(cause); }
    });
  });
}

export async function openHarborExecutions(registryFile, jobsDirectory, { python, maxActive = 1 }) {
  const registry = await realpath(registryFile);
  const root = dirname(registry);
  const info = await lstat(jobsDirectory);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) {
    throw new Error('Harbor jobs require a private directory owned by the worker');
  }
  const jobs = await realpath(jobsDirectory);
  const manifest = parseSystemJson(await readBytes(registry, 1024 * 1024));
  if (!fields(manifest, ['schema', 'jobs']) || manifest.schema !== 'open-evals-harbor-execution-registry-v1' ||
      !Array.isArray(manifest.jobs) || !manifest.jobs.length || manifest.jobs.length > 128 || !isAbsolute(python ?? '')) {
    throw new Error('Invalid Harbor execution registry or interpreter');
  }
  await access(python, constants.X_OK);
  await access(jobs, constants.W_OK);
  const entries = new Map();
  for (const entry of manifest.jobs) {
    if (!fields(entry, ['id', 'managedPlanFingerprint', 'catalogFingerprint', 'timeoutMs',
      ...inputKinds.flatMap(kind => [kind, `${kind}Sha256`])]) || typeof entry.id !== 'string' || !label.test(entry.id) || entries.has(entry.id) ||
      ![entry.managedPlanFingerprint, entry.catalogFingerprint].every(pin => typeof pin === 'string' && sha.test(pin)) ||
      !Number.isSafeInteger(entry.timeoutMs) || entry.timeoutMs < 1000 || entry.timeoutMs > 86_400_000) {
      throw new Error('Invalid Harbor job registration');
    }
    await Promise.all(inputKinds.map(kind => approvedInput(root, entry, kind)));
    entries.set(entry.id, entry);
  }
  const active = new Set();
  const env = Object.fromEntries(['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'OPEN_EVALS_PYTHON']
    .filter(key => Object.hasOwn(process.env, key)).map(key => [key, process.env[key]]));
  env.TMPDIR = jobs;
  env.HARBOR_TELEMETRY = '0';
  env.PYTHONDONTWRITEBYTECODE = '1';

  async function sync() {
    const fd = await open(jobs, 'r');
    try { await fd.sync(); } finally { await fd.close(); }
  }

  const claimPath = ({ executionId }) => join(jobs, `${executionId}.claim.json`);
  const resultPath = ({ executionId }) => join(jobs, `${executionId}.result.json`);
  const nativeDirectory = ({ executionId }) => join(jobs, executionId);

  async function read(input) {
    const claim = await readOptional(claimPath(input), HARBOR_EXECUTION_REQUEST_BYTES);
    if (!claim) return undefined;
    if (claim.toString('utf8') !== stableStringify(input)) throw problem(409, 'reservation_conflict');
    const raw = await readOptional(resultPath(input), SYSTEM_ARTIFACT_BYTES);
    if (!raw) return { ...input, state: active.has(input.executionId) ? 'running' : 'outcome_unavailable' };
    const receipt = readHarborExecutionReceipt(parseSystemJson(raw), input);
    if (receipt.state !== 'completed' && receipt.state !== 'failed') throw problem(500, 'receipt_invalid');
    await sync();
    return receipt;
  }

  async function status(value) {
    const input = readHarborExecutionRequest(value);
    const receipt = await read(input);
    if (!receipt) throw problem(404, 'not_found');
    return receipt;
  }

  async function settle(input, entry, files) {
    let receipt;
    try {
      const record = await runNative(python, env, root, entry, files, nativeDirectory(input));
      receipt = { ...input, state: 'completed', record };
    } catch {
      receipt = { ...input, state: 'failed', error: 'harbor_runner_failed' };
    }
    const raw = Buffer.from(JSON.stringify({ ...receipt, fingerprint: stableHash(receipt, 64) }));
    if (raw.length > SYSTEM_ARTIFACT_BYTES) throw problem(500, 'receipt_too_large');
    await writePrivateBytes(resultPath(input), raw);
    await sync();
  }

  return {
    list: () => ({ jobs: [...entries.values()].map(({ id, managedPlanFingerprint }) => ({ id, managedPlanFingerprint })) }),
    async start(value) {
      const input = readHarborExecutionRequest(value);
      const previous = await read(input);
      if (previous) return previous;
      const entry = entries.get(input.registrationId);
      if (!entry) throw problem(404, 'registration_not_found');
      if (entry.managedPlanFingerprint !== input.managedPlanFingerprint) throw problem(409, 'approval_mismatch');
      let files;
      try { files = await Promise.all(inputKinds.map(kind => approvedInput(root, entry, kind))); }
      catch { throw problem(409, 'registration_inputs_changed'); }
      if (active.size >= maxActive || active.has(input.executionId)) throw problem(503, 'busy');
      active.add(input.executionId);
      let owner;
      try {
        owner = await writePrivateBytes(claimPath(input), Buffer.from(stableStringify(input)));
        if (owner === 'created') await sync();
      } catch (error) {
        active.delete(input.executionId);
        if (error instanceof PromptFileError && error.code === 'prompt_file_exists') throw problem(409, 'reservation_conflict');
        throw error;
      }
      if (owner !== 'created') {
        active.delete(input.executionId);
        return status(input);
      }
      // A durable claim with no receipt remains visible after an interruption or write failure.
      void settle(input, entry, files).catch(() => undefined).finally(() => active.delete(input.executionId));
      return { ...input, state: 'running' };
    },
    status,
    async sources(value) {
      const input = readHarborExecutionRequest(value);
      const receipt = await status(input);
      if (receipt.state !== 'completed') throw problem(409, 'sources_unavailable');
      const sources = await readHarborJobArchive(nativeDirectory(input));
      const pin = await executeHarbor('source-pin', sources);
      if (pin.sourceFingerprint !== receipt.record.source_fingerprint) throw problem(409, 'archive_changed');
      return { plan: receipt.record.plan, sources, expectedPlanFingerprint: receipt.record.plan_fingerprint,
        expectedSourceFingerprint: pin.sourceFingerprint };
    },
  };
}
