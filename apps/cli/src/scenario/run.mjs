import { open, readFile, mkdir, realpath, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isCriterionJudgeProtocol, readCouncilMembers, readScenarios } from '../../../../packages/core/src/scenario-run.ts';
import { scenarioRuntimeId } from '../../../../packages/core/src/scenario-runtime.mjs';
import { scenarioCalibrationPolicy } from '../../../../packages/core/src/scenario-campaign-replay.mjs';
import { pathToFileURL } from 'node:url';
import { readScenarioTargetFiles, scenarioTargetIdentity, validateScenarioTargetConfig } from './targets.mjs';
import { claimGraphRecovery, recoverCampaign } from './archive.mjs';
import { gatewayModels as models } from './gateway.mjs';
import { buildScenarioCampaignPlan, executeScenarioCampaign } from './campaign.mjs';
import { parseSystemJson, readDriverFileBinding, readFileBytes, reserveDriverImports } from '../system/registry.mjs';
const targetInstructions = 'You are a text assistant for the supplied fictional business task. Use only the conversation as evidence. Ask for material facts that are missing. Show the relevant calculations or clause references, and never claim an external action happened.';

async function loadScenarios(path) {
  const source = await readFile(path, 'utf8');
  if (Buffer.byteLength(source) > 400_000) throw new Error('Scenario file exceeds 400 KB');
  if (!/\.ya?ml$/i.test(path)) return readScenarios(JSON.parse(source));
  const parsed = spawnSync('ruby', ['-rpsych', '-rjson', '-e', 'puts JSON.generate(Psych.safe_load(STDIN.read, aliases: false))'],
    { input: source, encoding: 'utf8', timeout: 5000, maxBuffer: 1_000_000 });
  if (parsed.status !== 0) throw new Error('YAML parsing failed. Provide valid YAML and Ruby with Psych, or pass a JSON document.');
  return readScenarios(JSON.parse(parsed.stdout));
}

