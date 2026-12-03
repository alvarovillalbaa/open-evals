import { ENGINE_RECORD_BYTES } from "../../../packages/core/src/workspace-engine-run.ts";
import {
  readWorkspaceReleaseEvidenceCheck, readWorkspaceReleaseEvidenceDraft, readWorkspaceReleaseEvidencePlan,
  readWorkspaceReleaseEvidenceReport, WORKSPACE_RELEASE_EVIDENCE_CHECK_BYTES, WORKSPACE_RELEASE_EVIDENCE_PLAN_BYTES,
} from "../../../packages/core/src/workspace-release-evidence.ts";
import { readBytes, writePrivateBytes } from "./private-files.ts";
import { parseWorkspaceJson, workspaceFileRequest } from "./workspace-file-command.ts";
import { readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-session.ts";

const base = "/api/v1/release-evidence/";
const bad = (code: string) => new WorkspaceEvalCliError(code);

export async function runWorkspaceReleaseEvidence(operation: "plan" | "check", options: {
  endpoint: string; sessionFile?: string; file: string; out: string; expectedPlanFingerprint?: string;
}) {
  const { endpoint, sessionFile, file, out, expectedPlanFingerprint } = options;
  if (!sessionFile) throw bad("release_evidence_session_required");
  const planning = operation === "plan";
  const body = await readBytes(file, planning ? WORKSPACE_RELEASE_EVIDENCE_PLAN_BYTES : WORKSPACE_RELEASE_EVIDENCE_CHECK_BYTES);
  const { draft, check } = (() => {
    try {
      const value = parseWorkspaceJson(body);
      return planning ? { draft: readWorkspaceReleaseEvidenceDraft(value) }
        : { check: readWorkspaceReleaseEvidenceCheck(value) };
    } catch { throw bad("release_evidence_request_invalid"); }
  })();
  if (check && check.planFingerprint !== expectedPlanFingerprint) throw bad("release_evidence_plan_pin_mismatch");
  const cookie = await readWorkspaceSessionCookie(endpoint, sessionFile);
  const send = workspaceFileRequest(endpoint, cookie, ENGINE_RECORD_BYTES, "release_evidence_request_timeout");
  const { raw } = await send(base + operation, [200], body);
  const summary = (() => {
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
      return check ? readWorkspaceReleaseEvidenceReport(text, check) : readWorkspaceReleaseEvidencePlan(text, draft!);
    } catch { throw bad("release_evidence_response_invalid"); }
  })();
  return { exitCode: "decision" in summary && summary.decision === "fail" ? 3 : 0,
    value: { ...summary, artifactWrite: await writePrivateBytes(out, raw) } };
}
