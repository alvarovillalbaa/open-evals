import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { loadCustomAwareDatasetSnapshot } from "./custom-datasets";
import type { DatasetSnapshot } from "./dataset-snapshots";
import { ENGINE_PLAN_PREFIX, ENGINE_RUN_KEY_PREFIX, ENGINE_RUN_PROFILE, ENGINE_UUID as UUID, ENGINE_SHA256 as SHA256,
  engineDigest as digest, engineStoreFail as fail, lockEngineWorkspace as lockWorkspace,
  validEngineIdentifier as validIdentifier } from "./engine-run-profile";
import { readEngineEvalSetVersion, type EngineEvalSetStorageRef } from "./engine-eval-sets";
import { assertWorkspaceSystemSpanSources, type WorkspaceSystemSpanSourcePin } from "./system-runs";
import { withTransaction } from "./service";

export { EngineRunStoreError } from "./engine-run-profile";
const ARTIFACT_BYTES = 4_194_304;
const CHECKPOINT_PROFILE = "workspace-engine-batch-storage-v1";

interface EngineRunSource {
  requestFingerprint: string;
  datasetVersionId: string;
  datasetSnapshotFingerprint: string;
}

export interface EngineRunReceipt extends EngineRunSource {
  artifactJson: string;
}

interface EngineCheckpointReceipt extends EngineRunSource {
  checkpointFingerprint: string;
  checkpointJson: string;
}

interface StoredEngineCheckpoint extends EngineCheckpointReceipt {
  checkpointSha256: string;
}

interface StoredEngineRun extends EngineRunReceipt {
  schemaVersion: typeof ENGINE_RUN_PROFILE;
  runId: string;
  workspaceId: string;
  artifactSha256: string;
}

function storageIds(workspaceId: string, runId: string) {
  const identity = digest(JSON.stringify([workspaceId, runId]));
  return { plan: ENGINE_PLAN_PREFIX + identity, run: `workspace_engine_run_${identity}`, key: ENGINE_RUN_KEY_PREFIX + runId,
    checkpoint: `workspace_engine_batch_${identity}` };
}

function validateReceipt(value: EngineRunSource, json: string) {
  if (typeof value.requestFingerprint !== "string" || !SHA256.test(value.requestFingerprint)
    || !validIdentifier(value.datasetVersionId)
    || typeof value.datasetSnapshotFingerprint !== "string" || !SHA256.test(value.datasetSnapshotFingerprint)
    || typeof json !== "string" || !json.length || Buffer.byteLength(json) > ARTIFACT_BYTES || json.includes("\0")) {
    return fail(409, "engine_run_storage_conflict");
  }
}

function planFingerprint(record: StoredEngineRun) {
  return digest(JSON.stringify([record.schemaVersion, record.workspaceId, record.runId,
    record.requestFingerprint, record.datasetVersionId, record.datasetSnapshotFingerprint, record.artifactSha256]));
}

async function readStored(client: PoolClient, workspaceId: string, runId: string): Promise<StoredEngineRun | undefined> {
  const ids = storageIds(workspaceId, runId);
  const rows = (await client.query<{ record: StoredEngineRun | null; fingerprint: string; run: string | null;
    scope: string | null; key: string | null; status: string | null }>(
    `select case when octet_length(p.resolved_plan::text) <= $3 then p.resolved_plan else null end as record,
       p.fingerprint, r.id as run, r.workspace_id as scope, r.idempotency_key as key, r.status
       from run_plans p left join eval_runs r on r.run_plan_id = p.id
       where p.workspace_id = $1 and p.id = $2 limit 2`, [workspaceId, ids.plan, 2 * ARTIFACT_BYTES + 4096])).rows;
  if (!rows.length) return undefined;
  const row = rows[0];
  const record = row.record;
  if (rows.length !== 1 || !record || record.schemaVersion !== ENGINE_RUN_PROFILE || record.runId !== runId
    || record.workspaceId !== workspaceId || row.run !== ids.run || row.scope !== workspaceId || row.key !== ids.key
    || row.status !== "completed") return fail(409, "engine_run_storage_conflict");
  validateReceipt(record, record.artifactJson);
  if (record.artifactSha256 !== digest(record.artifactJson) || row.fingerprint !== planFingerprint(record)) {
    return fail(409, "engine_run_storage_conflict");
  }
  return record;
}

