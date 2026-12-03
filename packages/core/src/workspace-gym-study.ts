import { textHash } from "./hash.ts";
import { parseJsonWithRootFields } from "./strict-json.ts";
import { WorkspaceEngineError } from "./workspace-engine-run.ts";
import { WORKSPACE_GYM_RELEASE_BYTES } from "./workspace-gym-run.ts";

export const WORKSPACE_GYM_STUDY_IMPORT_BYTES = WORKSPACE_GYM_RELEASE_BYTES + 1024;
const fingerprint = /^[a-f0-9]{64}$/;

export interface GymStudyEvidence {
  planFingerprint: string;
  recordFingerprint: string;
  decision: "pass" | "fail" | "inconclusive";
}

export interface WorkspaceGymStudyEvidence extends GymStudyEvidence {
  evidenceJson: string;
  artifactSha256: string;
}

function problem(code = "gym_study_evidence_invalid"): never {
  throw new WorkspaceEngineError(422, code);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return problem();
  return value as Record<string, unknown>;
}

export function readGymStudyEvidence(value: unknown): GymStudyEvidence {
  const packet = object(value);
  const record = object(packet.record);
  const { schema, decision, fingerprint: recordFingerprint, plan_fingerprint: planFingerprint } = record;
  if (typeof schema !== "string" || !/^open-evals-gym-study-record-v[1-5]$/.test(schema) ||
      typeof planFingerprint !== "string" || !fingerprint.test(planFingerprint) ||
      typeof recordFingerprint !== "string" || !fingerprint.test(recordFingerprint) ||
      (decision !== "pass" && decision !== "fail" && decision !== "inconclusive")) return problem();
  if (packet.expected_plan_fingerprint !== planFingerprint) return problem("gym_study_plan_pin_mismatch");
  return { planFingerprint, recordFingerprint, decision };
}

export function readWorkspaceGymStudyImport(raw: string): WorkspaceGymStudyEvidence {
  let parsed: ReturnType<typeof parseJsonWithRootFields>;
  try { parsed = parseJsonWithRootFields(raw); }
  catch { return problem("gym_study_import_invalid"); }
  const { value, fields } = parsed;
  const { expectedRecordFingerprint, evidence } = object(value);
  const evidenceJson = fields.get("evidence");
  if (fields.size !== 2 || evidenceJson === undefined || typeof expectedRecordFingerprint !== "string" ||
      !fingerprint.test(expectedRecordFingerprint)) return problem("gym_study_import_invalid");
  if (Buffer.byteLength(evidenceJson) > WORKSPACE_GYM_RELEASE_BYTES) {
    throw new WorkspaceEngineError(413, "gym_study_evidence_too_large");
  }
  const metadata = readGymStudyEvidence(evidence);
  if (metadata.recordFingerprint !== expectedRecordFingerprint) return problem("gym_study_record_pin_mismatch");
  // Retain the original number tokens for Python replay.
  return { ...metadata, artifactSha256: textHash(evidenceJson, 64), evidenceJson };
}
