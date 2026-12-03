import { isSystemStudyIdentity, readWorkspaceExecutionRow, stableHash, stableStringify, WORKSPACE_SYSTEM_STUDY_BYTES, WORKSPACE_SYSTEM_STUDY_STEP_BYTES,
  type readWorkspaceSystemStudyImport, type WorkspaceSystemStudyEvidence } from "@open-evals/core";
import type { PoolClient } from "pg";
import { loadCustomAwareDatasetSnapshot } from "./custom-datasets";
import { ENGINE_SHA256 as SHA256, ENGINE_UUID as UUID, engineDigest as digest, engineStoreFail as fail,
  lockEngineWorkspace, validEngineIdentifier } from "./engine-run-profile";
import { withTransaction } from "./service";
import { workspaceBoundRunStore } from "./workspace-campaign-runs";

type StudyStep = { executionId: string; studyId: string; index: number; contextFingerprint: string; checkpointFingerprint: string | null };

export const { claim: claimWorkspaceSystemStudyStep, settle: settleWorkspaceSystemStudyStep, get: getWorkspaceSystemStudyStep,
  recover: recoverWorkspaceSystemStudyStep } =
  workspaceBoundRunStore<StudyStep>("system_study_step", WORKSPACE_SYSTEM_STUDY_STEP_BYTES, request => ({
    id: request.studyId, pin: digest(JSON.stringify([request.index, request.contextFingerprint, request.checkpointFingerprint])), request,
  }));

const profile = "workspace-system-study-import-v1";
const identity = (workspaceId: string, studyId: string) => "workspace_system_study_" + digest(JSON.stringify([workspaceId, studyId]));
const conflict = () => fail(409, "system_study_storage_conflict");

type Import = ReturnType<typeof readWorkspaceSystemStudyImport>;
interface StoredStudy extends WorkspaceSystemStudyEvidence {
  datasetVersionId: string;
  snapshotFingerprint: string;
  rows: Import["rows"];
  fingerprint: string;
}

function studyFingerprint(workspaceId: string, studyId: string, saved: Omit<StoredStudy, "fingerprint">) {
  return stableHash([profile, workspaceId, studyId, saved.datasetVersionId, saved.snapshotFingerprint, saved.rows,
    saved.systemId, saved.planFingerprint, saved.recordFingerprint, saved.decision, saved.artifactSha256], 64);
}

function checkScope(workspaceId: string, studyId: string) {
  if (!validEngineIdentifier(workspaceId) || !UUID.test(studyId)) fail(422, "system_study_identity_invalid");
}

async function readStudy(client: PoolClient, workspaceId: string, studyId: string) {
  const { rows: [row] } = await client.query<{ status: string; subject_id: string; idempotency_key: string; saved: StoredStudy | null }>(
    `select status, subject_id, idempotency_key, case when octet_length(output::text) <= $4 then output end as saved
     from workflow_runs where id = $1 and workspace_id = $2 and workflow_id = $3`,
    [identity(workspaceId, studyId), workspaceId, profile, 2 * WORKSPACE_SYSTEM_STUDY_BYTES + 32 * 1024]);
  if (!row) return undefined;
  const { saved } = row;
  if (!saved || row.status !== "completed" || row.idempotency_key !== studyId || row.subject_id !== saved.datasetVersionId ||
      !isSystemStudyIdentity(saved.datasetVersionId) || !isSystemStudyIdentity(saved.systemId) ||
      !SHA256.test(saved.planFingerprint) || !SHA256.test(saved.recordFingerprint) || !SHA256.test(saved.snapshotFingerprint) ||
      !["pass", "fail"].includes(saved.decision) || !Array.isArray(saved.rows) || !saved.rows.length || saved.rows.length > 32 ||
      saved.rows.some(entry => !entry || !isSystemStudyIdentity(entry.caseId) || !isSystemStudyIdentity(entry.rowId)) ||
      typeof saved.evidenceJson !== "string" || !saved.evidenceJson.length || Buffer.byteLength(saved.evidenceJson) > WORKSPACE_SYSTEM_STUDY_BYTES ||
      saved.artifactSha256 !== digest(saved.evidenceJson) || saved.fingerprint !== studyFingerprint(workspaceId, studyId, saved)) return conflict();
  return saved;
}

export function getWorkspaceSystemStudy(workspaceId: string, studyId: string) {
  checkScope(workspaceId, studyId);
  return withTransaction(client => readStudy(client, workspaceId, studyId));
}

type ListedStudy = { studyId: string; datasetVersionId: string; systemId: string; decision: "pass" | "fail"; createdAt: string | Date };
const studyPageSize = 20;

