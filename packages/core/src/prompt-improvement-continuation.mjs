import { isDeepStrictEqual } from 'node:util';
import { improvementBinding } from './improvement-evidence.mjs';
import { groupedClassificationSchema, improvementSourceRowKey, validateImprovementPlan } from './improvement-plan.mjs';
import { replayMultiArmStudyExperimentPreparation, replayPromptExperimentPreparation, verifyMultiArmExperiment,
  verifyPromptExperiment } from './prompt-experiment.mjs';
import { verifyPromptExperimentSystemEvidence } from './prompt-experiment-system.mjs';
import { textInputPins } from './prompt-attribution.mjs';
import { verifyQualifiedPromptExperiment } from './qualified-prompt-experiment.mjs';

export const PROMPT_IMPROVEMENT_CONTINUATION_BYTES = 24 * 1024 * 1024;

function requireFields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new Error('Invalid improvement continuation input');
  }
}

function sameSeed(plan, previous) {
  if (plan.prompts.baseline !== previous.seedPrompt) {
    throw new Error('The next baseline must match the prompt retained by the experiment report');
  }
  const scope = previous.component;
  if (scope && (plan.component?.id !== scope.id || plan.component.start !== scope.start ||
      plan.component.end !== scope.end)) {
    throw new Error('The continuation must preserve the editable component boundary');
  }
}

async function readMultiArmRound(entry) {
  requireFields(entry, ['study', 'planFingerprint', 'report', 'reportFingerprint']);
  const { report, planFingerprint, reportFingerprint, study } = entry;
  const result = verifyMultiArmExperiment({ report, planFingerprint, reportFingerprint });
  if (result.decision === 'inconclusive') throw new Error('Continuing requires complete outcomes and valid assignment evidence');
  const { plan } = report.cohort;
  const record = await replayMultiArmStudyExperimentPreparation(plan, planFingerprint, study);
  const selectedArm = result.selectedArm ?? plan.controlArm;
  return {
    artifact: result.selectedArm === null ? record.sources.control : record.sources[selectedArm],
    definitionId: plan.definitionId,
    controlVersionId: plan.arms.find(arm => arm.id === plan.controlArm).versionId,
    seedVersionId: plan.arms.find(arm => arm.id === selectedArm).versionId,
    seedArm: result.selectedArm === null ? 'baseline' : 'candidate',
    startsAt: plan.design.startsAt,
    analyzedAt: report.analyzedAt,
    reportFingerprint,
  };
}

