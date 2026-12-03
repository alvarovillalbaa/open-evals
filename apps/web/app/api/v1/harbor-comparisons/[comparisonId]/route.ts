import { isDeepStrictEqual } from "node:util";
import { prepareEvalWorkerRequest } from "@open-evals/adapters";
import { isEngineRunId, parseJsonWithUniqueKeys, readWorkspaceHarborComparison, WORKSPACE_HARBOR_COMPARISON_BYTES,
  WORKSPACE_HARBOR_IMPORT_BYTES, WorkspaceEngineError } from "@open-evals/core";
import { getWorkspaceHarborComparison, saveWorkspaceHarborComparison } from "@open-evals/db";
import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { instructionJson, readInstructionJson } from "@/lib/instruction-request";
import { systemRunErrorResponse } from "@/lib/system-runs";

type Context = { params: Promise<{ comparisonId: string }> };

export async function POST(request: Request, { params }: Context) {
  try {
    const auth = await requireCustomEvalAuth("write");
    const { comparisonId } = await params;
    if (!isEngineRunId(comparisonId)) throw new WorkspaceEngineError(422, "harbor_comparison_identity_invalid");
    const body = await readInstructionJson(request, parseJsonWithUniqueKeys, WORKSPACE_HARBOR_IMPORT_BYTES);
    if (!body || typeof body !== "object" || !Object.hasOwn(body, "workspaceId") || !Object.hasOwn(body, "evidenceJson") ||
        Object.keys(body).length !== 2) throw new WorkspaceEngineError(422, "harbor_comparison_import_invalid");
    const { workspaceId, evidenceJson } = body as Record<string, unknown>;
    if (workspaceId !== auth.workspaceId) throw new WorkspaceEngineError(403, "harbor_comparison_workspace_mismatch");
    const { evidence, verification } = readWorkspaceHarborComparison(evidenceJson);
    const verify = prepareEvalWorkerRequest("/v1/harbor/results/comparison-verify", {
      origin: process.env.OPEN_EVALS_SYSTEM_ORIGIN, token: process.env.OPEN_EVALS_SYSTEM_TOKEN, signal: request.signal,
    }, { prefix: "harbor_comparison", requestBytes: WORKSPACE_HARBOR_COMPARISON_BYTES, responseBytes: 2048, timeoutMs: 75_000 });
    const raw = await verify(verification);
    let result: unknown;
    try { result = parseJsonWithUniqueKeys(raw); } catch { /* Treat invalid JSON like any invalid receipt. */ }
    if (!isDeepStrictEqual(result, { verified: true, fingerprint: evidence.recordFingerprint, decision: evidence.decision })) {
      throw new WorkspaceEngineError(502, "harbor_comparison_verification_invalid");
    }
    const { created, record } = await saveWorkspaceHarborComparison(auth.workspaceId, auth.user.id, comparisonId, evidence);
    const { suiteId, planFingerprint, recordFingerprint, decision, artifactSha256, archiveFingerprint } = record;
    return instructionJson({ comparisonId, workspaceId, suiteId, planFingerprint, recordFingerprint, decision,
      artifactSha256, archiveFingerprint }, created ? 201 : 200);
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}

export async function GET(_request: Request, { params }: Context) {
  try {
    const { workspaceId } = await requireCustomEvalAuth("read");
    const { comparisonId } = await params;
    const saved = isEngineRunId(comparisonId) ? await getWorkspaceHarborComparison(workspaceId, comparisonId) : undefined;
    if (!saved) throw new WorkspaceEngineError(404, "harbor_comparison_not_found");
    return new Response(saved.evidenceJson, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store",
      "X-Open-Evals-Harbor-Comparison-Id": comparisonId, "X-Open-Evals-Artifact-Sha256": saved.artifactSha256,
      "X-Open-Evals-Archive-Fingerprint": saved.archiveFingerprint } });
  } catch (error) {
    return systemRunErrorResponse(error);
  }
}
