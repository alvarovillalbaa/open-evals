import { isDeepStrictEqual } from 'node:util';
import { observeScenarioCalibrationStage, scenarioCalibrationEvidencePins, scenarioCalibrationIdentity, scenarioCalibrationInstrument, scenarioStageJudge }
  from '../../../../packages/core/src/scenario-campaign-artifact.mjs';
import { SCENARIO_STUDY_CALIBRATION_BYTES } from '../../../../packages/core/src/scenario-study.mjs';
import { replayPinnedJudgeQualification } from '../../../../packages/core/src/system-run.ts';
import { SystemWorkerError, verifyLocalCalibration } from './registry.mjs';

export function studyCalibrationTargets(pins, campaign) {
  if (!pins) return undefined;
  const scenarios = new Map(campaign.scenarios.map(scenario => [scenario.id, scenario]));
  if (pins.filter(pin => !pin.stage).length !== scenarios.size) throw new Error('Calibrated studies require a proof for each scenario');
  const declared = (campaign.council ?? []).map(({ id, model }) => ({ memberId: id, model }));
  return pins.map(pin => {
    const scenario = scenarios.get(pin.scenarioId);
    if (!scenario || pin.judge.model !== campaign.judgeModel ||
        !isDeepStrictEqual(pin.panel.map(({ memberId, model }) => ({ memberId, model })), declared)) {
      throw new Error('Scenario calibration pin does not match the registered judge');
    }
    const { stage } = pin;
    const source = stage?.memberId ? pin.panel.find(member => member.memberId === stage.memberId) : pin.judge;
    const judge = stage ? scenarioStageJudge(campaign, stage) : pin.judge;
    if (stage && source?.provider !== (campaign.seal.decisionsJudge.fallbackModel ? 'open-evals-decisions-cascade' : 'openai-decisions')) {
      throw new Error('Scenario calibration stage requires the declared Decisions role');
    }
    const instrument = scenarioCalibrationInstrument(campaign, scenario, judge, stage?.memberId ? [] : pin.panel,
      stage ? { memberId: stage.memberId ?? null, stage } : { policy: true });
    return { pin, instrument, scenario };
  });
}

async function observedSources(targets, sources) {
  const caseIds = new Set(), sourcePins = new Set(), evidencePins = new Set();
  if (!sources) return { caseIds, sourcePins, evidencePins };
  const byScenario = Map.groupBy(targets, ({ pin }) => pin.scenarioId);
  for (const archive of Object.values(sources)) {
    sourcePins.add(archive.fingerprint);
    for (const pin of await scenarioCalibrationEvidencePins(archive)) evidencePins.add(pin);
    const judgments = new Map(archive.events.filter(event => event.stage === 'judge' && event.type === 'completed')
      .map(event => [event.runId, event]));
    const stageEvents = Map.groupBy(archive.events.filter(event => event.caseRunId), event => event.caseRunId);
    for (const result of archive.results) {
      const selected = byScenario.get(result.scenarioId);
      const pin = selected?.find(({ pin }) => !pin.stage)?.pin;
      if (!pin) throw new Error('Campaign case is missing its approved judge');
      for (const memberId of [null, ...pin.panel.map(member => member.memberId)]) {
        const { id, source_sha256 } = scenarioCalibrationIdentity(archive.fingerprint, result.runId, memberId);
        caseIds.add(id);
        sourcePins.add(source_sha256);
      }
      for (const { pin: { stage } } of selected) {
        if (stage) sourcePins.add(scenarioCalibrationIdentity(archive.fingerprint, result.runId, stage.memberId ?? null, stage).source_sha256);
      }
      if (result.status !== 'scored') continue;
      const event = judgments.get(result.runId);
      if (!event) throw new Error('Scored case is missing its archived judge');
      const { provider, model } = event;
      const panel = (event.council?.votes ?? []).map(({ memberId, provider, model }) => ({ memberId, provider, model }));
      if (!isDeepStrictEqual({ provider, model }, pin.judge) || !isDeepStrictEqual(panel, pin.panel)) {
        throw new Error('Observed scenario judge differs from the calibrated instrument');
      }
      for (const { pin: { stage }, scenario } of selected) {
        if (!stage) continue;
        observeScenarioCalibrationStage(archive.plan, stage, scenario, result.transcript, event, stageEvents.get(result.runId) ?? []);
      }
    }
  }
  return { caseIds, sourcePins, evidencePins };
}

export async function verifyStudyCalibration(targets, raw, options, sources) {
  if (!targets) return undefined;
  const expected = new Set(targets.map(({ pin }) => pin.qualificationFingerprint));
  const evidence = raw === undefined ? {} : raw;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) ||
      Object.keys(evidence).some(key => !expected.has(key)) ||
      Buffer.byteLength(JSON.stringify(evidence)) > SCENARIO_STUDY_CALIBRATION_BYTES) {
    throw new Error('Invalid scenario study calibration sources');
  }
  const excluded = await observedSources(targets, sources);
  const results = [];
  for (const { pin: { scenarioId, qualificationFingerprint, stage }, instrument } of targets) {
    options.signal?.throwIfAborted();
    const decision = await replayPinnedJudgeQualification(qualificationFingerprint, instrument, evidence[qualificationFingerprint],
      excluded, text => verifyLocalCalibration(text, options.signal, options.runEngine));
    if (decision !== 'pass') throw new SystemWorkerError(409, 'scenario_study_calibration_not_passed');
    results.push({ scenarioId, qualificationFingerprint, ...(stage ? { stage } : {}), decision });
  }
  return results;
}
