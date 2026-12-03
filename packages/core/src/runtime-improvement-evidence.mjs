import { createHash } from 'node:crypto';
import { isScenarioArtifact, isScenarioCampaignId, replayPinnedScenarioArchive } from './scenario-campaign-artifact.mjs';
import { isScenarioCliImport } from './scenario-campaign-import.mjs';
import { replaySystemArtifact } from './system-run.ts';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unavailableRequiredCheck = check => check.severity === 'required' && check.status === 'unavailable';

export function isScenarioImprovementSource(artifact) {
  return isScenarioArtifact(artifact) || isScenarioCliImport(artifact);
}

export async function projectRuntimeImprovementEvidence(value) {
  const artifact = value?.artifact;
  const sourceKind = isScenarioImprovementSource(artifact) ? 'scenario_campaign' : 'system_run';
  const expected = sourceKind === 'scenario_campaign' ? ['artifact', 'fingerprint', 'model'] : ['artifact', 'fingerprint'];
  if (typeof value !== 'object' || value === null || Object.keys(value).length !== expected.length ||
      !expected.every(key => Object.hasOwn(value, key)) || typeof value.fingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.fingerprint) || artifact?.fingerprint !== value.fingerprint) {
    throw new Error('Invalid improvement source or retained fingerprint');
  }
  const evidence = sourceKind === 'scenario_campaign'
    ? await projectScenario(artifact, value.fingerprint, value.model)
    : projectSystem(artifact);
  const body = { schema: 'open-evals-runtime-improvement-evidence-v1', sourceKind, sourceFingerprint: value.fingerprint, evidence };
  return { ...body, fingerprint: hash(body) };
}

function projectSystem(artifact) {
  const { request, run } = replaySystemArtifact(artifact);
  const checks = run.evaluation?.checks;
  if (run.status !== 'completed' || !checks?.some(check => check.severity === 'required') ||
      checks.some(unavailableRequiredCheck)) {
    throw new Error('Improvement evidence requires complete required checks');
  }
  const scores = new Map((run.judgments ?? []).filter(check => check.status === 'scored')
    .map(check => [check.checkId, check.receipt.score]));
  return {
    systemId: request.systemId,
    caseId: request.caseId,
    passed: run.evaluation.passed,
    checks: checks.map(({ id, kind, severity, status }) => ({
      id, kind, severity, status, ...(scores.has(id) ? { score: scores.get(id) } : {}),
    })),
  };
}

async function projectScenario(artifact, fingerprint, model) {
  if (!isScenarioCampaignId(model)) throw new Error('Select a single campaign model');
  const { plan, results } = await replayPinnedScenarioArchive(artifact, fingerprint);
  const cases = results.filter(row => row.model === model);
  if (!cases.length || cases.some(row => row.status !== 'scored' ||
      row.systemEvaluations?.some(evaluation => evaluation.checks.some(unavailableRequiredCheck)))) {
    throw new Error('Improvement evidence requires a complete scored model cohort');
  }
  return {
    model,
    targetPromptSha256: hash(plan.targetInstructions),
    averageScore: cases.reduce((sum, row) => sum + row.verdict.score, 0) / cases.length,
    plannedCases: cases.length,
    passedCases: cases.filter(row => row.passed).length,
    lowestFailingCases: cases.filter(row => !row.passed)
      .map(row => ({
        runId: row.runId, scenarioId: row.scenarioId, score: row.verdict.score,
        failedSystemChecks: [...new Set((row.systemEvaluations ?? []).flatMap(evaluation => evaluation.checks
          .filter(check => check.severity === 'required' && check.status === 'failed').map(check => check.id)))].sort(),
      }))
      .sort((left, right) => left.score - right.score).slice(0, 10),
  };
}
