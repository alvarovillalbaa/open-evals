import { randomUUID } from "node:crypto";
import type { WorkspaceCampaignRun } from "@open-evals/core";
import type { PoolClient } from "pg";
import {
  ENGINE_SHA256, ENGINE_UUID, engineDigest as digest, engineStoreFail as fail, lockEngineWorkspace, validEngineIdentifier,
} from "./engine-run-profile";
import { withTransaction } from "./service";

type Scope = { workspaceId: string; actorId: string };
type Outcome = { state: "completed"; artifactJson: string; sha256: string } | { state: "outcome_unknown" };
type CampaignKind = "improvement" | "scenario_campaign";

export function workspaceCampaignRunStore(kind: CampaignKind, artifactBytes: number) {
  return workspaceBoundRunStore<WorkspaceCampaignRun>(kind, artifactBytes, ({ executionId, campaignId, bindingFingerprint }) => ({
    id: campaignId, pin: bindingFingerprint, request: { executionId, campaignId, bindingFingerprint },
  }));
}

export function workspaceBoundRunStore<Draft extends { executionId: string }>(
  kind: CampaignKind | "system_repeatability" | "system_study_step" | "improvement_study" | "improvement_study_qualification" | "improvement_study_step" | "harbor",
  artifactBytes: number,
  target: (draft: Draft) => { id: string; pin: string; request: Draft; context?: string },
) {
  type Grant = Draft & Scope;
  type Claim = { grant: Grant; grantSha256: string; token: string; expiresAt: string };
  type View = (Extract<Outcome, { state: "completed" }> & { request: Draft }) | { state: "running" | "outcome_unknown" };
  const profile = "workspace-" + kind.replace("_", "-") + "-run-v1";
  const claimedEvent = kind + ".claimed";
  const settledEvent = kind + ".settled";
  const recoveredEvent = kind + ".recovered";
  const reservationMs = 150_000;
  const conflict = () => fail(409, kind + "_run_storage_conflict");

  function identity(workspaceId: string, executionId: string) {
    const run = "workspace_" + kind + "_" + digest(JSON.stringify([workspaceId, executionId]));
    return { run, claimed: run + "_claimed", settled: run + "_settled", recovered: run + "_recovered" };
  }

  function grantHash(grant: Grant) {
    const { id, pin, context } = target(grant);
    return digest(JSON.stringify([profile, grant.workspaceId, grant.actorId, grant.executionId, id, pin,
      ...(context === undefined ? [] : [context])]));
  }

  const canRecover = (draft: Draft) => kind === "system_study_step" ||
    (kind === "scenario_campaign" && target(draft).context !== undefined);

  function checkIdentity({ workspaceId, actorId }: Scope, executionId: string) {
    if (!validEngineIdentifier(workspaceId) || !validEngineIdentifier(actorId) || !ENGINE_UUID.test(executionId)) {
      fail(422, kind + "_identity_invalid");
    }
  }

  async function readRun(client: PoolClient, scope: Scope, executionId: string) {
    const ids = identity(scope.workspaceId, executionId);
    const { rows: [row] } = await client.query<{
      subject: string; status: string; key: string; claim: Claim | null; settlementId: string | null;
      result: (Outcome & { token: string }) | null; readAt: Date | string;
      recoveryId: string | null; recovery: (Outcome & { token: string }) | null;
    }>(`select w.subject_id as subject, w.status, w.idempotency_key as key,
         case when octet_length(c.payload::text) <= 4096 then c.payload end as claim, s.id as "settlementId",
         case when octet_length(s.payload::text) <= $6 then s.payload end as result,
         r.id as "recoveryId", case when octet_length(r.payload::text) <= $6 then r.payload end as recovery,
         clock_timestamp() as "readAt"
       from workflow_runs w
       left join workflow_events c on c.workflow_run_id = w.id and c.id = $4 and c.event_type = $7
       left join workflow_events s on s.workflow_run_id = w.id and s.id = $5 and s.event_type = $8
       left join workflow_events r on r.workflow_run_id = w.id and r.id = $9 and r.event_type = $10
       where w.workspace_id = $1 and w.id = $2 and w.workflow_id = $3`,
    [scope.workspaceId, ids.run, profile, ids.claimed, ids.settled, 2 * artifactBytes + 4096, claimedEvent, settledEvent,
      ids.recovered, recoveredEvent]);
    if (!row) return undefined;
    const { claim, result, status, subject, key, recoveryId, recovery } = row;
    const grant = claim?.grant;
    const selected = grant ? target(grant) : undefined;
    const time = new Date(row.readAt).getTime();
    if (!claim || !grant || grant.workspaceId !== scope.workspaceId || grant.executionId !== executionId ||
      !selected || selected.id !== subject || key !== executionId || typeof selected.pin !== "string" || !ENGINE_SHA256.test(selected.pin) ||
      (selected.context !== undefined && !ENGINE_SHA256.test(selected.context)) ||
      !validEngineIdentifier(grant.actorId) || grantHash(grant) !== claim.grantSha256 || !ENGINE_UUID.test(claim.token) ||
      !Number.isFinite(Date.parse(claim.expiresAt)) || !Number.isFinite(time)) return conflict();
    if (grant.actorId !== scope.actorId) return undefined;
    if (recoveryId && (!canRecover(grant) || status !== "completed" || recovery?.state !== "completed" ||
      (row.settlementId ? result?.state !== "outcome_unknown" || result.token !== claim.token
        : time < Date.parse(claim.expiresAt)))) return conflict();
    if (status === "running") {
      if (row.settlementId) return conflict();
      const view: View = { state: time >= Date.parse(claim.expiresAt) ? "outcome_unknown" : "running" };
      return { claim, view, settled: false };
    }
    const outcome = recoveryId ? recovery : result;
    if (!outcome || !(recoveryId || row.settlementId) || outcome.state !== status || outcome.token !== claim.token) return conflict();
    if (outcome.state === "outcome_unknown") return { claim, view: { state: "outcome_unknown" } as const, settled: true };
    if (outcome.state !== "completed" || typeof outcome.artifactJson !== "string" || !outcome.artifactJson.length ||
      Buffer.byteLength(outcome.artifactJson) > artifactBytes || digest(outcome.artifactJson) !== outcome.sha256) return conflict();
    const view: View = { state: "completed", artifactJson: outcome.artifactJson, sha256: outcome.sha256, request: selected.request };
    return { claim, view, settled: true, recovered: !!recoveryId };
  }

  async function claim(grant: Grant) {
    const { workspaceId, executionId } = grant;
    const { id: targetId, pin: targetPin, context } = target(grant);
    checkIdentity(grant, executionId);
    if (!validEngineIdentifier(targetId) || !ENGINE_SHA256.test(targetPin) ||
        (context !== undefined && !ENGINE_SHA256.test(context))) return conflict();
    const ids = identity(workspaceId, executionId);
    return withTransaction(async client => {
      await lockEngineWorkspace(client, workspaceId);
      const existing = await readRun(client, grant, executionId);
      if (existing) {
        if (existing.claim.grantSha256 !== grantHash(grant)) return conflict();
        return { claimed: false as const, view: existing.view,
          ...(canRecover(grant) && existing.view.state === "outcome_unknown" ? { recoveryToken: existing.claim.token } : {}) };
      }
      const { rows: [time] } = await client.query<{ now: Date | string }>("select clock_timestamp() as now");
      const expiresAt = new Date(new Date(time.now).getTime() + reservationMs).toISOString();
      const claim: Claim = { grant, grantSha256: grantHash(grant), token: randomUUID(), expiresAt };
      const reserved = await client.query(`insert into workflow_runs (id, workspace_id, workflow_id, subject_id, status, idempotency_key, attempts)
        values ($1, $2, $3, $4, 'running', $5, 1) on conflict do nothing returning id`, [ids.run, workspaceId, profile, targetId, executionId]);
      if (reserved.rows.length !== 1) return conflict();
      await client.query(`insert into workflow_events (id, workflow_run_id, event_type, payload)
        values ($1, $2, $4, $3::jsonb)`, [ids.claimed, ids.run, JSON.stringify(claim), claimedEvent]);
      const saved = await readRun(client, grant, executionId);
      if (!saved || saved.claim.token !== claim.token || saved.view.state !== "running") return conflict();
      return { claimed: true as const, token: saved.claim.token };
    });
  }

  async function settle(scope: Scope, request: Draft, token: string,
    verifiedArtifactJson?: string, recovering = false): Promise<View> {
    const { workspaceId } = scope;
    const { executionId } = request;
    checkIdentity(scope, executionId);
    const ids = identity(workspaceId, executionId);
    let outcome: Outcome = { state: "outcome_unknown" };
    if (verifiedArtifactJson !== undefined) {
      if (!verifiedArtifactJson.length || verifiedArtifactJson.includes("\0") || Buffer.byteLength(verifiedArtifactJson) > artifactBytes) {
        return conflict();
      }
      outcome = { state: "completed", artifactJson: verifiedArtifactJson, sha256: digest(verifiedArtifactJson) };
    }
    if (recovering && (!canRecover(request) || outcome.state !== "completed")) return conflict();
    return withTransaction(async client => {
      await lockEngineWorkspace(client, workspaceId);
      const existing = await readRun(client, scope, executionId);
      if (!existing || existing.claim.token !== token || grantHash({ ...scope, ...request }) !== existing.claim.grantSha256) {
        return conflict();
      }
      if (existing.settled && (!recovering || existing.view.state !== "outcome_unknown")) {
        if ("recovered" in existing && existing.recovered && outcome.state === "outcome_unknown") return existing.view;
        if (existing.view.state !== outcome.state || (existing.view.state === "completed" &&
          (outcome.state !== "completed" || existing.view.sha256 !== outcome.sha256))) return conflict();
        return existing.view;
      }
      if (recovering && existing.view.state !== "outcome_unknown") return conflict();
      const priorStatus = existing.settled ? "outcome_unknown" : "running";
      const savedRun = await client.query(`update workflow_runs set status = $2, updated_at = clock_timestamp()
        where id = $1 and status = $3 returning id`, [ids.run, outcome.state, priorStatus]);
      if (savedRun.rows.length !== 1) return conflict();
      await client.query(`insert into workflow_events (id, workflow_run_id, event_type, payload)
        values ($1, $2, $4, $3::jsonb)`, [recovering ? ids.recovered : ids.settled, ids.run,
        JSON.stringify({ ...outcome, token }), recovering ? recoveredEvent : settledEvent]);
      const saved = await readRun(client, scope, executionId);
      if (!saved?.settled || saved.view.state !== outcome.state) return conflict();
      return saved.view;
    });
  }

  async function get(scope: Scope, executionId: string): Promise<View | undefined> {
    checkIdentity(scope, executionId);
    return withTransaction(async client => (await readRun(client, scope, executionId))?.view);
  }

  async function binding(scope: Scope, executionId: string) {
    checkIdentity(scope, executionId);
    return withTransaction(async client => {
      const saved = await readRun(client, scope, executionId);
      if (saved) return { request: target(saved.claim.grant).request, token: saved.claim.token, view: saved.view };
    });
  }

  const recover = (scope: Scope, request: Draft, token: string, artifactJson: string) =>
    settle(scope, request, token, artifactJson, true);
  return { claim, settle, get, recover, binding };
}
