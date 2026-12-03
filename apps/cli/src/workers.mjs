import { createHash } from 'node:crypto';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { fields, parseSystemJson, readBounded, readFileBytes, SYSTEM_ARTIFACT_BYTES } from './system/registry.mjs';
import { probeSystemSuites, suiteProbeRoutes } from './system/suite-probe.mjs';
import { optimizerProbeInventoryPath, optimizerProbeRoutes, probeSystemOptimizer } from './system/optimizer-probe.mjs';
import { gymProbeRoutes, probeEngineGym } from './gym-probe.mjs';
import { readSystemRuntimeIdentity, SYSTEM_WORKER_HTTP_TIMEOUT_MS } from '../../../packages/core/src/system-run.ts';
import { engineRequestDeadlineMs } from '../../../packages/core/src/engine-request-timeout.ts';
import { systemRuntimeIdentityPath } from './system/runtime-identity.mjs';
import { verifyScenarioArtifact } from './system/scenarios.mjs';
import { HARBOR_EXECUTIONS_PATH, HARBOR_EXECUTION_REQUEST_BYTES, readHarborExecutionReceipt, readHarborExecutionRequest } from './system/harbor-executions.mjs';
import { executeHarbor } from './system/harbor.mjs';
import { writePrivateBytes } from './private-files.ts';

const capabilitiesPath = '/v1/capabilities';
const usage = [
  'open-evals workers check <engine|system> [--require /v1/<route>]…',
  '[--wheel-sha256 <sha256> | --source-lock-sha256 <sha256>]',
  '[--worker-source-sha256 <sha256>]',
  '[--probe] [--probe-batches] [--probe-gym] [--probe-suites] [--probe-optimizer]',
  '[--probe-release <request.json> --release-report-sha256 <sha256>]',
  '[--probe-gym-judgment <proof.json> --gym-judgment-receipt-sha256 <sha256>]',
  '[--probe-scenario-replay <artifact.json>]',
].join(' ') + '\nopen-evals workers harbor-list\n' +
  'open-evals workers harbor-{start|status|sources} <request.json> [--out <private-file>]';
const isRoute = value => typeof value === 'string' && /^\/v1(?:\/[a-z0-9-]+)+$/.test(value);
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const probeRoutes = ['/v1/runs', '/v1/runs/verify', '/v1/calibration/sources/render-preview'];
const batchProbeRoutes = ['/v1/matrix/batches/plan', '/v1/matrix/batches/step', '/v1/runs', '/v1/runs/verify'];
const releaseCheckPath = '/v1/release/evidence/check';
const gymJudgmentCheckPath = '/v1/gym/episodes/judgment/verify';
const scenarioReplayPath = '/v1/scenario-campaign-runs/verify';

function workerConnection(kind) {
  const prefix = kind === 'engine' ? 'OPEN_EVALS_ENGINE' : 'OPEN_EVALS_SYSTEM';
  const token = process.env[`${prefix}_TOKEN`];
  const tokenPattern = kind === 'engine' ? /^[!-~]{32,}$/ : /^[!-~]{32,512}$/;
  const requestDeadlineMs = kind === 'engine'
    ? engineRequestDeadlineMs(process.env.OPEN_EVALS_ENGINE_REQUEST_TIMEOUT_SECONDS, 20_000) : SYSTEM_WORKER_HTTP_TIMEOUT_MS;
  try {
    const origin = new URL(process.env[`${prefix}_ORIGIN`] ?? '');
    const loopback = origin.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname);
    if (!(origin.protocol === 'https:' || loopback) || origin.username || origin.password || origin.pathname !== '/' ||
        origin.search || origin.hash || typeof token !== 'string' || !tokenPattern.test(token)) throw new Error();
    return { origin, token, requestDeadlineMs };
  } catch {
    throw new Error(`Configure ${prefix}_ORIGIN and ${prefix}_TOKEN`);
  }
}

