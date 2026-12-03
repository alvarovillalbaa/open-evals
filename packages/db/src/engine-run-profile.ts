import { createHash } from "node:crypto";
import type { PoolClient } from "pg";

export const ENGINE_RUN_PROFILE = "workspace-engine-run-storage-v1";
export const ENGINE_PLAN_PREFIX = "workspace_engine_plan_";
export const ENGINE_RUN_KEY_PREFIX = "workspace-engine-run-v1:";
export const SYSTEM_RUN_PROFILE = "workspace-system-run-storage-v1";
export const SYSTEM_PLAN_PREFIX = "workspace_system_plan_";
export const SYSTEM_RUN_KEY_PREFIX = "workspace-system-run-v1:";
export const GYM_RUN_PROFILE = "workspace-gym-run-storage-v1";
export const GYM_PLAN_PREFIX = "workspace_gym_plan_";
export const GYM_RUN_KEY_PREFIX = "workspace-gym-run-v1:";
export const ENGINE_SET_PROFILE = "workspace-engine-eval-set-storage-v1";
export const ENGINE_SET_PREFIX = "workspace_engine_set_";
export const ENGINE_SET_VERSION_PREFIX = "workspace_engine_set_version_";
export const ENGINE_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const ENGINE_SHA256 = /^[0-9a-f]{64}$/;

export class EngineRunStoreError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "EngineRunStoreError";
  }
}

export const engineDigest = (value: string) => createHash("sha256").update(value).digest("hex");
export function engineStoreFail(status: number, code: string): never {
  throw new EngineRunStoreError(status, code);
}

export function validEngineIdentifier(value: unknown): value is string {
  return typeof value === "string" && Boolean(value.trim()) && !value.includes("\0") && Buffer.byteLength(value) <= 512;
}

export async function lockEngineWorkspace(client: PoolClient, workspaceId: string) {
  if (!(await client.query("select id from workspaces where id = $1 for update", [workspaceId])).rows.length) {
    engineStoreFail(404, "workspace_not_found");
  }
}

export function enginePrivateSet(set: "eval_sets" | "p" | "s") {
  return `(left(${set}.id, length('${ENGINE_SET_PREFIX}')) = '${ENGINE_SET_PREFIX}'
    or exists (select 1 from eval_set_versions engine_version where engine_version.eval_set_id = ${set}.id and (
      left(engine_version.id, length('${ENGINE_SET_VERSION_PREFIX}')) = '${ENGINE_SET_VERSION_PREFIX}'
      or engine_version.contract ->> 'schemaVersion' = '${ENGINE_SET_PROFILE}')))`;
}

// Prefix and associated run ID preserve isolation even when stored JSON is corrupt.
export const ENGINE_PRIVATE_PLAN = `(coalesce(run_plans.resolved_plan ->> 'schemaVersion' in ('${ENGINE_RUN_PROFILE}','${SYSTEM_RUN_PROFILE}','${GYM_RUN_PROFILE}'),false)
  or left(run_plans.id, length('${ENGINE_PLAN_PREFIX}')) = '${ENGINE_PLAN_PREFIX}'
  or left(run_plans.id, length('${SYSTEM_PLAN_PREFIX}')) = '${SYSTEM_PLAN_PREFIX}'
  or left(run_plans.id, length('${GYM_PLAN_PREFIX}')) = '${GYM_PLAN_PREFIX}'
  or exists (select 1 from eval_runs engine_run where engine_run.run_plan_id = run_plans.id and
    (left(engine_run.idempotency_key, length('${ENGINE_RUN_KEY_PREFIX}')) = '${ENGINE_RUN_KEY_PREFIX}'
    or left(engine_run.idempotency_key, length('${SYSTEM_RUN_KEY_PREFIX}')) = '${SYSTEM_RUN_KEY_PREFIX}'
    or left(engine_run.idempotency_key, length('${GYM_RUN_KEY_PREFIX}')) = '${GYM_RUN_KEY_PREFIX}')))`;
