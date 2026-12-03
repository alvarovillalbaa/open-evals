import { link, lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { attestSystemWorkerSource } from './runtime-identity.mjs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { SCENARIO_TRAJECTORY_PLAN_BYTES, SCENARIO_TRAJECTORY_REPLAY_BYTES, scenarioTrajectoryOperations }
  from '../../../../packages/core/src/scenario-trajectory.mjs';
import { SCENARIO_COMPARISON_PLAN_BYTES, SCENARIO_COMPARISON_REPLAY_BYTES, scenarioComparisonOperations }
  from '../../../../packages/core/src/scenario-campaign-comparison.mjs';
import { SCENARIO_CAMPAIGN_ARTIFACT_BYTES } from '../../../../packages/core/src/scenario-campaign-artifact.mjs';
import { improvementStudyHasWinner } from '../../../../packages/core/src/improvement-study.mjs';
import { executeExperimentOperation, experimentInputBytes, experimentOperations, isGraphContinuation } from './experiments.mjs';
import { ATTRIBUTION_OPERATIONS, attributionInputBytes, executePromptAttribution, isPromptAttributionRun,
  executeImprovementArtifact, executeImprovementStudy, executeImprovementStudyStep,
  improvementStudyEvidence, isImprovementArtifact,
  loadImprovementRegistry, prepareRuntimeImprovementEvidence, IMPROVEMENT_STUDY_REQUEST_BYTES,
  IMPROVEMENT_STUDY_RESUME_BYTES, IMPROVEMENT_STUDY_VERIFY_BYTES,
  RUNTIME_IMPROVEMENT_REQUEST_BYTES, verifyImprovementArtifact,
  WORKSPACE_FIXTURE_OPERATIONS, workspaceFixtureImprovement, workspaceFixtureInputBytes } from './improvement.mjs';
import {
  SYSTEM_ARTIFACT_BYTES, SYSTEM_RELEASE_INPUT_BYTES, SYSTEM_REQUEST_BYTES, SystemWorkerError, executeSystemArtifact, executeSystemRelease,
  attestSystemEngine, listGymJudges, loadSystemRegistry, parseSystemJson, projectCalibrationCase, readBounded, readSystemSpanInputs, replaySystemGymAction, verifySystemArtifact,
} from './registry.mjs';
import { executeScenarioArtifact, executeScenarioComparison, isScenarioArtifact, isScenarioCliImport, loadScenarioRegistry,
  projectScenarioBlindReview, projectScenarioCalibration, projectScenarioFailureReport, readScenarioCliArchive, SCENARIO_ARCHIVE_REQUEST_BYTES,
  verifyScenarioArtifact, verifyScenarioCliArtifact } from './scenarios.mjs';
import { createSystemWorker } from './server.mjs';
import { openSystemStudyJournal } from './study-journal.mjs';
import { openHarborExecutions } from './harbor-executions.mjs';
import { executeScenarioStudy, SCENARIO_STUDY_OPERATIONS, SCENARIO_STUDY_PLAN_BYTES, SCENARIO_STUDY_RUN_BYTES,
  SCENARIO_STUDY_RECORD_BYTES, SCENARIO_STUDY_VERIFY_BYTES, SCENARIO_STUDY_EMBEDDING_INPUTS_BYTES } from './scenario-study.mjs';
import { executeSystemStudy, preflightSystemStudy, STUDY_EVIDENCE_BYTES, STUDY_PLAN_BYTES, STUDY_VERIFY_BYTES,
  systemStudyCheckpointSchema, systemStudyEvidence } from './study.mjs';
import { executeSystemRepeatability, REPEATABILITY_OPERATIONS, systemRepeatabilityEvidence } from './repeatability.mjs';
import { executeSystemRejudge, REJUDGE_OPERATIONS, REJUDGE_RECORD_BYTES, rejudgeInputBytes } from './rejudge.mjs';
import { executeSystemRejudgeCohort, REJUDGE_COHORT_BYTES, REJUDGE_COHORT_OPERATIONS } from './rejudge-cohort.mjs';
import { executeSystemSuite, SYSTEM_SUITE_OPERATIONS, systemSuiteInputBytes } from './suites.mjs';
import { executeSuiteComparison, SUITE_COMPARISON_OPERATIONS } from './suite-comparison.mjs';
import { executeSuiteFrontier, SUITE_FRONTIER_OPERATIONS } from './suite-frontier.mjs';
import { executeSuiteExecution, SUITE_EXECUTION_OPERATIONS, suiteExecutionInputBytes } from './suite-execution.mjs';
import { executeHarbor, HARBOR_OPERATIONS, harborInputBytes } from './harbor.mjs';
import { readHarborJobArchive } from './harbor-archive.mjs';
import { executeProductionTriage, readProductionTriageRequest, TRIAGE_RUN_BYTES, verifyProductionTriage } from './production-triage.mjs';
import { createReadStream } from 'node:fs';
import { projectSystemCandidateRows } from './dataset-candidates.mjs';

const usage = `open-evals system list --registry <file> [--gym-judges]
open-evals system run <request.json|-> --registry <file> [--worker-source-sha256 <sha256>] [--out <new-file>]
open-evals system gym-action <archive.json|-> [--out <new-file>]
open-evals system pairwise-judge <view-request.json|-> --execute --out <new-receipt.json>
open-evals system pairwise-study <study.json|-> --archive <directory> (--execute [--max-new-calls <n>] [--concurrency <1-8>] | --replay [--qualification-plan <file> --qualification-fingerprint <pin> [--human-review-request <file> --qualification-evidence-out <file>]])
open-evals system workspace-run --file <draft.json> [--source-file <inputs.json>] --out <artifact.json>
open-evals system workspace-status --run-id <id>
open-evals system workspace-export --run-id <id> --artifact-fingerprint <sha256> --out <artifact.json>
open-evals system workspace-compare --file <selection.json> --plan-fingerprint <sha256> --out <verification.json>
open-evals system workspace-study-preflight --file <draft.json> --out <approved.json>
open-evals system workspace-study-step --study-id <id> --index <n> --approved-file <approved.json> [--file <step.json>] --out <record.json>
open-evals system workspace-study-finalize --study-id <id> --file <finalize.json> --out <receipt.json>
open-evals system snapshot-triage-run <approved.json|-> --registry <file> --out <new-file>
open-evals system snapshot-triage-verify <verification.json|-> [--out <new-file>]
open-evals system improve <request.json|-> --improvement-registry <file> [--out <new-file>]
open-evals system improvement-evidence <request.json|-> [--out <new-file>]
open-evals system improvement-attribution-{plan|analyze|verify} <input.json|-> [--out <new-file>]
open-evals system improvement-attribution-{candidate|qualify-plan} <input.json|-> [--registry FILE] [--out <new-file>]
open-evals system improvement-attribution-{qualify|qualify-verify} <input.json|-> [--out <new-file>]
open-evals system improvement-attribution-execution-plan <plan.json|-> [--registry FILE] [--out <new-file>]
open-evals system improvement-attribution-execution-run <request.json|-> --registry FILE [--out <new-file>]
open-evals system improvement-attribution-execution-verify <verification.json|-> [--out <new-file>]
open-evals system improvement-attribution-{diagnostic-plan|diagnose|diagnostic-verify|diagnostic-candidates} <input.json|-> [--registry FILE] [--out <new-file>]
open-evals system improvement-attribution-proposal-plan <draft.json|-> [--registry FILE] [--out <new-file>]
open-evals system improvement-attribution-proposal-run <request.json|-> --registry FILE [--out <new-file>]
open-evals system improvement-attribution-proposal-verify <request.json|-> [--out <new-file>]
open-evals system improvement-attribution-round-plan <draft.json|-> [--registry FILE] [--out <new-file>]
open-evals system improvement-attribution-round-{run|measure} <request.json|-> --registry FILE [--out <new-file>]
open-evals system improvement-attribution-round-verify <request.json|-> [--out <new-file>]
open-evals system improvement-attribution-campaign-plan <draft.json|-> [--registry FILE] [--out <new-file>]
open-evals system improvement-attribution-campaign-{run|step} <request.json|-> --registry FILE [--out <new-file>]
open-evals system improvement-attribution-campaign-verify <request.json|-> [--out <new-file>]
open-evals system improvement-attribution-campaign-qualify-plan <draft.json|-> [--out <new-file>]
open-evals system improvement-attribution-campaign-qualify-run <request.json|-> --registry FILE [--out <new-file>]
open-evals system improvement-attribution-campaign-qualify-verify <request.json|-> [--out <new-file>]
open-evals system improvement-attribution-structural-plan <draft.json|-> [--out <new-file>]
open-evals system improvement-attribution-structural-run <request.json|-> --registry FILE [--out <new-file>]
open-evals system improvement-attribution-structural-verify <request.json|-> [--out <new-file>]
open-evals system improvement-attribution-structural-qualify-plan <draft.json|-> [--out <new-file>]
open-evals system improvement-attribution-structural-qualify-run <request.json|-> --registry FILE [--out <new-file>]
open-evals system improvement-attribution-structural-qualify-verify <request.json|-> [--out <new-file>]
open-evals system improvement-study-{plan|verify|collect} <input.json|-> [--out <new-file>]
open-evals system improvement-fixture-{bind|verify} <input.json|-> [--out <new-file>]
open-evals system improvement-study-{run|select|qualify|step} <input.json|-> --improvement-registry <file> [--out <new-file>]
open-evals system campaign-list --scenario-registry <file>
open-evals system campaign-run <request.json|-> --scenario-registry <file> [--out <new-file>]
open-evals system campaign-source-pin <archive-directory> [--out <new-file>]
open-evals system campaign-import <archive-directory> --source-pin <file> [--out <new-file>]
open-evals system campaign-failures <input.json|-> [--out <new-file>]
open-evals system campaign-failure-case <input.json|-> [--out <new-file>]
open-evals system campaign-calibration-case <artifact.json|-> --fingerprint <sha256> --run <id> --group <id> [--policy | [--member <id>] [--stage <primary|fallback> [--fallback-provider <id>]]] [--out <new-file>]
open-evals system campaign-calibration-review <artifact.json|-> --fingerprint <sha256> --run <id> [--out <new-file>]
open-evals system campaign-trajectory-{plan|evaluate|verify|metric-inputs} <input.json|-> [--out <new-file>]
open-evals system campaign-comparison-{plan|compare|verify} <input.json|-> [--out <new-file>]
open-evals system campaign-study-plan <plan.json|-> --scenario-registry <file> [--out <new-file>]
open-evals system campaign-study-run <request.json|-> --scenario-registry <file> --execute --out <new-file>
open-evals system campaign-study-collect <request.json|-> [--out <new-file>]
open-evals system campaign-study-embedding-inputs <request.json|-> --out <new-file>
open-evals system campaign-study-verify <request.json|-> [--out <new-file>]
open-evals system verify <artifact.json|-> [--fingerprint <sha256>] [--worker-source-sha256 <sha256>]
open-evals system span-inputs <request.json|-> [--out <new-file>]
open-evals system dataset-candidate-rows <request.json|-> [--out <new-file>]
open-evals system release-{plan|compare|verify} <input.json|-> [--out <new-file>]
open-evals system study-{plan|verify|checkpoint-verify|release|release-verify} <input.json|-> [--out <new-file>]
open-evals system study-{preflight|run} <input.json|-> --registry <file> [--worker-source-sha256 <sha256>] [--out <new-file>]
open-evals system repeatability-{plan|verify} <input.json|-> [--out <new-file>]
open-evals system repeatability-run <input.json|-> --registry <file> [--out <new-file>]
open-evals system repeatability-cohort-{plan|collect|verify} <input.json|-> [--out <new-file>]
open-evals system rejudge-{plan|run} <input.json|-> --registry <file> [--out <new-file>]
open-evals system rejudge-verify <input.json|-> [--out <new-file>]
open-evals system rejudge-cohort-plan <input.json|-> --registry <file> [--out <new-file>]
open-evals system rejudge-cohort-{collect|verify} <input.json|-> [--out <new-file>]
open-evals system suite-{plan|run|verify} <input.json|-> [--out <new-file>]
open-evals system suite-comparison-{plan|compare|verify|review|review-verify|case} <input.json|-> [--out <new-file>]
open-evals system suite-frontier-{plan|compare|verify} <input.json|-> [--out <new-file>]
open-evals system suite-execution-plan <input.json|-> --registry <file> [--out <new-file>]
open-evals system suite-execution-run <input.json|-> --registry <file> [--worker-source-sha256 <sha256>] [--out <new-file>]
open-evals system suite-execution-{cancel|verify} <input.json|-> [--out <new-file>]
open-evals system harbor-{plan|lock-plan|source-pin|run|verify} <input.json|-> [--out <new-file>]
open-evals system harbor-catalog-pin <catalog.json|-> [--out <new-file>]
open-evals system harbor-{comparison-plan|compare|comparison-verify} <input.json|-> [--out <new-file>]
open-evals system harbor-job-source <job-directory> [--out <new-file>]
open-evals system calibration-case <artifact.json|-> --fingerprint <sha256> --check <id> --group <id> [--member <id> | --fallback | --policy | --cascade | --stage <member:id|primary|adjudicator|fallback>] [--out <new-file>]
open-evals system experiment-{plan|assign|seal|analyze|verify|continue} <input.json|-> [--out <new-file>]
open-evals system experiment-multi-arm-{plan|study-plan|assign|seal|analyze|verify} <input.json|-> [--out <new-file>]
open-evals system experiment-system-{instrument|outcome|verify} <input.json|-> [--out <new-file>]
open-evals system experiment-qualified-{plan|verify} <input.json|-> [--out <new-file>]
open-evals system experiment-campaign-{plan|verify} <input.json|-> [--out <new-file>]
open-evals system experiment-structural-{plan|verify} <input.json|-> [--out <new-file>]
open-evals system experiment-graph-{continue|diagnosis-verify} <input.json|-> [--gym-registry <module> --system-verifier <file>] [--out <new-file>]
open-evals system serve [--registry <file>] [--study-journal <directory>] [--distribution-pin <file> | --source-lock <file>] [--attestation-timeout-seconds <1–120>] [--worker-source-sha256 <sha256>] [--improvement-registry <file>] [--scenario-registry <file> [--scenario-journal <directory>]] [--scenario-archives] [--experiments] [--gym-registry <module> --system-verifier <file>] [--harbor [--harbor-registry <file> --harbor-jobs <directory>]] [--host <ip>] [--port <port>] [--max-runs <count>] [--timeout-ms <milliseconds>]
`;

async function writeArtifact(value, out, maximum = SYSTEM_ARTIFACT_BYTES) {
  const encoded = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(encoded) > maximum) {
    throw new SystemWorkerError(422, 'system_artifact_too_large');
  }
  if (!out) {
    process.stdout.write(encoded);
    return;
  }
  const destination = resolve(out);
  const directory = await mkdtemp(join(dirname(destination), '.open-evals-system-'));
  const temporary = join(directory, 'artifact.json');
  try {
    await writeFile(temporary, encoded, { flag: 'wx', mode: 0o600, flush: true });
    await link(temporary, destination);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function requireNewOutput(out) {
  const existing = await lstat(out).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) throw new Error('Choose a new system artifact path');
}

async function scenarioStudyCommand(operation, args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    out: { type: 'string' }, 'scenario-registry': { type: 'string' }, execute: { type: 'boolean' },
  } });
  const registryFile = values['scenario-registry'];
  const executing = operation === 'run';
  const projecting = operation === 'embedding-inputs';
  const needsRegistry = executing || operation === 'plan';
  if (positionals.length !== 1 || Boolean(registryFile) !== needsRegistry ||
      Boolean(values.execute) !== executing || ((executing || projecting) && !values.out)) throw new Error(usage.trim());
  if (values.out) await requireNewOutput(values.out);
  const [source] = positionals;
  const maximum = executing ? SCENARIO_STUDY_RUN_BYTES :
    needsRegistry ? SCENARIO_STUDY_PLAN_BYTES : SCENARIO_STUDY_VERIFY_BYTES;
  const request = parseSystemJson(await readBounded(source === '-' ? process.stdin : createReadStream(source), maximum));
  const registry = registryFile && await loadScenarioRegistry(registryFile);
  const record = await executeScenarioStudy(operation, request, registry, { signal: AbortSignal.timeout(60_000) });
  await writeArtifact(record, values.out, projecting ? SCENARIO_STUDY_EMBEDDING_INPUTS_BYTES : SCENARIO_STUDY_RECORD_BYTES);
  return (executing || operation === 'collect') && record.decision !== 'pass' ? 3 : 0;
}

