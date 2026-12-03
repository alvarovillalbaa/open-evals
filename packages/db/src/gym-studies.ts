import { WORKSPACE_GYM_RELEASE_BYTES, type WorkspaceGymStudyEvidence } from "@open-evals/core";
import type { PoolClient } from "pg";
import {
  ENGINE_SHA256, ENGINE_UUID, engineDigest as digest, engineStoreFail as fail, lockEngineWorkspace, validEngineIdentifier,
} from "./engine-run-profile";
import { withTransaction } from "./service";

const profile = "workspace-gym-study-import-v1";
const identity = (workspaceId: string, studyId: string) =>
  "workspace_gym_study_" + digest(JSON.stringify([workspaceId, studyId]));

function checkScope(workspaceId: string, studyId: string) {
  if (!validEngineIdentifier(workspaceId) || !ENGINE_UUID.test(studyId)) return fail(422, "gym_study_identity_invalid");
}

function conflict(): never {
  return fail(409, "gym_study_storage_conflict");
}

function checkEvidence(value: WorkspaceGymStudyEvidence) {
  if (!value || typeof value.evidenceJson !== "string" || !value.evidenceJson.length ||
      Buffer.byteLength(value.evidenceJson) > WORKSPACE_GYM_RELEASE_BYTES ||
      !ENGINE_SHA256.test(value.planFingerprint) || !ENGINE_SHA256.test(value.recordFingerprint) ||
      !["pass", "fail", "inconclusive"].includes(value.decision) || digest(value.evidenceJson) !== value.artifactSha256) {
    return conflict();
  }
}

async function readStudy(client: PoolClient, workspaceId: string, studyId: string) {
  const { rows: [row] } = await client.query<{
    status: string; subject_id: string; idempotency_key: string; evidence: WorkspaceGymStudyEvidence | null;
  }>(`select status, subject_id, idempotency_key,
       case when octet_length(output::text) <= $4 then output end as evidence
       from workflow_runs where workspace_id = $1 and id = $2 and workflow_id = $3`,
  [workspaceId, identity(workspaceId, studyId), profile, 2 * WORKSPACE_GYM_RELEASE_BYTES + 4096]);
  if (!row) return undefined;
  if (!row.evidence || row.status !== "completed" || row.idempotency_key !== studyId ||
      row.evidence.planFingerprint !== row.subject_id) return conflict();
  checkEvidence(row.evidence);
  return row.evidence;
}

export function getWorkspaceGymStudy(workspaceId: string, studyId: string) {
  checkScope(workspaceId, studyId);
  return withTransaction(client => readStudy(client, workspaceId, studyId));
}

export function saveWorkspaceGymStudy(workspaceId: string, actorId: string, studyId: string,
  evidence: WorkspaceGymStudyEvidence) {
  checkScope(workspaceId, studyId);
  if (!validEngineIdentifier(actorId)) return fail(422, "gym_study_identity_invalid");
  checkEvidence(evidence);
  return withTransaction(async client => {
    await lockEngineWorkspace(client, workspaceId);
    const existing = await readStudy(client, workspaceId, studyId);
    if (existing) {
      if (existing.artifactSha256 !== evidence.artifactSha256) return conflict();
      return { created: false, evidence: existing };
    }
    const id = identity(workspaceId, studyId);
    await client.query(`insert into workflow_runs
      (id, workspace_id, workflow_id, subject_id, status, idempotency_key, output)
      values ($1, $2, $3, $4, 'completed', $5, $6::jsonb)`,
    [id, workspaceId, profile, evidence.planFingerprint, studyId, JSON.stringify(evidence)]);
    const { planFingerprint, recordFingerprint, artifactSha256, decision } = evidence;
    await client.query(`insert into audit_events
      (id, workspace_id, actor_user_id, action, resource_type, resource_id, metadata_hash, metadata)
      values ($1, $2, $3, 'gym_study.imported', 'gym_study', $4, $5, $6::jsonb)`,
    [id + "_imported", workspaceId, actorId, id, artifactSha256,
      JSON.stringify({ studyId, planFingerprint, recordFingerprint, decision })]);
    const saved = await readStudy(client, workspaceId, studyId);
    if (saved?.artifactSha256 !== artifactSha256) return conflict();
    return { created: true, evidence: saved };
  });
}
