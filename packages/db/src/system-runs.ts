import { randomUUID } from "node:crypto";
import { SYSTEM_RELEASE_INPUT_BYTES, SYSTEM_SUITE_MAX_BATCH, WORKSPACE_GYM_RELEASE_BYTES, type WorkspaceRepeatabilityPin } from "@open-evals/core";
import type { PoolClient } from "pg";
import { loadCustomAwareDatasetSnapshot } from "./custom-datasets";
import type { DatasetSnapshot } from "./dataset-snapshots";
import {
  ENGINE_SHA256 as SHA256, ENGINE_UUID as UUID, SYSTEM_PLAN_PREFIX, SYSTEM_RUN_KEY_PREFIX, SYSTEM_RUN_PROFILE,
  GYM_PLAN_PREFIX, GYM_RUN_KEY_PREFIX, GYM_RUN_PROFILE,
  engineDigest as digest, engineStoreFail as fail, lockEngineWorkspace, validEngineIdentifier as validIdentifier,
} from "./engine-run-profile";
import { withTransaction } from "./service";
import { readWorkspaceSystemArchive } from "./system-archives";

const CLAIM_BYTES = 512 * 1024;
const ARTIFACT_BYTES = 12 * 1024 * 1024;
const CLAIM_MILLISECONDS = 150_000;
const profiles = {
  system: { storage: SYSTEM_RUN_PROFILE, planPrefix: SYSTEM_PLAN_PREFIX, keyPrefix: SYSTEM_RUN_KEY_PREFIX },
  gym: { storage: GYM_RUN_PROFILE, planPrefix: GYM_PLAN_PREFIX, keyPrefix: GYM_RUN_KEY_PREFIX },
} as const;
type RunKind = keyof typeof profiles;
const conflict = (kind: RunKind) => fail(409, kind + "_run_storage_conflict");

interface Selection { runId: string; datasetVersionId: string; rowId: string; requestFingerprint: string }
interface FrozenClaim extends Selection {
  schemaVersion: (typeof profiles)[RunKind]["storage"];
  workspaceId: string;
  claimToken: string;
  expiresAt: string;
  snapshotFingerprint: string;
  workerRequestJson: string;
}
interface RunScope { workspaceId: string; actorId: string }
type SettlementInput = { artifactJson: string } | { outcomeUnknown: true };
type Settlement = { status: "completed"; artifactJson: string; artifactSha256: string; fingerprint: string }
  | { status: "outcome_unknown"; fingerprint: string };
type RunView = { state: "completed"; artifactJson: string } | { state: "running" | "outcome_unknown" };

function storageIds(kind: RunKind, workspaceId: string, runId: string) {
  const identity = digest(JSON.stringify([workspaceId, runId]));
  const { planPrefix, keyPrefix } = profiles[kind];
  return { plan: planPrefix + identity, run: `workspace_${kind}_run_${identity}`,
    sample: `workspace_${kind}_sample_${identity}`, workflow: `workspace_${kind}_result_${identity}`,
    key: keyPrefix + runId };
}

function claimFingerprint(claim: FrozenClaim) {
  return digest(JSON.stringify([claim.schemaVersion, claim.workspaceId, claim.runId, claim.requestFingerprint,
    claim.datasetVersionId, claim.rowId, claim.snapshotFingerprint, claim.claimToken, claim.expiresAt, digest(claim.workerRequestJson)]));
}

function verifySelection(kind: RunKind, workspaceId: string, selection: Selection) {
  if (!validIdentifier(workspaceId) || !UUID.test(selection.runId) || !validIdentifier(selection.datasetVersionId)
    || !validIdentifier(selection.rowId) || !SHA256.test(selection.requestFingerprint)) fail(422, kind + "_run_selection_invalid");
}

function settlement(kind: RunKind, input: SettlementInput, claimSha: string): Settlement {
  if ("artifactJson" in input) {
    if (typeof input.artifactJson !== "string" || !input.artifactJson.length || Buffer.byteLength(input.artifactJson) > ARTIFACT_BYTES
      || input.artifactJson.includes("\0")) return conflict(kind);
    const artifactSha256 = digest(input.artifactJson);
    return { status: "completed", artifactJson: input.artifactJson, artifactSha256,
      fingerprint: digest(JSON.stringify([claimSha, "completed", artifactSha256])) };
  }
  return { status: "outcome_unknown", fingerprint: digest(JSON.stringify([claimSha, "outcome_unknown"])) };
}

