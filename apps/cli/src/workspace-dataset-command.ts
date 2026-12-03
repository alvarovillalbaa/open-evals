import { fileURLToPath } from "node:url";
import { stableHash, textHash } from "../../../packages/core/src/hash.ts";
import type { CliContext, CommandSpec, Parsed } from "./cli-args.ts";
import { readBytes, writePrivateBytes } from "./private-files.ts";
import { runSystemEngine } from "./system/registry.mjs";
import { parseWorkspaceJson, runWorkspaceFileCli, workspaceFileRequest, workspaceSessionOptions } from "./workspace-file-command.ts";
import { isLoopbackWorkspace, readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-session.ts";

const requestBytes = 2 * 1024 * 1024;
const base = "/api/v1/custom-datasets";
const formats = {
  reference: {
    command: "snapshot-reference-workspace", schema: "open-evals-production-reference-workspace-draft-v1",
    pin: "referenceFingerprint", metadata: "production_candidate", metadataPin: "reference_fingerprint",
    requestBytes: 6 * 1024 * 1024 + 9216,
  },
  fixture: {
    command: "dataset-workspace-draft", schema: "open-evals-fixture-workspace-draft-v1",
    pin: "preparationFingerprint", metadata: "fixture_preparation", metadataPin: "preparation_fingerprint",
    requestBytes: 1024 * 1024 + 9216,
  },
  revision: {
    command: "dataset-revision-workspace", schema: "open-evals-reviewed-revision-workspace-draft-v1",
    pin: "revisionFingerprint", metadata: "reviewed_revision", metadataPin: "revision_fingerprint",
    requestBytes: 13 * 1024 * 1024 + 13 * 1024,
  },
} as const;
type DatasetKind = keyof typeof formats;
type CliDatasetKind = DatasetKind | "version";
const datasetInputsSchema = (kind: DatasetKind) => `open-evals-${kind}-eval-inputs-v1`;
const intentSchema = (kind: DatasetKind) => `open-evals-${kind}-import-intent-v1`;
const receiptSchema = (kind: DatasetKind) => `open-evals-${kind}-import-receipt-v1`;
const draftSchema = "custom-dataset-draft-v1";
const cohortCommand = "dataset fixture-cohorts";
const cohortRequestSchema = "open-evals-workspace-fixture-cohorts-request-v1";
const cohortRequestBytes = 4 * 1024 * 1024 + 16 * 1024;
const fileFlags = ["--file", "--out"] as const;
const previewFlags = [...fileFlags, "--session-file"] as const;
const pinnedFlags = [...previewFlags, "--artifact-fingerprint"] as const;
const requiredPin = [...fileFlags, "--artifact-fingerprint"] as const;
const versionExportFlags = ["--dataset-id", "--version-id", "--version-fingerprint", "--out"] as const;
const transferSchema = "custom-dataset-transfer-v1";
const transferSaveSchema = "custom-dataset-transfer-save-v1";
const versionIntentSchema = "open-evals-version-import-intent-v1";
const commands: Readonly<Record<string, CommandSpec>> = Object.fromEntries<CommandSpec>(
  [
    ...Object.keys(formats).flatMap(kind => [
      [`dataset ${kind}-preview`, { flags: previewFlags, required: fileFlags }] as const,
      ...["save", "inputs"].map(operation => [`dataset ${kind}-${operation}`, {
        flags: pinnedFlags, required: requiredPin,
      }] as const),
    ]),
    [cohortCommand, { flags: previewFlags, required: fileFlags }],
    ["dataset version-export", { flags: [...versionExportFlags, "--session-file"], required: versionExportFlags }],
    ["dataset version-preview", { flags: previewFlags, required: fileFlags }],
    ["dataset version-save", { flags: pinnedFlags, required: requiredPin }],
  ],
);
const help = Object.keys(formats).flatMap(kind => [
  `dataset ${kind}-preview --file destination-request.json --out intent.json`,
  `dataset ${kind}-save --file intent.json --artifact-fingerprint SHA256 --out receipt.json`,
  `dataset ${kind}-inputs --file receipt.json --artifact-fingerprint SHA256 --out inputs.json`,
]).concat(
  `${cohortCommand} --file cohort-request.json --out workspace-cohorts.json`,
  "dataset version-export --dataset-id ID --version-id ID --version-fingerprint SHA256 --out version.json",
  "dataset version-preview --file transfer.json --out intent.json",
  "dataset version-save --file intent.json --artifact-fingerprint SHA256 --out receipt.json",
);

type JsonObject = Record<string, unknown>;
type Send = ReturnType<typeof workspaceFileRequest>;
type Draft = JsonObject & { datasetId: string; versionId: string; sourceText: string };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const invalid = (kind: CliDatasetKind, code = "response_invalid") => new WorkspaceEvalCliError(`dataset_${kind}_${code}`);

export function hasDatasetInputSourcePin(source: JsonObject): boolean {
  const kind = (Object.keys(formats) as DatasetKind[]).find(kind => source.schemaVersion === datasetInputsSchema(kind));
  return kind !== undefined && sha(source[formats[kind].pin]);
}

function object(kind: CliDatasetKind, value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid(kind);
  return value as JsonObject;
}

function pinned(kind: CliDatasetKind, value: unknown, schema: string): JsonObject & { fingerprint: string } {
  const record = object(kind, value);
  const { fingerprint, ...body } = record;
  if (body.schemaVersion !== schema || !sha(fingerprint) || fingerprint !== stableHash(body, 64)) throw invalid(kind);
  return { ...body, fingerprint };
}

function draftOf(kind: DatasetKind, value: unknown): Draft {
  const draft = object(kind, value);
  const { datasetId, versionId, sourceText } = draft;
  if (draft.schemaVersion !== draftSchema || typeof datasetId !== "string" || !uuid.test(datasetId)
      || typeof versionId !== "string" || !uuid.test(versionId) || typeof sourceText !== "string") throw invalid(kind);
  return { ...draft, datasetId, versionId, sourceText };
}

function json(kind: CliDatasetKind, raw: Buffer) {
  try { return object(kind, parseWorkspaceJson(raw)); }
  catch { throw invalid(kind); }
}

async function publish(path: string, value: JsonObject) {
  return writePrivateBytes(path, Buffer.from(JSON.stringify(value, null, 2) + "\n"));
}

async function assertWorkspace(kind: CliDatasetKind, send: Send, workspaceId: string) {
  const { raw } = await send("/api/v1/auth/session", [200]);
  const session = json(kind, raw);
  if (session.authenticated !== true || session.workspaceId !== workspaceId) {
    throw invalid(kind, "workspace_mismatch");
  }
}

export async function readVersion(kind: CliDatasetKind, send: Send, datasetId: string, versionId: string) {
  const { raw } = await send(`${base}/${datasetId}/versions/${versionId}`, [200]);
  return pinned(kind, json(kind, raw).record, "custom-dataset-record-v1");
}

export function pinnedVersionContent(value: unknown) {
  const content = pinned("version", value, "custom-dataset-version-v1");
  if (!Array.isArray(content.rows) || !content.rows.length) throw invalid("version");
  const rows = content.rows.map(raw => {
    const { id, ...fields } = object("version", raw);
    if (typeof id !== "string" || !id || typeof fields.rowKey !== "string" || !fields.rowKey) throw invalid("version");
    return { id, fields };
  });
  return { content, rows };
}

function versionTransfer(value: unknown) {
  const transfer = object("version", value);
  const destination = object("version", transfer.destination);
  const { workspaceId, datasetId, versionId } = destination;
  const source = pinnedVersionContent(transfer.source);
  if (transfer.schemaVersion !== transferSchema || source.content.fingerprint !== transfer.sourceFingerprint
      || typeof workspaceId !== "string" || !workspaceId || typeof datasetId !== "string" || !uuid.test(datasetId)
      || typeof versionId !== "string" || !uuid.test(versionId)) throw invalid("version", "transfer_mismatch");
  return { transfer, source, destination, workspaceId, datasetId, versionId };
}

function transferredRows(value: unknown, { source, destination, workspaceId, datasetId, versionId }: ReturnType<typeof versionTransfer>) {
  const { content, rows } = pinnedVersionContent(value);
  const dataset = object("version", content.dataset);
  const version = object("version", content.version);
  if (content.workspaceId !== workspaceId || dataset.publicId !== datasetId || dataset.name !== destination.name
      || version.publicId !== versionId || version.version !== destination.version
      || version.previousPublicVersionId !== destination.expectedVersionId || source.rows.length !== rows.length
      || rows.some((row, index) => stableHash(row.fields, 64) !== stableHash(source.rows[index]!.fields, 64))) {
    throw invalid("version", "projection_mismatch");
  }
  return { content, datasetVersionId: version.id, rowIds: rows.map((row, index) => ({
    sourceRowId: source.rows[index]!.id, destinationRowId: row.id,
  })) };
}

async function transferVersion(parsed: Parsed, endpoint: string, send: Send, out: string) {
  const flags = parsed.values;
  if (parsed.command === "dataset version-export") {
    const datasetId = flags.get("--dataset-id")!, versionId = flags.get("--version-id")!;
    const pin = flags.get("--version-fingerprint");
    if (!uuid.test(datasetId) || !uuid.test(versionId) || !sha(pin)) throw invalid("version", "source_pin_invalid");
    const record = await readVersion("version", send, datasetId, versionId);
    const { content, rows } = pinnedVersionContent(record.content);
    if (content.fingerprint !== pin || content.workspaceId !== record.workspaceId
        || object("version", content.dataset).publicId !== datasetId
        || object("version", content.version).publicId !== versionId) throw invalid("version", "source_pin_mismatch");
    return { sourceFingerprint: pin, rowCount: rows.length, artifactWrite: await publish(out, content) };
  }

  const previewing = parsed.command === "dataset version-preview";
  const input = json("version", await readBytes(flags.get("--file")!, requestBytes + (previewing ? 0 : 8192)));
  const intent = previewing ? undefined : pinned("version", input, versionIntentSchema);
  if (intent && (intent.fingerprint !== flags.get("--artifact-fingerprint") || intent.endpoint !== endpoint
      || !sha(intent.previewFingerprint) || !sha(intent.contentFingerprint))) throw invalid("version", "intent_mismatch");
  const version = versionTransfer(intent ? intent.transfer : input);
  const { transfer, source, workspaceId, datasetId, versionId } = version;
  await assertWorkspace("version", send, workspaceId);
  if (!intent) {
    const { raw } = await send(base + "/preview", [200], JSON.stringify(transfer));
    const preview = pinned("version", json("version", raw).preview, "custom-dataset-preview-v1");
    const { content } = transferredRows(preview.content, version);
    if (preview.workspaceId !== workspaceId) throw invalid("version", "workspace_mismatch");
    const body = { schemaVersion: versionIntentSchema, endpoint, transfer, previewFingerprint: preview.fingerprint,
      contentFingerprint: content.fingerprint };
    const fingerprint = stableHash(body, 64);
    return { workspaceId, datasetId, versionId, sourceFingerprint: source.content.fingerprint, fingerprint,
      intentWrite: await publish(out, { ...body, fingerprint }) };
  }

  const { raw, status } = await send(base, [200, 201], JSON.stringify({
    schemaVersion: transferSaveSchema, transfer, expectedPreviewFingerprint: intent.previewFingerprint,
  }));
  const response = json("version", raw);
  const record = pinned("version", response.record, "custom-dataset-record-v1");
  const manifest = object("version", record.manifest);
  const { content, datasetVersionId, rowIds } = transferredRows(record.content, version);
  if (response.replayed !== (status === 200) || record.workspaceId !== workspaceId || manifest.workspaceId !== workspaceId
      || manifest.previewFingerprint !== intent.previewFingerprint || manifest.contentFingerprint !== content.fingerprint
      || content.fingerprint !== intent.contentFingerprint || typeof datasetVersionId !== "string" || !datasetVersionId
      || (await readVersion("version", send, datasetId, versionId)).fingerprint !== record.fingerprint) {
    throw invalid("version", "receipt_mismatch");
  }
  const receipt = { schemaVersion: "open-evals-version-import-receipt-v1", workspaceId, datasetId, versionId,
    datasetVersionId, sourceFingerprint: source.content.fingerprint, intentFingerprint: intent.fingerprint,
    contentFingerprint: content.fingerprint, recordFingerprint: record.fingerprint };
  return { ...receipt, rowCount: rowIds.length, replayed: response.replayed,
    receiptWrite: await publish(out, { ...receipt, rowIds }) };
}

async function engineJson(kind: DatasetKind, command: string, input: Buffer) {
  const review = kind === "revision" ? json(kind, input) as {
    verification?: { request?: { candidate_request?: { source?: { kind?: string } } } };
  } : undefined;
  const systemSource = review?.verification?.request?.candidate_request?.source?.kind === "system";
  const verifier = systemSource ? ["--system-verifier", fileURLToPath(new URL("../bin/open-evals.mjs", import.meta.url))] : [];
  const { error, output } = await runSystemEngine([command, "-", ...verifier], input,
    { timeout: systemSource ? 100_000 : 25_000, maxBuffer: requestBytes + 8192 });
  if (error) throw invalid(kind, error.code === 2 ? "verification_failed" : "engine_unavailable");
  return json(kind, output);
}

async function replayDraft(kind: DatasetKind, input: Buffer) {
  const format = formats[kind];
  const { schema, draft, workspaceId, [format.pin]: sourceFingerprint } = await engineJson(kind, format.command, input);
  if (schema !== format.schema || typeof workspaceId !== "string" ||
      !sha(sourceFingerprint)) throw invalid(kind);
  return { draft: draftOf(kind, draft), workspaceId, sourceFingerprint };
}

async function previewImport(kind: DatasetKind, endpoint: string, send: Send, input: Buffer, out: string) {
  const format = formats[kind];
  const { draft, workspaceId, sourceFingerprint } = await replayDraft(kind, input);
  await assertWorkspace(kind, send, workspaceId);
  const { raw } = await send(base + "/preview", [200], JSON.stringify(draft));
  const preview = pinned(kind, json(kind, raw).preview, "custom-dataset-preview-v1");
  const intent = pinned(kind, preview.intent, "custom-dataset-intent-v1");
  const content = pinned(kind, preview.content, "custom-dataset-version-v1");
  if (preview.workspaceId !== workspaceId || intent.workspaceId !== workspaceId || content.workspaceId !== workspaceId ||
      intent.datasetId !== draft.datasetId || intent.versionId !== draft.versionId ||
      intent.sourceDigest !== textHash(draft.sourceText, 64) || intent.contentFingerprint !== content.fingerprint) throw invalid(kind);
  const body = {
    schemaVersion: intentSchema(kind), endpoint, workspaceId, [format.pin]: sourceFingerprint, draft,
    previewFingerprint: preview.fingerprint, contentFingerprint: content.fingerprint,
  };
  const fingerprint = stableHash(body, 64);
  const intentWrite = await publish(out, { ...body, fingerprint });
  return { workspaceId, datasetId: draft.datasetId, versionId: draft.versionId, [format.pin]: sourceFingerprint, fingerprint, intentWrite };
}

async function saveImport(kind: DatasetKind, endpoint: string, send: Send, input: Buffer, expected: string, out: string) {
  const { pin } = formats[kind];
  const intent = pinned(kind, json(kind, input), intentSchema(kind));
  if (intent.fingerprint !== expected || intent.endpoint !== endpoint || !sha(intent[pin]) ||
      typeof intent.workspaceId !== "string" || !sha(intent.previewFingerprint) || !sha(intent.contentFingerprint)) {
    throw invalid(kind, "intent_mismatch");
  }
  const draft = draftOf(kind, intent.draft);
  const request = JSON.stringify({
    schemaVersion: "custom-dataset-save-v1", draft, expectedPreviewFingerprint: intent.previewFingerprint,
  });
  await assertWorkspace(kind, send, intent.workspaceId);
  const { raw, status } = await send(base, [200, 201], request);
  const response = json(kind, raw);
  const record = pinned(kind, response.record, "custom-dataset-record-v1");
  const manifest = object(kind, record.manifest);
  const content = pinned(kind, record.content, "custom-dataset-version-v1");
  const dataset = object(kind, content.dataset);
  const version = object(kind, content.version);
  if (response.replayed !== (status === 200) || record.workspaceId !== intent.workspaceId ||
      manifest.workspaceId !== intent.workspaceId || content.workspaceId !== intent.workspaceId ||
      dataset.publicId !== draft.datasetId || version.publicId !== draft.versionId ||
      manifest.datasetId !== dataset.id || manifest.versionId !== version.id ||
      manifest.previewFingerprint !== intent.previewFingerprint ||
      manifest.contentFingerprint !== intent.contentFingerprint || content.fingerprint !== intent.contentFingerprint) throw invalid(kind);

  const recovered = await readVersion(kind, send, draft.datasetId, draft.versionId);
  const datasetVersionId = version.id;
  if (recovered.fingerprint !== record.fingerprint || typeof datasetVersionId !== "string" || !datasetVersionId) throw invalid(kind);
  const receipt = {
    schemaVersion: receiptSchema(kind), workspaceId: intent.workspaceId,
    datasetId: draft.datasetId, versionId: draft.versionId, datasetVersionId,
    [pin]: intent[pin], intentFingerprint: intent.fingerprint,
    contentFingerprint: content.fingerprint, recordFingerprint: record.fingerprint,
  };
  const receiptWrite = await publish(out, receipt);
  return { ...receipt, replayed: response.replayed, receiptWrite };
}

async function readImportedVersion(kind: DatasetKind, send: Send, receipt: JsonObject, expected: string) {
  const format = formats[kind];
  const { datasetId, versionId, workspaceId, datasetVersionId, [format.pin]: sourceFingerprint,
    contentFingerprint, recordFingerprint } = receipt;
  if (receipt.schemaVersion !== receiptSchema(kind) || typeof datasetId !== "string" || !uuid.test(datasetId) ||
      typeof versionId !== "string" || !uuid.test(versionId) || typeof workspaceId !== "string" ||
      typeof datasetVersionId !== "string" || !datasetVersionId || !sha(sourceFingerprint) ||
      !sha(contentFingerprint) || !sha(recordFingerprint) || recordFingerprint !== expected) {
    throw invalid(kind, "receipt_mismatch");
  }
  await assertWorkspace(kind, send, workspaceId);
  const record = await readVersion(kind, send, datasetId, versionId);
  const content = pinned(kind, record.content, "custom-dataset-version-v1");
  const dataset = object(kind, content.dataset);
  const version = object(kind, content.version);
  if (record.fingerprint !== recordFingerprint || record.workspaceId !== workspaceId ||
      content.workspaceId !== workspaceId || content.fingerprint !== contentFingerprint ||
      dataset.publicId !== datasetId || version.publicId !== versionId || version.id !== datasetVersionId ||
      !Array.isArray(content.rows) || !content.rows.length) {
    throw invalid(kind, "receipt_mismatch");
  }
  return { datasetId, versionId, workspaceId, datasetVersionId, sourceFingerprint,
    recordFingerprint, record, contentFingerprint, rows: content.rows };
}

async function exportedInputs(kind: DatasetKind, send: Send, input: Buffer, expected: string, out: string) {
  const format = formats[kind];
  const saved = await readImportedVersion(kind, send, json(kind, input), expected);
  const { datasetVersionId, recordFingerprint, sourceFingerprint } = saved;
  const rows = saved.rows.map(raw => {
    const row = object(kind, raw);
    const link = object(kind, object(kind, row.metadata)[format.metadata]);
    if ((kind === "reference" && row.reviewStatus !== "golden") || link[format.metadataPin] !== sourceFingerprint ||
        typeof row.id !== "string" || !row.id || !Object.hasOwn(row, "input")) throw invalid(kind);
    if (kind === "reference") return { rowId: row.id, input: row.input };
    if (typeof row.rowKey !== "string" || !row.rowKey) throw invalid(kind);
    return { rowId: row.id, rowKey: row.rowKey, input: row.input };
  });
  const inputWrite = await publish(out, {
    schemaVersion: datasetInputsSchema(kind), datasetVersionId, [format.pin]: sourceFingerprint,
    recordFingerprint, rows,
  });
  return { datasetVersionId, recordFingerprint, rowCount: rows.length, inputWrite };
}

async function exportFixtureCohorts(send: Send, input: Buffer, out: string) {
  const kind = "fixture";
  const request = json(kind, input);
  if (request.schemaVersion !== cohortRequestSchema || Object.keys(request).length !== 2 ||
      !Array.isArray(request.sources) || !request.sources.length || request.sources.length > 8) {
    throw invalid(kind, "cohort_request_invalid");
  }
  const sources = [];
  const preparations = [];
  let workspaceId: string | undefined;
  for (const value of request.sources) {
    const source = object(kind, value);
    const { receipt, expectedRecordFingerprint, verification } = source;
    if (Object.keys(source).length !== 3 || !sha(expectedRecordFingerprint)) {
      throw invalid(kind, "cohort_request_invalid");
    }
    const proof = object(kind, verification);
    const imported = object(kind, receipt);
    if (workspaceId !== undefined && imported.workspaceId !== workspaceId) throw invalid(kind, "workspace_mismatch");
    const saved = await readImportedVersion(kind, send, imported, expectedRecordFingerprint);
    workspaceId = saved.workspaceId;
    const { datasetId, versionId, datasetVersionId, sourceFingerprint, recordFingerprint, contentFingerprint } = saved;
    const manifest = object(kind, saved.record.manifest);
    const intent = pinned(kind, manifest.intent, "custom-dataset-intent-v1");
    const destination = { workspaceId, datasetId, versionId, name: intent.name,
      version: intent.version, expectedVersionId: intent.expectedVersionId };
    const replay = await replayDraft(kind, Buffer.from(JSON.stringify({ verification: proof, destination })));
    const { schemaVersion: _, sourceText, ...draftIdentity } = replay.draft;
    const replayedIntent = { schemaVersion: intent.schemaVersion, workspaceId: replay.workspaceId, ...draftIdentity,
      sourceDigest: textHash(sourceText, 64), contentFingerprint };
    if (replay.sourceFingerprint !== sourceFingerprint || stableHash(replayedIntent, 64) !== intent.fingerprint) {
      throw invalid(kind, "cohort_source_mismatch");
    }
    preparations.push(proof);
    sources.push({ datasetId, versionId, datasetVersionId, recordFingerprint, preparationFingerprint: sourceFingerprint });
  }

  const cohorts = await engineJson(kind, "dataset-improvement-cohorts", Buffer.from(JSON.stringify({ preparations })));
  const engineSources = cohorts.sources;
  if (cohorts.schema !== "open-evals-improvement-cohort-export-v1" || !sha(cohorts.fingerprint) ||
      !Array.isArray(engineSources) || engineSources.length !== sources.length ||
      sources.some((source, index) => {
        const exported = object(kind, engineSources[index]);
        return exported.preparationFingerprint !== source.preparationFingerprint || !sha(exported.sourceSha256);
      })) throw invalid(kind);
  const planFields = object(kind, cohorts.planFields);
  object(kind, planFields.datasets);
  object(kind, planFields.dataClassification);
  const body = { schemaVersion: "open-evals-workspace-fixture-cohorts-v1", workspaceId, sources, cohorts };
  const fingerprint = stableHash(body, 64);
  const cohortWrite = await publish(out, { ...body, fingerprint });
  return { workspaceId, sourceCount: sources.length, cohortFingerprint: cohorts.fingerprint, fingerprint, cohortWrite };
}

async function run(parsed: Parsed, env: NonNullable<CliContext["env"]>) {
  const kinds: CliDatasetKind[] = [...Object.keys(formats) as DatasetKind[], "version"];
  const kind = kinds.find(key => parsed.command.startsWith(`dataset ${key}-`));
  if (!kind) throw new WorkspaceEvalCliError("dataset_command_invalid");
  const { endpoint, sessionFile } = workspaceSessionOptions(parsed, env);
  if (!sessionFile && !isLoopbackWorkspace(endpoint)) throw invalid(kind, "session_required");
  const cookie = sessionFile ? await readWorkspaceSessionCookie(endpoint, sessionFile) : undefined;
  const send = workspaceFileRequest(endpoint, cookie, 8 * 1024 * 1024, `dataset_${kind}_timeout`);
  const out = parsed.values.get("--out")!;
  if (kind === "version") return { exitCode: 0, value: await transferVersion(parsed, endpoint, send, out) };
  const file = parsed.values.get("--file")!;
  if (parsed.command === cohortCommand) {
    return { exitCode: 0, value: await exportFixtureCohorts(send, await readBytes(file, cohortRequestBytes), out) };
  }
  const preview = parsed.command.endsWith("-preview");
  const input = await readBytes(file, preview ? formats[kind].requestBytes : requestBytes + 8192);
  const pin = parsed.values.get("--artifact-fingerprint")!;
  let value;
  if (preview) value = await previewImport(kind, endpoint, send, input, out);
  else if (parsed.command.endsWith("-save")) value = await saveImport(kind, endpoint, send, input, pin, out);
  else value = await exportedInputs(kind, send, input, pin, out);
  return { exitCode: 0, value };
}

export function runDatasetCli(args: readonly string[], context: CliContext) {
  return runWorkspaceFileCli({ name: "dataset", commands, help, run }, args, context);
}