async function workerBytes({ origin, token, requestDeadlineMs }, path, {
  label, body, expectedStatus = 200, maxResponseBytes = 32 * 1024,
  timeoutMs = body === undefined ? 5000 : requestDeadlineMs,
}) {
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(new URL(path, origin), {
      method: body === undefined ? 'GET' : 'POST', headers,
      body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
      redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error(`worker_${label}_unavailable`);
  }
  if (response.status !== expectedStatus) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Worker ${label} returned HTTP ${response.status}`);
  }
  if (!response.body || response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`worker_${label}_invalid`);
  }
  try {
    return await readBounded(response.body, maxResponseBytes);
  } catch {
    throw new Error(`worker_${label}_invalid`);
  }
}

async function workerJson(connection, path, options) {
  const bytes = await workerBytes(connection, path, options);
  try {
    return parseSystemJson(bytes);
  } catch {
    throw new Error(`worker_${options.label}_invalid`);
  }
}

async function workerCapabilities(kind, connection) {
  const manifest = await workerJson(connection, capabilitiesPath, { label: 'capabilities' });
  const schema = manifest?.schema;
  const shape = ['schema', 'kind', 'routes'];
  if (['open-evals-worker-capabilities-v2', 'open-evals-worker-capabilities-v3'].includes(schema)) {
    const source = schema === 'open-evals-worker-capabilities-v3';
    const identityKey = source ? 'source' : 'distribution';
    const pinKey = source ? 'sourceLockSha256' : 'wheelSha256';
    shape.push(identityKey);
    const identity = manifest[identityKey];
    if (!fields(identity, ['version', 'sourceSha256', pinKey]) ||
        typeof identity.version !== 'string' || !/^[!-~]{1,128}$/.test(identity.version) ||
        !isDigest(identity.sourceSha256) || !isDigest(identity[pinKey])) {
      throw new Error('worker_capabilities_invalid');
    }
  } else if (schema !== 'open-evals-worker-capabilities-v1') {
    throw new Error('worker_capabilities_invalid');
  }
  if (!fields(manifest, shape) || manifest.kind !== kind || !Array.isArray(manifest.routes)) {
    throw new Error('worker_capabilities_invalid');
  }
  const paths = new Map();
  for (const route of manifest.routes) {
    const valid = route?.method === 'GET' ? fields(route, ['method', 'path'])
      : route?.method === 'POST' && fields(route, ['method', 'path', 'maxRequestBytes']) &&
        Number.isSafeInteger(route.maxRequestBytes) && route.maxRequestBytes > 0;
    if (!valid || !isRoute(route.path) || paths.has(route.path)) throw new Error('worker_capabilities_invalid');
    paths.set(route.path, route);
  }
  if (!manifest.routes.some(route => route.path === capabilitiesPath && route.method === 'GET')) {
    throw new Error('worker_capabilities_invalid');
  }
  return { manifest, paths };
}

async function systemRuntimeIdentity(connection) {
  const runtime = await workerJson(connection, systemRuntimeIdentityPath, { label: 'runtime_identity' });
  try {
    return readSystemRuntimeIdentity(runtime);
  } catch {
    throw new Error('worker_runtime_identity_invalid');
  }
}

async function archivedProbe(connection, endpoint, path, limits, label) {
  let body;
  try {
    // Replay binds the original numeric tokens and scenario journal field order.
    body = await readFileBytes(path, limits.request);
  } catch {
    throw new Error(`worker_${label}_request_unreadable`);
  }
  const result = await workerBytes(connection, endpoint, {
    label, body, maxResponseBytes: limits.response, timeoutMs: Math.max(95_000, connection.requestDeadlineMs),
  });
  try {
    return { value: parseSystemJson(result), sha256: createHash('sha256').update(result).digest('hex') };
  } catch {
    throw new Error(`worker_${label}_invalid`);
  }
}

async function probeEngineRelease(connection, path, expectedReportSha256, maxRequestBytes) {
  const { value: report, sha256: reportSha256 } = await archivedProbe(connection, releaseCheckPath, path, {
    request: Math.min(maxRequestBytes, 32 * 1024 * 1024), response: 4 * 1024 * 1024 + 1,
  }, 'release_probe');
  if (!['open-evals-release-evidence-report-v1', 'open-evals-release-evidence-report-v2'].includes(report?.schema) ||
      !isDigest(report.fingerprint) || !isDigest(report.plan_fingerprint) || !['pass', 'fail'].includes(report.decision)) {
    throw new Error('worker_release_probe_invalid');
  }
  return { verified: reportSha256 === expectedReportSha256, decision: report.decision,
    planFingerprint: report.plan_fingerprint, reportFingerprint: report.fingerprint, reportSha256 };
}

async function probeGymJudgment(connection, path, expectedReceiptSha256, maxRequestBytes) {
  const { value: receipt, sha256: receiptSha256 } = await archivedProbe(connection, gymJudgmentCheckPath, path, {
    request: Math.min(maxRequestBytes, 16 * 1024 * 1024), response: 33 * 1024,
  }, 'gym_judgment_probe');
  if (receipt?.schema !== 'open-evals-gym-judgment-verification-v1' || receipt.scope !== 'archived_evidence' ||
      receipt.verified !== true || !isDigest(receipt.episode_fingerprint) || !isDigest(receipt.fingerprint) ||
      !['pass', 'fail', 'incomplete'].includes(receipt.decision)) throw new Error('worker_gym_judgment_probe_invalid');
  return { verified: receiptSha256 === expectedReceiptSha256, decision: receipt.decision,
    episodeFingerprint: receipt.episode_fingerprint, receiptFingerprint: receipt.fingerprint, receiptSha256 };
}

async function probeScenarioReplay(connection, path, maxRequestBytes) {
  let body;
  let expected;
  try {
    body = await readFileBytes(path, Math.min(maxRequestBytes, SYSTEM_ARTIFACT_BYTES));
    expected = await verifyScenarioArtifact(parseSystemJson(body));
  } catch {
    throw new Error('worker_scenario_replay_request_invalid');
  }
  const actual = await workerJson(connection, scenarioReplayPath, {
    label: 'scenario_replay', body,
  });
  return { ...expected, verified: isDeepStrictEqual(actual, expected) };
}

async function probeEngine(connection) {
  const plan = {
    schema: 'open-evals-engine-plan-v1', dataset: 'worker-probe', dataset_kind: 'synthetic_seed',
    eval_set: 'worker-probe', threshold: 100,
    evaluators: [{ name: 'reference-match', metric_id: 'rouge_l', threshold: 100 }],
    rows: [{ row_id: 'synthetic-case', input: 'Confirm the worker can score the case.',
      output: 'Worker is ready', expected: 'Worker is ready' }],
  };
  const [runPath, verifyPath, previewPath] = probeRoutes;
  const post = (path, label, body, expectedStatus) => workerJson(connection, path, {
    label, body, expectedStatus,
  });
  const record = await post(runPath, 'probe_run', plan);
  const result = record?.results?.[0];
  if (record?.schema !== 'open-evals-engine-run-v1' || record.decision !== 'pass' ||
      !isDeepStrictEqual(record.plan, plan) || !isDigest(record.fingerprint) ||
      !Array.isArray(record.results) || record.results.length !== 1 || result?.passed !== true ||
      result.value !== 100 || result.row_id !== 'synthetic-case' || result.metric_id !== 'rouge_l') {
    throw new Error('worker_probe_run_invalid');
  }
  const verified = await post(verifyPath, 'probe_replay', record);
  if (!isDeepStrictEqual(verified, { verified: true, fingerprint: record.fingerprint, decision: 'pass' })) {
    throw new Error('worker_probe_replay_invalid');
  }
  const edited = await post(verifyPath, 'probe_edited_replay', { ...record, decision: 'hard_fail' }, 422);
  if (edited?.error !== 'engine_artifact_invalid') throw new Error('worker_probe_edited_replay_invalid');

  const preview = {
    id: 'worker-probe', dataset_sha256: '1'.repeat(64), instrument_sha256: '2'.repeat(64),
    rows: { 'synthetic-case': '3'.repeat(64) },
  };
  const projected = await post(previewPath, 'probe_preview', {
    id: preview.id, dataset_sha256: preview.dataset_sha256, expected_rows: ['synthetic-case'],
    captures: [{ row_id: 'synthetic-case', sha256: preview.rows['synthetic-case'],
      instrument_sha256: preview.instrument_sha256, view_fingerprint: '4'.repeat(16) }],
  });
  if (!isDeepStrictEqual(projected, preview)) throw new Error('worker_probe_preview_invalid');
  return { verified: true, runFingerprint: record.fingerprint, calibrationPreviewVerified: true };
}

async function probeEngineBatches(connection) {
  const [planPath, stepPath, runPath, verifyPath] = batchProbeRoutes;
  const post = (path, label, body, expectedStatus) => workerJson(connection, path, { label, body, expectedStatus });
  const rowIds = ['first-case', 'second-case'];
  const implementations = [{ name: 'reference-match', metric_id: 'rouge_l', implementation_id: 'core:rouge_l', version: 1 }];
  const plan = {
    schema: 'open-evals-engine-batched-plan-v1', dataset: 'worker-batch-probe', dataset_kind: 'synthetic_seed',
    eval_set: 'worker-batch-probe', threshold: 100, stop_policy: { batch_size: 1 },
    eval_set_version: { set_id: 'fixture', version_id: 'fixture-v1', fingerprint: '1'.repeat(64), implementations },
    evaluators: [{ name: 'reference-match', metric_id: 'rouge_l', threshold: 100 }],
    rows: rowIds.map(row_id => ({ row_id, input: 'Confirm the worker can resume grading.',
      output: 'Worker is ready', expected: 'Worker is ready' })),
  };
  const pins = await post(planPath, 'batch_probe_plan', plan);
  if (!fields(pins, ['plan_fingerprint', 'engine_version', 'implementations']) ||
      !isDigest(pins.plan_fingerprint) || typeof pins.engine_version !== 'string' || !pins.engine_version ||
      !isDeepStrictEqual(pins.implementations, implementations)) throw new Error('worker_batch_probe_plan_invalid');

  const step = { plan, expected_plan_fingerprint: pins.plan_fingerprint, max_batches: 1 };
  const first = await post(stepPath, 'batch_probe_checkpoint', { ...step, resume: null });
  const checkpoint = first?.checkpoint;
  const progress = checkpoint?.batch_progress;
  const firstBatch = checkpoint?.batches?.[0];
  if (first?.status !== 'pending' || checkpoint?.schema !== 'open-evals-matrix-checkpoint-v1' ||
      !isDigest(checkpoint.fingerprint) || checkpoint.plan_fingerprint !== pins.plan_fingerprint ||
      checkpoint.engine_version !== pins.engine_version || !isDeepStrictEqual(checkpoint.implementations, implementations) ||
      progress?.observed_rows !== 1 || progress.total_rows !== 2 || progress.batch_count !== 1 || progress.stop_reason !== null ||
      !Array.isArray(checkpoint.batches) || checkpoint.batches.length !== 1 || !Array.isArray(firstBatch) ||
      firstBatch.length !== 1 || firstBatch[0]?.row_id !== rowIds[0] || firstBatch[0]?.value !== 100) {
    throw new Error('worker_batch_probe_checkpoint_invalid');
  }

  const wrongPinDigit = checkpoint.fingerprint[0] === '0' ? '1' : '0';
  const rejected = await post(stepPath, 'batch_probe_wrong_pin', {
    ...step, resume: { checkpoint, expected_fingerprint: wrongPinDigit + checkpoint.fingerprint.slice(1) },
  }, 422);
  if (rejected?.error !== 'engine_artifact_invalid') throw new Error('worker_batch_probe_wrong_pin_invalid');

  const full = await post(stepPath, 'batch_probe_resume', {
    ...step, resume: { checkpoint, expected_fingerprint: checkpoint.fingerprint },
  });
  const record = full?.record;
  if (full?.status !== 'completed' || record?.schema !== 'open-evals-engine-batched-run-v1' ||
      record.decision !== 'pass' || !isDigest(record.fingerprint) || record.plan_fingerprint !== pins.plan_fingerprint ||
      record.engine_version !== pins.engine_version || !isDeepStrictEqual(record.plan, plan) ||
      !isDeepStrictEqual(record.executed_row_ids, rowIds) || !isDeepStrictEqual(record.unexecuted_row_ids, []) ||
      record.batch_progress?.batch_count !== 2 || record.batch_progress.stop_reason !== null ||
      !Array.isArray(record.results) || record.results.length !== 2 || !isDeepStrictEqual(record.results[0], firstBatch[0])) {
    throw new Error('worker_batch_probe_resume_invalid');
  }
  const uninterrupted = await post(runPath, 'batch_probe_uninterrupted', plan);
  if (!isDeepStrictEqual(record, uninterrupted)) throw new Error('worker_batch_probe_uninterrupted_invalid');
  const verified = await post(verifyPath, 'batch_probe_replay', record);
  if (!isDeepStrictEqual(verified, { verified: true, fingerprint: record.fingerprint, decision: 'pass' })) {
    throw new Error('worker_batch_probe_replay_invalid');
  }
  return { verified: true, planFingerprint: pins.plan_fingerprint, checkpointFingerprint: checkpoint.fingerprint,
    runFingerprint: record.fingerprint };
}

export async function workerCommand(command, args) {
  if (command === '--help' || command === '-h' || args.includes('--help')) {
    process.stdout.write(usage + '\n');
    return 0;
  }
  if (['harbor-list', 'harbor-start', 'harbor-status', 'harbor-sources'].includes(command)) {
    const operation = command.slice('harbor-'.length);
    const { positionals, values: { out } } = parseArgs({ args, allowPositionals: true, options: { out: { type: 'string' } } });
    const listing = operation === 'list';
    if (positionals.length !== (listing ? 0 : 1) || (operation === 'sources' && !out)) throw new Error(usage);
    const body = listing ? undefined : readHarborExecutionRequest(parseSystemJson(await readFileBytes(positionals[0], HARBOR_EXECUTION_REQUEST_BYTES)));
    const raw = await workerBytes(workerConnection('system'), `${HARBOR_EXECUTIONS_PATH}/${listing ? 'registrations' : operation}`, {
      label: command, body, maxResponseBytes: SYSTEM_ARTIFACT_BYTES,
    });
    const result = parseSystemJson(raw);
    if (body && operation !== 'sources') readHarborExecutionReceipt(result, body);
    if (operation === 'sources') {
      if (!fields(result, ['plan', 'sources', 'expectedPlanFingerprint', 'expectedSourceFingerprint']) ||
          (await executeHarbor('plan', result.plan)).planFingerprint !== result.expectedPlanFingerprint ||
          (await executeHarbor('source-pin', result.sources)).sourceFingerprint !== result.expectedSourceFingerprint) {
        throw new Error('worker_harbor_sources_invalid');
      }
    }
    if (out) await writePrivateBytes(out, raw);
    else process.stdout.write(raw.toString('utf8') + '\n');
    return result?.state === 'failed' || result?.state === 'outcome_unavailable' ||
      result?.state === 'completed' && result.record?.decision !== 'pass' ? 3 : 0;
  }
  let parsed;
  try {
    parsed = parseArgs({ args, options: {
      require: { type: 'string', multiple: true }, 'wheel-sha256': { type: 'string' },
      'source-lock-sha256': { type: 'string' }, probe: { type: 'boolean' },
      'worker-source-sha256': { type: 'string' },
      'probe-batches': { type: 'boolean' }, 'probe-gym': { type: 'boolean' },
      'probe-suites': { type: 'boolean' }, 'probe-optimizer': { type: 'boolean' },
      'probe-release': { type: 'string' }, 'release-report-sha256': { type: 'string' },
      'probe-gym-judgment': { type: 'string' }, 'gym-judgment-receipt-sha256': { type: 'string' },
      'probe-scenario-replay': { type: 'string' },
    }, allowPositionals: true });
  } catch {
    throw new Error(usage);
  }
  const { values, positionals: [kind, ...extra] } = parsed;
  const required = [...new Set(values.require)];
  const wheel = values['wheel-sha256'];
  const sourceLock = values['source-lock-sha256'];
  const workerSource = values['worker-source-sha256'];
  const batchCheck = values['probe-batches'];
  const gymCheck = values['probe-gym'];
  const suiteCheck = values['probe-suites'];
  const optimizerCheck = values['probe-optimizer'];
  const releaseFile = values['probe-release'];
  const releaseSha = values['release-report-sha256'];
  const gymJudgmentFile = values['probe-gym-judgment'];
  const gymJudgmentSha = values['gym-judgment-receipt-sha256'];
  const scenarioReplayFile = values['probe-scenario-replay'];
  if (command !== 'check' || !['engine', 'system'].includes(kind) || extra.length || !required.every(isRoute) ||
      ((suiteCheck || optimizerCheck) && kind !== 'system') ||
      (scenarioReplayFile !== undefined && (!scenarioReplayFile || kind !== 'system')) ||
      ((values.probe || batchCheck || gymCheck || releaseFile !== undefined || gymJudgmentFile !== undefined) && kind !== 'engine') ||
      (wheel !== undefined && !isDigest(wheel)) ||
      (sourceLock !== undefined && (wheel !== undefined || !isDigest(sourceLock))) ||
      (workerSource !== undefined && (kind !== 'system' || !isDigest(workerSource))) ||
      (releaseFile !== undefined ? !releaseFile || !isDigest(releaseSha) : releaseSha !== undefined) ||
      (gymJudgmentFile !== undefined ? !gymJudgmentFile || !isDigest(gymJudgmentSha) : gymJudgmentSha !== undefined)) {
    throw new Error(usage);
  }
  const connection = workerConnection(kind);
  const { manifest, paths } = await workerCapabilities(kind, connection);
  const requiredPosts = [...(values.probe ? probeRoutes : []), ...(batchCheck ? batchProbeRoutes : []),
    ...(gymCheck ? gymProbeRoutes : []),
    ...(suiteCheck ? suiteProbeRoutes : []), ...(optimizerCheck ? optimizerProbeRoutes : []), ...(releaseFile ? [releaseCheckPath] : []),
    ...(gymJudgmentFile ? [gymJudgmentCheckPath] : []), ...(scenarioReplayFile ? [scenarioReplayPath] : [])];
  const missingInventory = optimizerCheck && paths.get(optimizerProbeInventoryPath)?.method !== 'GET' ? [optimizerProbeInventoryPath] : [];
  const runtimeAvailable = workerSource !== undefined && paths.get(systemRuntimeIdentityPath)?.method === 'GET';
  const missingRuntime = workerSource !== undefined && !runtimeAvailable ? [systemRuntimeIdentityPath] : [];
  const missing = [...new Set([...required.filter(route => !paths.has(route)), ...missingInventory, ...missingRuntime,
    ...requiredPosts.filter(path => paths.get(path)?.method !== 'POST')])];
  const wheelMatches = wheel === undefined ? undefined : manifest.distribution?.wheelSha256 === wheel;
  const sourceLockMatches = sourceLock === undefined ? undefined : manifest.source?.sourceLockSha256 === sourceLock;
  const runtime = runtimeAvailable ? await systemRuntimeIdentity(connection) : undefined;
  const workerSourceMatches = workerSource === undefined ? undefined : runtime?.sourceManifestSha256 === workerSource;
  const blocked = missing.length > 0 || wheelMatches === false || sourceLockMatches === false || workerSourceMatches === false;
  const probe = values.probe && !blocked ? await probeEngine(connection) : undefined;
  const batchProbe = batchCheck && !blocked ? await probeEngineBatches(connection) : undefined;
  const gymProbe = gymCheck && !blocked ? await probeEngineGym((path, label, body, expectedStatus) =>
    workerBytes(connection, path, { label, body, expectedStatus })) : undefined;
  const suiteProbe = suiteCheck && !blocked ? await probeSystemSuites((path, label, body, expectedStatus) =>
    workerJson(connection, path, { label, body, expectedStatus })) : undefined;
  const optimizerProbe = optimizerCheck && !blocked ? await probeSystemOptimizer(
    (path, label, body, expectedStatus) => workerJson(connection, path, { label, body, expectedStatus, maxResponseBytes: 256 * 1024 }),
    (path, label) => workerJson(connection, path, { label })) : undefined;
  const releaseProbe = releaseFile && !blocked
    ? await probeEngineRelease(connection, releaseFile, releaseSha, paths.get(releaseCheckPath).maxRequestBytes)
    : undefined;
  const gymJudgmentProbe = gymJudgmentFile && !blocked
    ? await probeGymJudgment(connection, gymJudgmentFile, gymJudgmentSha, paths.get(gymJudgmentCheckPath).maxRequestBytes)
    : undefined;
  const scenarioReplayProbe = scenarioReplayFile && !blocked
    ? await probeScenarioReplay(connection, scenarioReplayFile, paths.get(scenarioReplayPath).maxRequestBytes)
    : undefined;
  process.stdout.write(JSON.stringify({ ...manifest, missing, wheelMatches, sourceLockMatches, runtime, workerSourceMatches, probe, batchProbe, gymProbe,
    suiteProbe, optimizerProbe, releaseProbe, gymJudgmentProbe, scenarioReplayProbe }) + '\n');
  return blocked || releaseProbe?.verified === false || gymJudgmentProbe?.verified === false || scenarioReplayProbe?.verified === false ? 3 : 0;
}
