import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { pinnedSystemRunRequestSchema, readSystemArtifactRequest, SYSTEM_WORKER_MAX_RUN_TIMEOUT_MS } from '../../../../packages/core/src/system-run.ts';
import { SYSTEM_SUITE_HARBOR_EVALUATOR, SYSTEM_SUITE_MAX_BATCH } from '../../../../packages/core/src/system-suite-batch.ts';
import { SCENARIO_TRAJECTORY_PLAN_BYTES, SCENARIO_TRAJECTORY_REPLAY_BYTES, scenarioTrajectoryOperations }
  from '../../../../packages/core/src/scenario-trajectory.mjs';
import { SCENARIO_COMPARISON_PLAN_BYTES, SCENARIO_COMPARISON_REPLAY_BYTES, scenarioComparisonOperations }
  from '../../../../packages/core/src/scenario-campaign-comparison.mjs';
import { executeExperimentOperation, experimentInputBytes, experimentOperations, isGraphContinuation } from './experiments.mjs';
import { ATTRIBUTION_OPERATIONS, attributionInputBytes, executePromptAttribution, isPromptAttributionRun,
  executeImprovementArtifact, executeImprovementStudy, executeImprovementStudyStep,
  improvementStudyEvidence, prepareRuntimeImprovementEvidence,
  IMPROVEMENT_STUDY_REQUEST_BYTES, IMPROVEMENT_STUDY_RESUME_BYTES, IMPROVEMENT_STUDY_VERIFY_BYTES,
  RUNTIME_IMPROVEMENT_REQUEST_BYTES, verifyImprovementArtifact,
  WORKSPACE_FIXTURE_OPERATIONS, workspaceFixtureImprovement, workspaceFixtureInputBytes } from './improvement.mjs';
import { executeScenarioArtifact, executeScenarioComparison, isScenarioCliImport, projectScenarioCalibration,
  projectScenarioBlindReview, projectScenarioFailureReport, SCENARIO_ARCHIVE_REQUEST_BYTES, verifyScenarioArtifact,
  verifyScenarioCliArchiveRequest } from './scenarios.mjs';
import { executeScenarioStudy, SCENARIO_STUDY_PLAN_BYTES, SCENARIO_STUDY_RUN_BYTES, SCENARIO_STUDY_RECORD_BYTES, SCENARIO_STUDY_VERIFY_BYTES,
  SCENARIO_STUDY_EMBEDDING_INPUTS_BYTES }
  from './scenario-study.mjs';
import {
  SYSTEM_ARTIFACT_BYTES, SYSTEM_RELEASE_INPUT_BYTES, SYSTEM_REQUEST_BYTES, SystemWorkerError, executeSystemArtifact, executeSystemRelease,
  fields, listGymJudges, parseSystemJson, projectCalibrationCase, readBounded, readSystemSpanInputs, verifySystemArtifact,
} from './registry.mjs';
import { executeSystemStudy, preflightSystemStudy, STUDY_EVIDENCE_BYTES, STUDY_PLAN_BYTES, STUDY_VERIFY_BYTES, systemStudyEvidence } from './study.mjs';
import { executeSystemRepeatability, REPEATABILITY_OPERATIONS, systemRepeatabilityEvidence } from './repeatability.mjs';
import { executeSystemRejudge, REJUDGE_OPERATIONS, REJUDGE_RECORD_BYTES, rejudgeInputBytes } from './rejudge.mjs';
import { executeSystemRejudgeCohort, REJUDGE_COHORT_BYTES, REJUDGE_COHORT_OPERATIONS } from './rejudge-cohort.mjs';
import { executeSystemSuite, SYSTEM_SUITE_OPERATIONS, systemSuiteInputBytes } from './suites.mjs';
import { executeSuiteComparison, SUITE_COMPARISON_OPERATIONS } from './suite-comparison.mjs';
import { executeSuiteFrontier, SUITE_FRONTIER_OPERATIONS } from './suite-frontier.mjs';
import { executeSuiteExecution, SUITE_EXECUTION_OPERATIONS, suiteExecutionInputBytes } from './suite-execution.mjs';
import { boundEngineSuiteDatasets, pinEngineSuitePolicy } from './suite-engine.mjs';
import { executeHarbor, HARBOR_OPERATIONS, harborInputBytes } from './harbor.mjs';
import { HARBOR_EXECUTIONS_PATH, HARBOR_EXECUTION_REQUEST_BYTES } from './harbor-executions.mjs';
import { executeProductionTriage, TRIAGE_RUN_BYTES, verifyProductionTriage } from './production-triage.mjs';
import { systemRuntimeIdentityPath } from './runtime-identity.mjs';

