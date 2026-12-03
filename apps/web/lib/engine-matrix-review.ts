import { prepareEvalWorkerRequest } from "@open-evals/adapters";
import {
  ENGINE_RECORD_BYTES, ENGINE_RELEASE_REQUEST_BYTES, parseJsonWithUniqueKeys,
  prepareWorkspaceReleaseMatrixRequest, readWorkspaceReleaseMatrixReview,
} from "@open-evals/core";
import { readWorkspaceEngineReleaseSources } from "./engine-release-sources";
import { workspaceEngineWorkerOptions } from "./engine-runs";
import { readInstructionJson } from "./instruction-request";

export async function reviewWorkspaceEngineMatrix(workspaceId: string, request: Request) {
  const { plan, calibration, page } = prepareWorkspaceReleaseMatrixRequest(
    await readInstructionJson(request, parseJsonWithUniqueKeys, ENGINE_RECORD_BYTES + 4096),
  );
  const sources = await readWorkspaceEngineReleaseSources(workspaceId, plan);
  const call = prepareEvalWorkerRequest("/v1/release/matrix/review", workspaceEngineWorkerOptions(request), {
    prefix: "engine_matrix_review", requestBytes: ENGINE_RELEASE_REQUEST_BYTES + ENGINE_RECORD_BYTES,
    responseBytes: 256 * 1024, timeoutMs: 30_000,
  });
  const review = await call({
    plan, page,
    sources: { ...sources, ...(calibration === undefined ? {} : { calibration }) },
  });
  readWorkspaceReleaseMatrixReview(review, page);
  return new Response(review, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