async function readStored(kind: RunKind, client: PoolClient, workspaceId: string, runId: string) {
  const ids = storageIds(kind, workspaceId, runId);
  const profile = profiles[kind].storage;
  const { rows } = await client.query<{
    claim: FrozenClaim | null; fingerprint: string; runId: string | null; scope: string | null; key: string | null;
    status: string | null; sampleId: string | null; sampleStatus: string | null; sampleRowId: string | null;
    sampleHash: string | null; sampleSource: string | null; workflowId: string | null; workflowStatus: string | null;
    workflowScope: string | null; workflowSubject: string | null; workflowKey: string | null; workflowType: string | null;
    result: Settlement | null; readAt: Date | string;
  }>(`select case when octet_length(p.resolved_plan::text) <= $4 then p.resolved_plan end as claim,
       p.fingerprint, r.id as "runId", r.workspace_id as scope, r.idempotency_key as key, r.status,
       s.id as "sampleId", s.status as "sampleStatus", s.row_id as "sampleRowId", s.snapshot_hash as "sampleHash",
       s.source_kind as "sampleSource", w.id as "workflowId", w.status as "workflowStatus", w.workspace_id as "workflowScope",
       w.subject_id as "workflowSubject", w.idempotency_key as "workflowKey", w.workflow_id as "workflowType",
       case when octet_length(w.output::text) <= $5 then w.output end as result, clock_timestamp() as "readAt"
       from run_plans p left join eval_runs r on r.run_plan_id = p.id
       left join run_samples s on s.eval_run_id = r.id left join workflow_runs w on w.id = $3
       where p.workspace_id = $1 and p.id = $2 limit 2`,
    [workspaceId, ids.plan, ids.workflow, 2 * CLAIM_BYTES + 4096, 2 * ARTIFACT_BYTES + 4096]);
  if (!rows.length) return undefined;
  const row = rows[0];
  const { claim, result, status, fingerprint } = row;
  if (rows.length !== 1 || !claim || claim.schemaVersion !== profile || claim.workspaceId !== workspaceId
    || claim.runId !== runId || !validIdentifier(claim.datasetVersionId) || !validIdentifier(claim.rowId)
    || !UUID.test(claim.claimToken) || !SHA256.test(claim.requestFingerprint) || !SHA256.test(claim.snapshotFingerprint)
    || typeof claim.workerRequestJson !== "string" || !claim.workerRequestJson.length || Buffer.byteLength(claim.workerRequestJson) > CLAIM_BYTES
    || !Number.isFinite(Date.parse(claim.expiresAt)) || fingerprint !== claimFingerprint(claim)
    || row.runId !== ids.run || row.scope !== workspaceId || row.key !== ids.key || row.sampleId !== ids.sample
    || row.sampleRowId !== claim.rowId || row.sampleHash !== digest(claim.workerRequestJson) || row.sampleSource !== profile
    || row.sampleStatus !== status) return conflict(kind);
  const readAt = new Date(row.readAt).getTime();
  if (!Number.isFinite(readAt)) return conflict(kind);
  if (status === "running") {
    if (row.workflowId || result) return conflict(kind);
    const view: RunView = { state: readAt >= Date.parse(claim.expiresAt) ? "outcome_unknown" : "running" };
    return { claim, fingerprint, view, settled: false };
  }
  if (!result || (status !== "completed" && status !== "outcome_unknown") || result.status !== status
    || row.workflowId !== ids.workflow || row.workflowStatus !== status || row.workflowScope !== workspaceId
    || row.workflowSubject !== ids.run || row.workflowKey !== ids.key || row.workflowType !== profile) return conflict(kind);
  const expected = settlement(kind, result.status === "completed" ? { artifactJson: result.artifactJson } : { outcomeUnknown: true }, fingerprint);
  if (result.fingerprint !== expected.fingerprint || (result.status === "completed" && expected.status === "completed"
    && result.artifactSha256 !== expected.artifactSha256)) return conflict(kind);
  const view: RunView = result.status === "completed" ? { state: "completed", artifactJson: result.artifactJson } : { state: "outcome_unknown" };
  return { claim, fingerprint, view, settled: true, result };
}