async function main() {
  const { values } = parseArgs({ options: {
    scenarios: { type: 'string' }, model: { type: 'string', multiple: true }, judge: { type: 'string' },
    planner: { type: 'string' }, navigator: { type: 'string' },
    execute: { type: 'boolean' }, 'plan-out': { type: 'string' }, out: { type: 'string' }, runtime: { type: 'string' }, 'scenario-id': { type: 'string', multiple: true },
    'runtime-files': { type: 'string' },
    calibrate: { type: 'boolean' }, 'calibration-attempts': { type: 'string' }, 'calibration-max-stddev': { type: 'string' },
    'judge-protocol': { type: 'string' },
    'council-member': { type: 'string', multiple: true },
    concurrency: { type: 'string', default: '1' }, 'target-config': { type: 'string' },
    'budget-usd': { type: 'string', default: '5' }, 'resume-from': { type: 'string' },
    'max-target-output': { type: 'string' },
  } });
  if (Boolean(values.out) !== Boolean(values.execute)) throw new Error('Pass --execute and --out new-directory together');
  if (values['plan-out'] && values.execute) throw new Error('Use --plan-out to seal a campaign preview');
  if (values['resume-from'] && !values.execute) throw new Error('Resume requires --execute');
  const attempts = values['calibration-attempts'];
  const maximumStdDev = values['calibration-max-stddev'];
  const calibrationSettings = attempts === undefined && maximumStdDev === undefined ? undefined
    : { attempts: Number(attempts ?? 5), maximumScoreStdDev: Number(maximumStdDev ?? 5) };
  if ((attempts !== undefined && !/^\d+$/.test(attempts)) ||
      (maximumStdDev !== undefined && !/^\d+(\.\d{1,6})?$/.test(maximumStdDev))) {
    throw new Error('Calibration attempts require an integer and the standard deviation cap requires a number');
  }
  scenarioCalibrationPolicy({ calibrate: values.calibrate, calibrationSettings });
  const runtimeManifest = values['runtime-files'];
  if (runtimeManifest !== undefined && (!runtimeManifest.trim() || values.runtime !== undefined)) {
    throw new Error('Supply --runtime or --runtime-files');
  }
  const customRuntime = Boolean(values.runtime || runtimeManifest);
  const judgeProtocol = values['judge-protocol'];
  if (judgeProtocol !== undefined && !isCriterionJudgeProtocol(judgeProtocol)) throw new Error('Unknown judge protocol');
  const council = values['council-member'] ? readCouncilMembers(values['council-member'].map(value => {
    const [id, model, ...extra] = value.split('=');
    if (extra.length) throw new Error('Use --council-member id=model');
    return { id, model };
  })) : [];
  const concurrency = Number(values.concurrency);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 6) throw new Error('Concurrency must be 1–6');
  const allScenarios = await loadScenarios(values.scenarios ?? join(import.meta.dirname, 'scenarios.json'));
  const externalTarget = values['target-config']
    ? validateScenarioTargetConfig(parseSystemJson(await readFileBytes(values['target-config'], 512 * 1024))) : null;
  if (values['resume-from'] && externalTarget && externalTarget.kind !== 'system') {
    throw new Error('Resume supports model-only campaigns and pinned system graphs');
  }
  if (externalTarget && values.model) throw new Error('Select the target in --target-config or with --model');
  const maxTargetOutput = values['max-target-output'] === undefined ? undefined : Number(values['max-target-output']);
  if (maxTargetOutput !== undefined && (externalTarget || customRuntime || !Number.isSafeInteger(maxTargetOutput) || maxTargetOutput < 1 || maxTargetOutput > 8192)) {
    throw new Error('Set a target cap of 1–8192 tokens for a direct Gateway campaign');
  }
  const targetFiles = externalTarget?.driver ? await readScenarioTargetFiles(externalTarget, process.cwd()) : undefined;
  const externalTargetModuleSha256 = targetFiles?.fingerprint ?? (externalTarget
    ? createHash('sha256').update(await readFileBytes(resolve(externalTarget.module), 2 * 1024 * 1024)).digest('hex') : undefined);
  const selection = values['scenario-id'] ?? allScenarios.map(scenario => scenario.id);
  const scenarios = allScenarios.filter(scenario => selection.includes(scenario.id));
  if (scenarios.length !== selection.length) throw new Error('Scenario selections must be unique and known');
  const requested = externalTarget ? [scenarioTargetIdentity(externalTarget)]
    : values.model ?? (customRuntime ? [] : ['google/gemini-2.5-flash', 'openai/gpt-5-mini', 'mistral/mistral-small']);
  const judgeModel = values.judge ?? (customRuntime ? null : 'anthropic/claude-haiku-4.5');
  const stageModels = values.planner !== undefined || values.navigator !== undefined
    ? { planner: values.planner ?? judgeModel, navigator: values.navigator ?? judgeModel }
    : undefined;
  const targetModels = externalTarget ? [] : requested;
  const providerModels = new Set([...targetModels, judgeModel, ...Object.values(stageModels ?? {}), ...council.map(member => member.model)]);
  if (!requested.length || !judgeModel || (!customRuntime && ![...providerModels].every(model => models.has(model))) || new Set(requested).size !== requested.length) {
    throw new Error('Select unique models from the demo catalog');
  }
  const runtimeFiles = runtimeManifest === undefined ? undefined : await readDriverFileBinding(
    dirname(resolve(runtimeManifest)), parseSystemJson(await readFileBytes(runtimeManifest, 512 * 1024)), 'scenario runtime',
  );
  if (runtimeFiles) reserveDriverImports([runtimeFiles]);
  const runtimePath = runtimeFiles?.module ?? (values.runtime ? resolve(values.runtime) : null);
  const runtimeModuleSha256 = runtimeFiles?.fingerprint ??
    (runtimePath ? createHash('sha256').update(await readFile(runtimePath)).digest('hex') : null);
  const runtimeModule = runtimePath ? await import(pathToFileURL(runtimePath)) : null;
  const exportName = ['openaiRuntime', 'eveRuntime', scenarioRuntimeId].find(name => typeof runtimeModule?.[name] === 'function');
  if (customRuntime && !exportName) throw new Error('Export openaiRuntime, eveRuntime, or scenarioRuntime from the runtime module');
  const runtimeId = exportName ?? 'gateway-chat-completions';
  const createRuntime = exportName ? runtimeModule[exportName] : undefined;
  const reservationBudgetMicrousd = Math.round(Number(values['budget-usd']) * 1_000_000);
  if (!/^\d+(\.\d{1,6})?$/.test(values['budget-usd']) || !Number.isSafeInteger(reservationBudgetMicrousd) || reservationBudgetMicrousd <= 0) {
    throw new Error('Choose a positive dollar reservation with up to six decimal places');
  }
  const plan = buildScenarioCampaignPlan({ scenarios, requested, judgeModel, stageModels, targetInstructions, runtimeId,
    runtimeModuleSha256, externalTarget, externalTargetModuleSha256, maxTargetOutput, calibrate: values.calibrate, calibrationSettings,
    judgeProtocol, council, reservationBudgetMicrousd, eveSessionReservationMicrousd: runtimeModule?.eveSessionReservationMicrousd,
    runtimeCallReservations: runtimeModule?.scenarioCallReservations, runtimeJudgeMode: runtimeModule?.scenarioJudgeMode,
    runtimeDecisionsJudge: runtimeModule?.scenarioDecisionsJudge });
  if (!values.execute) {
    if (values['plan-out']) await writeFile(values['plan-out'], JSON.stringify(plan, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    const { seal, scenarios, targetInstructions, externalTarget, ...summary } = plan;
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  if (plan.worstCaseEveMicrousd > reservationBudgetMicrousd) {
    throw new Error(`This Eve plan requires a reservation of at least $${plan.worstCaseEveMicrousd / 1_000_000}. Preview it without --execute.`);
  }
  if (plan.worstCaseRuntimeMicrousd > reservationBudgetMicrousd) {
    throw new Error(`The runtime reservations require at least $${plan.worstCaseRuntimeMicrousd / 1_000_000}. Preview without --execute.`);
  }
  await runtimeFiles?.verify();
  const work = requested.flatMap(model => scenarios.map(scenario => ({ model, scenario })));
  const prior = values['resume-from'] ? await recoverCampaign(values['resume-from'], plan, work) : null;
  const save = (name, value) => writeFile(join(values.out, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  let journal;
  const begin = async () => {
    await mkdir(values.out, { mode: 0o700 });
    const destination = await realpath(values.out);
    const recovery = prior ? { source: relative(destination, prior.root), ...prior.fingerprints } : null;
    await save('plan.json', { ...plan, ...(recovery ? { recovery } : {}) });
    journal = await open(join(values.out, 'events.jsonl'), 'wx', 0o600);
    if (prior?.plan.externalTarget?.kind === 'system') {
      // Publish the child checkpoint before its parent authorizes dispatch.
      const planFile = await open(join(destination, 'plan.json'), 'r');
      try { await planFile.sync(); }
      finally { await planFile.close(); }
      await journal.sync();
      for (const path of [destination, dirname(destination)]) {
        const directory = await open(path, 'r');
        try { await directory.sync(); }
        finally { await directory.close(); }
      }
      await claimGraphRecovery(prior, destination);
    }
  };
  let journalQueue = Promise.resolve();
  const append = event => {
    journalQueue = journalQueue.then(async () => { await journal.write(JSON.stringify(event) + '\n'); await journal.sync(); });
    return journalQueue;
  };
  let run;
  try {
    run = await executeScenarioCampaign(plan, { createRuntime, prior, concurrency, append, begin });
    await save('results.json', run.results);
  } finally {
    await journal?.close();
  }
  const { results, reused, previouslyCommittedMicrousd } = run;
  const scored = results.filter(result => result.status === 'scored').length;
  console.log(JSON.stringify({ out: values.out, planned: results.length, scored, ...(prior ? { reused, previouslyCommittedMicrousd } : {}) }));
  if (scored !== results.length) process.exitCode = 3;
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
