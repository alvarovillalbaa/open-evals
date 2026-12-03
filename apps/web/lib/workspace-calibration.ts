import { prepareEngineCalibrationReview, prepareEngineCalibrationRow, type EngineCalibrationSource } from "@open-evals/adapters";
import { parseJsonWithUniqueKeys, WorkspaceEngineError } from "@open-evals/core";
import { readInstructionJson } from "./instruction-request";

export type CalibrationOperation = "review-view" | "manifest-row" | "row";
const isIdentifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);

export async function readWorkspaceCalibrationSelection<Stage>(request: Request, operation: CalibrationOperation,
  targetKey: "runId" | "checkId", errorCode: string, readStage: (value: unknown) => Stage) {
  const selection = await readInstructionJson(request, parseJsonWithUniqueKeys) as Record<string, unknown> | null;
  const { fingerprint, memberId, fallback, cascade, policy, stage, reviews } = selection ?? {};
  const targetId = selection?.[targetKey];
  const group = operation === "review-view" ? targetId : selection?.group;
  const fields = ["fingerprint", targetKey];
  if (operation !== "review-view") {
    fields.push("group");
    if (memberId !== undefined) fields.push("memberId");
    if (targetKey === "checkId" && fallback !== undefined) fields.push("fallback");
    if (targetKey === "checkId" && cascade !== undefined) fields.push("cascade");
    if (policy !== undefined) fields.push("policy");
    if (stage !== undefined) fields.push("stage");
  }
  if (operation === "row") fields.push("reviews");
  if (!selection || Object.keys(selection).length !== fields.length || !fields.every(field => Object.hasOwn(selection, field)) ||
      !isIdentifier(targetId) || !isIdentifier(group) || typeof fingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(fingerprint) || (memberId !== undefined && !isIdentifier(memberId)) ||
      (fallback !== undefined && (fallback !== true || memberId !== undefined)) ||
      (cascade !== undefined && (cascade !== true || memberId !== undefined || fallback !== undefined)) ||
      (policy !== undefined && (policy !== true || memberId !== undefined || fallback !== undefined || cascade !== undefined)) ||
      (stage !== undefined && [memberId, fallback, cascade, policy].some(mode => mode !== undefined)) ||
      (operation === "row" && (!Array.isArray(reviews) || reviews.length > 3))) {
    throw new WorkspaceEngineError(422, errorCode);
  }
  let calibrationStage: Stage | undefined;
  if (stage !== undefined) {
    try { calibrationStage = readStage(stage); }
    catch { throw new WorkspaceEngineError(422, errorCode); }
  }
  return { fingerprint, targetId, group, memberId, fallback, cascade, policy, stage: calibrationStage,
    reviews: Array.isArray(reviews) ? reviews : undefined } as const;
}

export async function workspaceCalibrationResponse(request: Request,
  projection: { source: Pick<EngineCalibrationSource, "id" | "evidence">; operation: "review-view" } |
    { source: EngineCalibrationSource; operation: "manifest-row" | "row"; reviews?: unknown[] }) {
  const options = {
    origin: process.env.OPEN_EVALS_ENGINE_ORIGIN, token: process.env.OPEN_EVALS_ENGINE_TOKEN, signal: request.signal,
  };
  const { source } = projection;
  const artifact = projection.operation === "review-view"
    ? await prepareEngineCalibrationReview({ id: source.id, evidence: source.evidence }, options)
    : await prepareEngineCalibrationRow(projection.source, options, projection.reviews);
  return new Response(artifact, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
