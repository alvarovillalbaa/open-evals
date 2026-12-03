import {
  readWorkspaceImprovementStepResult,
  readWorkspaceImprovementStudy, readWorkspaceImprovementStudyCheckpoint, verifyWorkspaceImprovementSelection,
  verifyWorkspaceImprovementStep, verifyWorkspaceImprovementStudy, WORKSPACE_IMPROVEMENT_STUDY_MAX_STEP_INDEX,
  WORKSPACE_IMPROVEMENT_STUDY_REQUEST_BYTES, type WorkspaceImprovementStudyRun,
} from "../../../packages/core/src/workspace-improvement-study.ts";
import { IMPROVEMENT_ARTIFACT_BYTES } from "../../../packages/core/src/workspace-improvement-run.ts";
import { isEngineRunId } from "../../../packages/core/src/workspace-engine-run.ts";
import { parseJsonWithUniqueKeys } from "../../../packages/core/src/strict-json.ts";
import { readBytes, writePrivateBytes } from "./private-files.ts";
import { isLoopbackWorkspace, readWorkspaceResponse, readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-session.ts";

type State = { state: "running" | "outcome_unknown" } | { state: "selected"; checkpointFingerprint: string };
type Receipt = { state: "archived"; bytes: Buffer; text: string; value: Record<string, unknown> } | State;
const base = "/api/v1/prompt-improvement/studies";
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const invalid = () => new WorkspaceEvalCliError("invalid_response");
const jsonText = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

function studyTransport(endpoint: string, executionId: string, cookie?: string) {
  return async (path: string, body?: unknown): Promise<Receipt | undefined> => {
    const deadline = AbortSignal.timeout(body === undefined ? 30_000 : 145_000);
    try {
      const response = await fetch(endpoint + path, {
        method: body === undefined ? "GET" : "POST", redirect: "error", signal: deadline,
        headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const failed = () => new WorkspaceEvalCliError("http_request_failed", response.status);
      if (!response.ok && !(response.status === 404 && body === undefined) && response.status !== 502) {
        await response.body?.cancel().catch(() => undefined);
        throw failed();
      }
      const bytes = await readWorkspaceResponse(response, IMPROVEMENT_ARTIFACT_BYTES);
      let text: string;
      let value: Record<string, unknown>;
      try {
        text = jsonText(bytes);
        const parsed = parseJsonWithUniqueKeys(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid();
        value = parsed as Record<string, unknown>;
      } catch { throw invalid(); }
      if (response.status === 404 && value.error === "improvement_study_run_not_found") return undefined;
      if (value.executionId === executionId && Object.keys(value).length === 2) {
        if ((response.status === 200 || response.status === 202) && value.state === "running") return { state: "running" };
        if ((response.status === 200 || response.status === 502) && value.state === "outcome_unknown") return { state: "outcome_unknown" };
      }
      if (!response.ok) throw failed();
      if (response.status === 200 && value.executionId === executionId && value.state === "selected" &&
          Object.keys(value).length === 3 && sha(value.checkpointFingerprint)) {
        return { state: "selected", checkpointFingerprint: value.checkpointFingerprint };
      }
      if ((response.status !== 200 && response.status !== 201) || response.headers.get("x-open-evals-run-id") !== executionId) throw invalid();
      return { state: "archived", bytes, text, value };
    } catch (error) {
      if (error instanceof WorkspaceEvalCliError) throw error;
      throw new WorkspaceEvalCliError(deadline.aborted ? "optimize_request_timeout" : "request_failed");
    }
  };
}

async function completed(receipt: Extract<Receipt, { state: "archived" }>, binding: WorkspaceImprovementStudyRun,
  selection?: ReturnType<typeof readWorkspaceImprovementStudyCheckpoint>, out?: string) {
  let proof;
  try { proof = await verifyWorkspaceImprovementStudy(receipt.text, binding, selection); }
  catch { throw invalid(); }
  const artifactWrite = out ? await writePrivateBytes(out, receipt.bytes) : undefined;
  return { executionId: binding.executionId, state: "completed", recordFingerprint: proof.fingerprint, decision: proof.decision,
    ...(artifactWrite ? { artifactWrite } : {}) };
}

async function startStudy(endpoint: string, cookie: string | undefined, file: string, out: string) {
  let draft;
  try {
    draft = readWorkspaceImprovementStudy(parseJsonWithUniqueKeys(jsonText(await readBytes(file, WORKSPACE_IMPROVEMENT_STUDY_REQUEST_BYTES))), "staged");
    if (draft.mode !== "stepped") throw Error();
  } catch { throw new WorkspaceEvalCliError("optimize_study_file_invalid"); }
  const { plan: _plan, ...binding } = draft;
  const { executionId } = binding;
  const studyPath = `${base}/${executionId}`;
  const request = studyTransport(endpoint, executionId, cookie);
  const archivedSelection = await request(`${studyPath}/selection`);
  const checkpoint = archivedSelection ?? await request(`${base}/select`, draft);
  if (!checkpoint || checkpoint.state === "selected") throw invalid();
  if (checkpoint.state !== "archived") return { executionId, ...checkpoint, phase: "selection" };
  let selection;
  try {
    selection = readWorkspaceImprovementStudyCheckpoint(checkpoint.text, binding);
    await verifyWorkspaceImprovementSelection(checkpoint.text, binding);
  } catch { throw invalid(); }
  const checkpointFingerprint = selection.expectedCheckpointFingerprint;
  if (archivedSelection) {
    const study = await request(studyPath);
    if (!study) throw invalid();
    if (study.state === "archived") return completed(study, binding, selection, out);
    if (study.state !== "selected") return { executionId, ...study, phase: "collection" };
    if (study.checkpointFingerprint !== checkpointFingerprint) throw invalid();
  }
  const arms: Record<string, { index: number; artifactFingerprint: string }> = {};
  for (const arm of Object.keys(selection.checkpoint.sources)) {
    let progress: { fingerprint: string } | null = null;
    for (let index = 0; index <= WORKSPACE_IMPROVEMENT_STUDY_MAX_STEP_INDEX; index++) {
      const stepPath = `${studyPath}/step`;
      const saved = await request(`${stepPath}?${new URLSearchParams({ arm, index: String(index) })}`);
      const step = saved ?? await request(stepPath, { checkpointFingerprint, arm, index, progressFingerprint: progress?.fingerprint ?? null });
      if (!step || step.state === "selected") throw invalid();
      if (step.state !== "archived") return { executionId, ...step, phase: "holdout", arm, index };
      let result;
      try {
        result = readWorkspaceImprovementStepResult(step.text);
        await verifyWorkspaceImprovementStep(step.text, selection, arm, progress);
      } catch { throw invalid(); }
      if (result.status === "complete") {
        arms[arm] = { index, artifactFingerprint: result.artifact.fingerprint };
        break;
      }
      progress = result.progress;
    }
    if (!Object.hasOwn(arms, arm)) throw invalid();
  }
  const result = await request(`${studyPath}/collect`, { checkpointFingerprint, arms });
  if (!result || result.state === "selected") throw invalid();
  if (result.state !== "archived") return { executionId, ...result, phase: "collection" };
  return completed(result, binding, selection, out);
}

export async function runWorkspaceOptimizer(command: string, options: {
  endpoint: string; sessionFile?: string; file?: string; out?: string; runId?: string;
}): Promise<unknown> {
  const { endpoint, sessionFile, file, out, runId } = options;
  if (!sessionFile && !isLoopbackWorkspace(endpoint)) throw new WorkspaceEvalCliError("optimize_session_required");
  const cookie = sessionFile ? await readWorkspaceSessionCookie(endpoint, sessionFile) : undefined;
  if (command === "optimize start" && file && out) return startStudy(endpoint, cookie, file, out);
  if (command !== "optimize status" || !isEngineRunId(runId)) throw new WorkspaceEvalCliError("engine_run_identity_invalid");
  const receipt = await studyTransport(endpoint, runId, cookie)(`${base}/${runId}`);
  if (!receipt) throw new WorkspaceEvalCliError("http_request_failed", 404);
  if (receipt.state !== "archived") return { executionId: runId, ...receipt };
  const { studyFingerprint } = receipt.value;
  if (!sha(studyFingerprint)) throw invalid();
  return completed(receipt, { executionId: runId, studyFingerprint });
}
