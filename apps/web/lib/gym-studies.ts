import { verifyGymStudyWorker } from "@open-evals/adapters";
import { isEngineRunId, readWorkspaceGymStudyImport, WORKSPACE_GYM_STUDY_IMPORT_BYTES, WorkspaceEngineError } from "@open-evals/core";
import { getWorkspaceGymStudy, saveWorkspaceGymStudy } from "@open-evals/db";
import type { RouteAuthContext } from "./auth";
import { instructionJson, readInstructionJson } from "./instruction-request";

export async function importWorkspaceGymStudy(auth: RouteAuthContext, studyId: string, request: Request) {
  if (!isEngineRunId(studyId)) throw new WorkspaceEngineError(422, "gym_study_identity_invalid");
  const raw = await readInstructionJson(request, value => value, WORKSPACE_GYM_STUDY_IMPORT_BYTES) as string;
  const evidence = readWorkspaceGymStudyImport(raw);
  const summary = { studyId, planFingerprint: evidence.planFingerprint, recordFingerprint: evidence.recordFingerprint,
    decision: evidence.decision, artifactSha256: evidence.artifactSha256 };
  const existing = await getWorkspaceGymStudy(auth.workspaceId, studyId);
  if (existing) {
    if (existing.artifactSha256 !== evidence.artifactSha256) throw new WorkspaceEngineError(409, "gym_study_storage_conflict");
    return instructionJson(summary);
  }
  await verifyGymStudyWorker(evidence, {
    origin: process.env.OPEN_EVALS_GYM_ORIGIN, token: process.env.OPEN_EVALS_GYM_TOKEN, signal: request.signal,
  });
  const { created } = await saveWorkspaceGymStudy(auth.workspaceId, auth.user.id, studyId, evidence);
  return instructionJson(summary, created ? 201 : 200);
}

export async function loadWorkspaceGymStudy(workspaceId: string, studyId: string) {
  const saved = isEngineRunId(studyId) ? await getWorkspaceGymStudy(workspaceId, studyId) : undefined;
  if (!saved) throw new WorkspaceEngineError(404, "gym_study_not_found");
  return new Response(saved.evidenceJson, { headers: {
    "Content-Type": "application/json", "Cache-Control": "no-store",
    "X-Open-Evals-Gym-Study-Id": studyId, "X-Open-Evals-Artifact-Sha256": saved.artifactSha256,
  } });
}
