import { isDeepStrictEqual } from "node:util";
import { collectQualifiedImprovementStudy, improvementStudyArmExecutionId, improvementStudyEntries, improvementStudyPlanFingerprint,
  readImprovementStudyPlan, verifyImprovementStudy, verifyImprovementStudyCheckpoint, verifyImprovementStudyStep } from "./improvement-study.mjs";
import { parseJsonWithUniqueKeys } from "./strict-json.ts";
import { requireWorkspaceCampaignGrant } from "./workspace-campaign-grant.ts";
import { isEngineRunId, WorkspaceEngineError } from "./workspace-engine-run.ts";
export { improvementStudyStepExecutionId } from "./improvement-study.mjs";

export const WORKSPACE_IMPROVEMENT_STUDY_REQUEST_BYTES = 4096;
export const WORKSPACE_IMPROVEMENT_STUDY_MAX_STEP_INDEX = 255;
export interface WorkspaceImprovementStudyRun { executionId: string; studyFingerprint: string; mode?: "staged" | "stepped" }
export interface WorkspaceImprovementStudyPosition { arm: string; index: number }
export interface WorkspaceImprovementStudyStep extends WorkspaceImprovementStudyPosition {
  executionId: string;
  studyExecutionId: string;
  checkpointFingerprint: string;
  progressFingerprint: string | null;
}

function exact(value: unknown, keys: string[]) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const invalid = () => new WorkspaceEngineError(422, "improvement_study_request_invalid");

function readStudyBinding(raw: unknown): WorkspaceImprovementStudyRun {
  const staged = raw && typeof raw === "object" && Object.hasOwn(raw, "mode");
  if (!exact(raw, ["executionId", "studyFingerprint", ...(staged ? ["mode"] : [])])) throw invalid();
  const { executionId, studyFingerprint, mode } = raw as Record<string, unknown>;
  if (!isEngineRunId(executionId) || !sha(studyFingerprint) || staged && mode !== "staged" && mode !== "stepped") throw invalid();
  return { executionId, studyFingerprint, ...(staged ? { mode: mode as "staged" | "stepped" } : {}) };
}

export function readWorkspaceImprovementStudy(raw: unknown, mode?: "staged") {
  const stepped = mode && raw && typeof raw === "object" && Object.hasOwn(raw, "mode");
  if (!exact(raw, ["executionId", "studyFingerprint", "plan", ...(stepped ? ["mode"] : [])])) throw invalid();
  const { executionId, studyFingerprint, plan: input, mode: selectedMode } = raw as Record<string, unknown>;
  if (stepped && selectedMode !== "stepped") throw invalid();
  const binding = readStudyBinding({ executionId, studyFingerprint, ...(mode ? { mode: stepped ? selectedMode : mode } : {}) });
  try {
    const plan = readImprovementStudyPlan(input);
    if (improvementStudyPlanFingerprint(plan) !== binding.studyFingerprint) throw new Error("Mismatched study plan");
    return { ...binding, plan };
  } catch { throw invalid(); }
}

export function readWorkspaceImprovementQualificationPin(raw: unknown): string {
  if (!exact(raw, ["checkpointFingerprint"])) throw invalid();
  const { checkpointFingerprint } = raw as Record<string, unknown>;
  if (!sha(checkpointFingerprint)) throw invalid();
  return checkpointFingerprint;
}

export function readWorkspaceImprovementStudyPosition(arm: unknown, index: unknown): WorkspaceImprovementStudyPosition {
  if (typeof arm !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(arm) ||
      typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index > WORKSPACE_IMPROVEMENT_STUDY_MAX_STEP_INDEX) throw invalid();
  return { arm, index };
}

export function readWorkspaceImprovementStep(raw: unknown) {
  if (!exact(raw, ["checkpointFingerprint", "arm", "index", "progressFingerprint"])) throw invalid();
  const { checkpointFingerprint, arm, index, progressFingerprint } = raw as Record<string, unknown>;
  const position = readWorkspaceImprovementStudyPosition(arm, index);
  if (!sha(checkpointFingerprint) || (position.index === 0 ? progressFingerprint !== null : !sha(progressFingerprint))) throw invalid();
  return { ...position, checkpointFingerprint, progressFingerprint: progressFingerprint as string | null };
}

