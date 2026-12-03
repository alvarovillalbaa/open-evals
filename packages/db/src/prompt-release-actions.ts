import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { stableHash } from "@open-evals/core";
import type { PoolClient } from "pg";
import { ENGINE_SHA256, ENGINE_UUID, engineDigest as digest, engineStoreFail as fail } from "./engine-run-profile";
import { readPromptExperimentReleaseEvidence } from "./prompt-experiments";
import { withTransaction } from "./service";

type Scope = { workspaceId: string; actorId: string; projectId?: string };
type Context = Awaited<ReturnType<typeof readPromptExperimentReleaseEvidence>>;
type Action = "promote" | "rollback";
type ReleasePin = { releaseId: string; versionId: string; promptSha256: string };
type ReleaseAction = {
  schemaVersion: "workspace-prompt-release-action-v1"; action: Action; definitionId: string;
  reportFingerprint: string; planFingerprint: string; scopeType: Context["scopeType"]; scopeId: string; stage: "active";
  from: ReleasePin; to: ReleasePin; sourceRestorations: string; promotionRequestId: string | null; reason: string;
};
type Approval = { id: string; action: string; requesterId: string; status: "pending" | "approved" | "rejected";
  payload: ReleaseAction; fingerprint: string; decidedBy: string | null; decisionReason: string | null };
type ActiveRelease = ReleasePin & { active: boolean; previousReleaseId: string | null; versionStatus: string; restorations: string };
type Receipt = { approvalId: string; approvalFingerprint: string; action: Action; fromReleaseId: string; toReleaseId: string; fingerprint: string };
type RequestInput = { action: Action; reason: string; promotionRequestId: string | null };

const servable = ["offline_validated", "shadow", "canary", "active"];
const appliedEvent = "prompt_ab.release_applied";
const conflict = (error = "prompt_release_storage_conflict"): never => fail(409, error);
const approvalId = (context: Context, requestId: string) => `prompt_ab_approval_${digest(JSON.stringify([context.key, requestId]))}`;
const approvalAction = (action: Action) => `${action}_prompt_release`;

function releasePin(release: ActiveRelease): ReleasePin {
  return { releaseId: release.releaseId, versionId: release.versionId, promptSha256: release.promptSha256 };
}

async function readRelease(client: PoolClient, context: Context, releaseId: string | null) {
  const { rows } = await client.query<Omit<ActiveRelease, "promptSha256"> & { compiledText: string }>(`select r.id as "releaseId",
      r.prompt_version_id as "versionId", r.active, r.previous_release_id as "previousReleaseId", v.status as "versionStatus",
      v.compiled_text as "compiledText",
      (select count(*)::text from rollback_events e where e.restored_release_id = r.id) as restorations
    from prompt_releases r
    join prompt_versions v on v.id = r.prompt_version_id and v.prompt_definition_id = r.prompt_definition_id
    where r.prompt_definition_id = $1 and r.scope_type = $2 and r.scope_id = $3 and r.stage = 'active'
      and (($4::text is null and r.active) or r.id = $4) limit 2 for update of r, v`,
  [context.plan.definitionId, context.scopeType, context.scopeId, releaseId]);
  if (rows.length > 1) return conflict();
  const row = rows[0];
  if (!row) return undefined;
  const { compiledText, ...release } = row;
  return { ...release, promptSha256: digest(compiledText) };
}

async function checkVersion(client: PoolClient, context: Context, pin: ReleasePin) {
  const { rows: [row] } = await client.query<{ compiledText: string; status: string }>(`select compiled_text as "compiledText", status
    from prompt_versions where id = $1 and prompt_definition_id = $2 for update`, [pin.versionId, context.plan.definitionId]);
  if (!row || digest(row.compiledText) !== pin.promptSha256 || (row.status !== "draft" && !servable.includes(row.status))) {
    return conflict("prompt_release_version_conflict");
  }
  return row.status;
}

function sameVersion(pin: ReleasePin, arm: Context["plan"]["baseline"]) {
  return pin.versionId === arm.versionId && pin.promptSha256 === arm.promptSha256;
}

