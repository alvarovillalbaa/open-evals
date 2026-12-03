import { prepareEvalWorkerRequest } from "@open-evals/adapters";
import {
  isEngineRunId, parseJsonWithUniqueKeys, prepareSystemRepeatability, readWorkspaceSystemRepeatabilityRequest,
  replaySystemRepeatability, requireWorkspaceSystemGrant, SYSTEM_RELEASE_INPUT_BYTES, verifyPinnedSystemRepeatability,
  WORKSPACE_REPEATABILITY_RECORD_BYTES, WorkspaceEngineError,
} from "@open-evals/core";
import {
  claimWorkspaceRepeatabilityRun, getWorkspaceRepeatabilityRun, getWorkspaceSystemRun,
  saveWorkspaceRepeatabilityQualification, settleWorkspaceRepeatabilityRun,
} from "@open-evals/db";
import type { RouteAuthContext } from "./auth";
import { instructionJson, readInstructionJson } from "./instruction-request";
import { dispatchWorkspaceCampaignRun, loadWorkspaceCampaignRun } from "./workspace-campaign-run";

const scopeOf = (auth: RouteAuthContext) => ({ workspaceId: auth.workspaceId, actorId: auth.user.id });
const fail = (status: number, detail: string): never => {
  throw new WorkspaceEngineError(status, "system_repeatability_" + detail);
};

export async function readWorkspaceRepeatabilitySource(workspaceId: string, runId: string) {
  const view = isEngineRunId(runId) ? await getWorkspaceSystemRun(workspaceId, runId) : undefined;
  if (!view) throw new WorkspaceEngineError(404, "system_repeatability_source_not_found");
  if (view.state !== "completed") throw new WorkspaceEngineError(409, "system_repeatability_source_incomplete");
  try { return parseJsonWithUniqueKeys(view.artifactJson); }
  catch { throw new WorkspaceEngineError(409, "system_repeatability_source_invalid"); }
}

export async function qualifyWorkspaceRepeatability(auth: RouteAuthContext, runId: string, request: Request) {
  const body = await readInstructionJson(request, parseJsonWithUniqueKeys);
  const pin = body && typeof body === "object" && Object.hasOwn(body, "executionId")
    ? await readStoredRepeatabilityEvidence(auth, runId, body) : readWorkspaceSystemRepeatabilityRequest(body);
  const { planFingerprint, recordFingerprint, record } = pin;
  const source = await readWorkspaceRepeatabilitySource(auth.workspaceId, runId);
  let verified;
  try { verified = verifyPinnedSystemRepeatability(source, record, planFingerprint, recordFingerprint); }
  catch { throw new WorkspaceEngineError(422, "system_repeatability_evidence_invalid"); }
  if (!verified.stable) throw new WorkspaceEngineError(409, "system_repeatability_not_stable");
  const { sourceFingerprint, sourceCaseId, sourceInputHash, reference: { systemId, bindingFingerprint } } = verified;
  const qualification = await saveWorkspaceRepeatabilityQualification(scopeOf(auth),
    { sourceRunId: runId, planFingerprint, recordFingerprint, sourceFingerprint, sourceCaseId, sourceInputHash, systemId, bindingFingerprint });
  return instructionJson(qualification);
}

async function readStoredRepeatabilityEvidence(auth: RouteAuthContext, runId: string, body: object) {
  const { executionId } = body as { executionId: unknown };
  if (Object.keys(body).length !== 1 || !isEngineRunId(executionId)) return fail(422, "request_invalid");
  const study = await getWorkspaceRepeatabilityRun(scopeOf(auth), executionId);
  if (!study) return fail(404, "run_not_found");
  if (study.state !== "completed") return fail(409, "run_incomplete");
  if (study.request.sourceRunId !== runId) return fail(404, "run_not_found");
  const record = parseJsonWithUniqueKeys(study.artifactJson) as { fingerprint?: string } | null;
  if (typeof record?.fingerprint !== "string") return fail(409, "record_invalid");
  return { planFingerprint: study.request.planFingerprint, recordFingerprint: record.fingerprint, record };
}

async function prepareWorkspaceRepeatability(auth: RouteAuthContext, request: Request, executing: boolean) {
  const raw = await readInstructionJson(request, parseJsonWithUniqueKeys, 32 * 1024);
  const fields = executing ? ["sourceRunId", "plan", "expectedPlanFingerprint"] : ["sourceRunId", "plan"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
      Object.keys(raw).length !== fields.length || fields.some(field => !Object.hasOwn(raw, field))) return fail(422, "request_invalid");
  const { sourceRunId, plan, expectedPlanFingerprint } = raw as Record<string, unknown>;
  if (!isEngineRunId(sourceRunId)) return fail(422, "request_invalid");
  const source = await readWorkspaceRepeatabilitySource(auth.workspaceId, sourceRunId);
  let prepared;
  try { prepared = prepareSystemRepeatability(plan, source); }
  catch { return fail(422, "source_or_plan_invalid"); }
  if (executing && expectedPlanFingerprint !== prepared.planFingerprint) return fail(422, "plan_pin_mismatch");
  return { sourceRunId, source, prepared };
}

export async function planWorkspaceRepeatability(auth: RouteAuthContext, request: Request) {
  const { prepared: { planFingerprint, evidenceFingerprint } } = await prepareWorkspaceRepeatability(auth, request, false);
  return instructionJson({ planFingerprint, evidenceFingerprint });
}

export async function executeWorkspaceRepeatability(auth: RouteAuthContext, executionId: string, request: Request) {
  if (!isEngineRunId(executionId)) return fail(422, "request_invalid");
  const { sourceRunId, source, prepared } = await prepareWorkspaceRepeatability(auth, request, true);
  requireWorkspaceSystemGrant(process.env.OPEN_EVALS_SYSTEM_GRANTS, auth.workspaceId, prepared.reference);
  const draft = { executionId, sourceRunId, planFingerprint: prepared.planFingerprint };
  const run = prepareEvalWorkerRequest("/v1/system-runs/repeatability/run", {
    origin: process.env.OPEN_EVALS_SYSTEM_ORIGIN, token: process.env.OPEN_EVALS_SYSTEM_TOKEN, signal: request.signal,
  }, {
    prefix: "system_repeatability", requestBytes: SYSTEM_RELEASE_INPUT_BYTES,
    responseBytes: WORKSPACE_REPEATABILITY_RECORD_BYTES, timeoutMs: 125_000,
  });
  return dispatchWorkspaceCampaignRun({ ...scopeOf(auth), ...draft }, draft, async () => {
    const report = await run({ plan: prepared.plan, source, expectedPlanFingerprint: prepared.planFingerprint });
    const replayed = replaySystemRepeatability(prepared, parseJsonWithUniqueKeys(report));
    if (replayed.status !== "completed") return fail(502, "record_incomplete");
    return report;
  }, { claim: claimWorkspaceRepeatabilityRun, settle: settleWorkspaceRepeatabilityRun });
}

export function loadWorkspaceRepeatability(auth: RouteAuthContext, executionId: string) {
  return loadWorkspaceCampaignRun("system_repeatability", scopeOf(auth), executionId, getWorkspaceRepeatabilityRun);
}
