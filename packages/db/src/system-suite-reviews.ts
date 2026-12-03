import { readWorkspaceSuiteReviewEvidence, stableStringify, WORKSPACE_SYSTEM_ARCHIVE_BYTES,
  type WorkspaceSuiteReviewEvidence } from "@open-evals/core";
import type { PoolClient } from "pg";
import { ENGINE_SHA256, ENGINE_UUID, engineDigest as digest, engineStoreFail as fail,
  lockEngineWorkspace, validEngineIdentifier } from "./engine-run-profile";
import { withTransaction } from "./service";

type Scope = { workspaceId: string; actorId: string };
const profile = "workspace-system-suite-review-v1";
const recordBytes = WORKSPACE_SYSTEM_ARCHIVE_BYTES + 16 * 1024;
const conflict = () => fail(409, "system_suite_review_storage_conflict");

function reviewKey({ workspaceId, actorId }: Scope, reviewId: string) {
  if (!validEngineIdentifier(workspaceId) || !validEngineIdentifier(actorId) || !ENGINE_UUID.test(reviewId)) {
    return fail(422, "system_suite_review_identity_invalid");
  }
  return digest(JSON.stringify([profile, workspaceId, actorId, reviewId]));
}

async function read(client: PoolClient, scope: Scope, reviewId: string, key: string) {
  const { rows: [row] } = await client.query<{ record: { recordJson: string; requestFingerprint: string; fingerprint: string } | null }>(
    `select case when octet_length(output::text) <= $6 then output end as record
     from workflow_runs where workspace_id = $1 and id = $2 and workflow_id = $3
       and subject_id = $4 and idempotency_key = $5 and status = 'completed'`,
    [scope.workspaceId, "workspace_system_suite_review_" + key, profile, scope.actorId, key, 2 * recordBytes + 4096]);
  if (!row) return undefined;
  const { record } = row;
  if (!record || typeof record.recordJson !== "string" || Buffer.byteLength(record.recordJson) > recordBytes ||
      !ENGINE_SHA256.test(record.requestFingerprint) ||
      digest(JSON.stringify([key, record.requestFingerprint, record.recordJson])) !== record.fingerprint) return conflict();
  try {
    const evidence = readWorkspaceSuiteReviewEvidence(JSON.parse(record.recordJson));
    if (evidence.reviewId !== reviewId || evidence.review.review.reviewerId !== scope.actorId) return conflict();
    return { evidence, requestFingerprint: record.requestFingerprint, fingerprint: record.fingerprint };
  } catch { return conflict(); }
}

export function getWorkspaceSuiteReview(scope: Scope, reviewId: string) {
  const key = reviewKey(scope, reviewId);
  return withTransaction(client => read(client, scope, reviewId, key));
}

export function saveWorkspaceSuiteReview(scope: Scope, evidence: WorkspaceSuiteReviewEvidence, requestFingerprint: string) {
  const { reviewId, review } = readWorkspaceSuiteReviewEvidence(evidence);
  const key = reviewKey(scope, reviewId);
  if (review.review.reviewerId !== scope.actorId || !ENGINE_SHA256.test(requestFingerprint)) {
    return fail(422, "system_suite_review_identity_invalid");
  }
  const recordJson = stableStringify(evidence);
  if (Buffer.byteLength(recordJson) > recordBytes) return fail(413, "system_suite_review_too_large");
  const fingerprint = digest(JSON.stringify([key, requestFingerprint, recordJson]));
  return withTransaction(async client => {
    await lockEngineWorkspace(client, scope.workspaceId);
    const existing = await read(client, scope, reviewId, key);
    if (existing) return existing.fingerprint === fingerprint ? { created: false, ...existing } : conflict();
    const id = "workspace_system_suite_review_" + key;
    await client.query(
      `insert into workflow_runs (id, workspace_id, workflow_id, subject_id, status, idempotency_key, output)
       values ($1, $2, $3, $4, 'completed', $5, $6::jsonb)`,
      [id, scope.workspaceId, profile, scope.actorId, key, JSON.stringify({ recordJson, requestFingerprint, fingerprint })]);
    await client.query(
      `insert into audit_events (id, workspace_id, actor_user_id, action, resource_type, resource_id, metadata_hash, metadata)
       values ($1, $2, $3, 'system_suite.reviewed', 'system_suite_review', $4, $5, $6::jsonb)`,
      [id + "_recorded", scope.workspaceId, scope.actorId, id, fingerprint, JSON.stringify({
        reviewId, comparisonRecordFingerprint: review.comparisonRecordFingerprint, reviewFingerprint: review.fingerprint,
      })]);
    const saved = await read(client, scope, reviewId, key);
    return saved?.fingerprint === fingerprint ? { created: true, ...saved } : conflict();
  });
}