function checkAction(context: Context, value: ReleaseAction) {
  if (value?.schemaVersion !== "workspace-prompt-release-action-v1" || !["promote", "rollback"].includes(value.action) ||
      value.definitionId !== context.plan.definitionId || value.reportFingerprint !== context.reportFingerprint ||
      value.planFingerprint !== context.plan.fingerprint || value.scopeType !== context.scopeType || value.scopeId !== context.scopeId ||
      value.stage !== "active" || !value.from?.releaseId || !value.to?.releaseId || value.from.releaseId === value.to.releaseId ||
      typeof value.sourceRestorations !== "string" || !/^(?:0|[1-9][0-9]{0,18})$/.test(value.sourceRestorations) ||
      typeof value.reason !== "string" || !value.reason.trim() || Buffer.byteLength(value.reason) > 2048) return conflict();
  const { from, to, action, promotionRequestId } = value;
  if (action === "promote" ? (promotionRequestId !== null || !sameVersion(from, context.plan.baseline) || !sameVersion(to, context.plan.candidate)) :
    (typeof promotionRequestId !== "string" || !ENGINE_UUID.test(promotionRequestId) || !sameVersion(from, context.plan.candidate) || !sameVersion(to, context.plan.baseline))) {
    return conflict();
  }
}

async function readApproval(client: PoolClient, scope: Scope, context: Context, requestId: string) {
  const { rows: [approval] } = await client.query<Approval>(`select id, action, requester_id as "requesterId", status,
       payload_preview as payload, payload_hash as fingerprint, decided_by as "decidedBy", decision_reason as "decisionReason"
    from approval_requests where workspace_id = $1 and id = $2 for update`, [scope.workspaceId, approvalId(context, requestId)]);
  if (approval) {
    checkAction(context, approval.payload);
    if (approval.action !== approvalAction(approval.payload.action) || !ENGINE_SHA256.test(approval.fingerprint) ||
        approval.fingerprint !== stableHash(approval.payload, 64) || !["pending", "approved", "rejected"].includes(approval.status) ||
        (approval.status !== "pending" && (!approval.decidedBy || !approval.decisionReason))) return conflict();
  }
  return approval;
}

async function readReceipt(client: PoolClient, context: Context, approval: Approval) {
  const { rows: [row] } = await client.query<{ payload: Receipt }>(`select payload from workflow_events
    where workflow_run_id = $1 and event_type = $2 and id = $3`, [context.workflow, appliedEvent, `${approval.id}_applied`]);
  if (!row) return null;
  const value = row.payload;
  const body = { approvalId: approval.id, approvalFingerprint: approval.fingerprint, action: approval.payload.action,
    fromReleaseId: approval.payload.from.releaseId, toReleaseId: approval.payload.to.releaseId };
  if (approval.status !== "approved" || !isDeepStrictEqual(value, { ...body, fingerprint: stableHash(body, 64) })) return conflict();
  return value;
}

async function audit(client: PoolClient, scope: Scope, approval: Approval, action: string) {
  await client.query(`insert into audit_events (id, workspace_id, actor_user_id, action, resource_type, resource_id, metadata_hash)
    values ($1, $2, $3, $4, 'approval_request', $5, $6)`,
  [`audit_${randomUUID()}`, scope.workspaceId, scope.actorId, `prompt_release.${action}`, approval.id, approval.fingerprint]);
}

async function lockDefinition(client: PoolClient, scope: Scope, context: Context) {
  const { rows: [definition] } = await client.query<{ targetId: string | null }>(`select target_id as "targetId"
    from prompt_definitions where id = $1 and workspace_id = $2 for update`, [context.plan.definitionId, scope.workspaceId]);
  if (!definition) return conflict("prompt_release_scope_conflict");
  const projectId = context.scopeType === "project" ? context.scopeId : null;
  if (definition.targetId === null) {
    if (projectId !== null) return conflict("prompt_release_scope_conflict");
    return;
  }
  const { rows } = await client.query(`select t.id from targets t where t.id = $1 and t.workspace_id = $2
    and t.project_id is not distinct from $3::text and
    (t.project_id is null or exists (select 1 from projects p where p.id = t.project_id and p.workspace_id = $2))
    for share of t`, [definition.targetId, scope.workspaceId, projectId]);
  if (rows.length !== 1) return conflict("prompt_release_scope_conflict");
}