export async function systemCommand(command, args) {
  if (['-h', '--help'].includes(command) || args.includes('--help')) {
    process.stdout.write(usage);
    return 0;
  }
  if (command === 'pairwise-judge') {
    const { executePairwiseJudge } = await import('./pairwise-judge.mjs');
    return executePairwiseJudge(args);
  }
  if (command === 'pairwise-study') {
    const { executePairwiseStudy } = await import('./pairwise-study.mjs');
    return executePairwiseStudy(args);
  }
  const campaignStudy = command?.startsWith('campaign-study-') ? command.slice('campaign-study-'.length) : '';
  if (SCENARIO_STUDY_OPERATIONS.includes(campaignStudy)) return scenarioStudyCommand(campaignStudy, args);
  const operation = command?.startsWith('experiment-') ? command.slice('experiment-'.length) : '';
  const experiment = Object.hasOwn(experimentOperations, operation);
  const trajectoryAction = command?.startsWith('campaign-trajectory-') ? command.slice('campaign-trajectory-'.length) : '';
  const trajectory = Object.hasOwn(scenarioTrajectoryOperations, trajectoryAction);
  const campaignComparisonAction = command?.startsWith('campaign-comparison-') ? command.slice('campaign-comparison-'.length) : '';
  const campaignComparison = Object.hasOwn(scenarioComparisonOperations, campaignComparisonAction);
  const release = ['release-plan', 'release-compare', 'release-verify'].includes(command);
  const spanInputs = command === 'span-inputs';
  const gymAction = command === 'gym-action';
  const datasetCandidateRows = command === 'dataset-candidate-rows';
  const suiteAction = command?.startsWith('suite-') ? command.slice('suite-'.length) : '';
  const comparisonAction = suiteAction.startsWith('comparison-') ? suiteAction.slice('comparison-'.length) : '';
  const suiteComparison = SUITE_COMPARISON_OPERATIONS.includes(comparisonAction);
  const frontierAction = suiteAction.startsWith('frontier-') ? suiteAction.slice('frontier-'.length) : '';
  const suiteFrontier = SUITE_FRONTIER_OPERATIONS.includes(frontierAction);
  const suite = SYSTEM_SUITE_OPERATIONS.includes(suiteAction) || suiteComparison || suiteFrontier;
  const suiteExecutionAction = command?.startsWith('suite-execution-') ? command.slice('suite-execution-'.length) : '';
  const suiteExecution = SUITE_EXECUTION_OPERATIONS.includes(suiteExecutionAction);
  const suiteExecutionOffline = suiteExecutionAction === 'verify' || suiteExecutionAction === 'cancel';
  const harborAction = command?.startsWith('harbor-') ? command.slice('harbor-'.length) : '';
  const harbor = harborAction === 'job-source' || HARBOR_OPERATIONS.includes(harborAction);
  const studyRelease = command === 'study-release' || command === 'study-release-verify';
  const studyCheckpoint = command === 'study-checkpoint-verify';
  const studyEvidence = command === 'study-plan' || command === 'study-verify' || studyCheckpoint || studyRelease;
  const studyPreflight = command === 'study-preflight';
  const studyRun = command === 'study-run';
  const triageRun = command === 'snapshot-triage-run';
  const triageVerify = command === 'snapshot-triage-verify';
  const repeatabilityAction = command?.startsWith('repeatability-') ? command.slice('repeatability-'.length) : '';
  const repeatability = REPEATABILITY_OPERATIONS.includes(repeatabilityAction);
  const repeatabilityRun = repeatabilityAction === 'run';
  const rejudgeAction = command?.startsWith('rejudge-') ? command.slice('rejudge-'.length) : '';
  const rejudge = REJUDGE_OPERATIONS.includes(rejudgeAction);
  const rejudgeRun = rejudgeAction === 'run';
  const rejudgeCohortAction = rejudgeAction.startsWith('cohort-') ? rejudgeAction.slice('cohort-'.length) : '';
  const rejudgeCohort = REJUDGE_COHORT_OPERATIONS.includes(rejudgeCohortAction);
  const rejudgeCohortPlan = rejudgeCohortAction === 'plan';
  const campaignImport = command === 'campaign-source-pin' || command === 'campaign-import';
  const scenarioFailures = ['campaign-failures', 'campaign-failure-case'].includes(command);
  const scenarioReview = command === 'campaign-calibration-review';
  const improvementEvidence = command === 'improvement-evidence';
  const fixtureAction = command?.startsWith('improvement-fixture-') ? command.slice('improvement-fixture-'.length) : '';
  const workspaceFixture = WORKSPACE_FIXTURE_OPERATIONS.includes(fixtureAction);
  const attributionAction = command?.startsWith('improvement-attribution-') ? command.slice('improvement-attribution-'.length) : '';
  const attribution = ATTRIBUTION_OPERATIONS.includes(attributionAction);
  const attributionRun = isPromptAttributionRun(attributionAction);
  const attributionRegistry = ['candidate', 'qualify-plan', 'execution-plan', 'diagnostic-plan',
    'diagnose', 'diagnostic-verify', 'diagnostic-candidates', 'proposal-plan', 'round-plan', 'campaign-plan'].includes(attributionAction);
  const improvementStudyAction = command?.startsWith('improvement-study-') ? command.slice('improvement-study-'.length) : '';
  const improvementStudyRun = ['run', 'select', 'qualify', 'step'].includes(improvementStudyAction);
  const improvementStudyReplay = ['plan', 'verify', 'collect'].includes(improvementStudyAction);
  const improvementStudy = improvementStudyRun || improvementStudyReplay;
  if (!experiment && !release && !spanInputs && !gymAction && !datasetCandidateRows && !suite && !suiteExecution && !harbor && !studyEvidence && !studyPreflight && !studyRun && !repeatability && !rejudge && !rejudgeCohort && !campaignImport && !trajectory && !scenarioFailures &&
      !improvementEvidence && !improvementStudy && !workspaceFixture && !campaignComparison && !attribution && !triageRun && !triageVerify && !scenarioReview &&
      !['list', 'serve', 'run', 'improve', 'campaign-list', 'campaign-run', 'campaign-calibration-case', 'verify', 'calibration-case'].includes(command)) {
    throw new Error(usage.trim());
  }
  const options = {
    registry: { type: 'string' },
    'study-journal': { type: 'string' },
    'scenario-journal': { type: 'string' },
    'gym-judges': { type: 'boolean' },
    'distribution-pin': { type: 'string' },
    'source-lock': { type: 'string' },
    'attestation-timeout-seconds': { type: 'string' },
    'worker-source-sha256': { type: 'string' },
    'improvement-registry': { type: 'string' },
    'scenario-registry': { type: 'string' },
    'scenario-archives': { type: 'boolean' },
    'gym-registry': { type: 'string' },
    'system-verifier': { type: 'string' },
    experiments: { type: 'boolean' },
    harbor: { type: 'boolean' },
    'harbor-registry': { type: 'string' },
    'harbor-jobs': { type: 'string' },
    out: { type: 'string' },
    host: { type: 'string' },
    port: { type: 'string' },
    'max-runs': { type: 'string' },
    'timeout-ms': { type: 'string' },
    fingerprint: { type: 'string' }, check: { type: 'string' }, group: { type: 'string' }, member: { type: 'string' },
    fallback: { type: 'boolean' },
    'fallback-provider': { type: 'string' },
    cascade: { type: 'boolean' }, stage: { type: 'string' },
    policy: { type: 'boolean' },
    run: { type: 'string' },
    'source-pin': { type: 'string' },
  };
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  const workerSourceSha256 = values['worker-source-sha256'];
  const gymOptions = ['gym-registry', 'system-verifier'];
  if (Boolean(values['gym-registry']) !== Boolean(values['system-verifier']) ||
      gymOptions.some(name => values[name] === '')) throw new Error('Specify a trusted gym registry and system verifier together');
  const gym = values['gym-registry'] && { registry: values['gym-registry'], systemVerifier: values['system-verifier'] };
  const calibration = command === 'calibration-case';
  const scenarioCalibration = command === 'campaign-calibration-case';
  const improve = command === 'improve';
  const campaign = command === 'campaign-run';
  const campaignList = command === 'campaign-list';
  const run = command === 'run' || improve || campaign || studyRun || triageRun || repeatabilityRun || improvementStudyRun ||
    attributionRun || rejudgeRun || suiteExecution && !suiteExecutionOffline;
  const offline = command === 'verify' || datasetCandidateRows || calibration || scenarioCalibration || campaignImport || experiment || release || spanInputs || gymAction || suite || suiteExecutionOffline || studyEvidence ||
    trajectory || campaignComparison || harbor || scenarioFailures || scenarioReview || improvementEvidence || attribution && !attributionRun ||
    improvementStudyReplay || workspaceFixture || triageVerify || rejudgeAction === 'verify' ||
    (rejudgeCohort && !rejudgeCohortPlan) || repeatability && !repeatabilityRun;
  const fileCommand = offline || run || studyPreflight || rejudgeAction === 'plan' || rejudgeCohortPlan;
  const allowed = rejudgeCohort ? (rejudgeCohortPlan ? ['registry', 'out'] : ['out']) :
    rejudge ? (rejudgeAction === 'verify' ? ['out'] :
    ['registry', 'out', ...(rejudgeRun ? ['worker-source-sha256'] : [])]) :
    repeatability ? (repeatabilityRun ? ['registry', 'out'] : ['out']) :
    isGraphContinuation(operation) ? ['out', ...gymOptions] :
    suiteExecution ? (suiteExecutionOffline ? ['out'] :
      ['registry', 'out', ...(suiteExecutionAction === 'run' ? ['worker-source-sha256'] : [])]) :
    attributionRegistry || attributionRun ? ['registry', 'out'] :
    experiment || release || spanInputs || gymAction || suite || studyEvidence || trajectory || campaignComparison || harbor || scenarioFailures || improvementEvidence || attribution ||
    improvementStudyReplay || workspaceFixture ? ['out'] : improvementStudyRun ? ['improvement-registry', 'out'] :
    { list: ['registry', 'gym-judges'], run: ['registry', 'out', 'worker-source-sha256'], verify: ['fingerprint', 'worker-source-sha256'],
    'study-preflight': ['registry', 'out', 'worker-source-sha256'],
    'study-run': ['registry', 'out', 'worker-source-sha256'],
    'snapshot-triage-run': ['registry', 'out'],
    'snapshot-triage-verify': ['out'],
    'dataset-candidate-rows': ['out'],
    improve: ['improvement-registry', 'out'],
    'campaign-list': ['scenario-registry'],
    'campaign-run': ['scenario-registry', 'out'],
    'campaign-source-pin': ['out'],
    'campaign-import': ['source-pin', 'out'],
    'campaign-calibration-case': ['fingerprint', 'run', 'group', 'member', 'policy', 'stage', 'fallback-provider', 'out'],
    'campaign-calibration-review': ['fingerprint', 'run', 'out'],
    'calibration-case': ['fingerprint', 'check', 'group', 'member', 'fallback', 'cascade', 'policy', 'stage', 'out'],
    serve: ['registry', 'study-journal', 'scenario-journal', 'distribution-pin', 'source-lock', 'attestation-timeout-seconds', 'worker-source-sha256', 'improvement-registry', 'scenario-registry', 'scenario-archives', 'experiments', 'harbor', 'harbor-registry', 'harbor-jobs', 'host', 'port', 'max-runs', 'timeout-ms', ...gymOptions] }[command];
  const serves = (!attributionRegistry && values.registry) ||
    ((improve || improvementStudyRun) && values['improvement-registry']) ||
    ((campaign || campaignList) && values['scenario-registry']) ||
    (command === 'serve' && (values['improvement-registry'] || values['scenario-registry'] || values['scenario-archives'] || values.experiments || values.harbor));
  if (Object.keys(values).some(name => !allowed.includes(name)) ||
      Boolean(serves) === offline || positionals.length !== (fileCommand ? 1 : 0) ||
      (triageRun && !values.out) ||
      (command === 'campaign-import' && !values['source-pin']) ||
      (scenarioReview && (!values.fingerprint || !values.run)) ||
      ((calibration || scenarioCalibration) && (!values.fingerprint || !values.group || !(calibration ? values.check : values.run)))) {
    throw new Error(usage.trim());
  }
  if (command === 'list') {
    const registry = await loadSystemRegistry(values.registry, { loadDrivers: false });
    const systems = values['gym-judges'] ? listGymJudges(registry) : registry.list();
    await writeArtifact({ systems });
    return 0;
  }
  if (campaignList) {
    const registry = await loadScenarioRegistry(values['scenario-registry']);
    await writeArtifact({ campaigns: registry.list() });
    return 0;
  }
  if (command === 'serve') {
    const token = process.env.OPEN_EVALS_SYSTEM_TOKEN;
    if (!token) throw new Error('Set OPEN_EVALS_SYSTEM_TOKEN before starting the system worker');
    const distributionPin = values['distribution-pin'];
    const sourceLock = values['source-lock'];
    const journalPath = values['study-journal'];
    const scenarioJournalPath = values['scenario-journal'];
    const harborRegistry = values['harbor-registry'];
    const harborJobs = values['harbor-jobs'];
    if ((harborRegistry !== undefined || harborJobs !== undefined) &&
        (!values.harbor || !harborRegistry || !harborJobs || !distributionPin)) {
      throw new Error('Harbor execution requires --harbor, --harbor-registry, --harbor-jobs and --distribution-pin');
    }
    if (journalPath !== undefined && (!journalPath || !values.registry)) {
      throw new Error('Use --study-journal with a registered graph worker');
    }
    if (scenarioJournalPath !== undefined && (!scenarioJournalPath || !values['scenario-registry'])) {
      throw new Error('Use --scenario-journal with a registered scenario worker');
    }
    if (sourceLock !== undefined && distributionPin !== undefined) throw new Error('Use one engine identity pin');
    if ((distributionPin !== undefined || sourceLock !== undefined) &&
        !values.registry && !values['scenario-registry'] && !values.experiments && !values.harbor) {
      throw new Error('Engine attestation requires --registry, --scenario-registry, --experiments, or --harbor');
    }
    const host = values.host ?? '127.0.0.1';
    const port = Number(values.port ?? '3218');
    if (!isIP(host) || !Number.isSafeInteger(port) || port < 0 || port > 65535) {
      throw new Error('Provide an IP address and port between 0 and 65535');
    }
    const pin = sourceLock ?? distributionPin;
    const attestationTimeout = values['attestation-timeout-seconds'];
    const timeoutSeconds = attestationTimeout === undefined ? undefined : Number(attestationTimeout);
    if (attestationTimeout !== undefined) {
      if (!/^[0-9]+$/.test(attestationTimeout) || timeoutSeconds < 1 || timeoutSeconds > 120) {
        throw new Error('Startup attestation timeout must be 1–120 seconds');
      }
      if (pin === undefined) throw new Error('Startup attestation timeout requires an engine identity pin');
    }
    const runtimeIntegrity = workerSourceSha256 === undefined ? undefined : await attestSystemWorkerSource(workerSourceSha256);
    const engine = pin === undefined ? undefined : await attestSystemEngine(pin, { source: sourceLock !== undefined, timeoutSeconds });
    const registry = values.registry ? await loadSystemRegistry(values.registry) : undefined;
    const improvementRegistry = values['improvement-registry'] ? await loadImprovementRegistry(values['improvement-registry']) : undefined;
    const scenarioRegistry = values['scenario-registry'] ? await loadScenarioRegistry(values['scenario-registry']) : undefined;
    const studyJournal = journalPath === undefined ? undefined : await openSystemStudyJournal(journalPath, SYSTEM_ARTIFACT_BYTES);
    const scenarioJournal = scenarioJournalPath === undefined ? undefined
      : await openSystemStudyJournal(scenarioJournalPath, SCENARIO_CAMPAIGN_ARTIFACT_BYTES, 'scenario_campaign');
    const scenarioStudyJournal = scenarioJournalPath === undefined ? undefined : {
      studies: await openSystemStudyJournal(scenarioJournalPath, SCENARIO_STUDY_RECORD_BYTES, 'scenario_study'),
      arms: await openSystemStudyJournal(scenarioJournalPath, SCENARIO_CAMPAIGN_ARTIFACT_BYTES, 'scenario_study_arm'),
    };
    const maxActiveRuns = Number(values['max-runs'] ?? '1');
    const harborExecutions = harborRegistry === undefined ? undefined : await openHarborExecutions(harborRegistry, harborJobs, {
      python: process.env.OPEN_EVALS_HARBOR_PYTHON, maxActive: maxActiveRuns,
    });
    const worker = createSystemWorker({ token, registry, improvementRegistry, scenarioRegistry, experiments: values.experiments, harbor: values.harbor,
      scenarioArchives: values['scenario-archives'], harborExecutions, engine, gym, runtimeIntegrity, studyJournal, scenarioJournal,
      scenarioStudyJournal, maxActiveRuns,
      runTimeoutMs: Number(values['timeout-ms'] ?? '60000') });
    await new Promise((ready, reject) => {
      worker.once('error', reject);
      worker.listen(port, host, () => { worker.off('error', reject); ready(); });
    });
    const address = worker.address();
    process.stdout.write(`Open Evals system worker listening on ${isIP(address.address) === 6 ? `[${address.address}]` : address.address}:${address.port}\n`);
    return 0;
  }
  const [source] = positionals;
  if (campaignImport) {
    await writeArtifact(await readScenarioCliArchive(source, values['source-pin']), values.out);
    return 0;
  }
  if (harborAction === 'job-source') {
    await writeArtifact(await readHarborJobArchive(source), values.out);
    return 0;
  }
  if (trajectory) {
    const trajectoryBytes = trajectoryAction === 'plan' ? SCENARIO_TRAJECTORY_PLAN_BYTES : SCENARIO_TRAJECTORY_REPLAY_BYTES;
    const value = parseSystemJson(await readBounded(source === '-' ? process.stdin : createReadStream(source), trajectoryBytes));
    const result = await scenarioTrajectoryOperations[trajectoryAction](value);
    await writeArtifact(result, values.out);
    return trajectoryAction === 'evaluate' && result.decision === 'fail' ? 3 : 0;
  }
  if (campaignComparison) {
    const maximum = campaignComparisonAction === 'plan' ? SCENARIO_COMPARISON_PLAN_BYTES : SCENARIO_COMPARISON_REPLAY_BYTES;
    const input = parseSystemJson(await readBounded(source === '-' ? process.stdin : createReadStream(source), maximum));
    const result = await executeScenarioComparison(campaignComparisonAction, input);
    await writeArtifact(result, values.out);
    return campaignComparisonAction === 'compare' && result.decision === 'fail' ? 3 : 0;
  }
  const value = parseSystemJson(await readBounded(source === '-' ? process.stdin : createReadStream(source),
    attribution ? attributionInputBytes(attributionAction) : harbor ? harborInputBytes(harborAction) : experiment ? experimentInputBytes(operation) :
      rejudgeCohort ? REJUDGE_COHORT_BYTES : rejudge ? rejudgeInputBytes(rejudgeAction) :
      repeatability ? SYSTEM_RELEASE_INPUT_BYTES : suiteExecution ? suiteExecutionInputBytes(suiteExecutionAction) :
      suite ? systemSuiteInputBytes(suiteComparison ? comparisonAction : suiteFrontier ? frontierAction : suiteAction) :
      workspaceFixture ? workspaceFixtureInputBytes(fixtureAction) :
      studyRelease || studyRun || studyPreflight || studyCheckpoint ? STUDY_EVIDENCE_BYTES : command === 'study-verify' ? STUDY_VERIFY_BYTES : studyEvidence ? STUDY_PLAN_BYTES :
      ['verify', 'step', 'collect'].includes(improvementStudyAction) ? IMPROVEMENT_STUDY_VERIFY_BYTES :
      improvementStudyAction === 'qualify' ? IMPROVEMENT_STUDY_RESUME_BYTES : improvementStudy ? IMPROVEMENT_STUDY_REQUEST_BYTES :
      triageRun ? TRIAGE_RUN_BYTES : triageVerify ? SYSTEM_ARTIFACT_BYTES + 1024 :
      run ? SYSTEM_REQUEST_BYTES : release || spanInputs ? SYSTEM_RELEASE_INPUT_BYTES : gymAction ? SYSTEM_ARTIFACT_BYTES + 1024 :
      scenarioFailures ? SCENARIO_ARCHIVE_REQUEST_BYTES : improvementEvidence ? RUNTIME_IMPROVEMENT_REQUEST_BYTES : SYSTEM_ARTIFACT_BYTES));
  if (datasetCandidateRows) {
    await writeArtifact(projectSystemCandidateRows(value), values.out);
    return 0;
  }
  if (harbor) {
    const result = await executeHarbor(harborAction, value);
    await writeArtifact(result, values.out);
    return ['run', 'compare'].includes(harborAction) && result.decision !== 'pass' ? 3 : 0;
  }
  if (gymAction) {
    await writeArtifact(replaySystemGymAction(value), values.out);
    return 0;
  }
  if (improvementEvidence) {
    await writeArtifact(await prepareRuntimeImprovementEvidence(value), values.out);
    return 0;
  }
  if (workspaceFixture) {
    await writeArtifact(await workspaceFixtureImprovement(fixtureAction, value), values.out);
    return 0;
  }
  if (triageVerify) {
    await writeArtifact(verifyProductionTriage(value), values.out);
    return 0;
  }
  if (attribution && !attributionRun) {
    const registry = values.registry ? await loadSystemRegistry(values.registry, { loadDrivers: false }) : undefined;
    const result = await executePromptAttribution(attributionAction, value, registry);
    await writeArtifact(result, values.out);
    return (attributionAction === 'analyze' && result.decision !== 'route_ready') ||
      (attributionAction === 'diagnose' && result.decision !== 'ready_for_proposals') ||
      (attributionAction === 'qualify' && result.decision === 'fail') ? 3 : 0;
  }
  if (improvementStudyReplay) {
    const result = await improvementStudyEvidence(improvementStudyAction, value);
    await writeArtifact(result, values.out);
    return improvementStudyAction === 'collect' && !improvementStudyHasWinner(result) ? 3 : 0;
  }
  if (scenarioFailures) {
    await writeArtifact(await projectScenarioFailureReport(value, undefined, { reviewCase: command === 'campaign-failure-case' }), values.out);
    return 0;
  }
  if (spanInputs) {
    await writeArtifact(readSystemSpanInputs(value), values.out);
    return 0;
  }
  if (release) {
    const action = command.slice('release-'.length);
    const result = await executeSystemRelease(action, value);
    await writeArtifact(result, values.out);
    return action === 'compare' && result.decision === 'fail' ? 3 : 0;
  }
  if (suite) {
    if (suiteFrontier) {
      const result = await executeSuiteFrontier(frontierAction, value);
      await writeArtifact(result, values.out);
      return frontierAction === 'compare' && result.decision === 'no_candidate_on_frontier' ? 3 : 0;
    }
    if (suiteComparison) {
      const result = await executeSuiteComparison(comparisonAction, value);
      await writeArtifact(result, values.out);
      return comparisonAction === 'compare' && result.decision === 'fail' ? 3 : 0;
    }
    const result = await executeSystemSuite(suiteAction, value);
    await writeArtifact(result, values.out);
    return suiteAction === 'run' && result.decision !== 'pass' ? 3 : 0;
  }
  if (suiteExecutionOffline) {
    await writeArtifact(await executeSuiteExecution(suiteExecutionAction, value), values.out);
    return 0;
  }
  if (studyEvidence) {
    const report = await systemStudyEvidence(command.slice('study-'.length), value);
    await writeArtifact(report, values.out);
    return command === 'study-release' && report.decision !== 'pass' ? 3 : 0;
  }
  if (repeatability && !repeatabilityRun) {
    const report = systemRepeatabilityEvidence(repeatabilityAction, value);
    await writeArtifact(report, values.out);
    return repeatabilityAction === 'cohort-collect' && report.decision !== 'stable' ? 3 : 0;
  }
  if (rejudge && !rejudgeRun) {
    const registry = rejudgeAction === 'plan' ? await loadSystemRegistry(values.registry, { loadDrivers: false }) : undefined;
    await writeArtifact(await executeSystemRejudge(rejudgeAction, value, registry), values.out);
    return 0;
  }
  if (rejudgeCohort) {
    const registry = rejudgeCohortPlan ? await loadSystemRegistry(values.registry, { loadDrivers: false }) : undefined;
    const result = await executeSystemRejudgeCohort(rejudgeCohortAction, value, registry);
    await writeArtifact(result, values.out);
    return rejudgeCohortAction === 'collect' && result.decision !== 'pass' ? 3 : 0;
  }
  if (experiment) {
    const result = await executeExperimentOperation(operation, value, { gym });
    await writeArtifact(result, values.out);
    return operation === 'analyze' && result.decision !== 'candidate_eligible' ? 3 : 0;
  }
  if (calibration) {
    const stage = values.stage?.startsWith('member:')
      ? { kind: 'member', memberId: values.stage.slice('member:'.length) }
      : values.stage === undefined ? undefined : { kind: values.stage };
    const result = projectCalibrationCase({ artifact: value, fingerprint: values.fingerprint, checkId: values.check,
      group: values.group, ...(values.member === undefined ? {} : { memberId: values.member }),
      ...(values.fallback ? { fallback: true } : {}), ...(values.cascade ? { cascade: true } : {}),
      ...(values.policy ? { policy: true } : {}), ...(stage ? { stage } : {}) });
    await writeArtifact(result, values.out);
    return 0;
  }
  if (scenarioCalibration) {
    if (values['fallback-provider'] !== undefined && values.stage !== 'fallback') throw new Error('Fallback provider requires the fallback stage');
    const member = values.member === undefined ? {} : { memberId: values.member };
    const target = values.stage === undefined ? member : { stage: { kind: values.stage, ...member,
      ...(values['fallback-provider'] === undefined ? {} : { provider: values['fallback-provider'] }) } };
    const result = await projectScenarioCalibration({ artifact: value, fingerprint: values.fingerprint, runId: values.run,
      group: values.group, ...target,
      ...(values.policy ? { policy: true } : {}) });
    await writeArtifact(result, values.out);
    return 0;
  }
  if (scenarioReview) {
    const result = await projectScenarioBlindReview({ artifact: value, fingerprint: values.fingerprint, runId: values.run });
    await writeArtifact(result, values.out);
    return 0;
  }
  if (command === 'verify') {
    if (workerSourceSha256 === undefined && isScenarioCliImport(value)) {
      await writeArtifact(await verifyScenarioCliArtifact(value, values.fingerprint));
      return 0;
    }
    if (workerSourceSha256 !== undefined || values.fingerprint !== undefined) {
      for (const pin of [values.fingerprint, workerSourceSha256]) {
        if (pin !== undefined && !/^[a-f0-9]{64}$/.test(pin)) {
          throw new SystemWorkerError(422, 'invalid_system_verification_pin');
        }
      }
      await writeArtifact(verifySystemArtifact(value, undefined, {
        expectedFingerprint: values.fingerprint, expectedManifest: workerSourceSha256,
      }));
      return 0;
    }
    const verification = isScenarioArtifact(value) ? await verifyScenarioArtifact(value) : isImprovementArtifact(value)
      ? await verifyImprovementArtifact(value) : verifySystemArtifact(value);
    await writeArtifact(verification);
    return 0;
  }
  if (values.out) await requireNewOutput(values.out);
  const runtimeIdentity = workerSourceSha256 === undefined
    ? undefined : (await attestSystemWorkerSource(workerSourceSha256)).identity;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('System run timed out')), 60_000);
  try {
    const options = { signal: controller.signal, runtimeIdentity };
    if (suiteExecution) {
      const loadDrivers = suiteExecutionAction === 'run' && value?.resume?.record?.status !== 'cancelled';
      const registry = await loadSystemRegistry(values.registry, { loadDrivers });
      const result = await executeSuiteExecution(suiteExecutionAction, value, { ...options, registry });
      await writeArtifact(result, values.out);
      return result.status === 'cancelled' || result.status === 'stopped' || result.status === 'ready' ||
        result.status === 'completed' && result.suite.decision !== 'pass' ? 3 : 0;
    }
    if (campaign) {
      const result = await executeScenarioArtifact(await loadScenarioRegistry(values['scenario-registry']), value, options);
      await writeArtifact(result, values.out);
      return result.summary.scored === result.summary.planned ? 0 : 3;
    }
    if (improvementStudyRun) {
      const registry = await loadImprovementRegistry(values['improvement-registry']);
      const record = improvementStudyAction === 'step'
        ? await executeImprovementStudyStep(registry, value, options)
        : await executeImprovementStudy(registry, value, { ...options, phase: improvementStudyAction });
      await writeArtifact(record, values.out);
      return ['step', 'select'].includes(improvementStudyAction) || improvementStudyHasWinner(record) ? 0 : 3;
    }
    if (triageRun) readProductionTriageRequest(value);
    if (studyPreflight) {
      const registry = await loadSystemRegistry(values.registry, { loadDrivers: false });
      await writeArtifact(await preflightSystemStudy(registry, value, options), values.out);
      return 0;
    }
    const registry = improve ? await loadImprovementRegistry(values['improvement-registry']) : await loadSystemRegistry(values.registry);
    if (attributionRun) {
      const record = await executePromptAttribution(attributionAction, value, registry, options);
      await writeArtifact(record, values.out);
      return ['route_ready', 'ready_for_execution', 'ready', 'converged', 'budget_exhausted', 'round_limit_reached', 'pass']
        .includes(record.decision) ? 0 : 3;
    }
    if (triageRun) {
      await writeArtifact(await executeProductionTriage(registry, value, options), values.out);
      return 0;
    }
    if (studyRun) {
      const record = await executeSystemStudy(registry, value, options);
      await writeArtifact(record, values.out);
      return record.schema === systemStudyCheckpointSchema || record.readyForComparison ? 0 : 3;
    }
    if (repeatabilityRun) {
      const record = await executeSystemRepeatability(registry, value, options);
      await writeArtifact(record, values.out);
      return record.status === 'pending' || record.decision === 'stable' ? 0 : 3;
    }
    if (rejudgeRun) {
      const record = await executeSystemRejudge('run', value, registry, options);
      await writeArtifact(record, values.out, REJUDGE_RECORD_BYTES);
      return record.decision === 'pass' ? 0 : 3;
    }
    const result = await (improve ? executeImprovementArtifact : executeSystemArtifact)(registry, value, options);
    await writeArtifact(result, values.out);
    if (improve) return result.result.improved ? 0 : 3;
    return result.decision === 'fail' || result.decision === 'infrastructure_error' ? 3 : 0;
  } finally { clearTimeout(timeout); }
}