async function readCheckpoint(client: PoolClient, workspaceId: string, runId: string) {
  const { checkpoint, key } = storageIds(workspaceId, runId);
  const [row] = (await client.query<{ status: string; workflow: string; subject: string; key: string;
    record: StoredEngineCheckpoint | null }>(
    `select status, workflow_id as workflow, subject_id as subject, idempotency_key as key,
       case when octet_length(output::text) <= $3 then output end as record
       from workflow_runs where id = $1 and workspace_id = $2`, [checkpoint, workspaceId, 2 * ARTIFACT_BYTES + 4096])).rows;
  if (!row) return undefined;
  if (row.workflow !== CHECKPOINT_PROFILE || row.subject !== runId || row.key !== key) fail(409, "engine_run_storage_conflict");
  if (row.status === "completed" && row.record === null) return undefined;
  const record = row.record;
  if (row.status !== "running" || !record || typeof record.checkpointFingerprint !== "string"
    || !SHA256.test(record.checkpointFingerprint)) fail(409, "engine_run_storage_conflict");
  validateReceipt(record, record.checkpointJson);
  if (record.checkpointSha256 !== checkpointDigest(record)) fail(409, "engine_run_storage_conflict");
  return record;
}

function checkpointDigest(record: EngineCheckpointReceipt) {
  return digest(JSON.stringify([record.requestFingerprint, record.datasetVersionId, record.datasetSnapshotFingerprint,
    record.checkpointFingerprint, record.checkpointJson]));
}

function assertCheckpointParent(current: EngineCheckpointReceipt | undefined, source: EngineRunSource, parent: string | null) {
  if (current && current.requestFingerprint !== source.requestFingerprint) fail(409, "engine_run_request_conflict");
  if (current && (current.datasetVersionId !== source.datasetVersionId
    || current.datasetSnapshotFingerprint !== source.datasetSnapshotFingerprint)) fail(409, "engine_run_dataset_changed");
  if ((current?.checkpointFingerprint ?? null) !== parent) fail(409, "engine_batch_checkpoint_conflict");
}

function snapshotFingerprint(snapshot: DatasetSnapshot) {
  // Both reads use the same bounded dataset loader and ordered JSONB projection.
  return digest(JSON.stringify(snapshot));
}

async function assertPinnedSource(client: PoolClient, workspaceId: string, source: EngineRunSource, evalSetRef?: EngineEvalSetStorageRef) {
  const snapshot = await loadCustomAwareDatasetSnapshot(client, workspaceId, source.datasetVersionId, fail);
  if (!snapshot || snapshotFingerprint(snapshot) !== source.datasetSnapshotFingerprint) fail(409, "engine_run_dataset_changed");
  if (evalSetRef) {
    const version = await readEngineEvalSetVersion(client, workspaceId, evalSetRef.setId, evalSetRef.versionId);
    if (!version || version.fingerprint !== evalSetRef.fingerprint) fail(409, "engine_eval_set_version_changed");
  }
}

export async function getWorkspaceEngineDataset(workspaceId: string, datasetVersionId: string) {
  if (!validIdentifier(workspaceId) || !validIdentifier(datasetVersionId)) fail(422, "engine_run_source_invalid");
  return withTransaction(async client => {
    await lockWorkspace(client, workspaceId);
    const snapshot = await loadCustomAwareDatasetSnapshot(client, workspaceId, datasetVersionId, fail);
    return snapshot ? { snapshot, fingerprint: snapshotFingerprint(snapshot) } : undefined;
  });
}

export function getWorkspaceEngineRun(workspaceId: string, runId: string) {
  if (!validIdentifier(workspaceId) || !UUID.test(runId)) fail(422, "engine_run_identity_invalid");
  return withTransaction(client => readStored(client, workspaceId, runId));
}

export function getWorkspaceEngineCheckpoint(workspaceId: string, runId: string) {
  if (!validIdentifier(workspaceId) || !UUID.test(runId)) fail(422, "engine_run_identity_invalid");
  return withTransaction(client => readCheckpoint(client, workspaceId, runId));
}

