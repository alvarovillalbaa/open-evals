import { isDeepStrictEqual } from "node:util";
import { validateEngineEvalSet } from "@open-evals/adapters";
import {
  ENGINE_EVAL_SET_IMPORT_SCHEMA, isEngineRunId, parseJsonWithUniqueKeys, prepareEngineEvalSetDraft,
  prepareEngineEvalSetImport, readEngineEvalSetDefinition, sealEngineEvalSetPackage, stableHash,
  stableStringify, WorkspaceEngineError, type EngineEvalSetDraft,
} from "@open-evals/core";
import { getWorkspaceEngineEvalSetVersion, saveWorkspaceEngineEvalSet } from "@open-evals/db";
import type { RouteAuthContext } from "./auth";
import { workspaceEngineWorkerOptions } from "./engine-runs";
import { instructionJson, readInstructionJson } from "./instruction-request";

type SavedVersion = NonNullable<Awaited<ReturnType<typeof getWorkspaceEngineEvalSetVersion>>>;

function requestPin(draft: EngineEvalSetDraft, sourcePackageFingerprint?: string) {
  return stableHash(sourcePackageFingerprint ? { draft, sourcePackageFingerprint } : draft, 64);
}

function versionView(record: SavedVersion, definition = readEngineEvalSetDefinition(record.definitionJson)) {
  const { draft, implementations, sourcePackageFingerprint } = definition;
  if (draft.setId !== record.setId || draft.versionId !== record.versionId
    || draft.expectedVersionId !== record.expectedVersionId || draft.name !== record.name
    || requestPin(draft, sourcePackageFingerprint) !== record.requestFingerprint) {
    throw new WorkspaceEngineError(409, "engine_eval_set_storage_conflict");
  }
  return { schemaVersion: "workspace-engine-eval-set-version-v1", setId: draft.setId, versionId: draft.versionId,
    predecessorVersionId: draft.expectedVersionId, version: record.version, name: draft.name,
    threshold: draft.threshold, evaluators: draft.evaluators, implementations, fingerprint: record.fingerprint,
    ...(sourcePackageFingerprint ? { sourcePackageFingerprint } : {}) };
}

export async function createWorkspaceEngineEvalSet(auth: RouteAuthContext, request: Request) {
  const input = await readInstructionJson(request, parseJsonWithUniqueKeys);
  const transfer = input && typeof input === "object" && "schemaVersion" in input &&
    input.schemaVersion === ENGINE_EVAL_SET_IMPORT_SCHEMA ? prepareEngineEvalSetImport(input) : undefined;
  if (transfer && transfer.workspaceId !== auth.workspaceId) {
    throw new WorkspaceEngineError(403, "engine_eval_set_destination_mismatch");
  }
  const draft = transfer?.draft ?? prepareEngineEvalSetDraft(input);
  const sourcePackageFingerprint = transfer?.transported.fingerprint;
  const requestFingerprint = requestPin(draft, sourcePackageFingerprint);
  const prior = await getWorkspaceEngineEvalSetVersion(auth.workspaceId, draft.setId, draft.versionId);
  if (prior) {
    if (prior.requestFingerprint !== requestFingerprint) throw new WorkspaceEngineError(409, "engine_eval_set_request_conflict");
    return instructionJson({ version: versionView(prior), replayed: true });
  }
  const validated = await validateEngineEvalSet(draft, workspaceEngineWorkerOptions(request));
  if (transfer && !isDeepStrictEqual(validated.implementations, transfer.transported.implementations)) {
    throw new WorkspaceEngineError(409, "engine_eval_set_implementation_mismatch");
  }
  const definition = { ...validated, ...(sourcePackageFingerprint ? { sourcePackageFingerprint } : {}) };
  const { setId, versionId, expectedVersionId, name } = draft;
  const outcome = await saveWorkspaceEngineEvalSet({ workspaceId: auth.workspaceId, actorId: auth.user.id },
    { setId, versionId, expectedVersionId, name, requestFingerprint, definitionJson: stableStringify(definition) });
  return instructionJson({ version: versionView(outcome.record), replayed: outcome.replayed }, outcome.replayed ? 200 : 201);
}

export async function loadWorkspaceEngineEvalSet(workspaceId: string, setId: string, versionId?: string, packageForVersion?: string) {
  const record = isEngineRunId(setId) && (versionId === undefined || isEngineRunId(versionId))
    ? await getWorkspaceEngineEvalSetVersion(workspaceId, setId, versionId) : undefined;
  if (!record) return instructionJson({ error: "engine_eval_set_version_not_found" }, 404);
  if (packageForVersion === undefined) return instructionJson({ version: versionView(record) });
  if (packageForVersion !== record.fingerprint) throw new WorkspaceEngineError(409, "engine_eval_set_version_changed");
  const definition = readEngineEvalSetDefinition(record.definitionJson);
  const version = versionView(record, definition);
  return instructionJson(sealEngineEvalSetPackage({ setId, versionId: version.versionId, fingerprint: version.fingerprint }, definition));
}
