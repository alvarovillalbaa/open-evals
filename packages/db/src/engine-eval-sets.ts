import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import {
  ENGINE_SET_PREFIX, ENGINE_SET_PROFILE, ENGINE_SET_VERSION_PREFIX, ENGINE_SHA256, ENGINE_UUID,
  engineDigest, engineStoreFail, lockEngineWorkspace, validEngineIdentifier
} from "./engine-run-profile";
import { withTransaction } from "./service";

const DEFINITION_LIMIT = 1_100_000;

export interface EngineEvalSetStorageRef {
  setId: string;
  versionId: string;
  fingerprint: string;
}

interface EngineEvalSetBody {
  setId: string;
  versionId: string;
  expectedVersionId: string | null;
  name: string;
  requestFingerprint: string;
  definitionJson: string;
}

interface EngineEvalSetEnvelope extends EngineEvalSetBody {
  schemaVersion: typeof ENGINE_SET_PROFILE;
  workspaceId: string;
  version: number;
}

function storageIds(workspaceId: string, setId: string, versionId?: string) {
  return { set: ENGINE_SET_PREFIX + engineDigest(JSON.stringify([workspaceId, setId])),
    version: versionId === undefined ? null : ENGINE_SET_VERSION_PREFIX + engineDigest(JSON.stringify([workspaceId, setId, versionId])) };
}

function conflict(): never {
  return engineStoreFail(409, "engine_eval_set_storage_conflict");
}

function fingerprint(record: EngineEvalSetEnvelope) {
  return engineDigest(JSON.stringify([record.schemaVersion, record.workspaceId, record.setId,
    record.versionId, record.expectedVersionId, record.version, record.name,
    record.requestFingerprint, engineDigest(record.definitionJson)]));
}

function validBody(value: EngineEvalSetBody) {
  return ENGINE_UUID.test(value.setId) && ENGINE_UUID.test(value.versionId)
    && (value.expectedVersionId === null || ENGINE_UUID.test(value.expectedVersionId) && value.expectedVersionId !== value.versionId)
    && validEngineIdentifier(value.name) && typeof value.requestFingerprint === "string"
    && ENGINE_SHA256.test(value.requestFingerprint) && typeof value.definitionJson === "string"
    && !value.definitionJson.includes("\0") && Buffer.byteLength(value.definitionJson) <= DEFINITION_LIMIT;
}

export async function readEngineEvalSetVersion(client: PoolClient, workspaceId: string, setId: string, versionId?: string) {
  const ids = storageIds(workspaceId, setId, versionId);
  const selected = (await client.query<{ id: string; version: number; fingerprint: string; record: EngineEvalSetEnvelope | null }>(
    `select v.id, v.version, v.fingerprint,
      case when octet_length(v.contract::text) <= $4 then v.contract else null end as record
      from eval_sets s join eval_set_versions v on v.eval_set_id=s.id
      where s.workspace_id=$1 and s.id=$2 and ($3::text is null or v.id=$3)
      order by v.version desc limit 1 for share of s,v`, [workspaceId, ids.set, ids.version, 2 * DEFINITION_LIMIT + 4096])).rows[0];
  if (!selected) return undefined;
  const row = selected.record;
  if (!row || row.schemaVersion !== ENGINE_SET_PROFILE || row.workspaceId !== workspaceId || row.setId !== setId
    || (versionId !== undefined && row.versionId !== versionId) || storageIds(workspaceId, setId, row.versionId).version !== selected.id
    || !validBody(row) || !Number.isInteger(row.version) || row.version < 1 || row.version !== selected.version
    || (row.version === 1) !== (row.expectedVersionId === null)
    || fingerprint(row) !== selected.fingerprint) return conflict();
  return { ...row, fingerprint: selected.fingerprint };
}

export function getWorkspaceEngineEvalSetVersion(workspaceId: string, setId: string, versionId?: string) {
  if (!validEngineIdentifier(workspaceId) || !ENGINE_UUID.test(setId) || versionId !== undefined && !ENGINE_UUID.test(versionId)) {
    engineStoreFail(422, "engine_eval_set_identity_invalid");
  }
  return withTransaction(client => readEngineEvalSetVersion(client, workspaceId, setId, versionId));
}

export async function saveWorkspaceEngineEvalSet(scope: { workspaceId: string; actorId: string }, body: EngineEvalSetBody) {
  const { workspaceId, actorId } = scope;
  const { setId, versionId, expectedVersionId, name } = body;
  if (!validEngineIdentifier(workspaceId) || !validEngineIdentifier(actorId) || !validBody(body)) {
    engineStoreFail(422, "engine_eval_set_identity_invalid");
  }
  try {
    return await withTransaction(async client => {
      await lockEngineWorkspace(client, workspaceId);
      const prior = await readEngineEvalSetVersion(client, workspaceId, setId, versionId);
      if (prior) {
        if (prior.requestFingerprint !== body.requestFingerprint) engineStoreFail(409, "engine_eval_set_request_conflict");
        return { record: prior, replayed: true };
      }
      const head = await readEngineEvalSetVersion(client, workspaceId, setId);
      if ((head?.versionId ?? null) !== expectedVersionId) engineStoreFail(409, "engine_eval_set_head_changed");
      const ids = storageIds(workspaceId, setId, versionId);
      if (!head) {
        await client.query("insert into eval_sets(id, workspace_id, name) values ($1,$2,$3)", [ids.set, workspaceId, name]);
      } else if (head.name !== name) {
        await client.query("update eval_sets set name=$3 where id=$1 and workspace_id=$2", [ids.set, workspaceId, name]);
      }
      const envelope: EngineEvalSetEnvelope = { ...body, schemaVersion: ENGINE_SET_PROFILE, workspaceId, version: (head?.version ?? 0) + 1 };
      const checksum = fingerprint(envelope);
      await client.query("insert into eval_set_versions(id,eval_set_id,version,contract,fingerprint) values($1,$2,$3,$4::jsonb,$5)",
        [ids.version, ids.set, envelope.version, JSON.stringify(envelope), checksum]);
      await client.query(`insert into audit_events (id,workspace_id,actor_user_id,action,resource_type,resource_id,metadata_hash,metadata)
        values ($1,$2,$3,'engine.eval_set.version.saved','engine_eval_set_version',$4,$5,$6::jsonb)`,
        [`audit_${randomUUID()}`,workspaceId,actorId,ids.version,checksum,JSON.stringify({ setId, versionId, expectedVersionId })]);
      const record = await readEngineEvalSetVersion(client, workspaceId, setId, versionId);
      if (record?.fingerprint !== checksum) return conflict();
      return { record, replayed: false };
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && ["23505", "40001", "40P01"].includes(String(error.code))) return conflict();
    throw error;
  }
}
