import { isHarborSuiteId, WORKSPACE_HARBOR_COMPARISON_BYTES, WORKSPACE_HARBOR_IMPORT_BYTES,
  type WorkspaceHarborComparison } from "@open-evals/core";
import type { PoolClient } from "pg";
import { ENGINE_SHA256 as SHA256, ENGINE_UUID as UUID, engineDigest as digest, engineStoreFail as fail,
  lockEngineWorkspace, validEngineIdentifier } from "./engine-run-profile";
import { withTransaction } from "./service";

const profile = "workspace-harbor-comparison-v1";
const key = (workspaceId: string, comparisonId: string) => "workspace_harbor_comparison_" + digest(JSON.stringify([workspaceId, comparisonId]));
const conflict = () => fail(409, "harbor_comparison_storage_conflict");

function checkIdentity(workspaceId: string, comparisonId: string) {
  if (!validEngineIdentifier(workspaceId) || !UUID.test(comparisonId)) fail(422, "harbor_comparison_identity_invalid");
}

function checkEvidence(evidence: WorkspaceHarborComparison) {
  if (!isHarborSuiteId(evidence.suiteId) || !SHA256.test(evidence.planFingerprint) || !SHA256.test(evidence.recordFingerprint) ||
      (evidence.decision !== "pass" && evidence.decision !== "fail") || typeof evidence.evidenceJson !== "string" ||
      !evidence.evidenceJson.length || Buffer.byteLength(evidence.evidenceJson) > WORKSPACE_HARBOR_COMPARISON_BYTES ||
      evidence.artifactSha256 !== digest(evidence.evidenceJson)) return conflict();
}

function archivePin(workspaceId: string, comparisonId: string, evidence: WorkspaceHarborComparison) {
  const { suiteId, planFingerprint, recordFingerprint, decision, artifactSha256 } = evidence;
  return digest(JSON.stringify([profile, workspaceId, comparisonId, suiteId, planFingerprint, recordFingerprint, decision, artifactSha256]));
}

type Saved = WorkspaceHarborComparison & { archiveFingerprint: string };

async function readComparison(client: PoolClient, workspaceId: string, comparisonId: string) {
  const { rows: [row] } = await client.query<{ status: string; idempotency_key: string; subject_id: string; saved: Saved | null }>(
    `select status, idempotency_key, subject_id, case when octet_length(output::text) <= $4 then output end as saved
     from workflow_runs where workspace_id = $1 and id = $2 and workflow_id = $3`,
    [workspaceId, key(workspaceId, comparisonId), profile, WORKSPACE_HARBOR_IMPORT_BYTES]);
  if (!row) return undefined;
  const { saved } = row;
  if (!saved || row.status !== "completed" || row.idempotency_key !== comparisonId || row.subject_id !== saved.suiteId ||
      saved.archiveFingerprint !== archivePin(workspaceId, comparisonId, saved)) return conflict();
  checkEvidence(saved);
  return saved;
}

export function getWorkspaceHarborComparison(workspaceId: string, comparisonId: string) {
  checkIdentity(workspaceId, comparisonId);
  return withTransaction(client => readComparison(client, workspaceId, comparisonId));
}

export function saveWorkspaceHarborComparison(workspaceId: string, actorId: string, comparisonId: string, evidence: WorkspaceHarborComparison) {
  checkIdentity(workspaceId, comparisonId);
  if (!validEngineIdentifier(actorId)) fail(422, "harbor_comparison_identity_invalid");
  checkEvidence(evidence);
  const archiveFingerprint = archivePin(workspaceId, comparisonId, evidence);
  return withTransaction(async client => {
    await lockEngineWorkspace(client, workspaceId);
    const existing = await readComparison(client, workspaceId, comparisonId);
    if (existing) {
      if (existing.archiveFingerprint !== archiveFingerprint) return conflict();
      return { created: false, record: existing };
    }
    const id = key(workspaceId, comparisonId);
    await client.query(`insert into workflow_runs (id, workspace_id, workflow_id, subject_id, status, idempotency_key, output)
      values ($1, $2, $3, $4, 'completed', $5, $6::jsonb)`,
    [id, workspaceId, profile, evidence.suiteId, comparisonId, JSON.stringify({ ...evidence, archiveFingerprint })]);
    const { suiteId, planFingerprint, recordFingerprint, decision, artifactSha256 } = evidence;
    await client.query(`insert into audit_events
      (id, workspace_id, actor_user_id, action, resource_type, resource_id, metadata_hash, metadata)
      values ($1, $2, $3, 'harbor_comparison.imported', 'harbor_comparison', $4, $5, $6::jsonb)`,
    [id + "_imported", workspaceId, actorId, id, archiveFingerprint,
      JSON.stringify({ comparisonId, suiteId, planFingerprint, recordFingerprint, decision, artifactSha256 })]);
    const record = await readComparison(client, workspaceId, comparisonId);
    if (record?.archiveFingerprint !== archiveFingerprint) return conflict();
    return { created: true, record };
  });
}
