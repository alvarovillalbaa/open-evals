import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { devNull } from 'node:os';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseJsonWithUniqueKeys } from '../../../../packages/core/src/strict-json.ts';
import { stableHash } from '../../../../packages/core/src/hash.ts';
import { describeDriverFiles } from '../../../../packages/core/src/driver-files.mjs';
import { projectSystemSpanInputs, SystemSpanInputError } from '../../../../packages/core/src/system-span-inputs.ts';
import { measuredSystemUsage } from '../../../../packages/core/src/system-suite-batch.ts';
import { compareSystemRelease, countSystemJudgments, projectSystemCalibrationCase, readSystemArtifactRequest, readSystemPlan,
  replaySystemArtifact, runSystemArtifact, systemBindingReference, systemReleasePlanFingerprint, verifySystemRelease,
} from '../../../../packages/core/src/system-run.ts';

export { SYSTEM_RELEASE_INPUT_BYTES } from '../../../../packages/core/src/system-run.ts';

export const SYSTEM_REQUEST_BYTES = 512 * 1024;
export const SYSTEM_ARTIFACT_BYTES = 12 * 1024 * 1024;
const isSha = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const digest = data => createHash('sha256').update(data).digest('hex');
const key = (systemId, fingerprint) => JSON.stringify([systemId, fingerprint]);
const maximumDriverBytes = 2 * 1024 * 1024;
const maximumDriverSetBytes = 32 * 1024 * 1024;
const loadedDriverFiles = new Map();
const loadedDriverBindings = new Map();
const engineSourceLockEnv = 'OPEN_EVALS_ENGINE_RUNTIME_SOURCE_LOCK_SHA256';

export class SystemWorkerError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

export function fields(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(property => Object.hasOwn(value, property));
}

