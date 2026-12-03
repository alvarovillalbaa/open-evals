import {
  IMPROVEMENT_ARTIFACT_BYTES, verifyWorkspaceImprovementResponse, WorkspaceEngineError, type WorkspaceImprovementRun,
} from "@open-evals/core";
import { prepareEvalWorkerRequest, type EngineWorkerOptions } from "./engine-worker";

export function prepareImprovementWorker(options: EngineWorkerOptions) {
  if (!options.token || !/^[!-~]{32,512}$/.test(options.token)) {
    throw new WorkspaceEngineError(503, "improvement_worker_not_configured");
  }
  const dispatch = prepareEvalWorkerRequest("/v1/prompt-improvement/runs", options,
    { prefix: "improvement", requestBytes: 1024, responseBytes: IMPROVEMENT_ARTIFACT_BYTES, timeoutMs: 125_000 });
  return async (request: WorkspaceImprovementRun) => {
    const raw = await dispatch(request);
    await verifyWorkspaceImprovementResponse(raw, request);
    return raw;
  };
}