export function readWorkspaceImprovementCollection(raw: unknown) {
  if (!exact(raw, ["checkpointFingerprint", "arms"])) throw invalid();
  const { checkpointFingerprint, arms } = raw as Record<string, unknown>;
  if (!sha(checkpointFingerprint) || !arms || typeof arms !== "object" || Array.isArray(arms) ||
      Object.keys(arms).length < 2 || Object.keys(arms).length > 6) throw invalid();
  return { checkpointFingerprint, arms: Object.entries(arms).map(([arm, input]) => {
    if (!exact(input, ["index", "artifactFingerprint"]) || !sha(input.artifactFingerprint)) throw invalid();
    return { ...readWorkspaceImprovementStudyPosition(arm, input.index), artifactFingerprint: input.artifactFingerprint };
  }) };
}

interface StepArtifact { fingerprint: string }
export function readWorkspaceImprovementStepResult(raw: string) {
  const value = parseJsonWithUniqueKeys(raw) as { status?: unknown; progress?: StepArtifact; artifact?: StepArtifact } | null;
  if (value?.status === "pending" && exact(value, ["status", "progress"]) && sha(value.progress?.fingerprint)) {
    return { status: "pending" as const, progress: value.progress! };
  }
  if (value?.status === "complete" && exact(value, ["status", "artifact"]) && sha(value.artifact?.fingerprint)) {
    return { status: "complete" as const, artifact: value.artifact! };
  }
  throw new Error("Invalid saved holdout step");
}

export function requireWorkspaceImprovementStudyGrant(raw: string | undefined, workspaceId: string, actorId: string,
  request: WorkspaceImprovementStudyRun) {
  return requireWorkspaceCampaignGrant(raw, workspaceId, actorId, request, readStudyBinding, "improvement_study");
}

export function readWorkspaceImprovementStudyEvidence(raw: string, binding: WorkspaceImprovementStudyRun) {
  const record = parseJsonWithUniqueKeys(raw) as { fingerprint?: unknown; plan: unknown; sources: Record<string, { request?: unknown }> } | null;
  const plan = readImprovementStudyPlan(record?.plan);
  const expectedStudyFingerprint = binding.studyFingerprint;
  if (!record || !sha(record.fingerprint) || improvementStudyPlanFingerprint(plan) !== expectedStudyFingerprint ||
      improvementStudyEntries(plan).some(([arm, request]) => !isDeepStrictEqual(record?.sources?.[arm]?.request, {
        ...request, executionId: improvementStudyArmExecutionId(binding.executionId, expectedStudyFingerprint, arm),
      }))) throw new Error("Unrelated improvement study execution");
  return { record, expectedStudyFingerprint, expectedRecordFingerprint: record.fingerprint };
}

export function readWorkspaceImprovementStudyCheckpoint(raw: string, binding: WorkspaceImprovementStudyRun) {
  const { record, expectedStudyFingerprint, expectedRecordFingerprint } = readWorkspaceImprovementStudyEvidence(raw, binding);
  return { checkpoint: record, expectedStudyFingerprint, expectedCheckpointFingerprint: expectedRecordFingerprint };
}

export async function verifyWorkspaceImprovementSelection(raw: string, binding: WorkspaceImprovementStudyRun) {
  return verifyImprovementStudyCheckpoint(readWorkspaceImprovementStudyCheckpoint(raw, binding));
}

export async function verifyWorkspaceImprovementStudy(raw: string, binding: WorkspaceImprovementStudyRun,
  selection?: ReturnType<typeof readWorkspaceImprovementStudyCheckpoint>) {
  const { record, expectedStudyFingerprint } = readWorkspaceImprovementStudyEvidence(raw, binding);
  return verifyImprovementStudy({ ...selection, record, expectedStudyFingerprint });
}

export async function verifyWorkspaceImprovementStep(raw: string, selection: ReturnType<typeof readWorkspaceImprovementStudyCheckpoint>,
  arm: string, progress: unknown) {
  const result = readWorkspaceImprovementStepResult(raw);
  await verifyImprovementStudyStep(selection.checkpoint, arm, progress, result);
}

export async function collectWorkspaceImprovementStudy(selection: ReturnType<typeof readWorkspaceImprovementStudyCheckpoint>,
  arms: Record<string, { artifact: unknown; expectedFingerprint: string }>) {
  return collectQualifiedImprovementStudy({ ...selection, arms });
}
