import { readWorkspaceExecutionRow, stableStringify, WORKSPACE_SYSTEM_ARCHIVE_BYTES,
  WORKSPACE_SYSTEM_ARCHIVE_IMPORT_BYTES, type WorkspaceSystemArchiveImport } from "@open-evals/core";
import type { PoolClient } from "pg";
import { loadCustomAwareDatasetSnapshot } from "./custom-datasets";
import { ENGINE_SHA256 as SHA256, ENGINE_UUID as UUID, engineDigest as digest, engineStoreFail as fail,
  lockEngineWorkspace, validEngineIdentifier as validIdentifier } from "./engine-run-profile";
import { withTransaction } from "./service";

const profile = "workspace-system-archive-v1";
const conflict = () => fail(409, "system_archive_storage_conflict");
const archiveKey = (workspaceId: string, archiveId: string) =>
  "workspace_system_archive_" + digest(JSON.stringify([workspaceId, archiveId]));

interface ArchiveRecord {
  datasetVersionId: string;
  rowId: string;
  snapshotFingerprint: string;
  artifactJson: string;
  artifactSha256: string;
  artifactFingerprint: string;
  requestJson: string;
  fingerprint: string;
}

function archiveFingerprint(workspaceId: string, archiveId: string, record: Omit<ArchiveRecord, "fingerprint">) {
  return digest(JSON.stringify([profile, workspaceId, archiveId, record.datasetVersionId, record.rowId,
    record.snapshotFingerprint, record.artifactSha256, record.artifactFingerprint, digest(record.requestJson)]));
}

export async function readWorkspaceSystemArchive(client: PoolClient, workspaceId: string, archiveId: string) {
  if (!validIdentifier(workspaceId) || !UUID.test(archiveId)) fail(422, "system_archive_identity_invalid");
  const { rows: [row] } = await client.query<{ status: string; subject: string; key: string; record: ArchiveRecord | null }>(
    `select status, subject_id as subject, idempotency_key as key,
      case when octet_length(output::text) <= $4 then output end as record
      from workflow_runs where id = $1 and workspace_id = $2 and workflow_id = $3`,
    [archiveKey(workspaceId, archiveId), workspaceId, profile, WORKSPACE_SYSTEM_ARCHIVE_IMPORT_BYTES + 1024 * 1024]);
  if (!row) return undefined;
  const { record } = row;
  if (!record || row.status !== "completed" || row.subject !== record.datasetVersionId || row.key !== archiveId
      || !validIdentifier(record.datasetVersionId) || !validIdentifier(record.rowId)
      || !SHA256.test(record.snapshotFingerprint) || !SHA256.test(record.artifactFingerprint)
      || typeof record.artifactJson !== "string" || !record.artifactJson || Buffer.byteLength(record.artifactJson) > WORKSPACE_SYSTEM_ARCHIVE_BYTES
      || typeof record.requestJson !== "string" || !record.requestJson
      || record.artifactSha256 !== digest(record.artifactJson)
      || record.fingerprint !== archiveFingerprint(workspaceId, archiveId, record)) return conflict();
  return record;
}

export function getWorkspaceSystemArchive(workspaceId: string, archiveId: string) {
  return withTransaction(client => readWorkspaceSystemArchive(client, workspaceId, archiveId));
}

export function saveWorkspaceSystemArchive(scope: { workspaceId: string; actorId: string }, archiveId: string,
  evidence: WorkspaceSystemArchiveImport) {
  const { workspaceId, actorId } = scope;
  if (!validIdentifier(workspaceId) || !validIdentifier(actorId) || !UUID.test(archiveId)) fail(422, "system_archive_identity_invalid");
  if (workspaceId !== evidence.workspaceId) fail(403, "system_archive_workspace_mismatch");
  return withTransaction(async client => {
    await lockEngineWorkspace(client, workspaceId);
    const { datasetVersionId, rowId, artifactJson, artifactFingerprint, artifactSha256, request } = evidence;
    const snapshot = await loadCustomAwareDatasetSnapshot(client, workspaceId, datasetVersionId, fail);
    if (!snapshot) return fail(404, "system_archive_dataset_not_found");
    const input = readWorkspaceExecutionRow({ datasetVersionId, rowId }, snapshot, "system");
    if (stableStringify(input) !== stableStringify(request.input)) return fail(409, "system_archive_input_mismatch");
    const record = { datasetVersionId, rowId, artifactJson, artifactFingerprint, artifactSha256,
      snapshotFingerprint: digest(JSON.stringify(snapshot)), requestJson: JSON.stringify(request) };
    const fingerprint = archiveFingerprint(workspaceId, archiveId, record);
    const existing = await readWorkspaceSystemArchive(client, workspaceId, archiveId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) return conflict();
      return { created: false, record: existing };
    }
    const id = archiveKey(workspaceId, archiveId);
    await client.query(`insert into workflow_runs (id, workspace_id, workflow_id, subject_id, status, idempotency_key, output)
      values ($1, $2, $3, $4, 'completed', $5, $6::jsonb)`,
    [id, workspaceId, profile, datasetVersionId, archiveId, JSON.stringify({ ...record, fingerprint })]);
    await client.query(`insert into audit_events
      (id, workspace_id, actor_user_id, action, resource_type, resource_id, metadata_hash, metadata)
      values ($1, $2, $3, 'system.archive.imported', 'system_archive', $4, $5, $6::jsonb)`,
    [id + "_imported", workspaceId, actorId, id, fingerprint,
      JSON.stringify({ archiveId, datasetVersionId, rowId, artifactFingerprint, artifactSha256 })]);
    const saved = await readWorkspaceSystemArchive(client, workspaceId, archiveId);
    if (saved?.fingerprint !== fingerprint) return conflict();
    return { created: true, record: saved };
  });
}