export function getPromptReleaseAction(scope: Scope, experimentId: string, reportFingerprint: string, requestId: string) {
  return withTransaction(async client => {
    const context = await readPromptExperimentReleaseEvidence(client, scope, experimentId, reportFingerprint);
    await lockDefinition(client, scope, context);
    const approval = await readApproval(client, scope, context, requestId) ?? fail(404, "prompt_release_request_not_found");
    return { approval, receipt: await readReceipt(client, context, approval) };
  });
}

export function requestPromptReleaseAction(scope: Scope, experimentId: string, reportFingerprint: string, requestId: string, input: RequestInput) {
  return withTransaction(async client => {
    const context = await readPromptExperimentReleaseEvidence(client, scope, experimentId, reportFingerprint);
    await lockDefinition(client, scope, context);
    const existing = await readApproval(client, scope, context, requestId);
    if (existing) {
      const { action, reason, promotionRequestId } = existing.payload;
      if (existing.requesterId !== scope.actorId || !isDeepStrictEqual({ action, reason, promotionRequestId }, input)) return conflict("prompt_release_request_conflict");
      return { approval: existing, replayed: true };
    }
    const active = await readRelease(client, context, null);
    if (!active || !servable.includes(active.versionStatus)) return conflict("prompt_release_active_baseline_required");
    const from = releasePin(active);
    let to: ReleasePin;
    if (input.action === "promote") {
      if (!sameVersion(from, context.plan.baseline)) return conflict("prompt_release_active_baseline_required");
      to = { releaseId: `prompt_ab_release_${digest(approvalId(context, requestId))}`, ...context.plan.candidate };
      await checkVersion(client, context, to);
    } else {
      const previous = input.promotionRequestId && await readApproval(client, scope, context, input.promotionRequestId);
      if (!previous || previous.payload.action !== "promote" || !await readReceipt(client, context, previous) ||
          !isDeepStrictEqual(previous.payload.to, from) || active.previousReleaseId !== previous.payload.from.releaseId) {
        return conflict("prompt_release_rollback_source_conflict");
      }
      to = previous.payload.from;
      const restore = await readRelease(client, context, to.releaseId);
      if (!restore || restore.active || !servable.includes(restore.versionStatus) || !isDeepStrictEqual(releasePin(restore), to)) {
        return conflict("prompt_release_rollback_target_conflict");
      }
    }
    const payload: ReleaseAction = { schemaVersion: "workspace-prompt-release-action-v1", ...input, definitionId: context.plan.definitionId,
      reportFingerprint, planFingerprint: context.plan.fingerprint, scopeType: context.scopeType, scopeId: context.scopeId, stage: "active",
      from, to, sourceRestorations: active.restorations };
    checkAction(context, payload);
    const approval: Approval = { id: approvalId(context, requestId), action: approvalAction(input.action), requesterId: scope.actorId,
      status: "pending", payload, fingerprint: stableHash(payload, 64), decidedBy: null, decisionReason: null };
    await client.query(`insert into approval_requests (id, workspace_id, action, requester_id, status, risk, summary, payload_hash, payload_preview)
      values ($1, $2, $3, $4, 'pending', 'high', $5, $6, $7::jsonb)`, [approval.id, scope.workspaceId, approval.action,
      scope.actorId, input.action === "promote" ? "Promote the workspace A/B candidate" : "Restore the prior prompt release",
      approval.fingerprint, JSON.stringify(payload)]);
    await audit(client, scope, approval, "requested");
    return { approval, replayed: false };
  });
}