export async function readBounded(readable, maximum) {
  const chunks = [];
  let size = 0;
  for await (const chunk of readable) {
    size += chunk.length;
    if (size > maximum) throw new SystemWorkerError(413, 'system_payload_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function parseSystemJson(bytes) {
  try {
    return parseJsonWithUniqueKeys(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new SystemWorkerError(422, 'invalid_system_json');
  }
}

export async function readFileBytes(path, maximum) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Expected a regular file');
    return await readBounded(handle.createReadStream({ autoClose: false }), maximum);
  } finally {
    await handle.close();
  }
}

async function verifyDriverFiles(files, systemId, signal) {
  const resolved = new Set();
  let remaining = maximumDriverSetBytes;
  for (const file of files) {
    signal?.throwIfAborted();
    const actual = await realpath(file.location);
    if (resolved.has(actual)) throw new Error(`Duplicate pinned driver file for ${systemId}`);
    resolved.add(actual);
    const raw = await readFileBytes(actual, Math.min(remaining, file.limit));
    remaining -= raw.length;
    if (digest(raw) !== file.sha256 || (file.actual !== undefined && file.actual !== actual)) {
      throw new Error(`Driver ${file.entry ? 'module' : 'dependency'} bytes differ from registry pin for ${systemId}`);
    }
    file.actual = actual;
  }
  signal?.throwIfAborted();
}

export async function readDriverFileBinding(directory, driver, systemId) {
  const { entry, dependencies, bundled, fingerprint } = describeDriverFiles(driver);
  const files = [entry, ...dependencies].map((value, index) => ({
    ...value, location: resolve(directory, value.path), entry: index === 0,
    limit: bundled ? maximumDriverSetBytes : maximumDriverBytes,
  }));
  await verifyDriverFiles(files, systemId);
  return { files, module: files[0].actual, fingerprint, bundled,
    verify: signal => verifyDriverFiles(files, systemId, signal) };
}

export function reserveDriverImports(runtimes) {
  const files = new Map();
  const entries = new Map();
  for (const runtime of runtimes) {
    const previous = loadedDriverBindings.get(runtime.module) ?? entries.get(runtime.module);
    if (previous !== undefined && previous !== runtime.fingerprint) {
      throw new Error('Use a fresh worker process for a changed driver binding');
    }
    entries.set(runtime.module, runtime.fingerprint);
    for (const { actual, sha256 } of runtime.files) {
      const known = loadedDriverFiles.get(actual) ?? files.get(actual);
      if (known !== undefined && known !== sha256) {
        throw new Error('Use a fresh worker process for changed driver files');
      }
      files.set(actual, sha256);
    }
  }
  // Even a failed import can leave modules in Node's cache.
  for (const [file, sha256] of files) loadedDriverFiles.set(file, sha256);
  for (const [entry, fingerprint] of entries) loadedDriverBindings.set(entry, fingerprint);
}

export async function loadSystemRegistry(file, { loadDrivers = true } = {}) {
  const manifest = parseSystemJson(await readFileBytes(file, 5 * 1024 * 1024));
  const keys = ['schema', 'systems'];
  if (manifest && Object.hasOwn(manifest, 'structuralWorkOrderFingerprints')) keys.push('structuralWorkOrderFingerprints');
  if (!fields(manifest, keys) || manifest.schema !== 'open-evals-system-registry-v1' ||
      !Array.isArray(manifest.systems) || manifest.systems.length < 1 || manifest.systems.length > 32) {
    throw new Error('Provide an open-evals-system-registry-v1 manifest with 1–32 entries');
  }
  const structuralPins = keys.length === 3 ? manifest.structuralWorkOrderFingerprints : [];
  if (!Array.isArray(structuralPins) || structuralPins.length > 128 || !structuralPins.every(isSha) ||
      new Set(structuralPins).size !== structuralPins.length) throw new Error('Invalid structural work order approvals');
  const structuralApprovals = new Set(structuralPins);
  const versions = new Map();
  for (const entry of manifest.systems) {
    const separateJudge = entry && Object.hasOwn(entry, 'judge');
    if (!fields(entry, separateJudge ? ['plan', 'driver', 'judge'] : ['plan', 'driver'])) {
      throw new Error('Specify a local driver module and SHA-256 for every system plan');
    }
    const plan = readSystemPlan(entry.plan);
    const runtime = await readDriverFileBinding(dirname(file), entry.driver, plan.id);
    const judgeRuntime = separateJudge ? await readDriverFileBinding(dirname(file), entry.judge, plan.id) : undefined;
    if (judgeRuntime?.module === runtime.module) throw new Error('Register the judge in a separate module');
    const reference = systemBindingReference(plan, runtime.fingerprint, judgeRuntime?.fingerprint);
    const version = key(plan.id, reference.bindingFingerprint);
    if (versions.has(version)) throw new Error(`Duplicate binding for ${plan.id}`);
    const checkDriverFiles = runtime.bundled || judgeRuntime ? async signal => {
      await runtime.verify(signal);
      await judgeRuntime?.verify(signal);
    } : undefined;
    versions.set(version, { plan, reference, runtime, judgeRuntime, checkDriverFiles });
  }
  if (loadDrivers) {
    reserveDriverImports([...versions.values()].flatMap(({ runtime, judgeRuntime }) =>
      judgeRuntime ? [runtime, judgeRuntime] : [runtime]));
    for (const binding of versions.values()) {
      const { plan, runtime, judgeRuntime } = binding;
      await binding.checkDriverFiles?.();
      const loaded = await import(pathToFileURL(runtime.module).href);
      if (plan.nodes.length) {
        if (typeof loaded.runSystemNode !== 'function') throw new Error(`Driver for ${plan.id} must export runSystemNode`);
        binding.driver = loaded.runSystemNode;
      }
      if (countSystemJudgments(plan)) {
        const judge = judgeRuntime ? await import(pathToFileURL(judgeRuntime.module).href) : loaded;
        if (typeof judge.judgeSystemEvidence !== 'function') {
          throw new Error(`Driver for ${plan.id} must export judgeSystemEvidence`);
        }
        binding.judge = judge.judgeSystemEvidence;
      }
    }
  }
  return {
    list: () => [...versions.values()].map(({ reference }) => ({ ...reference })),
    approvesStructuralWorkOrder: fingerprint => structuralApprovals.has(fingerprint),
    get(systemId, fingerprint) {
      const binding = versions.get(key(systemId, fingerprint));
      if (!binding) throw new SystemWorkerError(409, 'system_binding_not_registered');
      const { runtime, judgeRuntime, ...entry } = binding;
      return { ...entry, plan: structuredClone(binding.plan), reference: { ...binding.reference } };
    },
  };
}

export function canExecuteSystem({ plan, driver, judge }) {
  return (plan.nodes.length === 0 || typeof driver === 'function') &&
    (countSystemJudgments(plan) === 0 || typeof judge === 'function');
}

export function listGymJudges(registry) {
  return registry.list().filter(reference => {
    const { plan } = registry.get(reference.systemId, reference.bindingFingerprint);
    return ['open-evals-system-plan-v9', 'open-evals-system-plan-v10', 'open-evals-system-plan-v11', 'open-evals-system-plan-v12'].includes(plan.schema) &&
      plan.nodes.length === 0 && plan.checks.some(check => check.kind === 'semantic' && check.severity === 'required');
  });
}

export async function executeSystemArtifact(registry, raw, { signal, invoke, runtimeIdentity } = {}) {
  let request;
  try { request = readSystemArtifactRequest(raw); } catch {
    throw new SystemWorkerError(422, 'invalid_system_request');
  }
  const binding = registry.get(request.systemId, request.bindingFingerprint);
  if (!canExecuteSystem(binding)) throw new Error('Load system drivers before execution');
  try { await binding.checkDriverFiles?.(signal); }
  catch {
    signal?.throwIfAborted();
    throw new SystemWorkerError(409, 'system_driver_files_changed');
  }
  return runSystemArtifact(binding.plan, binding.reference.driverSha256, request, {
    signal, runtimeIdentity, judgeSha256: binding.reference.judgeSha256,
    ...(binding.driver ? { invoke: args => invoke ? invoke(binding.driver, args) : binding.driver(args) } : {}),
    ...(binding.judge ? { judge: args => invoke ? invoke(binding.judge, args) : binding.judge(args) } : {}),
  });
}

export function verifySystemArtifact(value, registry, { expectedFingerprint, expectedManifest } = {}) {
  let reconstructed;
  try { reconstructed = replaySystemArtifact(value); } catch {
    throw new SystemWorkerError(422, 'invalid_system_artifact');
  }
  const { reference, decision, fingerprint, runtime } = reconstructed;
  if (expectedFingerprint !== undefined && fingerprint !== expectedFingerprint) {
    throw new SystemWorkerError(409, 'system_artifact_fingerprint_mismatch');
  }
  if (expectedManifest !== undefined && runtime?.sourceManifestSha256 !== expectedManifest) {
    throw new SystemWorkerError(409, 'system_artifact_worker_source_mismatch');
  }
  if (registry) registry.get(reference.systemId, reference.bindingFingerprint);
  return { verified: true, bindingFingerprint: reference.bindingFingerprint, decision, fingerprint, ...(runtime ? { runtime } : {}) };
}

export function readSystemSpanInputs(value, registry) {
  let inputs;
  try { inputs = projectSystemSpanInputs(value); } catch (error) {
    throw new SystemWorkerError(422, error instanceof SystemSpanInputError ? error.message : 'invalid_system_artifact');
  }
  registry?.get(inputs.systemId, inputs.bindingFingerprint);
  return inputs;
}

export function replaySystemGymAction(value) {
  if (!fields(value, ['artifact', 'outputId'])) throw new SystemWorkerError(422, 'invalid_system_gym_action_request');
  const { outputId } = value;
  let artifact;
  try { artifact = replaySystemArtifact(value.artifact); }
  catch { throw new SystemWorkerError(422, 'invalid_system_gym_artifact'); }
  const output = artifact.run.outputs.find(item => item.id === outputId);
  if (artifact.run.status !== 'completed' || !output) throw new SystemWorkerError(422, 'system_gym_action_unavailable');
  const { targets, judges } = measuredSystemUsage(artifact);
  const usage = targets.missingReceipts || judges.missingReceipts ? null : {
    input_tokens: Number(BigInt(targets.inputTokens) + BigInt(judges.inputTokens)),
    output_tokens: Number(BigInt(targets.outputTokens) + BigInt(judges.outputTokens)),
  };
  if (usage && Object.values(usage).some(count => !Number.isSafeInteger(count) || count > 0xffffffff)) {
    throw new SystemWorkerError(422, 'system_gym_action_usage_too_large');
  }
  return { verified: true, fingerprint: artifact.fingerprint, request: artifact.request, action: output.output, usage };
}

function runPythonEngine(python, environment, args, raw, limits) {
  return new Promise(resolve => {
    const sourceMode = args[0] === 'distribution-source-attest' || environment?.env?.[engineSourceLockEnv];
    const cacheOptions = sourceMode ? ['-X', `pycache_prefix=${devNull}`] : [];
    const child = execFile(python, ['-P', '-B', ...cacheOptions, '-m', 'open_evals_engine', ...args],
      { ...environment, ...limits, encoding: 'buffer' }, (error, output) => resolve({ error, output }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(raw);
  });
}

export function runSystemEngine(args, raw, limits) {
  return runPythonEngine(process.env.OPEN_EVALS_PYTHON ?? 'python3', undefined, args, raw, limits);
}

export async function attestSystemEngine(file, { source = false, timeoutSeconds } = {}) {
  const enforced = source ? 'system_engine_source_attestation_failed' : 'system_engine_distribution_attestation_failed';
  try {
    const raw = await readFileBytes(file, 1024 * 1024);
    const pin = parseSystemJson(raw);
    const python = process.env.OPEN_EVALS_PYTHON ?? 'python3';
    const environment = { cwd: process.cwd(), env: Object.fromEntries(
      ['PATH', 'PYTHONPATH'].filter(name => Object.hasOwn(process.env, name)).map(name => [name, process.env[name]])) };
    const runEngine = runPythonEngine.bind(null, python, environment);
    const args = source ? ['distribution-source-attest', '-'] : ['distribution-attest', '-', '--require-wheel-receipt'];
    const limits = { timeout: 15_000, maxBuffer: 8192 };
    const { error, output } = await runEngine(args, raw,
      timeoutSeconds === undefined ? limits : { ...limits, timeout: timeoutSeconds * 1000 });
    if (error) throw error;
    const verified = parseSystemJson(output);
    const shape = ['verified', 'version', 'source_sha256', 'origin',
      ...(source ? ['source_lock_sha256'] : ['distribution', 'wheel_sha256'])];
    if (!fields(verified, shape) || verified.verified !== true ||
        typeof verified.origin !== 'string' || !verified.origin ||
        typeof verified.version !== 'string' || !/^[!-~]{1,128}$/.test(verified.version) ||
        !isSha(verified.source_sha256) ||
        verified.version !== pin?.version || verified.source_sha256 !== pin.source_sha256 ||
        (source ? verified.source_lock_sha256 !== stableHash(pin, 64)
          : verified.distribution !== 'open-evals-engine' || !isSha(verified.wheel_sha256) ||
            verified.wheel_sha256 !== pin.wheel_sha256)) throw new Error(enforced);
    const identity = { version: verified.version, sourceSha256: verified.source_sha256 };
    if (source) {
      environment.env[engineSourceLockEnv] = verified.source_lock_sha256;
      let checkingSource;
      return { runEngine, source: { ...identity, sourceLockSha256: verified.source_lock_sha256 },
        checkSource() {
          checkingSource ??= runEngine(args, raw, limits).then(replayed => {
            if (replayed.error || !replayed.output.equals(output)) {
              throw new SystemWorkerError(503, 'system_engine_source_lock_mismatch');
            }
          }).finally(() => { checkingSource = undefined; });
          return checkingSource;
        } };
    }
    return { runEngine, distribution: { ...identity,
      wheelSha256: verified.wheel_sha256 } };
  } catch {
    throw new Error(enforced);
  }
}

export async function verifyLocalCalibration(raw, signal, runEngine = runSystemEngine) {
  const { error, output } = await runEngine(['calibration-verify', '-'], raw,
    { timeout: 15_000, maxBuffer: 8192, signal });
  if (error) throw new SystemWorkerError(error.code === 2 ? 422 : 503, 'system_calibration_replay_failed');
  try { return parseSystemJson(output); } catch {
    throw new SystemWorkerError(503, 'system_calibration_replay_failed');
  }
}

export async function executeSystemRelease(operation, value, registry, signal, runEngine) {
  let result;
  const checkBindings = plan => {
    if (registry) {
      registry.get(plan.systemId, plan.baselineBindingFingerprint);
      registry.get(plan.systemId, plan.candidateBindingFingerprint);
    }
  };
  try {
    if (operation === 'plan') return { planFingerprint: systemReleasePlanFingerprint(value) };
    const plan = operation === 'compare' ? value?.plan : value?.record?.plan;
    const verify = raw => {
      checkBindings(plan);
      return verifyLocalCalibration(raw, signal, runEngine);
    };
    result = await (operation === 'compare' ? compareSystemRelease(value, verify) : verifySystemRelease(value, verify));
  } catch (error) {
    if (error instanceof SystemWorkerError) throw error;
    throw new SystemWorkerError(422, 'invalid_system_release_evidence');
  }
  checkBindings(operation === 'compare' ? result.plan : value.record.plan);
  return result;
}

export function projectCalibrationCase(value, registry) {
  const selection = ['artifact', 'fingerprint', 'checkId', 'group'];
  if (value && Object.hasOwn(value, 'memberId')) selection.push('memberId');
  if (value && Object.hasOwn(value, 'fallback')) selection.push('fallback');
  if (value && Object.hasOwn(value, 'cascade')) selection.push('cascade');
  if (value && Object.hasOwn(value, 'policy')) selection.push('policy');
  if (value && Object.hasOwn(value, 'stage')) selection.push('stage');
  if (!fields(value, selection)) throw new SystemWorkerError(422, 'invalid_system_calibration_request');
  let projected;
  try { projected = projectSystemCalibrationCase(value.artifact, value); } catch {
    throw new SystemWorkerError(422, 'invalid_system_calibration_source');
  }
  const { systemId, bindingFingerprint } = value.artifact.reference;
  if (registry) registry.get(systemId, bindingFingerprint);
  return projected;
}