export async function saveWorkspaceEngineCheckpoint(workspaceId: string, runId: string, receipt: EngineCheckpointReceipt,
  parent: string | null, evalSetRef: EngineEvalSetStorageRef) {
  if (!validIdentifier(workspaceId) || !UUID.test(runId)) fail(422, "engine_run_identity_invalid");
  validateReceipt(receipt, receipt.checkpointJson);
  if (!SHA256.test(receipt.checkpointFingerprint) || receipt.checkpointFingerprint === parent) fail(409, "engine_batch_checkpoint_conflict");
  const { checkpoint, key } = storageIds(workspaceId, runId);
  const output = JSON.stringify({ ...receipt, checkpointSha256: checkpointDigest(receipt) });
  return withTransaction(async client => {
    await lockWorkspace(client, workspaceId);
    if (await readStored(client, workspaceId, runId)) fail(409, "engine_batch_checkpoint_conflict");
    const current = await readCheckpoint(client, workspaceId, runId);
    assertCheckpointParent(current, receipt, parent);
    await assertPinnedSource(client, workspaceId, receipt, evalSetRef);
    if (current) {
      await client.query(`update workflow_runs set output = $3::jsonb, attempts = attempts + 1, updated_at = clock_timestamp()
        where id = $1 and workspace_id = $2 and status = 'running'`, [checkpoint, workspaceId, output]);
    } else {
      await client.query(`insert into workflow_runs (id, workspace_id, workflow_id, subject_id, status, idempotency_key, output, attempts)
        values ($1, $2, $3, $4, 'running', $5, $6::jsonb, 1)`, [checkpoint, workspaceId, CHECKPOINT_PROFILE, runId, key, output]);
    }
    const saved = await readCheckpoint(client, workspaceId, runId);
    if (!saved || saved.checkpointSha256 !== checkpointDigest(receipt)) fail(409, "engine_run_storage_conflict");
  });
}

export async function saveWorkspaceEngineRun(scope: { workspaceId: string; actorId: string },
  runId: string, receipt: EngineRunReceipt & { systemSpanSources?: readonly WorkspaceSystemSpanSourcePin[] },
  evalSetRef?: EngineEvalSetStorageRef, parent: string | null = null) {
  const { workspaceId, actorId } = scope;
  if (!validIdentifier(workspaceId) || !validIdentifier(actorId) || !UUID.test(runId)) fail(422, "engine_run_identity_invalid");
  validateReceipt(receipt, receipt.artifactJson);
  const record: StoredEngineRun = {
    schemaVersion: ENGINE_RUN_PROFILE, workspaceId, runId, requestFingerprint: receipt.requestFingerprint,
    datasetVersionId: receipt.datasetVersionId, datasetSnapshotFingerprint: receipt.datasetSnapshotFingerprint,
    artifactJson: receipt.artifactJson, artifactSha256: digest(receipt.artifactJson)
  };
  const ids = storageIds(workspaceId, runId);
  try {
    return await withTransaction(async client => {
      await lockWorkspace(client, workspaceId);
      const saved = await readStored(client, workspaceId, runId);
      if (saved) {
        if (saved.requestFingerprint !== record.requestFingerprint) fail(409, "engine_run_request_conflict");
        return { artifactJson: saved.artifactJson, replayed: true };
      }
      const current = await readCheckpoint(client, workspaceId, runId);
      assertCheckpointParent(current, record, parent);
      await assertPinnedSource(client, workspaceId, record, evalSetRef);
      if (receipt.systemSpanSources) {
        await assertWorkspaceSystemSpanSources(client, workspaceId, record.datasetVersionId,
          record.datasetSnapshotFingerprint, receipt.systemSpanSources);
      }
      const fingerprint = planFingerprint(record);
      await client.query("insert into run_plans (id, workspace_id, resolved_plan, fingerprint) values ($1, $2, $3::jsonb, $4)",
        [ids.plan, workspaceId, JSON.stringify(record), fingerprint]);
      await client.query("insert into eval_runs (id, workspace_id, run_plan_id, status, idempotency_key) values ($1, $2, $3, 'completed', $4)",
        [ids.run, workspaceId, ids.plan, ids.key]);
      await client.query(`insert into audit_events (id, workspace_id, actor_user_id, action, resource_type, resource_id, metadata_hash, metadata)
        values ($1, $2, $3, 'engine.run.saved', 'engine_run', $4, $5, $6::jsonb)`,
        [`audit_${randomUUID()}`, workspaceId, actorId, ids.run, fingerprint,
          JSON.stringify({ runId, datasetVersionId: record.datasetVersionId, artifactSha256: record.artifactSha256 })]);
      if (current) {
        const settled = await client.query(`update workflow_runs set status = 'completed', output = null, attempts = attempts + 1,
          updated_at = clock_timestamp() where id = $1 and workspace_id = $2 and status = 'running' returning id`, [ids.checkpoint, workspaceId]);
        if (settled.rows.length !== 1) fail(409, "engine_run_storage_conflict");
      }
      const stored = await readStored(client, workspaceId, runId);
      if (!stored || stored.artifactJson !== record.artifactJson || stored.requestFingerprint !== record.requestFingerprint) {
        fail(409, "engine_run_storage_conflict");
      }
      return { artifactJson: stored.artifactJson, replayed: false };
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && ["23505", "40001", "40P01"].includes(String(error.code))) {
      fail(409, "engine_run_storage_conflict");
    }
    throw error;
  }
}