export function decidePromptReleaseAction(scope: Scope, experimentId: string, reportFingerprint: string, requestId: string,
  fingerprint: string, status: "approved" | "rejected", reason: string) {
  return withTransaction(async client => {
    const context = await readPromptExperimentReleaseEvidence(client, scope, experimentId, reportFingerprint);
    await lockDefinition(client, scope, context);
    const approval = await readApproval(client, scope, context, requestId) ?? fail(404, "prompt_release_request_not_found");
    if (approval.fingerprint !== fingerprint) return conflict("prompt_release_approval_conflict");
    if (approval.status === status && approval.decidedBy === scope.actorId && approval.decisionReason === reason) return approval;
    if (approval.status !== "pending") return conflict("prompt_release_approval_conflict");
    const { rows } = await client.query(`update approval_requests set status = $2, decided_by = $3, decision_reason = $4,
      decided_at = clock_timestamp() where id = $1 and workspace_id = $5 and status = 'pending' returning id`,
    [approval.id, status, scope.actorId, reason, scope.workspaceId]);
    if (rows.length !== 1) return conflict("prompt_release_approval_conflict");
    await audit(client, scope, approval, status);
    return { ...approval, status, decidedBy: scope.actorId, decisionReason: reason };
  });
}

export function applyPromptReleaseAction(scope: Scope, experimentId: string, reportFingerprint: string, requestId: string, fingerprint: string) {
  return withTransaction(async client => {
    const context = await readPromptExperimentReleaseEvidence(client, scope, experimentId, reportFingerprint);
    await lockDefinition(client, scope, context);
    const approval = await readApproval(client, scope, context, requestId) ?? fail(404, "prompt_release_request_not_found");
    if (approval.fingerprint !== fingerprint || approval.status !== "approved") return conflict("prompt_release_approval_required");
    const previous = await readReceipt(client, context, approval);
    if (previous) return { receipt: previous, replayed: true };
    const { from, to, action, reason, sourceRestorations } = approval.payload;
    const active = await readRelease(client, context, null);
    if (!active || !servable.includes(active.versionStatus) || !isDeepStrictEqual(releasePin(active), from) || active.restorations !== sourceRestorations) {
      return conflict("prompt_release_active_changed");
    }
    const targetStatus = await checkVersion(client, context, to);
    if (action === "rollback") {
      const restore = await readRelease(client, context, to.releaseId);
      if (!restore || restore.active || active.previousReleaseId !== to.releaseId || !servable.includes(targetStatus) ||
          !isDeepStrictEqual(releasePin(restore), to)) return conflict("prompt_release_rollback_target_conflict");
    }
    const removed = await client.query("update prompt_releases set active = false where id = $1 and active returning id", [from.releaseId]);
    if (removed.rows.length !== 1) return conflict("prompt_release_active_changed");
    if (action === "promote") {
      if (targetStatus === "draft") {
        const validated = await client.query("update prompt_versions set status = 'offline_validated' where id = $1 and status = 'draft' returning id", [to.versionId]);
        if (validated.rows.length !== 1) return conflict("prompt_release_version_conflict");
      }
      await client.query(`insert into prompt_releases (id, prompt_definition_id, prompt_version_id, scope_type, scope_id, stage, active, previous_release_id)
        values ($1, $2, $3, $4, $5, 'active', true, $6)`,
      [to.releaseId, context.plan.definitionId, to.versionId, context.scopeType, context.scopeId, from.releaseId]);
    } else {
      const restored = await client.query("update prompt_releases set active = true where id = $1 and not active returning id", [to.releaseId]);
      if (restored.rows.length !== 1) return conflict("prompt_release_rollback_target_conflict");
      await client.query(`insert into rollback_events (id, prompt_release_id, restored_release_id, reason) values ($1, $2, $3, $4)`,
        [`${approval.id}_rollback`, from.releaseId, to.releaseId, reason]);
    }
    const body = { approvalId: approval.id, approvalFingerprint: approval.fingerprint, action, fromReleaseId: from.releaseId, toReleaseId: to.releaseId };
    const receipt: Receipt = { ...body, fingerprint: stableHash(body, 64) };
    await client.query(`insert into workflow_events (id, workflow_run_id, event_type, payload) values ($1, $2, $3, $4::jsonb)`,
      [`${approval.id}_applied`, context.workflow, appliedEvent, JSON.stringify(receipt)]);
    await audit(client, scope, approval, "applied");
    return { receipt, replayed: false };
  });
}
