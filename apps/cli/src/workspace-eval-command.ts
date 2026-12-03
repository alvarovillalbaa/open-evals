import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { stableHash, stableStringify } from "../../../packages/core/src/hash.ts";
import {
  BATCHED_ENGINE_PLAN_SCHEMA, PINNED_ENGINE_PLAN_SCHEMA, SPAN_ENGINE_PLAN_SCHEMA,
  ENGINE_EVAL_SET_IMPORT_SCHEMA, ENGINE_EVAL_SET_PACKAGE_BYTES, ENGINE_RECORD_BYTES, isEngineRunId,
  prepareEngineEvalSetImport, prepareWorkspaceEngineDraft, prepareWorkspaceReleaseMatrixRequest,
  prepareWorkspaceReleaseRequest, readEngineEvalSetPackage, readWorkspaceReleaseMatrixReview,
  readWorkspaceEngineRetrievalCapture, readWorkspaceReleaseRun, sealEngineEvalSetPackage, validateWorkspaceReleaseArtifact,
  type WorkspaceEnginePlan,
} from "../../../packages/core/src/workspace-engine-run.ts";
import { parseJsonWithRootFields } from "../../../packages/core/src/strict-json.ts";
import { CliError, type CliContext, type CommandSpec, type Parsed } from "./cli-args.ts";
import { readBytes, writePrivateBytes } from "./private-files.ts";
import { pinnedVersionContent, readVersion as readDatasetVersion } from "./workspace-dataset-command.ts";
import { runWorkspaceEval } from "./workspace-eval.ts";
import { parseWorkspaceJson, runWorkspaceFileCli, workspaceEndpoint, workspaceFileRequest, workspaceSessionOptions } from "./workspace-file-command.ts";
import { isLoopbackWorkspace, readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-session.ts";

export const EVAL_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  "eval run": { flags: ["--file", "--session-file"], required: ["--file"] },
  "eval step": { flags: ["--file", "--session-file"], required: ["--file"] },
  "eval status": { flags: ["--run-id", "--session-file"], required: ["--run-id"] },
  "eval cancel": { flags: ["--file", "--session-file"], required: ["--file"] },
  "eval export": { flags: ["--run-id", "--artifact-fingerprint", "--out", "--session-file"], required: ["--run-id", "--out"] },
  "eval verify": { flags: ["--run-id", "--artifact-fingerprint", "--session-file"], required: ["--run-id", "--artifact-fingerprint"] },
  "eval set-export": { flags: ["--set-id", "--version-id", "--version-fingerprint", "--out", "--session-file"],
    required: ["--set-id", "--version-id", "--version-fingerprint", "--out"] },
  "eval set-import": { flags: ["--file", "--package-fingerprint", "--destination-file", "--out", "--session-file"],
    required: ["--file", "--package-fingerprint", "--destination-file", "--out"] },
  "eval transfer-plan": { flags: ["--file", "--source-file", "--artifact-fingerprint", "--out", "--session-file"],
    required: ["--file", "--source-file", "--artifact-fingerprint", "--out"] },
  "eval comparison-pin": { flags: ["--file"], required: ["--file"] },
  "eval compare": { flags: ["--file", "--plan-fingerprint", "--out", "--session-file"], required: ["--file", "--plan-fingerprint", "--out"] },
  "eval review": { flags: ["--file", "--plan-fingerprint", "--out", "--session-file"], required: ["--file", "--plan-fingerprint", "--out"] },
  "eval replay-comparison": { flags: ["--file", "--plan-fingerprint", "--report", "--baseline", "--candidate"],
    required: ["--file", "--plan-fingerprint", "--report", "--baseline", "--candidate"] },
};

