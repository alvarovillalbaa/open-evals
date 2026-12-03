import { isJudgeFallbackFingerprint, readWorkspaceJudgeFallbackReceipt,
  type WorkspaceJudgeFallbackReceipt } from "@open-evals/core";
import type { PoolClient } from "pg";
import { engineDigest, engineStoreFail as fail, lockEngineWorkspace, validEngineIdentifier } from "./engine-run-profile";
import { withTransaction } from "./service";

const profile = "workspace-judge-fallback-receipt-v1";
const conflict = () => fail(409, "judge_fallback_receipt_conflict");
const key = (workspaceId: string, resultFingerprint: string) =>
  "workspace_judge_fallback_" + engineDigest(JSON.stringify([workspaceId, resultFingerprint]));
const fingerprint = (workspaceId: string, receipt: WorkspaceJudgeFallbackReceipt) =>
  engineDigest(JSON.stringify([profile, workspaceId, receipt]));

async function read(client: PoolClient, workspaceId: string, resultFingerprint: string) {
  const { rows: [row] } = await client.query<{ status: string; subject: string; idempotencyKey: string;
    output: { receipt: unknown; fingerprint: string } | null }>(
    'select status, subject_id as subject, idempotency_key as "idempotencyKey", ' +
      "case when octet_length(output::text) <= 4096 then output end as output " +
      "from workflow_runs where id = $1 and workspace_id = $2 and workflow_id = $3",
    [key(workspaceId, resultFingerprint), workspaceId, profile]);
  if (!row) return undefined;
  const receipt = readWorkspaceJudgeFallbackReceipt(row.output?.receipt);
  if (!receipt || !row.output || Object.keys(row.output).length !== 2 || row.status !== "completed" ||
      row.subject !== resultFingerprint || row.idempotencyKey !== resultFingerprint ||
      receipt.resultFingerprint !== resultFingerprint || row.output.fingerprint !== fingerprint(workspaceId, receipt)) {
    return conflict();
  }
  return receipt;
}

export async function getWorkspaceJudgeFallbackReceipt(workspaceId: string, resultFingerprint: string) {
  if (!validEngineIdentifier(workspaceId) || !isJudgeFallbackFingerprint(resultFingerprint)) return undefined;
  return withTransaction(client => read(client, workspaceId, resultFingerprint));
}

export function saveWorkspaceJudgeFallbackReceipt(scope: { workspaceId: string; actorId: string },
  supplied: WorkspaceJudgeFallbackReceipt) {
  const { workspaceId, actorId } = scope;
  const receipt = readWorkspaceJudgeFallbackReceipt(supplied);
  if (!receipt || !validEngineIdentifier(workspaceId) || !validEngineIdentifier(actorId)) {
    return fail(422, "judge_fallback_receipt_invalid");
  }
  const { resultFingerprint } = receipt;
  const id = key(workspaceId, resultFingerprint);
  const pin = fingerprint(workspaceId, receipt);
  return withTransaction(async client => {
    await lockEngineWorkspace(client, workspaceId);
    const stored = await read(client, workspaceId, resultFingerprint);
    if (stored) {
      if (fingerprint(workspaceId, stored) !== pin) return conflict();
      return { created: false, receipt: stored };
    }
    await client.query(
      "insert into workflow_runs (id, workspace_id, workflow_id, subject_id, status, idempotency_key, output) " +
        "values ($1, $2, $3, $4, 'completed', $4, $5::jsonb)",
      [id, workspaceId, profile, resultFingerprint, JSON.stringify({ receipt, fingerprint: pin })]);
    await client.query(
      "insert into audit_events (id, workspace_id, actor_user_id, action, resource_type, resource_id, metadata_hash, metadata) " +
        "values ($1, $2, $3, 'judge.fallback.verified', 'judge_fallback_receipt', $4, $5, $6::jsonb)",
      [id + "_verified", workspaceId, actorId, id, pin, JSON.stringify({ resultFingerprint, decision: receipt.decision })]);
    const saved = await read(client, workspaceId, resultFingerprint);
    if (!saved || fingerprint(workspaceId, saved) !== pin) return conflict();
    return { created: true, receipt: saved };
  });
}