async function audit(kind: RunKind | "system_suite", client: PoolClient, scope: RunScope, action: string, run: string, hash: string, metadata: object) {
  await client.query(`insert into audit_events (id, workspace_id, actor_user_id, action, resource_type, resource_id, metadata_hash, metadata)
    values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [`audit_${randomUUID()}`, scope.workspaceId, scope.actorId, kind + ".run." + action, kind + "_run", run, hash, JSON.stringify(metadata)]);
}

async function insertRunClaim(kind: RunKind, client: PoolClient, scope: RunScope, selection: Selection,
  snapshotFingerprint: string, workerRequest: object) {
  const { workspaceId } = scope;
  const { runId, datasetVersionId } = selection;
  const ids = storageIds(kind, workspaceId, runId);
  const profile = profiles[kind].storage;
  const workerRequestJson = JSON.stringify(workerRequest);
  if (!workerRequestJson || Buffer.byteLength(workerRequestJson) > CLAIM_BYTES) return fail(413, kind + "_run_input_too_large");
  const { rows } = await client.query<{ now: Date | string }>("select clock_timestamp() as now");
  const expiresAt = new Date(new Date(rows[0].now).getTime() + CLAIM_MILLISECONDS).toISOString();
  const claim: FrozenClaim = { ...selection, workspaceId, schemaVersion: profile, claimToken: randomUUID(),
    expiresAt, snapshotFingerprint, workerRequestJson };
  const fingerprint = claimFingerprint(claim);
  await client.query("insert into run_plans (id, workspace_id, resolved_plan, fingerprint) values ($1, $2, $3::jsonb, $4)",
    [ids.plan, workspaceId, JSON.stringify(claim), fingerprint]);
  await client.query("insert into eval_runs (id, workspace_id, run_plan_id, status, idempotency_key) values ($1, $2, $3, 'running', $4)",
    [ids.run, workspaceId, ids.plan, ids.key]);
  await client.query("insert into run_samples (id, eval_run_id, row_id, source_kind, snapshot_hash, status) values ($1, $2, $3, $4, $5, 'running')",
    [ids.sample, ids.run, claim.rowId, profile, digest(workerRequestJson)]);
  await audit(kind, client, scope, "claimed", ids.run, fingerprint, { runId, datasetVersionId, rowId: claim.rowId });
  const saved = await readStored(kind, client, workspaceId, runId);
  if (!saved || saved.fingerprint !== fingerprint || saved.view.state !== "running") return conflict(kind);
  return { runId, claimToken: saved.claim.claimToken, workerRequestJson: saved.claim.workerRequestJson };
}

async function claimWorkspaceRun(kind: RunKind, scope: RunScope, selection: Selection,
  buildWorkerRequest: (snapshot: DatasetSnapshot) => object) {
  const { workspaceId, actorId } = scope;
  verifySelection(kind, workspaceId, selection);
  if (!validIdentifier(actorId)) fail(422, kind + "_run_identity_invalid");
  const { runId, datasetVersionId } = selection;
  return withTransaction(async client => {
    await lockEngineWorkspace(client, workspaceId);
    const existing = await readStored(kind, client, workspaceId, runId);
    if (existing) {
      if (existing.claim.requestFingerprint !== selection.requestFingerprint) fail(409, kind + "_run_request_conflict");
      return { claimed: false as const, view: existing.view };
    }
    const snapshot = await loadCustomAwareDatasetSnapshot(client, workspaceId, datasetVersionId, fail);
    if (!snapshot) return fail(404, kind + "_dataset_not_found");
    const { claimToken, workerRequestJson } = await insertRunClaim(kind, client, scope, selection,
      digest(JSON.stringify(snapshot)), buildWorkerRequest(snapshot));
    return { claimed: true as const, claimToken, workerRequestJson };
  });
}

async function settleWorkspaceRun(kind: RunKind, scope: RunScope, runId: string, claimToken: string,
  input: SettlementInput): Promise<RunView> {
  const { workspaceId, actorId } = scope;
  if (!validIdentifier(workspaceId) || !validIdentifier(actorId) || !UUID.test(runId) || !UUID.test(claimToken)) {
    return fail(422, kind + "_run_identity_invalid");
  }
  const ids = storageIds(kind, workspaceId, runId);
  return withTransaction(async client => {
    await lockEngineWorkspace(client, workspaceId);
    const current = await readStored(kind, client, workspaceId, runId);
    if (!current || current.claim.claimToken !== claimToken) return conflict(kind);
    const next = settlement(kind, input, current.fingerprint);
    if (current.settled) {
      if (current.result?.fingerprint !== next.fingerprint) return conflict(kind);
      return current.view;
    }
    const run = await client.query("update eval_runs set status = $2 where id = $1 and status = 'running' returning id", [ids.run, next.status]);
    const sample = await client.query("update run_samples set status = $2 where id = $1 and status = 'running' returning id", [ids.sample, next.status]);
    if (run.rows.length !== 1 || sample.rows.length !== 1) return conflict(kind);
    await client.query(`insert into workflow_runs (id, workspace_id, workflow_id, subject_id, status, idempotency_key, output, attempts)
      values ($1, $2, $3, $4, $5, $6, $7::jsonb, 1)`,
      [ids.workflow, workspaceId, profiles[kind].storage, ids.run, next.status, ids.key, JSON.stringify(next)]);
    await audit(kind, client, scope, next.status, ids.run, next.fingerprint, { runId,
      ...(next.status === "completed" ? { artifactSha256: next.artifactSha256 } : {}) });
    const saved = await readStored(kind, client, workspaceId, runId);
    if (saved?.result?.fingerprint !== next.fingerprint) return conflict(kind);
    return saved.view;
  });
}

async function loadWorkspaceRun(kind: RunKind, workspaceId: string, runId: string) {
  if (!validIdentifier(workspaceId) || !UUID.test(runId)) return fail(422, kind + "_run_identity_invalid");
  return withTransaction(client => readStored(kind, client, workspaceId, runId));
}

async function getWorkspaceRun(kind: RunKind, workspaceId: string, runId: string): Promise<RunView | undefined> {
  return (await loadWorkspaceRun(kind, workspaceId, runId))?.view;
}

export async function readWorkspaceSystemRunEvidence(client: PoolClient, workspaceId: string, runId: string) {
  if (!validIdentifier(workspaceId) || !UUID.test(runId)) return fail(422, "system_run_identity_invalid");
  const saved = await readStored("system", client, workspaceId, runId);
  if (saved?.view.state !== "completed") return saved?.view;
  // The storage profile seals the claim's database timestamp plus the fixed claim interval.
  const claimedAt = new Date(Date.parse(saved.claim.expiresAt) - CLAIM_MILLISECONDS).toISOString();
  return { ...saved.view, claimedAt };
}

export function getWorkspaceSystemRunEvidence(workspaceId: string, runId: string) {
  return withTransaction(client => readWorkspaceSystemRunEvidence(client, workspaceId, runId));
}

export interface WorkspaceSystemSpanSourcePin {
  runId: string;
  settlementFingerprint: string;
  archived?: true;
}

async function readSystemSpanSource(client: PoolClient, workspaceId: string, runId: string,
  datasetVersionId: string, snapshotFingerprint: string, archived = false) {
  if (archived) {
    const source = await readWorkspaceSystemArchive(client, workspaceId, runId);
    if (!source) return undefined;
    if (source.datasetVersionId !== datasetVersionId || source.snapshotFingerprint !== snapshotFingerprint) {
      fail(409, "engine_system_span_source_dataset_changed");
    }
    return { runId, rowId: source.rowId, artifactJson: source.artifactJson, requestJson: source.requestJson,
      settlementFingerprint: source.fingerprint };
  }
  const source = await readStored("system", client, workspaceId, runId);
  if (!source) return undefined;
  const { claim, result } = source;
  if (result?.status !== "completed") fail(409, "engine_system_span_source_not_completed");
  if (claim.datasetVersionId !== datasetVersionId || claim.snapshotFingerprint !== snapshotFingerprint) {
    fail(409, "engine_system_span_source_dataset_changed");
  }
  return { runId, rowId: claim.rowId, artifactJson: result.artifactJson, requestJson: claim.workerRequestJson,
    settlementFingerprint: result.fingerprint };
}

export function getWorkspaceSystemSpanSources(workspaceId: string, runIds: string[],
  datasetVersionId: string, snapshotFingerprint: string, archived = false) {
  if (!validIdentifier(workspaceId) || !validIdentifier(datasetVersionId) || !SHA256.test(snapshotFingerprint)
    || !runIds.length || runIds.length > 100 || runIds.some(id => !UUID.test(id))
    || new Set(runIds).size !== runIds.length) fail(422, "engine_system_span_source_invalid");
  return withTransaction(async client => {
    const sources = [];
    let bytes = 0;
    for (const runId of runIds) {
      const source = await readSystemSpanSource(client, workspaceId, runId, datasetVersionId, snapshotFingerprint, archived);
      if (!source) fail(404, "engine_system_span_source_not_found");
      bytes += Buffer.byteLength(source.artifactJson);
      if (bytes > SYSTEM_RELEASE_INPUT_BYTES) fail(413, "engine_system_span_sources_too_large");
      sources.push(source);
    }
    return sources;
  });
}

/** The workspace write lock also serializes system run claims and settlements. */
export async function assertWorkspaceSystemSpanSources(client: PoolClient, workspaceId: string,
  datasetVersionId: string, snapshotFingerprint: string, pins: readonly WorkspaceSystemSpanSourcePin[]) {
  if (!pins.length || pins.length > 100 || new Set(pins.map(pin => pin.runId)).size !== pins.length
    || pins.some(pin => !UUID.test(pin.runId) || !SHA256.test(pin.settlementFingerprint))) {
    fail(409, "engine_system_span_source_invalid");
  }
  for (const pin of pins) {
    const source = await readSystemSpanSource(client, workspaceId, pin.runId, datasetVersionId, snapshotFingerprint, pin.archived);
    if (source?.settlementFingerprint !== pin.settlementFingerprint) fail(409, "engine_system_span_source_changed");
  }
}

export const claimWorkspaceSystemRun = claimWorkspaceRun.bind(null, "system");
export const settleWorkspaceSystemRun = settleWorkspaceRun.bind(null, "system");
export const getWorkspaceSystemRun = getWorkspaceRun.bind(null, "system");
export const claimWorkspaceGymRun = claimWorkspaceRun.bind(null, "gym");
export const settleWorkspaceGymRun = settleWorkspaceRun.bind(null, "gym");
export const getWorkspaceGymRun = getWorkspaceRun.bind(null, "gym");

export interface WorkspaceRepeatabilityQualification extends WorkspaceRepeatabilityPin {
  sourceFingerprint: string;
  sourceCaseId: string;
  sourceInputHash: string;
  systemId: string;
  bindingFingerprint: string;
}

const repeatabilityProfile = "workspace-system-repeatability-v1";
const repeatabilityConflict = () => fail(409, "system_repeatability_storage_conflict");

function repeatabilityKey({ workspaceId, actorId }: RunScope, pin: WorkspaceRepeatabilityPin) {
  if (!validIdentifier(workspaceId) || !validIdentifier(actorId) || !UUID.test(pin.sourceRunId) ||
      !SHA256.test(pin.planFingerprint) || !SHA256.test(pin.recordFingerprint)) fail(422, "system_repeatability_pin_invalid");
  return digest(JSON.stringify([workspaceId, actorId, pin.sourceRunId, pin.planFingerprint, pin.recordFingerprint]));
}

async function readRepeatabilityQualification(client: PoolClient, scope: RunScope, pin: WorkspaceRepeatabilityPin, key: string) {
  const { rows: [row] } = await client.query<{ record: { qualificationJson: string; fingerprint: string } | null }>(
    `select case when octet_length(output::text) <= 8192 then output end as record from workflow_runs
     where workspace_id = $1 and id = $2 and workflow_id = $3 and subject_id = $4 and idempotency_key = $5 and status = 'completed'`,
    [scope.workspaceId, "workspace_repeatability_" + key, repeatabilityProfile, scope.actorId, key]);
  if (!row) return undefined;
  const { record } = row;
  if (!record || typeof record.qualificationJson !== "string" || record.fingerprint !== digest(JSON.stringify([key, record.qualificationJson]))) {
    return repeatabilityConflict();
  }
  let value: WorkspaceRepeatabilityQualification;
  try { value = JSON.parse(record.qualificationJson); }
  catch { return repeatabilityConflict(); }
  if (!value || Object.keys(value).length !== 8 || value.sourceRunId !== pin.sourceRunId || value.planFingerprint !== pin.planFingerprint ||
      value.recordFingerprint !== pin.recordFingerprint || !validIdentifier(value.systemId) || !validIdentifier(value.sourceCaseId) ||
      !SHA256.test(value.bindingFingerprint) || !SHA256.test(value.sourceFingerprint) || !SHA256.test(value.sourceInputHash)) {
    return repeatabilityConflict();
  }
  return value;
}

export function getWorkspaceRepeatabilityQualification(scope: RunScope, pin: WorkspaceRepeatabilityPin) {
  const key = repeatabilityKey(scope, pin);
  return withTransaction(client => readRepeatabilityQualification(client, scope, pin, key));
}

export function saveWorkspaceRepeatabilityQualification(scope: RunScope, qualification: WorkspaceRepeatabilityQualification) {
  const key = repeatabilityKey(scope, qualification);
  const qualificationJson = JSON.stringify(qualification);
  const record = { qualificationJson, fingerprint: digest(JSON.stringify([key, qualificationJson])) };
  return withTransaction(async client => {
    await lockEngineWorkspace(client, scope.workspaceId);
    await client.query(`insert into workflow_runs (id, workspace_id, workflow_id, subject_id, status, idempotency_key, output, attempts)
      values ($1, $2, $3, $4, 'completed', $5, $6::jsonb, 0) on conflict do nothing`,
    ["workspace_repeatability_" + key, scope.workspaceId, repeatabilityProfile, scope.actorId, key, JSON.stringify(record)]);
    const saved = await readRepeatabilityQualification(client, scope, qualification, key);
    return saved && JSON.stringify(saved) === qualificationJson ? saved : repeatabilityConflict();
  });
}

const suiteProfile = "workspace-system-suite-v1";
const suiteStorageId = (workspaceId: string, executionId: string) =>
  "workspace_system_suite_" + digest(JSON.stringify([workspaceId, executionId]));
const suiteConflict = () => fail(409, "system_suite_storage_conflict");
interface SuitePin { executionId: string; approvalFingerprint: string }
interface SuiteBoundary { selections: readonly Selection[]; snapshotPin: string }

async function readWorkspaceSuite(client: PoolClient, scope: RunScope, executionId: string) {
  const id = suiteStorageId(scope.workspaceId, executionId);
  const { rows: [row] } = await client.query<{ record: { actorId: string; planJson: string; fingerprint: string } | null;
    key: string; subject: string; status: string }>(`select idempotency_key as key, subject_id as subject, status,
      case when octet_length(output::text) <= $4 then output end as record
      from workflow_runs where workspace_id = $1 and id = $2 and workflow_id = $3`,
  [scope.workspaceId, id, suiteProfile, 2 * CLAIM_BYTES + 4096]);
  if (!row) return undefined;
  const record = row.record;
  if (!record || row.key !== executionId || row.subject !== executionId || (row.status !== "planned" && row.status !== "cancelled") ||
      !validIdentifier(record.actorId) || typeof record.planJson !== "string" || Buffer.byteLength(record.planJson) > CLAIM_BYTES ||
      record.fingerprint !== digest(JSON.stringify([scope.workspaceId, executionId, record.actorId, record.planJson]))) return suiteConflict();
  return record.actorId === scope.actorId ? { ...record, cancelled: row.status === "cancelled" } : undefined;
}

function verifySuiteIdentity(scope: RunScope, executionId: string) {
  if (!validIdentifier(scope.workspaceId) || !validIdentifier(scope.actorId) || !UUID.test(executionId)) {
    fail(422, "system_suite_identity_invalid");
  }
}

export function getWorkspaceSystemSuite(scope: RunScope, executionId: string) {
  verifySuiteIdentity(scope, executionId);
  return withTransaction(client => readWorkspaceSuite(client, scope, executionId));
}

async function requireSuitePin(client: PoolClient, scope: RunScope, pin: SuitePin) {
  const suite = await readWorkspaceSuite(client, scope, pin.executionId);
  if (!suite) return fail(404, "system_suite_not_found");
  if (pin.approvalFingerprint !== suite.fingerprint) return fail(409, "system_suite_approval_pin_mismatch");
  return suite;
}

export function saveWorkspaceSystemSuite(scope: RunScope, executionId: string, planJson: string) {
  verifySuiteIdentity(scope, executionId);
  if (!planJson || Buffer.byteLength(planJson) > CLAIM_BYTES) fail(413, "system_suite_plan_too_large");
  const { workspaceId, actorId } = scope;
  return withTransaction(async client => {
    await lockEngineWorkspace(client, workspaceId);
    const prior = await readWorkspaceSuite(client, scope, executionId);
    if (prior) {
      if (prior.planJson !== planJson) return suiteConflict();
      return prior;
    }
    const fingerprint = digest(JSON.stringify([workspaceId, executionId, actorId, planJson]));
    const inserted = await client.query(`insert into workflow_runs (id, workspace_id, workflow_id, subject_id, status, idempotency_key, output, attempts)
      values ($1, $2, $3, $4, 'planned', $4, $5::jsonb, 0) on conflict do nothing returning id`,
    [suiteStorageId(workspaceId, executionId), workspaceId, suiteProfile, executionId, JSON.stringify({ actorId, planJson, fingerprint })]);
    if (inserted.rows.length !== 1) return suiteConflict();
    const saved = await readWorkspaceSuite(client, scope, executionId);
    if (!saved || saved.fingerprint !== fingerprint) return suiteConflict();
    return saved;
  });
}

async function readSuiteBatch(client: PoolClient, workspaceId: string, selections: readonly Selection[], snapshotFingerprint: string) {
  const views: RunView[] = [];
  for (const selection of selections) {
    const saved = await readStored("system", client, workspaceId, selection.runId);
    if (!saved) continue;
    const claim = saved.claim;
    if (claim.requestFingerprint !== selection.requestFingerprint || claim.rowId !== selection.rowId ||
        claim.datasetVersionId !== selection.datasetVersionId || claim.snapshotFingerprint !== snapshotFingerprint) return suiteConflict();
    views.push(saved.view);
  }
  if (views.length && views.length !== selections.length) return suiteConflict();
  return views;
}

function verifySuiteBatch(workspaceId: string, selections: readonly Selection[], snapshotFingerprint: string) {
  if (!selections.length || selections.length > SYSTEM_SUITE_MAX_BATCH || !SHA256.test(snapshotFingerprint) ||
      new Set(selections.map(selection => selection.runId)).size !== selections.length ||
      selections.some(selection => selection.datasetVersionId !== selections[0].datasetVersionId)) return suiteConflict();
  for (const selection of selections) verifySelection("system", workspaceId, selection);
}

export function getWorkspaceSystemSuiteBatch(workspaceId: string, selections: readonly Selection[], snapshotFingerprint: string) {
  verifySuiteBatch(workspaceId, selections, snapshotFingerprint);
  return withTransaction(async client => {
    if (selections.length > 1) await lockEngineWorkspace(client, workspaceId);
    return readSuiteBatch(client, workspaceId, selections, snapshotFingerprint);
  });
}

export function claimWorkspaceSystemSuiteBatch(scope: RunScope, suite: SuitePin, { selections, snapshotPin }: SuiteBoundary,
  buildWorkerRequest: (snapshot: DatasetSnapshot, selection: Selection, index: number) => object) {
  const { workspaceId } = scope;
  verifySuiteIdentity(scope, suite.executionId);
  verifySuiteBatch(workspaceId, selections, snapshotPin);
  return withTransaction(async client => {
    await lockEngineWorkspace(client, workspaceId);
    const approved = await requireSuitePin(client, scope, suite);
    if (approved.cancelled || (await readSuiteBatch(client, workspaceId, selections, snapshotPin)).length) return [];
    const snapshot = await loadCustomAwareDatasetSnapshot(client, workspaceId, selections[0].datasetVersionId, fail);
    if (!snapshot) return fail(404, "system_dataset_not_found");
    if (digest(JSON.stringify(snapshot)) !== snapshotPin) return fail(409, "system_suite_dataset_changed");
    const claims = [];
    for (const [index, selection] of selections.entries()) {
      claims.push(await insertRunClaim("system", client, scope, selection, snapshotPin, buildWorkerRequest(snapshot, selection, index)));
    }
    return claims;
  });
}

export function cancelWorkspaceSystemSuite(scope: RunScope, suite: SuitePin, { selections, snapshotPin }: SuiteBoundary) {
  const { workspaceId } = scope;
  const { executionId, approvalFingerprint } = suite;
  verifySuiteIdentity(scope, executionId);
  verifySuiteBatch(workspaceId, selections, snapshotPin);
  return withTransaction(async client => {
    await lockEngineWorkspace(client, workspaceId);
    if ((await requireSuitePin(client, scope, suite)).cancelled) return;
    // The batch observed by the caller must still be unclaimed or running.
    const views = await readSuiteBatch(client, workspaceId, selections, snapshotPin);
    if (views.length && (views.some(view => view.state === "outcome_unknown") || !views.some(view => view.state === "running"))) {
      return fail(409, "system_suite_cancellation_boundary_changed");
    }
    const id = suiteStorageId(workspaceId, executionId);
    const update = await client.query(`update workflow_runs set status = 'cancelled', updated_at = clock_timestamp()
      where workspace_id = $1 and id = $2 and status = 'planned' returning id`, [workspaceId, id]);
    if (update.rows.length !== 1) return suiteConflict();
    await audit("system_suite", client, scope, "cancellation_requested", id, approvalFingerprint, { executionId });
  });
}

async function getWorkspaceReleaseArtifacts(kind: RunKind, workspaceId: string,
  selections: ReadonlyArray<{ runId: string; caseId: string }>) {
  const prefix = kind + "_release_";
  const limit = kind === "gym" ? WORKSPACE_GYM_RELEASE_BYTES : SYSTEM_RELEASE_INPUT_BYTES;
  if (!validIdentifier(workspaceId) || selections.length < 2 || selections.length > 64
    || selections.some(({ runId, caseId }) => !UUID.test(runId) || !validIdentifier(caseId))) {
    return fail(422, prefix + "request_invalid");
  }
  return withTransaction(async client => {
    const artifacts = new Map<string, string>();
    let snapshot: Pick<FrozenClaim, "datasetVersionId" | "snapshotFingerprint"> | undefined;
    let bytes = 0;
    for (const { runId, caseId } of selections) {
      const saved = await readStored(kind, client, workspaceId, runId);
      if (!saved) return fail(404, prefix + "run_not_found");
      if (saved.view.state !== "completed") return fail(409, prefix + "run_incomplete");
      const { claim, view } = saved;
      if (kind === "system") {
        let archivedCaseId: unknown;
        // A pinned external graph case has its own ID in the frozen worker request.
        try { archivedCaseId = JSON.parse(claim.workerRequestJson).caseId; }
        catch { return conflict(kind); }
        if (archivedCaseId !== caseId) return fail(409, prefix + "case_mismatch");
        if (snapshot && (snapshot.datasetVersionId !== claim.datasetVersionId || snapshot.snapshotFingerprint !== claim.snapshotFingerprint)) {
          return fail(409, "system_release_dataset_snapshot_mismatch");
        }
        snapshot ??= claim;
      } else if (claim.rowId !== caseId) {
        return fail(409, prefix + "case_mismatch");
      }
      bytes += Buffer.byteLength(view.artifactJson);
      if (bytes > limit) return fail(413, prefix + "evidence_too_large");
      artifacts.set(runId, view.artifactJson);
    }
    return artifacts;
  });
}

export const getWorkspaceSystemReleaseArtifacts = getWorkspaceReleaseArtifacts.bind(null, "system");
export const getWorkspaceGymReleaseArtifacts = getWorkspaceReleaseArtifacts.bind(null, "gym");