export const EVAL_HELP = [
  "eval run --file run.json",
  "eval step --file step.json",
  "eval status --run-id ID",
  "eval cancel --file cancel.json",
  "eval export --run-id ID [--artifact-fingerprint SHA256] --out PATH",
  "eval verify --run-id ID --artifact-fingerprint SHA256",
  "eval set-export --set-id ID --version-id ID --version-fingerprint SHA256 --out evaluator-set.json",
  "eval set-import --file evaluator-set.json --package-fingerprint SHA256 --destination-file destination.json --out receipt.json",
  "eval transfer-plan --file transfer.json --source-file source-run.json --artifact-fingerprint SHA256 --out destination-run.json",
  "eval comparison-pin --file release-request.json",
  "eval compare --file release-request.json --plan-fingerprint SHA256 --out comparison.json",
  "eval review --file review-request.json --plan-fingerprint SHA256 --out review.json",
  "eval replay-comparison --file release-request.json --plan-fingerprint SHA256 --report comparison.json --baseline baseline.json --candidate candidate.json",
];

type Env = NonNullable<CliContext["env"]>;
const bad = (code: string) => new WorkspaceEvalCliError("eval_" + code);
const isSha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const evaluatorSetPath = "/api/v1/engine-eval-sets";
const decode = (raw: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
const pinProgram = [
  "import sys",
  "from hashlib import sha256",
  "from open_evals_engine.artifacts import PLAN_BYTES, encode_artifact, parse_artifact",
  "plan = parse_artifact(sys.stdin.buffer.read(PLAN_BYTES + 1), PLAN_BYTES)",
  "print(sha256(encode_artifact(plan)).hexdigest())",
].join("\n");

function engine(args: string[], input: string, env: Env, operation = "comparison") {
  const result = spawnSync(env.OPEN_EVALS_PYTHON ?? "python3", ["-P", "-B", ...args], {
    env: { PATH: env.PATH, PYTHONPATH: env.PYTHONPATH, PYTHONNOUSERSITE: "1" },
    input, timeout: 30_000, maxBuffer: 16 * 1024,
  });
  if (result.error || result.status === null) throw bad(operation + "_engine_unavailable");
  if (result.status !== 0) throw bad(operation + "_engine_rejected");
  return result.stdout;
}

function transferObject(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw bad("transfer_invalid");
  return value as Record<string, unknown>;
}

function transferArchiveSpan(rows: WorkspaceEnginePlan["rows"], value: unknown,
  workspaceId: string, datasetVersionId: string) {
  if (!Array.isArray(value) || value.length !== rows.length || !rows.length) throw bad("transfer_archive_coverage_mismatch");
  const archiveIds = new Set<string>();
  const byRow = new Map<string, { archiveId: string; artifactFingerprint: string; archiveFingerprint: string }>();
  for (const candidate of value) {
    const receipt = transferObject(candidate);
    const { archiveId, rowId, artifactFingerprint, archiveFingerprint } = receipt;
    if (receipt.workspaceId !== workspaceId || receipt.datasetVersionId !== datasetVersionId
        || !isEngineRunId(archiveId) || typeof rowId !== "string" || byRow.has(rowId)
        || archiveIds.has(archiveId) || !isSha(artifactFingerprint) || !isSha(archiveFingerprint)) {
      throw bad("transfer_archive_receipt_mismatch");
    }
    archiveIds.add(archiveId);
    byRow.set(rowId, { archiveId, artifactFingerprint, archiveFingerprint });
  }
  let nodeId: string | undefined;
  let sourceKind: string | undefined;
  const archives: { archiveId: string; expectedArtifactFingerprint: string }[] = [];
  const rebound: WorkspaceEnginePlan["rows"] = rows.map(row => {
    const provenance = transferObject(row.observation_provenance);
    const { kind, node_id, system_id, binding_fingerprint, projection_fingerprint, source_artifact_fingerprint } = provenance;
    const native = kind === "workspace_system_span";
    const archived = kind === "workspace_system_archive_span";
    if ((!native && !archived) || Object.keys(provenance).length !== (native ? 7 : 8)
        || !isEngineRunId(native ? provenance.source_run_id : provenance.source_archive_id)
        || archived && !isSha(provenance.archive_fingerprint) || typeof node_id !== "string" || typeof system_id !== "string"
        || !isSha(binding_fingerprint) || !isSha(projection_fingerprint) || !isSha(source_artifact_fingerprint)
        || nodeId !== undefined && node_id !== nodeId || sourceKind !== undefined && kind !== sourceKind) {
      throw bad("transfer_archive_source_invalid");
    }
    nodeId = node_id;
    sourceKind = kind;
    const receipt = byRow.get(row.row_id);
    if (!receipt || receipt.artifactFingerprint !== source_artifact_fingerprint) throw bad("transfer_archive_source_mismatch");
    archives.push({ archiveId: receipt.archiveId, expectedArtifactFingerprint: receipt.artifactFingerprint });
    return { ...row, observation_provenance: {
      kind: "workspace_system_archive_span", source_archive_id: receipt.archiveId, archive_fingerprint: receipt.archiveFingerprint,
      system_id, node_id, binding_fingerprint, projection_fingerprint, source_artifact_fingerprint,
    } };
  });
  return { rows: rebound, selection: { nodeId: nodeId!, archives } };
}

async function transferRun(parsed: Parsed, env: Env) {
  const flags = parsed.values;
  const expected = flags.get("--artifact-fingerprint");
  if (!isSha(expected)) throw bad("transfer_source_pin_invalid");
  const raw = decode(await readBytes(flags.get("--source-file")!, ENGINE_RECORD_BYTES));
  let sourceRecord;
  try { sourceRecord = readWorkspaceReleaseRun(raw, expected); }
  catch { throw bad("transfer_source_pin_mismatch"); }
  const input = transferObject(parseWorkspaceJson(await readBytes(flags.get("--file")!, 2 * 1024 * 1024)));
  const archiveTransfer = input.schemaVersion === "workspace-engine-run-transfer-v2";
  if ((!archiveTransfer && input.schemaVersion !== "workspace-engine-run-transfer-v1")
      || Object.keys(input).length !== (archiveTransfer ? 6 : 5)
      || !isEngineRunId(input.runId)) throw bad("transfer_invalid");
  const { content: sourceContent, rows: sourceRows } = pinnedVersionContent(input.sourceDataset);
  const dataset = transferObject(input.datasetReceipt);
  const evaluator = transferObject(input.evaluatorReceipt);
  const { workspaceId, datasetId, versionId, datasetVersionId } = dataset;
  if (dataset.schemaVersion !== "open-evals-version-import-receipt-v1"
      || evaluator.schemaVersion !== "workspace-engine-eval-set-import-receipt-v1"
      || typeof workspaceId !== "string" || !workspaceId || evaluator.workspaceId !== workspaceId
      || !isEngineRunId(datasetId) || !isEngineRunId(versionId) || typeof datasetVersionId !== "string"
      || !isSha(dataset.recordFingerprint) || !isSha(dataset.contentFingerprint)
      || dataset.sourceFingerprint !== sourceContent.fingerprint) throw bad("transfer_receipt_mismatch");
  const verified = transferObject(parseWorkspaceJson(engine(["-m", "open_evals_engine", "verify", "-"], raw, env, "transfer")));
  if (verified.verified !== true || verified.fingerprint !== expected) throw bad("transfer_source_verification_failed");
  const sourcePlan = sourceRecord.plan as WorkspaceEnginePlan;
  const { schema, eval_set_version: originalSet } = sourcePlan;
  const batched = schema === BATCHED_ENGINE_PLAN_SCHEMA;
  const span = schema === SPAN_ENGINE_PLAN_SCHEMA;
  const sourceBound = sourcePlan.rows.some(row => Object.hasOwn(row, "observation_provenance"));
  if (!(schema === PINNED_ENGINE_PLAN_SCHEMA || batched || span) || !originalSet
      || (archiveTransfer ? !span || !sourceBound : sourceBound)) {
    throw bad("transfer_source_profile_unsupported");
  }
  if (sourcePlan.dataset !== "dataset_" + stableHash(transferObject(sourceContent.version).id, 64)) {
    throw bad("transfer_source_dataset_mismatch");
  }
  const originalRef = { setId: originalSet.set_id, versionId: originalSet.version_id, fingerprint: originalSet.fingerprint };
  const sourcePackage = sealEngineEvalSetPackage(originalRef, {
    draft: { name: sourcePlan.eval_set, threshold: sourcePlan.threshold, evaluators: sourcePlan.evaluators },
    implementations: originalSet.implementations,
  });
  const evalSetVersion = transferObject(evaluator.evalSetVersion);
  const { setId, versionId: setVersionId, fingerprint } = evalSetVersion;
  if (!isDeepStrictEqual(evaluator.source, originalRef) || evaluator.sourcePackageFingerprint !== sourcePackage.fingerprint
      || !isEngineRunId(setId) || !isEngineRunId(setVersionId) || !isSha(fingerprint)) throw bad("transfer_evaluator_mismatch");
  const { endpoint, sessionFile } = workspaceSessionOptions(parsed, env);
  if (!sessionFile && !isLoopbackWorkspace(endpoint)) throw bad("transfer_session_required");
  const cookie = sessionFile ? await readWorkspaceSessionCookie(endpoint, sessionFile) : undefined;
  const request = workspaceFileRequest(endpoint, cookie, 8 * 1024 * 1024, "eval_transfer_timeout");
  const session = transferObject(parseWorkspaceJson((await request("/api/v1/auth/session", [200])).raw));
  if (session.authenticated !== true || session.workspaceId !== workspaceId) throw bad("transfer_workspace_mismatch");
  const [destinationRecord, evaluatorReply] = await Promise.all([
    readDatasetVersion("version", request, datasetId, versionId),
    request(`${evaluatorSetPath}/${setId}/versions/${setVersionId}`, [200]),
  ]);
  const savedSet = transferObject(transferObject(parseWorkspaceJson(evaluatorReply.raw)).version);
  if (savedSet.setId !== setId || savedSet.versionId !== setVersionId || savedSet.fingerprint !== fingerprint
      || savedSet.sourcePackageFingerprint !== sourcePackage.fingerprint) throw bad("transfer_saved_evaluator_mismatch");
  const { content: destContent, rows: destRows } = pinnedVersionContent(destinationRecord.content);
  const { id: destStorageId, publicId: destVersionId } = transferObject(destContent.version);
  if (destinationRecord.fingerprint !== dataset.recordFingerprint || destinationRecord.workspaceId !== workspaceId
      || destContent.workspaceId !== workspaceId || destContent.fingerprint !== dataset.contentFingerprint
      || destStorageId !== datasetVersionId || destVersionId !== versionId
      || transferObject(destContent.dataset).publicId !== datasetId || sourceRows.length !== destRows.length
      || sourceRows.some((row, i) => stableStringify(row.fields) !== stableStringify(destRows[i]!.fields))) {
    throw bad("transfer_saved_dataset_mismatch");
  }
  const rowIds = sourceRows.map((row, i) => ({ sourceRowId: row.id, destinationRowId: destRows[i]!.id }));
  const mapping = new Map(rowIds.map(row => [row.sourceRowId, row.destinationRowId]));
  if (!isDeepStrictEqual(dataset.rowIds, rowIds) || mapping.size !== sourcePlan.rows.length
      || sourcePlan.rows.some(row => !mapping.has(row.row_id))) throw bad("transfer_row_mapping_mismatch");
  const rows: WorkspaceEnginePlan["rows"] = sourcePlan.rows.map(row => ({ ...row, row_id: mapping.get(row.row_id)! }));
  const archivedSpan = archiveTransfer
    ? transferArchiveSpan(rows, input.archiveReceipts, workspaceId, datasetVersionId) : undefined;
  const observations = archivedSpan ? { systemArchive: archivedSpan.selection } : {
    outputs: rows.map(row => {
      const retrieval = readWorkspaceEngineRetrievalCapture(row.metadata);
      return { rowId: row.row_id, output: row.output, ...(row.trace === undefined ? {} : { trace: row.trace }),
        ...(retrieval === undefined ? {} : { retrieval }) };
    }),
  };
  const run = prepareWorkspaceEngineDraft({
    schemaVersion: archivedSpan ? "workspace-engine-run-request-v6" : batched ? "workspace-engine-run-request-v3"
      : span ? "workspace-engine-run-request-v4" : "workspace-engine-run-request-v2",
    runId: input.runId, datasetVersionId, evalSetVersion, ...observations,
    ...(batched ? { stopPolicy: sourcePlan.stop_policy } : span ? { unit: sourcePlan.unit } : {}),
  });
  const expectedPlan = { ...sourcePlan, dataset: "dataset_" + stableHash(datasetVersionId, 64), rows: archivedSpan?.rows ?? rows,
    eval_set_version: { ...originalSet, set_id: setId, version_id: setVersionId, fingerprint } };
  const { raw: previewRaw } = await request("/api/v1/run-plans/resolve", [200], JSON.stringify(run));
  const preview = transferObject(parseWorkspaceJson(previewRaw));
  if (stableStringify(preview.plan) !== stableStringify(expectedPlan)
      || preview.requestFingerprint !== stableHash(run, 64) || !isSha(preview.datasetSnapshotFingerprint)) {
    throw bad("transfer_plan_mismatch");
  }
  return { runId: run.runId, workspaceId, sourceFingerprint: expected, datasetVersionId,
    requestFingerprint: preview.requestFingerprint, datasetSnapshotFingerprint: preview.datasetSnapshotFingerprint,
    artifactWrite: await writePrivateBytes(flags.get("--out")!, Buffer.from(JSON.stringify(run) + "\n")) };
}

async function transferEvaluatorSet(parsed: Parsed, env: Env) {
  const { endpoint, sessionFile } = workspaceSessionOptions(parsed, env);
  if (!sessionFile && !isLoopbackWorkspace(endpoint)) throw bad("set_session_required");
  const cookie = sessionFile ? await readWorkspaceSessionCookie(endpoint, sessionFile) : undefined;
  const request = workspaceFileRequest(endpoint, cookie, ENGINE_EVAL_SET_PACKAGE_BYTES, "engine_eval_set_request_timeout");
  const flags = parsed.values;
  const output = flags.get("--out")!;

  if (parsed.command === "eval set-export") {
    const setId = flags.get("--set-id"), versionId = flags.get("--version-id"), fingerprint = flags.get("--version-fingerprint");
    if (!isEngineRunId(setId) || !isEngineRunId(versionId) || !isSha(fingerprint)) throw bad("set_version_pin_invalid");
    const source = { setId, versionId, fingerprint };
    const { raw } = await request(`${evaluatorSetPath}/${setId}/versions/${versionId}?packageForVersion=${fingerprint}`, [200]);
    let transported;
    try { transported = readEngineEvalSetPackage(parseWorkspaceJson(raw)); }
    catch { throw bad("set_package_response_invalid"); }
    if (!isDeepStrictEqual(source, transported.source)) throw bad("set_version_pin_mismatch");
    return { exitCode: 0, value: { packageFingerprint: transported.fingerprint, source,
      artifactWrite: await writePrivateBytes(output, raw) } };
  }

  const input = {
    schemaVersion: ENGINE_EVAL_SET_IMPORT_SCHEMA,
    destination: parseWorkspaceJson(await readBytes(flags.get("--destination-file")!, 8192)),
    packageFingerprint: flags.get("--package-fingerprint"),
    package: parseWorkspaceJson(await readBytes(flags.get("--file")!, ENGINE_EVAL_SET_PACKAGE_BYTES)),
  };
  let transfer;
  try { transfer = prepareEngineEvalSetImport(input); } catch { throw bad("set_import_input_invalid"); }
  const { workspaceId, draft, transported } = transfer;
  const { setId, versionId, expectedVersionId, name, threshold, evaluators } = draft;
  const { raw, status } = await request(evaluatorSetPath, [200, 201], JSON.stringify(input));
  const result = parseWorkspaceJson(raw) as { replayed?: unknown; version?: Record<string, unknown> } | null;
  const version = result?.version;
  if (!result || !version || result.replayed !== (status === 200) || version.schemaVersion !== "workspace-engine-eval-set-version-v1" ||
    version.setId !== setId || version.versionId !== versionId || version.predecessorVersionId !== expectedVersionId ||
    version.name !== name || version.threshold !== threshold || !isDeepStrictEqual(version.evaluators, evaluators) ||
    !isDeepStrictEqual(version.implementations, transported.implementations) ||
    version.sourcePackageFingerprint !== transported.fingerprint || !isSha(version.fingerprint)) {
    throw bad("set_import_response_invalid");
  }
  const saved = await request(`${evaluatorSetPath}/${setId}/versions/${versionId}`, [200]);
  if (!isDeepStrictEqual(parseWorkspaceJson(saved.raw), { version })) throw bad("set_import_readback_mismatch");
  const receipt = { schemaVersion: "workspace-engine-eval-set-import-receipt-v1", workspaceId,
    source: transported.source, sourcePackageFingerprint: transported.fingerprint,
    evalSetVersion: { setId, versionId, fingerprint: version.fingerprint } };
  return { exitCode: 0, value: { ...receipt, replayed: result.replayed,
    artifactWrite: await writePrivateBytes(output, Buffer.from(JSON.stringify(receipt) + "\n")) } };
}

async function releaseComparison(parsed: Parsed, env: Env) {
  const flags = parsed.values;
  const body = await readBytes(flags.get("--file")!, ENGINE_RECORD_BYTES + 4096);
  const reviewing = parsed.command === "eval review";
  const draft = (() => {
    try {
      const { value, fields } = parseJsonWithRootFields(decode(body));
      if (reviewing) return { ...prepareWorkspaceReleaseMatrixRequest(value), calibrationText: fields.get("calibration") };
      return { ...prepareWorkspaceReleaseRequest(value), calibrationText: fields.get("calibration") };
    } catch { throw bad("release_request_invalid"); }
  })();
  const { plan, calibration, calibrationText } = draft;
  const expected = flags.get("--plan-fingerprint");
  if (parsed.command !== "eval comparison-pin" && !isSha(expected)) throw bad("comparison_plan_pin_invalid");
  const planFingerprint = engine(["-c", pinProgram], JSON.stringify(plan), env).toString("utf8").trim();
  if (!isSha(planFingerprint)) throw bad("comparison_engine_response_invalid");
  if (parsed.command === "eval comparison-pin") return { exitCode: 0, value: { planFingerprint } };
  if (planFingerprint !== expected) throw bad("comparison_plan_pin_mismatch");

  const comparing = parsed.command === "eval compare";
  let raw;
  if (comparing || reviewing) {
    const { endpoint, sessionFile } = workspaceSessionOptions(parsed, env);
    if (!sessionFile && !isLoopbackWorkspace(endpoint)) throw bad("comparison_session_required");
    const cookie = sessionFile ? await readWorkspaceSessionCookie(endpoint, sessionFile) : undefined;
    const request = workspaceFileRequest(endpoint, cookie, ENGINE_RECORD_BYTES, "eval_comparison_request_timeout");
    ({ raw } = await request(reviewing ? "/api/v1/engine-runs/review" : "/api/v1/engine-runs/compare", [200], body));
  } else {
    raw = await readBytes(flags.get("--report")!, ENGINE_RECORD_BYTES);
  }
  if ("page" in draft) {
    let review;
    try { review = readWorkspaceReleaseMatrixReview(decode(raw), draft.page); }
    catch { throw bad("matrix_review_artifact_invalid"); }
    if (review.planFingerprint !== planFingerprint) throw bad("comparison_plan_pin_mismatch");
    return { exitCode: 0, value: { ...review, artifactWrite: await writePrivateBytes(flags.get("--out")!, raw) } };
  }
  const { recordText, fingerprint, decision } = (() => {
    try {
      const recordText = decode(raw);
      validateWorkspaceReleaseArtifact(recordText, plan, calibration);
      const record = parseWorkspaceJson(raw) as { fingerprint: string; decision: "pass" | "fail"; plan_fingerprint: string };
      if (record.plan_fingerprint !== expected) throw bad("comparison_plan_pin_mismatch");
      return { recordText, fingerprint: record.fingerprint, decision: record.decision };
    } catch { throw bad("comparison_artifact_invalid"); }
  })();
  const receipt = { fingerprint, planFingerprint, decision };
  if (comparing) {
    return { exitCode: decision === "pass" ? 0 : 3, value: { ...receipt, artifactWrite: await writePrivateBytes(flags.get("--out")!, raw) } };
  }
  const [baseline, candidate] = await Promise.all((["baseline", "candidate"] as const).map(async arm => {
    const source = decode(await readBytes(flags.get(`--${arm}`)!, ENGINE_RECORD_BYTES));
    try { readWorkspaceReleaseRun(source, plan[arm].result_fingerprint); }
    catch { throw bad("comparison_source_pin_mismatch"); }
    return source;
  }));
  const sources = `{"baseline":${baseline},"candidate":${candidate}${calibrationText === undefined ? "" : `,"calibration":${calibrationText}`}}`;
  const verification = `{"record":${recordText},"sources":${sources},"expected_plan_fingerprint":${JSON.stringify(expected)}}`;
  let result;
  try { result = parseWorkspaceJson(engine(["-m", "open_evals_engine", "release-source-verify", "-"], verification, env)); }
  catch (error) {
    if (error instanceof WorkspaceEvalCliError) throw error;
    throw bad("comparison_engine_response_invalid");
  }
  if (!isDeepStrictEqual(result, { verified: true, fingerprint, decision, plan_fingerprint: planFingerprint })) {
    throw bad("comparison_engine_response_invalid");
  }
  return { exitCode: 0, value: { ...receipt, verified: true } };
}

export async function runEvalCommand(parsed: Parsed, env: Env) {
  const flags = parsed.values;
  if (parsed.command === "eval set-export" || parsed.command === "eval set-import") {
    return transferEvaluatorSet(parsed, env);
  }
  if (parsed.command === "eval transfer-plan") return { exitCode: 0, value: await transferRun(parsed, env) };
  if (parsed.command === "eval compare" || parsed.command === "eval comparison-pin"
    || parsed.command === "eval replay-comparison" || parsed.command === "eval review") {
    if (flags.has("--api-key")) throw new CliError("unsupported_flag", "--api-key");
    return releaseComparison(parsed, env);
  }
  const explicitApiKey = flags.get("--api-key");
  const explicitSessionFile = flags.get("--session-file");
  if (explicitSessionFile && explicitApiKey) throw new CliError("eval_credentials_conflict");
  const sessionFile = explicitSessionFile ?? (explicitApiKey ? undefined : env.OPEN_EVALS_SESSION_FILE);
  const value = await runWorkspaceEval(parsed.command, {
    endpoint: workspaceEndpoint(parsed, env), apiKey: explicitApiKey ?? env.OPEN_EVALS_API_KEY, sessionFile,
    file: flags.get("--file"), runId: flags.get("--run-id"), out: flags.get("--out"), artifactFingerprint: flags.get("--artifact-fingerprint"),
  });
  return { exitCode: 0, value };
}

export function runEvalCli(args: readonly string[], context: CliContext) {
  return runWorkspaceFileCli({ name: "eval", commands: EVAL_COMMANDS, help: EVAL_HELP, run: runEvalCommand }, args, context);
}