const plansPath = '/v1/system-plans';
const runsPath = '/v1/system-runs';
const verifyPath = '/v1/system-runs/verify';
const calibrationPath = '/v1/system-runs/calibration-case';
const improvementPlansPath = '/v1/prompt-improvement/plans';
const improvementRunsPath = '/v1/prompt-improvement/runs';
const improvementVerifyPath = '/v1/prompt-improvement/runs/verify';
const capabilitiesPath = '/v1/capabilities';

function requestLimit(route) {
  return route.maximum ?? (route.run ? SYSTEM_REQUEST_BYTES : SYSTEM_ARTIFACT_BYTES);
}

function unwrapSystemRunRequest(value, runtimeIdentity) {
  if (value?.schema !== pinnedSystemRunRequestSchema) return value;
  if (!fields(value, ['schema', 'payload', 'expectedSourceManifestSha256']) ||
      typeof value.expectedSourceManifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.expectedSourceManifestSha256)) {
    throw new SystemWorkerError(422, 'invalid_system_worker_source_pin');
  }
  if (value.expectedSourceManifestSha256 !== runtimeIdentity?.sourceManifestSha256) {
    throw new SystemWorkerError(409, 'system_worker_source_pin_mismatch');
  }
  return value.payload;
}

function reply(response, status, value, headers = {}, maximum = SYSTEM_ARTIFACT_BYTES) {
  if (response.destroyed) return;
  return replyBytes(response, status, JSON.stringify(value), headers, maximum);
}

function replyBytes(response, status, body, headers = {}, maximum = SYSTEM_ARTIFACT_BYTES) {
  if (response.destroyed) return;
  const length = Buffer.byteLength(body);
  if (length > maximum) throw new SystemWorkerError(500, 'system_artifact_too_large');
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': length,
    'Cache-Control': 'no-store',
    ...(status >= 400 ? { Connection: 'close' } : {}),
    ...headers,
  });
  response.end(body);
}

async function readBody(request, maximum) {
  if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new SystemWorkerError(415, 'system_json_required');
  }
  const length = request.headers['content-length'];
  if (typeof length !== 'string' || !/^\d{1,12}$/.test(length)) {
    throw new SystemWorkerError(411, 'system_content_length_required');
  }
  const size = Number(length);
  if (size > maximum) throw new SystemWorkerError(413, 'system_payload_too_large');
  const body = await readBounded(request.iterator({ destroyOnReturn: false }), maximum);
  if (body.length !== size) throw new SystemWorkerError(400, 'system_incomplete_body');
  return body;
}

async function streamSystemBatch(registry, value, options, response) {
  if (!fields(value, ['cases']) || !Array.isArray(value.cases) || !value.cases.length ||
      value.cases.length > SYSTEM_SUITE_MAX_BATCH) throw new SystemWorkerError(422, 'invalid_system_batch');
  let cases;
  try { cases = value.cases.map(readSystemArtifactRequest); }
  catch { throw new SystemWorkerError(422, 'invalid_system_batch'); }
  const first = cases[0];
  if (new Set(cases.map(item => item.caseId)).size !== cases.length ||
      cases.some(item => item.systemId !== first.systemId || item.bindingFingerprint !== first.bindingFingerprint)) {
    throw new SystemWorkerError(422, 'invalid_system_batch');
  }
  registry.get(first.systemId, first.bindingFingerprint);
  response.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
  let writes = Promise.resolve();
  await Promise.all(cases.map(async (input, index) => {
    let artifactJson = null;
    try {
      const body = JSON.stringify(await executeSystemArtifact(registry, input, options));
      if (Buffer.byteLength(body) <= SYSTEM_ARTIFACT_BYTES) artifactJson = body;
    } catch {
      options.signal.throwIfAborted();
    }
    writes = writes.then(async () => {
      options.signal.throwIfAborted();
      const record = JSON.stringify({ index, artifactJson }) + '\n';
      if (!response.write(record)) await once(response, 'drain', { signal: options.signal });
    });
    await writes;
  }));
  response.end();
}