export function listWorkspaceSystemStudies(workspaceId: string, before?: string) {
  if (!validEngineIdentifier(workspaceId) || (before !== undefined && !UUID.test(before))) fail(422, "system_study_cursor_invalid");
  return withTransaction(async client => {
    const { rows } = await client.query<ListedStudy>(`with cursor as (
       select created_at, idempotency_key from workflow_runs
       where workspace_id = $1 and workflow_id = $2 and status = 'completed' and idempotency_key = $3
     ) select left(w.idempotency_key, 37) as "studyId", left(w.subject_id, 129) as "datasetVersionId",
       left(w.output->>'systemId', 129) as "systemId", left(w.output->>'decision', 5) as decision, w.created_at as "createdAt"
     from workflow_runs w left join cursor c on true
     where w.workspace_id = $1 and w.workflow_id = $2 and w.status = 'completed'
       and ($3::text is null or (w.created_at, w.idempotency_key) < (c.created_at, c.idempotency_key))
     order by w.created_at desc, w.idempotency_key desc limit $4`, [workspaceId, profile, before ?? null, studyPageSize + 1]);
    const studies = rows.slice(0, studyPageSize).map(row => {
      const created = new Date(row.createdAt);
      if (!UUID.test(row.studyId) || !isSystemStudyIdentity(row.systemId) || !isSystemStudyIdentity(row.datasetVersionId) ||
          !["pass", "fail"].includes(row.decision) || !Number.isFinite(created.getTime())) return conflict();
      return { ...row, createdAt: created.toISOString() };
    });
    return { studies, nextBefore: rows.length > studyPageSize ? studies.at(-1)?.studyId : undefined };
  });
}

export function saveWorkspaceSystemStudy(scope: { workspaceId: string; actorId: string }, studyId: string, submission: Import,
  finalization?: { expectedDatasetFingerprint: string; terminalFingerprint: string }) {
  const { workspaceId, actorId } = scope;
  checkScope(workspaceId, studyId);
  if (!validEngineIdentifier(actorId)) return fail(422, "system_study_identity_invalid");
  if (workspaceId !== submission.workspaceId) return fail(403, "system_study_workspace_mismatch");
  return withTransaction(async client => {
    await lockEngineWorkspace(client, workspaceId);
    const { datasetVersionId, rows, evidence, cases } = submission;
    const snapshot = await loadCustomAwareDatasetSnapshot(client, workspaceId, datasetVersionId, fail);
    if (!snapshot) return fail(404, "system_study_dataset_not_found");
    if (finalization && finalization.expectedDatasetFingerprint !== digest(JSON.stringify(snapshot))) {
      return fail(409, "system_study_dataset_changed");
    }
    for (const [index, { rowId }] of rows.entries()) {
      const input = readWorkspaceExecutionRow({ datasetVersionId, rowId }, snapshot, "system");
      if (stableStringify(input) !== stableStringify(cases[index].input)) return fail(409, "system_study_input_mismatch");
    }
    const staged = { ...evidence, datasetVersionId, rows, snapshotFingerprint: stableHash(snapshot, 64) };
    const fingerprint = studyFingerprint(workspaceId, studyId, staged);
    const existing = await readStudy(client, workspaceId, studyId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) return conflict();
      return { created: false, record: existing };
    }
    const id = identity(workspaceId, studyId);
    await client.query(`insert into workflow_runs (id, workspace_id, workflow_id, subject_id, status, idempotency_key, output)
      values ($1, $2, $3, $4, 'completed', $5, $6::jsonb)`,
    [id, workspaceId, profile, datasetVersionId, studyId, JSON.stringify({ ...staged, fingerprint })]);
    const { systemId, planFingerprint, recordFingerprint, artifactSha256, decision } = evidence;
    const event = finalization ? "finalized" : "imported";
    await client.query(`insert into audit_events
      (id, workspace_id, actor_user_id, action, resource_type, resource_id, metadata_hash, metadata)
      values ($1, $2, $3, $4, 'system_study', $5, $6, $7::jsonb)`,
    [id + "_" + event, workspaceId, actorId, "system_study." + event, id, fingerprint,
      JSON.stringify({ studyId, datasetVersionId, systemId, planFingerprint, recordFingerprint, artifactSha256, decision,
        ...(finalization ? { terminalFingerprint: finalization.terminalFingerprint } : {}) })]);
    const record = await readStudy(client, workspaceId, studyId);
    if (record?.fingerprint !== fingerprint) return conflict();
    return { created: true, record };
  });
}