/** Replay the evidence that determines the seed of the next registered optimizer campaign. */
export async function prepareImprovementContinuation({ history, campaignId, driverSha256, plan, ...extra } = {}) {
  if (Object.keys(extra).length || !Array.isArray(history) || history.length < 1 || history.length > 8 ||
      ![6, 7, 9, 10, 11, 12, 13, 14, 15].includes(plan?.version) || Object.hasOwn(plan, 'continuation')) {
    throw new Error('Provide a version 6, 7 or 9–15 template and 1–8 completed experiment rounds');
  }
  validateImprovementPlan(plan);
  const holdouts = new Set();
  const seen = new Set();
  const priorGroupSplits = new Map();
  const groupBySource = new Map();
  const protectedGraphIds = new Set();
  const protectedGraphInputs = new Set();
  const pins = [];
  let previous;
  let classifiedHistory = false;
  let workspaceFixtureHistory = false;
  function checkCohorts({ datasets, dataClassification, workspaceFixtureFingerprint }) {
    if (classifiedHistory && !dataClassification) {
      throw new Error('Continuation must retain the classified data boundary');
    }
    if (dataClassification) classifiedHistory = true;
    const grouped = dataClassification?.schema === groupedClassificationSchema;
    if (priorGroupSplits.size && !grouped) {
      throw new Error('Continuation must retain improvement row group IDs');
    }
    if (workspaceFixtureHistory && !workspaceFixtureFingerprint) {
      throw new Error('Continuation must retain workspace fixture evidence');
    }
    if (workspaceFixtureFingerprint) workspaceFixtureHistory = true;
    const groupSplits = new Map();
    for (const [split, rows] of Object.entries(datasets)) {
      for (const { id, input } of rows) {
        if (protectedGraphIds.has(id) ||
            (protectedGraphInputs.size && textInputPins(input).some(pin => protectedGraphInputs.has(pin)))) {
          throw new Error('Continuation reuses a qualified graph holdout case');
        }
        const keys = [`id:${id}`, `input:${input.trim()}`];
        const classification = dataClassification?.rows[id];
        const origin = classification && improvementSourceRowKey(classification.source);
        if (origin) keys.push(`source:${origin}`);
        for (const key of keys) {
          if (holdouts.has(key) || (split === 'holdout' && seen.has(key))) {
            throw new Error('Holdout cases must stay disjoint across improvement campaigns');
          }
          seen.add(key);
          if (split === 'holdout') holdouts.add(key);
        }
        if (grouped) {
          const { groupId } = classification;
          const priorGroup = groupBySource.get(origin);
          if (priorGroup && priorGroup !== groupId) {
            throw new Error('Continuation must retain the group ID of each reused source row');
          }
          groupBySource.set(origin, groupId);
          const priorSplit = priorGroupSplits.get(groupId);
          if (priorSplit === 'holdout' || (split === 'holdout' && priorSplit)) {
            throw new Error('Holdout row groups must stay disjoint across improvement campaigns');
          }
          groupSplits.set(groupId, split);
        }
      }
    }
    for (const [groupId, split] of groupSplits) priorGroupSplits.set(groupId, split);
  }

  function recordRound({ artifact, definitionId, controlVersionId, seedVersionId, seedArm, startsAt, analyzedAt,
    reportFingerprint, qualifiedExperimentFingerprint }) {
    if (previous) {
      sameSeed(artifact.plan, previous);
      if (!isDeepStrictEqual(artifact.plan.continuation, previous.continuation) ||
          definitionId !== previous.continuation.definitionId || controlVersionId !== previous.continuation.baselineVersionId ||
          startsAt < previous.analyzedAt) {
        throw new Error('The experiment history does not extend the prior campaign');
      }
    } else if (artifact.plan.continuation) {
      throw new Error('Provide the continuation history from its first campaign');
    }
    checkCohorts(artifact.plan);
    pins.push({ artifactFingerprint: artifact.fingerprint, reportFingerprint,
      ...(qualifiedExperimentFingerprint ? { qualifiedExperimentFingerprint } : {}) });
    const scope = artifact.plan.component;
    previous = {
      seedPrompt: (seedArm === 'candidate' ? artifact.result.holdoutCandidate : artifact.result.holdoutBaseline).prompt,
      component: scope && { id: scope.id, start: scope.start, end: scope.start + artifact.result.component[seedArm].length },
      analyzedAt,
      continuation: { definitionId, baselineVersionId: seedVersionId, history: [...pins] },
    };
  }

  for (const entry of history) {
    if (entry?.report?.schema === 'open-evals-prompt-multi-arm-report-v1') {
      recordRound(await readMultiArmRound(entry));
      continue;
    }
    const studyBacked = entry && Object.hasOwn(entry, 'study');
    const hasSystemEvidence = entry && Object.hasOwn(entry, 'systemEvidence');
    const hasQualifiedLaunch = entry && Object.hasOwn(entry, 'qualifiedLaunch');
    const keys = ['report', 'reportFingerprint', ...(studyBacked ? ['study'] : ['artifact', 'artifactFingerprint']),
      ...(hasSystemEvidence ? ['systemEvidence'] : []), ...(hasQualifiedLaunch ? ['qualifiedLaunch'] : [])];
    requireFields(entry, keys);
    const { report, reportFingerprint, systemEvidence, qualifiedLaunch } = entry;
    if (report?.cohort?.plan?.design?.outcomeEvidence && !hasSystemEvidence) {
      throw new Error('Continuation requires the graph evidence sealed by the experiment plan');
    }
    if (hasSystemEvidence) requireFields(systemEvidence, ['promptNodeId', 'criticalCheckIds', 'sources']);
    let qualifiedEvidence;
    if (hasQualifiedLaunch) {
      if (!studyBacked || !hasSystemEvidence) throw new Error('Qualified continuation requires optimizer and graph evidence');
      requireFields(qualifiedLaunch, ['preparation', 'expectedLaunchFingerprint']);
      qualifiedEvidence = await verifyQualifiedPromptExperiment({ ...qualifiedLaunch, report, reportFingerprint, sources: systemEvidence.sources });
      const { criticalCheckIds, promptNodeId } = report.cohort.plan.design.outcomeEvidence;
      if (promptNodeId !== systemEvidence.promptNodeId || !Array.isArray(systemEvidence.criticalCheckIds) ||
          !isDeepStrictEqual(criticalCheckIds, [...systemEvidence.criticalCheckIds].sort())) {
        throw new Error('Qualified continuation differs from the graph selection');
      }
    }
    const verified = qualifiedEvidence ?? (hasSystemEvidence
      ? verifyPromptExperimentSystemEvidence({ report, reportFingerprint, ...systemEvidence }) : verifyPromptExperiment(report));
    if ((qualifiedEvidence ? qualifiedEvidence.reportFingerprint : verified.fingerprint) !== reportFingerprint) {
      throw new Error('A/B report differs from its retained fingerprint');
    }
    const qualified = verified.decision === 'candidate_eligible';
    const completedWithoutWinner = verified.decision === 'no_winner' && report.qualityEffect !== null;
    if (!qualified && !completedWithoutWinner) {
      throw new Error('Continuing requires complete outcomes and valid assignment evidence');
    }
    const experiment = report.cohort.plan;
    const artifact = await replayPromptExperimentPreparation(experiment, studyBacked ? { study: entry.study }
      : { artifact: entry.artifact, artifactFingerprint: entry.artifactFingerprint });
    const arm = qualified ? 'candidate' : 'baseline';
    recordRound({ artifact, definitionId: experiment.definitionId, controlVersionId: experiment.baseline.versionId,
      seedVersionId: experiment[arm].versionId, seedArm: arm, startsAt: experiment.design.startsAt, analyzedAt: report.analyzedAt,
      reportFingerprint, qualifiedExperimentFingerprint: qualifiedEvidence?.fingerprint });
    if (qualifiedEvidence) {
      const { attribution, study } = qualifiedLaunch.preparation.qualification.input;
      for (const { caseId, inputFingerprint } of attribution.plan.protectedHoldout) {
        protectedGraphIds.add(caseId);
        protectedGraphInputs.add(inputFingerprint);
      }
      for (const { input } of study.record.study.cases) {
        if (typeof input === 'string') for (const pin of textInputPins(input)) protectedGraphInputs.add(pin);
      }
    }
  }
  sameSeed(plan, previous);
  checkCohorts(plan);
  const next = { ...plan, version: plan.version >= 9 ? plan.version : 8, continuation: previous.continuation };
  return { plan: next, reference: improvementBinding(campaignId, next, driverSha256) };
}