export function createSystemWorker({ token, registry, improvementRegistry, scenarioRegistry, scenarioArchives = false,
  experiments = false, harbor = false, harborExecutions, engine, gym, runtimeIntegrity, studyJournal, scenarioJournal, scenarioStudyJournal,
  maxActiveRuns = 1, runTimeoutMs = 60_000 }) {
  if (typeof token !== 'string' || !/^[!-~]{32,512}$/.test(token)) {
    throw new Error('OPEN_EVALS_SYSTEM_TOKEN must contain 32–512 non-whitespace ASCII characters');
  }
  if (!Number.isSafeInteger(maxActiveRuns) || maxActiveRuns < 1 || maxActiveRuns > 8 ||
      !Number.isSafeInteger(runTimeoutMs) || runTimeoutMs < 1 || runTimeoutMs > SYSTEM_WORKER_MAX_RUN_TIMEOUT_MS) {
    throw new Error('Use 1–8 simultaneous system runs and a timeout between 1 and 120000 milliseconds');
  }
  const authorization = Buffer.from(`Bearer ${token}`);
  const routes = new Map();
  const journals = { system_study: studyJournal, scenario_campaign: scenarioJournal, scenario_study: scenarioStudyJournal?.studies };
  if (registry) {
    routes.set(plansPath, { list: () => ({ systems: registry.list() }) });
    routes.set(`${plansPath}/gym-judges`, { list: () => ({ systems: listGymJudges(registry) }) });
    routes.set(runsPath, { acceptsSourcePin: true, run: (value, options) => executeSystemArtifact(registry, value, options) });
    routes.set(`${runsPath}/batch`, { acceptsSourcePin: true, maximum: SYSTEM_SUITE_MAX_BATCH * SYSTEM_REQUEST_BYTES + 256,
      stream: (value, options, response) => streamSystemBatch(registry, value, options, response) });
    routes.set(verifyPath, { verify: value => verifySystemArtifact(value, registry) });
    routes.set(`${runsPath}/span-inputs`, {
      maximum: SYSTEM_RELEASE_INPUT_BYTES, verify: value => readSystemSpanInputs(value, registry),
    });
    routes.set('/v1/snapshots/triage/run', {
      maximum: TRIAGE_RUN_BYTES, run: (value, options) => executeProductionTriage(registry, value, options),
    });
    routes.set('/v1/snapshots/triage/verify', {
      maximum: SYSTEM_ARTIFACT_BYTES + 1024, verify: verifyProductionTriage,
    });
    routes.set(calibrationPath, { verify: value => projectCalibrationCase(value, registry) });
    routes.set(`${runsPath}/study/plan`, { maximum: STUDY_PLAN_BYTES, verify: value => systemStudyEvidence('plan', value) });
    routes.set(`${runsPath}/study/preflight`, { maximum: STUDY_EVIDENCE_BYTES, acceptsSourcePin: true,
      run: (value, options) => preflightSystemStudy(registry, value, { ...options, runEngine: engine?.runEngine }) });
    routes.set(`${runsPath}/study/run`, { maximum: STUDY_EVIDENCE_BYTES, acceptsSourcePin: true, journal: 'system_study',
      run: (value, options) => executeSystemStudy(registry, value, { ...options, runEngine: engine?.runEngine }) });
    if (studyJournal) routes.set(`${runsPath}/study/recover`, {
      maximum: STUDY_EVIDENCE_BYTES, acceptsSourcePin: true, journal: 'system_study', recover: true,
    });
    routes.set(`${runsPath}/study/verify`, { maximum: STUDY_VERIFY_BYTES, verify: value => systemStudyEvidence('verify', value) });
    routes.set(`${runsPath}/study/checkpoint/verify`, { maximum: STUDY_EVIDENCE_BYTES,
      verify: value => systemStudyEvidence('checkpoint-verify', value) });
    for (const [path, operation] of [['release', 'release'], ['release/verify', 'release-verify']]) {
      routes.set(`${runsPath}/study/${path}`, { maximum: STUDY_EVIDENCE_BYTES,
        verify: (value, response) => value && Object.hasOwn(value, 'calibration')
          ? execute((input, { signal }) => systemStudyEvidence(operation, input, { signal, runEngine: engine?.runEngine }), value, response)
          : systemStudyEvidence(operation, value) });
    }
    for (const operation of REPEATABILITY_OPERATIONS) {
      routes.set(`${runsPath}/repeatability/${operation}`, { maximum: SYSTEM_RELEASE_INPUT_BYTES,
        ...(operation === 'run' ? { run: (value, options) => executeSystemRepeatability(registry, value, options) } :
          { verify: value => systemRepeatabilityEvidence(operation, value) }) });
    }
    for (const operation of REJUDGE_OPERATIONS) {
      routes.set(`${runsPath}/rejudge/${operation}`, { maximum: rejudgeInputBytes(operation),
        ...(operation === 'run' ? { acceptsSourcePin: true, maximumResponse: REJUDGE_RECORD_BYTES,
          run: (value, options) => executeSystemRejudge(operation, value, registry, options) } :
          { verify: value => executeSystemRejudge(operation, value, registry) }) });
    }
    for (const operation of REJUDGE_COHORT_OPERATIONS) {
      routes.set(`${runsPath}/rejudge/cohort/${operation}`, { maximum: REJUDGE_COHORT_BYTES,
        run: (value, { signal }) => executeSystemRejudgeCohort(operation, value, registry, { signal, runEngine: engine?.runEngine }) });
    }
    for (const operation of SYSTEM_SUITE_OPERATIONS) {
      routes.set(`/v1/system-suites/${operation}`, {
        maximum: systemSuiteInputBytes(operation),
        ...(operation === 'plan' ? { verify: (value, response) => prepareSuite(value, response,
          options => executeSystemSuite(operation, value, { ...options, harborEnabled: harbor })) } : {
          run: (value, { signal }) => executeSystemSuite(operation, value, {
            registry, signal, harborEnabled: harbor, runEngine: engine?.runEngine }),
        }),
      });
    }
    for (const operation of ['plan', 'bound']) {
      routes.set(`/v1/system-suites/aggregation/${operation}`, { maximum: SYSTEM_REQUEST_BYTES,
        run: async (value, { signal }) => {
          const keys = operation === 'plan' ? ['aggregation', 'matrices'] : ['aggregation', 'matrices', 'checks'];
          if (!fields(value, keys)) throw new SystemWorkerError(422, 'system_suite_aggregation_invalid');
          if (!harbor && Object.values(value.matrices ?? {}).some(datasets => Array.isArray(datasets) &&
            datasets.some(dataset => Array.isArray(dataset?.evaluators) &&
              dataset.evaluators.some(evaluator => evaluator?.name === SYSTEM_SUITE_HARBOR_EVALUATOR)))) {
            throw new SystemWorkerError(422, 'system_suite_harbor_disabled');
          }
          if (operation === 'bound') return boundEngineSuiteDatasets(value, signal, engine?.runEngine);
          return { aggregationFingerprint: await pinEngineSuitePolicy(value.aggregation, value.matrices, signal, engine?.runEngine) };
        },
      });
    }
    for (const operation of SUITE_COMPARISON_OPERATIONS) {
      routes.set(`/v1/system-suite-comparisons/${operation}`, {
        maximum: systemSuiteInputBytes(operation),
        ...(operation === 'plan' ? { verify: (value, response) => prepareSuite(value?.baseline?.plan, response,
          options => executeSuiteComparison(operation, value, { ...options, harborEnabled: harbor })) } : {
          run: (value, { signal }) => executeSuiteComparison(operation, value, {
            registry, signal, harborEnabled: harbor, runEngine: engine?.runEngine }),
        }),
      });
    }
    for (const operation of SUITE_FRONTIER_OPERATIONS) {
      routes.set(`/v1/system-suite-frontiers/${operation}`, {
        maximum: systemSuiteInputBytes(operation),
        ...(operation === 'plan' ? { verify: (value, response) => prepareSuite(value?.baseline?.plan, response,
          options => executeSuiteFrontier(operation, value, options)) } : {
          run: (value, { signal }) => executeSuiteFrontier(operation, value, { registry, signal, runEngine: engine?.runEngine }),
        }),
      });
    }
    for (const operation of SUITE_EXECUTION_OPERATIONS) {
      routes.set(`/v1/system-suites/execution/${operation}`, {
        maximum: suiteExecutionInputBytes(operation),
        ...(operation === 'cancel' || operation === 'plan' ? {
          verify: (value, response) => prepareSuite(operation === 'plan' ? value : value?.plan, response,
            options => executeSuiteExecution(operation, value, { ...options, ...(operation === 'plan' ? { registry } : {}) })),
        } : {
          run: (value, options) => executeSuiteExecution(operation, value, { ...options, registry, runEngine: engine?.runEngine }),
        }),
      });
    }
    for (const operation of ['compare', 'verify']) {
      routes.set(`${runsPath}/release/${operation}`, {
        maximum: SYSTEM_RELEASE_INPUT_BYTES,
        verify: (value, response) => value && Object.hasOwn(value, 'calibration')
          ? execute((input, { signal }) => executeSystemRelease(operation, input, registry, signal, engine?.runEngine), value, response)
          : executeSystemRelease(operation, value, registry),
      });
    }
  }
  if (improvementRegistry) {
    routes.set(improvementPlansPath, { list: () => ({ campaigns: improvementRegistry.list() }) });
    routes.set(improvementRunsPath, { run: (value, options) => executeImprovementArtifact(improvementRegistry, value, options) });
    routes.set(improvementVerifyPath, { verify: value => verifyImprovementArtifact(value, improvementRegistry) });
    for (const action of WORKSPACE_FIXTURE_OPERATIONS) {
      routes.set(`/v1/prompt-improvement/workspace-fixtures/${action}`, {
        maximum: workspaceFixtureInputBytes(action), verify: value => workspaceFixtureImprovement(action, value),
      });
    }
    const studies = '/v1/prompt-improvement/studies';
    routes.set(`${studies}/plan`, { maximum: IMPROVEMENT_STUDY_REQUEST_BYTES, verify: value => improvementStudyEvidence('plan', value) });
    for (const phase of ['run', 'select', 'qualify']) {
      routes.set(`${studies}/${phase}`, {
        maximum: phase === 'qualify' ? IMPROVEMENT_STUDY_RESUME_BYTES : IMPROVEMENT_STUDY_REQUEST_BYTES,
        run: (value, options) => executeImprovementStudy(improvementRegistry, value, { ...options, phase }),
      });
    }
    routes.set(`${studies}/step`, { maximum: IMPROVEMENT_STUDY_VERIFY_BYTES,
      run: (value, options) => executeImprovementStudyStep(improvementRegistry, value, options) });
    routes.set(`${studies}/collect`, { maximum: IMPROVEMENT_STUDY_VERIFY_BYTES, verify: value => improvementStudyEvidence('collect', value) });
    routes.set(`${studies}/verify`, { maximum: IMPROVEMENT_STUDY_VERIFY_BYTES, verify: value => improvementStudyEvidence('verify', value) });
  }
  if (scenarioArchives) {
    const path = '/v1/scenario-campaign-archives';
    routes.set(`${path}/verify`, { maximum: SCENARIO_ARCHIVE_REQUEST_BYTES, verify: verifyScenarioCliArchiveRequest });
    for (const [suffix, project] of [
      ['failures', projectScenarioFailureReport],
      ['failures/review-case', value => projectScenarioFailureReport(value, undefined, { reviewCase: true })],
      ['calibration-case', projectScenarioCalibration],
      ['calibration-review', projectScenarioBlindReview],
    ]) {
      routes.set(`${path}/${suffix}`, { maximum: SCENARIO_ARCHIVE_REQUEST_BYTES, verify: value => {
        if (!isScenarioCliImport(value?.artifact)) throw new SystemWorkerError(422, 'invalid_scenario_cli_artifact');
        return project(value);
      } });
    }
  }
  if (scenarioRegistry) {
    routes.set('/v1/scenario-campaigns', { list: () => ({ campaigns: scenarioRegistry.list() }) });
    const runScenario = (value, options) => executeScenarioArtifact(scenarioRegistry, value, options);
    routes.set('/v1/scenario-campaign-runs', { run: runScenario });
    if (scenarioJournal) {
      const journal = { maximum: 1024, journal: 'scenario_campaign', requiresKey: true };
      routes.set('/v1/scenario-campaign-runs/journal/run', { ...journal, run: runScenario });
      routes.set('/v1/scenario-campaign-runs/journal/recover', { ...journal, recover: true });
    }
    routes.set('/v1/scenario-campaign-runs/verify', { verify: value => verifyScenarioArtifact(value, scenarioRegistry) });
    routes.set('/v1/scenario-campaign-runs/failures', {
      maximum: SCENARIO_ARCHIVE_REQUEST_BYTES, verify: value => projectScenarioFailureReport(value, scenarioRegistry),
    });
    routes.set('/v1/scenario-campaign-runs/failures/review-case', {
      maximum: SCENARIO_ARCHIVE_REQUEST_BYTES,
      verify: value => projectScenarioFailureReport(value, scenarioRegistry, { reviewCase: true }),
    });
    routes.set('/v1/scenario-campaign-runs/calibration-case', {
      maximum: SYSTEM_ARTIFACT_BYTES + 2048, verify: value => projectScenarioCalibration(value, scenarioRegistry),
    });
    for (const [operation, replay] of Object.entries(scenarioTrajectoryOperations)) {
      routes.set(`/v1/scenario-campaign-runs/trajectory/${operation}`, {
        maximum: operation === 'plan' ? SCENARIO_TRAJECTORY_PLAN_BYTES : SCENARIO_TRAJECTORY_REPLAY_BYTES,
        async verify(value) {
          try { return await replay(value); }
          catch {
            throw new SystemWorkerError(422, operation === 'metric-inputs'
              ? 'invalid_scenario_metric_inputs' : 'invalid_scenario_trajectory_evidence');
          }
        },
      });
    }
    for (const operation of Object.keys(scenarioComparisonOperations)) {
      routes.set(`/v1/scenario-campaign-runs/comparisons/${operation}`, {
        maximum: operation === 'plan' ? SCENARIO_COMPARISON_PLAN_BYTES : SCENARIO_COMPARISON_REPLAY_BYTES,
        verify: value => executeScenarioComparison(operation, value),
      });
    }
    const studiesPath = '/v1/scenario-campaign-runs/studies';
    routes.set(`${studiesPath}/embedding-inputs`, {
      maximum: SCENARIO_STUDY_VERIFY_BYTES, maximumResponse: SCENARIO_STUDY_EMBEDDING_INPUTS_BYTES,
      verify: value => executeScenarioStudy('embedding-inputs', value),
    });
    routes.set(`${studiesPath}/plan`, { maximum: SCENARIO_STUDY_PLAN_BYTES,
      verify: (value, response) => value?.metricGates
        ? execute((input, { signal }) => executeScenarioStudy('plan', input, scenarioRegistry, { signal, runEngine: engine?.runEngine }),
          value, response)
        : executeScenarioStudy('plan', value, scenarioRegistry) });
    routes.set(`${studiesPath}/run`, { maximum: SCENARIO_STUDY_RUN_BYTES, maximumResponse: SCENARIO_STUDY_RECORD_BYTES,
      run: (value, options) => executeScenarioStudy('run', value, scenarioRegistry, { ...options, runEngine: engine?.runEngine }) });
    if (scenarioStudyJournal) {
      const journal = { maximum: SCENARIO_STUDY_RUN_BYTES, maximumResponse: SCENARIO_STUDY_RECORD_BYTES,
        journal: 'scenario_study', requiresKey: true, acceptsSourcePin: true };
      const run = (value, options) => executeScenarioStudy('run', value, scenarioRegistry, {
        ...options, runEngine: engine?.runEngine, armJournal: scenarioStudyJournal.arms,
      });
      routes.set(`${studiesPath}/journal/run`, { ...journal, run });
      routes.set(`${studiesPath}/journal/resume`, { ...journal, run, resume: true });
      routes.set(`${studiesPath}/journal/recover`, { ...journal, recover: true });
    }
    for (const operation of ['collect', 'verify']) {
      routes.set(`${studiesPath}/${operation}`, { maximum: SCENARIO_STUDY_VERIFY_BYTES,
        ...(operation === 'collect' ? { maximumResponse: SCENARIO_STUDY_RECORD_BYTES } : {}),
        verify: (value, response) => value && (Object.hasOwn(value, 'calibration') ||
          value.plan?.metricGates || value.record?.plan?.metricGates)
          ? execute((input, { signal }) => executeScenarioStudy(operation, input, undefined, { signal, runEngine: engine?.runEngine }),
            value, response)
          : executeScenarioStudy(operation, value) });
    }
  }
  if (registry || scenarioRegistry) {
    routes.set('/v1/prompt-improvement/evidence', { maximum: RUNTIME_IMPROVEMENT_REQUEST_BYTES,
      verify: value => prepareRuntimeImprovementEvidence(value, { registry, scenarioRegistry }),
    });
  }
  if (registry) {
    for (const operation of ATTRIBUTION_OPERATIONS) {
      const run = (value, options) => executePromptAttribution(operation, value, registry, { ...options, runEngine: engine?.runEngine });
      const handler = isPromptAttributionRun(operation)
        ? { run }
        : { verify: (value, response) => ['campaign-qualify-verify', 'structural-qualify-verify'].includes(operation) &&
            value && Object.hasOwn(value, 'calibration')
          ? execute(run, value, response) : run(value) };
      routes.set(`/v1/prompt-improvement/attribution/${operation}`, {
        maximum: attributionInputBytes(operation), ...handler,
      });
    }
  }
  if (experiments) {
    for (const operation of Object.keys(experimentOperations)) {
      routes.set(`/v1/prompt-experiments/${operation}`, { maximum: experimentInputBytes(operation),
        verify: (value, response) => {
          const qualification = ['campaign-plan', 'structural-plan'].includes(operation) ? value?.qualification :
            ['campaign-verify', 'structural-verify'].includes(operation)
            ? value?.preparation?.qualification : undefined;
          return isGraphContinuation(operation) ||
              qualification && Object.hasOwn(qualification, 'calibration')
            ? execute((input, { signal }) => executeExperimentOperation(operation, input, { signal, gym, runEngine: engine?.runEngine }), value, response)
            : executeExperimentOperation(operation, value);
        },
      });
    }
  }
  if (harbor) {
    for (const operation of HARBOR_OPERATIONS) {
      const local = ['plan', 'catalog-pin', 'lock-plan', 'source-pin', 'comparison-plan'].includes(operation);
      routes.set(`/v1/harbor/results/${operation}`, { maximum: harborInputBytes(operation),
        ...(local ? { verify: value => executeHarbor(operation, value) } :
          { run: (value, { signal }) => executeHarbor(operation, value, { signal, runEngine: engine?.runEngine }) }),
      });
    }
  }
  if (harborExecutions) {
    routes.set(`${HARBOR_EXECUTIONS_PATH}/registrations`, { list: harborExecutions.list });
    for (const operation of ['start', 'status', 'sources']) {
      routes.set(`${HARBOR_EXECUTIONS_PATH}/${operation}`, { maximum: HARBOR_EXECUTION_REQUEST_BYTES, verify: harborExecutions[operation] });
    }
  }
  routes.set(capabilitiesPath, { async list() { await engine?.checkSource?.(); return capabilities; } });
  if (runtimeIntegrity) routes.set(systemRuntimeIdentityPath, { list: () => runtimeIntegrity.identity });
  const capabilities = {
    schema: engine?.source ? 'open-evals-worker-capabilities-v3'
      : engine ? 'open-evals-worker-capabilities-v2' : 'open-evals-worker-capabilities-v1',
    kind: 'system',
    ...(engine?.source ? { source: engine.source } : engine ? { distribution: engine.distribution } : {}),
    routes: [...routes].map(([path, route]) => route.list
      ? { method: 'GET', path }
      : { method: 'POST', path, maxRequestBytes: requestLimit(route) }),
  };
  let activeRuns = 0;

  function prepareSuite(plan, response, prepare) {
    if (!plan || !Object.hasOwn(plan, 'aggregation')) return prepare({});
    return execute((_, { signal }) => prepare({ signal, runEngine: engine?.runEngine }), plan, response);
  }

  async function execute(run, value, response, continueAfterDisconnect = false) {
    if (response.destroyed) throw new Error('Client disconnected');
    if (activeRuns >= maxActiveRuns) throw new SystemWorkerError(503, 'system_worker_busy');
    activeRuns++;
    const timeout = AbortSignal.timeout(runTimeoutMs);
    const client = new AbortController();
    const disconnected = () => client.abort();
    if (!continueAfterDisconnect) response.once('close', disconnected);
    const pending = new Set();
    const invoke = (driver, request) => {
      const work = Promise.resolve().then(() => {
        request.signal.throwIfAborted();
        return driver(request);
      });
      pending.add(work);
      const settled = () => pending.delete(work);
      work.then(settled, settled);
      return work;
    };
    try {
      const signal = AbortSignal.any([client.signal, timeout]);
      await engine?.checkSource?.();
      signal.throwIfAborted();
      return await run(value, { invoke, signal, runtimeIdentity: runtimeIntegrity?.identity });
    } catch (error) {
      if (timeout.aborted) throw new SystemWorkerError(504, 'system_run_timed_out');
      throw error;
    } finally {
      response.off('close', disconnected);
      // An adapter can settle after an aborted run returns. Keep its slot occupied
      // until that work ends so a retry cannot exceed the operator's concurrency.
      if (pending.size) void Promise.allSettled(pending).then(() => { activeRuns--; });
      else activeRuns--;
    }
  }

  async function handle(request, response) {
    const provided = Buffer.from(request.headers.authorization ?? '');
    if (provided.length !== authorization.length || !timingSafeEqual(provided, authorization)) {
      return reply(response, 401, { error: 'system_auth_required' }, { 'WWW-Authenticate': 'Bearer' });
    }
    const route = routes.get(request.url);
    if (!route) return reply(response, 404, { error: 'system_route_not_found' });
    const method = route.list ? 'GET' : 'POST';
    if (request.method !== method) return reply(response, 405, { error: 'system_method_not_allowed' }, { Allow: method });
    if (route.list) {
      await runtimeIntegrity?.verify();
      return reply(response, 200, await route.list());
    }
    const bytes = await readBody(request, requestLimit(route));
    const body = parseSystemJson(bytes);
    const input = route.acceptsSourcePin ? unwrapSystemRunRequest(body, runtimeIntegrity?.identity) : body;
    await runtimeIntegrity?.verify();
    const [key, duplicate] = request.headersDistinct['idempotency-key'] ?? [];
    if (route.journal && (key !== undefined || route.requiresKey || route.recover)) {
      if (duplicate !== undefined) throw new SystemWorkerError(422, `invalid_${route.journal}_idempotency_key`);
      const journal = journals[route.journal];
      if (!journal) throw new SystemWorkerError(503, `${route.journal}_journal_unavailable`);
      const operation = journal.operation(key, bytes);
      const resumeState = route.resume ? await operation.lookup() : undefined;
      const previous = route.resume ? resumeState?.artifactJson : await operation.read();
      if (previous !== undefined) return replyBytes(response, 200, previous, {}, route.maximumResponse);
      if (route.recover || (route.resume && !resumeState)) {
        throw new SystemWorkerError(404, `${route.journal}_reservation_not_found`);
      }
      const artifact = await execute(async (value, options) => route.resume
        ? operation.commit(await route.run(value, options))
        : operation.dispatch(() => route.run(value, options)), input, response, true);
      return replyBytes(response, 200, artifact, {}, route.maximumResponse);
    }
    if (route.stream) return execute((value, options) => route.stream(value, options, response), input, response);
    const result = route.run ? await execute(route.run, input, response) : await route.verify(input, response);
    return reply(response, 200, result, {}, route.maximumResponse);
  }

  return createServer({ headersTimeout: 5000, requestTimeout: 10_000, maxHeaderSize: 8192, keepAliveTimeout: 2000 },
    (request, response) => {
      void handle(request, response).catch(error => {
        if (response.headersSent) response.destroy();
        else if (error instanceof SystemWorkerError) reply(response, error.status, { error: error.message });
        else reply(response, 500, { error: 'system_execution_failed' });
      });
    });
}
