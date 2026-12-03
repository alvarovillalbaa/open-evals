import { isEngineRunId, projectWorkspaceSystemStudyReview } from "@open-evals/core";
import { getWorkspaceSystemStudy, isDatabaseUnavailable, listWorkspaceSystemStudies } from "@open-evals/db";
import { requireCustomEvalAuth } from "./custom-evals";
import type { LoadState } from "./loaders";

async function loadStudyReview<T>(read: (workspaceId: string) => Promise<T>): Promise<LoadState<T> | { status: "unreadable" }> {
  try {
    const auth = await requireCustomEvalAuth("read");
    return { status: "ready", auth, data: await read(auth.workspaceId) };
  } catch (error) {
    if (isDatabaseUnavailable(error)) return { status: "database_unavailable", message: "system_study_database_unavailable" };
    const status = error instanceof Error && "status" in error ? error.status : undefined;
    if (status === 401) return { status: "auth_required", message: "system_study_session_required" };
    if (status === 403) return { status: "access_denied", message: "system_study_access_denied" };
    return { status: "unreadable" };
  }
}

export function loadWorkspaceSystemStudyHistory(before?: string) {
  return loadStudyReview(workspaceId => listWorkspaceSystemStudies(workspaceId, before));
}

export function loadWorkspaceSystemStudyDetail(studyId: string) {
  return loadStudyReview(async workspaceId => {
    const saved = isEngineRunId(studyId) ? await getWorkspaceSystemStudy(workspaceId, studyId) : undefined;
    return saved ? projectWorkspaceSystemStudyReview(saved) : undefined;
  });
}
