import { isDeepStrictEqual } from "node:util";
import { readSystemArtifactRequest, readSystemStudyPlan, replaySystemArtifact, SYSTEM_RELEASE_INPUT_BYTES, systemReleasePlanFingerprint, systemStudyPlanFingerprint,
  verifySystemRelease } from "../../../packages/core/src/system-run.ts";
import { isEngineRunId } from "../../../packages/core/src/workspace-engine-run.ts";
import { stableHash, textHash } from "../../../packages/core/src/hash.ts";
import { readWorkspaceHarborComparison, WORKSPACE_HARBOR_COMPARISON_BYTES } from "../../../packages/core/src/workspace-harbor-comparison.ts";
import { readWorkspaceSystemArchiveImport, readWorkspaceSystemDraft, readWorkspaceSystemRelease,
  type WorkspaceSystemDraft } from "../../../packages/core/src/workspace-system-run.ts";
import { isSystemStudyIdentity, readWorkspaceSystemStudyDraft, readWorkspaceSystemStudyFinalization,
  readWorkspaceSystemStudyImport, readWorkspaceSystemStudyPacket,
  readWorkspaceSystemStudyPreflight, readWorkspaceSystemStudyStep, readWorkspaceSystemStudyStepIdentity,
  verifyWorkspaceSystemStudy, verifyWorkspaceSystemStudyStep,
  WORKSPACE_SYSTEM_STUDY_BYTES, WORKSPACE_SYSTEM_STUDY_STEP_BYTES } from "../../../packages/core/src/workspace-system-study.ts";
import type { CliContext, CommandSpec, Parsed } from "./cli-args.ts";
import { readBytes, writePrivateBytes } from "./private-files.ts";
import { SYSTEM_ARTIFACT_BYTES, SYSTEM_REQUEST_BYTES, verifyLocalCalibration } from "./system/registry.mjs";
import { executeHarbor } from "./system/harbor.mjs";
import { hasDatasetInputSourcePin } from "./workspace-dataset-command.ts";
import { parseWorkspaceJson, runWorkspaceFileCli, workspaceFileRequest, workspaceSessionOptions } from "./workspace-file-command.ts";
import { readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-session.ts";

const commands: Readonly<Record<string, CommandSpec>> = {
  "system workspace-run": { flags: ["--file", "--out", "--session-file", "--source-file", "--pin-source-file"], required: ["--file", "--out"] },
  "system workspace-status": { flags: ["--run-id", "--session-file"], required: ["--run-id"] },
  "system workspace-export": {
    flags: ["--run-id", "--artifact-fingerprint", "--out", "--session-file"],
    required: ["--run-id", "--artifact-fingerprint", "--out"],
  },
  "system workspace-compare": {
    flags: ["--file", "--plan-fingerprint", "--out", "--session-file"],
    required: ["--file", "--plan-fingerprint", "--out"],
  },
  "system workspace-archive-import": {
    flags: ["--archive-id", "--file", "--source-file", "--artifact-fingerprint", "--out", "--session-file"],
    required: ["--archive-id", "--file", "--source-file", "--artifact-fingerprint", "--out"],
  },
  "system workspace-archive-export": {
    flags: ["--archive-id", "--artifact-fingerprint", "--out", "--session-file"],
    required: ["--archive-id", "--artifact-fingerprint", "--out"],
  },
  "system workspace-study-preflight": { flags: ["--file", "--out", "--session-file"], required: ["--file", "--out"] },
  "system workspace-study-step": {
    flags: ["--study-id", "--index", "--approved-file", "--file", "--out", "--session-file"],
    required: ["--study-id", "--index", "--approved-file", "--out"],
  },
  "system workspace-study-finalize": {
    flags: ["--study-id", "--file", "--out", "--session-file"], required: ["--study-id", "--file", "--out"],
  },
  "system workspace-study-import": {
    flags: ["--study-id", "--file", "--source-file", "--record-fingerprint", "--out", "--session-file"],
    required: ["--study-id", "--file", "--source-file", "--record-fingerprint", "--out"],
  },
  "system workspace-study-export": {
    flags: ["--study-id", "--record-fingerprint", "--out", "--session-file"],
    required: ["--study-id", "--record-fingerprint", "--out"],
  },
  "system workspace-harbor-comparison-import": {
    flags: ["--comparison-id", "--workspace-id", "--file", "--record-fingerprint", "--out", "--session-file"],
    required: ["--comparison-id", "--workspace-id", "--file", "--record-fingerprint", "--out"],
  },
  "system workspace-harbor-comparison-export": {
    flags: ["--comparison-id", "--record-fingerprint", "--out", "--session-file"],
    required: ["--comparison-id", "--record-fingerprint", "--out"],
  },
};
const help = [
  "system workspace-run --file draft.json [--source-file inputs.json | --pin-source-file inputs.json] --out artifact.json",
  "system workspace-status --run-id ID",
  "system workspace-export --run-id ID --artifact-fingerprint SHA256 --out artifact.json",
  "system workspace-compare --file selection.json --plan-fingerprint SHA256 --out verification.json",
  "system workspace-archive-import --archive-id ID --file destination.json --source-file system.json --artifact-fingerprint SHA256 --out receipt.json",
  "system workspace-archive-export --archive-id ID --artifact-fingerprint SHA256 --out system.json",
  "system workspace-study-preflight --file draft.json --out approved.json",
  "system workspace-study-step --study-id ID --index N --approved-file approved.json [--file step.json] --out record.json",
  "system workspace-study-finalize --study-id ID --file finalize.json --out receipt.json",
  "system workspace-study-import --study-id ID --file destination.json --source-file study-evidence.json --record-fingerprint SHA256 --out receipt.json",
  "system workspace-study-export --study-id ID --record-fingerprint SHA256 --out study-evidence.json",
  "system workspace-harbor-comparison-import --comparison-id ID --workspace-id ID --record-fingerprint SHA256 --file evidence.json --out receipt.json",
  "system workspace-harbor-comparison-export --comparison-id ID --record-fingerprint SHA256 --out evidence.json",
];
const base = "/api/v1/system-runs";
const bad = (code: string, status?: number) => new WorkspaceEvalCliError(code, status);
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  return value as Record<string, unknown>;
}

function state(raw: Buffer, runId: string, allowed: readonly string[]) {
  try {
    const value = object(parseWorkspaceJson(raw));
    if (Object.keys(value).length !== 2 || value.runId !== runId ||
        typeof value.state !== "string" || !allowed.includes(value.state)) throw new Error();
    return { runId, state: value.state };
  } catch { throw bad("system_workspace_response_invalid"); }
}

function artifact(raw: Buffer, headers: Headers, runId: string) {
  try {
    if (headers.get("x-open-evals-run-id") !== runId) throw new Error();
    return replaySystemArtifact(parseWorkspaceJson(raw));
  } catch { throw bad("system_workspace_response_invalid"); }
}

function summary(runId: string, saved: ReturnType<typeof replaySystemArtifact>) {
  const { caseId, systemId, bindingFingerprint } = saved.request;
  return { runId, state: "completed", caseId, systemId, bindingFingerprint,
    inputHash: saved.run.inputHash, fingerprint: saved.fingerprint, decision: saved.decision,
    ...(saved.runtime ? { runtime: saved.runtime } : {}) };
}

async function readSavedDatasetInput(path: string, draft: WorkspaceSystemDraft) {
  try {
    const source = object(parseWorkspaceJson(await readBytes(path, SYSTEM_ARTIFACT_BYTES)));
    if (!hasDatasetInputSourcePin(source) || source.datasetVersionId !== draft.datasetVersionId ||
        !sha(source.recordFingerprint) || !Array.isArray(source.rows)) throw new Error();
    const matching = source.rows.map(object).filter(row => row.rowId === draft.rowId);
    if (matching.length !== 1 || !Object.hasOwn(matching[0], "input")) throw new Error();
    return { input: matching[0].input };
  } catch { throw bad("system_workspace_reference_input_invalid"); }
}

async function compareWorkspaceRuns(parsed: Parsed, send: ReturnType<typeof workspaceFileRequest>) {
  const flags = parsed.values;
  const expectedPlanFingerprint = flags.get("--plan-fingerprint")!;
  if (!sha(expectedPlanFingerprint)) throw bad("system_workspace_comparison_plan_pin_invalid");
  const body = await readBytes(flags.get("--file")!, 2 * 1024 * 1024);
  let selection;
  try { selection = readWorkspaceSystemRelease(parseWorkspaceJson(body)); }
  catch { throw bad("system_workspace_comparison_request_invalid"); }
  const { plan, runs, calibration, studies } = selection;
  if (systemReleasePlanFingerprint(plan) !== expectedPlanFingerprint) throw bad("system_workspace_comparison_plan_pin_mismatch");

  const comparison = await send(base + "/compare", [200], body);
  let record;
  try {
    record = object(parseWorkspaceJson(comparison.raw));
    if (record.planFingerprint !== expectedPlanFingerprint || !isDeepStrictEqual(record.plan, plan) ||
        record.decision !== "pass" && record.decision !== "fail" ||
        !sha(record.fingerprint)) throw new Error();
  } catch { throw bad("system_workspace_comparison_response_invalid"); }

  let bytes = comparison.raw.length + (calibration === undefined ? 0 : Buffer.byteLength(JSON.stringify(calibration)));
  async function source(path: string, id: string) {
    const { raw, headers } = await send(path + "/" + id, [200]);
    bytes += raw.length;
    if (bytes > SYSTEM_RELEASE_INPUT_BYTES) throw bad("system_workspace_comparison_sources_too_large");
    if (headers.get("x-open-evals-run-id") !== id) throw bad("system_workspace_comparison_source_invalid");
    try { return parseWorkspaceJson(raw); }
    catch { throw bad("system_workspace_comparison_source_invalid"); }
  }
  const baseline = [], candidate = [];
  for (const { baselineRunId, candidateRunId } of runs) {
    baseline.push(await source(base, baselineRunId));
    candidate.push(await source(base, candidateRunId));
  }
  const repeatability = [];
  for (const { planFingerprint, executionId } of studies) {
    repeatability.push([planFingerprint, await source("/api/v1/system-repeatability", executionId)] as const);
  }
  const verification = {
    record, expectedPlanFingerprint,
    sources: { baseline, candidate, ...(repeatability.length && { repeatability: Object.fromEntries(repeatability) }) },
    ...(calibration !== undefined && { calibration }),
  };
  let result;
  try {
    const deadline = AbortSignal.timeout(150_000);
    result = await verifySystemRelease(verification, raw => verifyLocalCalibration(raw, deadline));
  } catch { throw bad("system_workspace_comparison_replay_failed"); }
  return { exitCode: result.decision === "pass" ? 0 : 3, value: {
    ...result, artifactWrite: await writePrivateBytes(flags.get("--out")!, Buffer.from(JSON.stringify(verification) + "\n")),
  } };
}

async function transferWorkspaceArchive(parsed: Parsed, send: ReturnType<typeof workspaceFileRequest>) {
  const flags = parsed.values;
  const archiveId = flags.get("--archive-id"), pin = flags.get("--artifact-fingerprint");
  if (!isEngineRunId(archiveId) || !sha(pin)) throw bad("system_workspace_archive_identity_invalid");
  const path = "/api/v1/system-archives/" + archiveId;
  let summary: Record<string, unknown> | undefined;
  let imported: Buffer | undefined;
  let replayed: boolean | undefined;
  if (parsed.command === "system workspace-archive-import") {
    const destination = object(parseWorkspaceJson(await readBytes(flags.get("--file")!, 4096)));
    const { workspaceId, datasetVersionId, rowId } = destination;
    if (Object.keys(destination).length !== 3) throw bad("system_workspace_archive_destination_invalid");
    imported = await readBytes(flags.get("--source-file")!, SYSTEM_ARTIFACT_BYTES);
    const request = { schemaVersion: "workspace-system-archive-import-v1", workspaceId, datasetVersionId, rowId,
      expectedArtifactFingerprint: pin, artifactJson: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(imported) };
    let evidence;
    try { evidence = readWorkspaceSystemArchiveImport(request); }
    catch { throw bad("system_workspace_archive_source_invalid"); }
    const response = await send(path, [200, 201], JSON.stringify(request));
    summary = object(parseWorkspaceJson(response.raw));
    const expected = { archiveId, workspaceId, datasetVersionId, rowId, artifactFingerprint: pin,
      artifactSha256: evidence.artifactSha256, archiveFingerprint: summary.archiveFingerprint };
    if (!sha(summary.archiveFingerprint) || !isDeepStrictEqual(summary, expected)) throw bad("system_workspace_archive_response_invalid");
    replayed = response.status === 200;
  }
  const { raw, headers } = await send(path, [200]);
  const saved = replaySystemArtifact(parseWorkspaceJson(raw));
  const artifactSha256 = textHash(raw.toString("utf8"), 64);
  const archiveFingerprint = headers.get("x-open-evals-archive-fingerprint");
  if (headers.get("x-open-evals-system-archive-id") !== archiveId
      || headers.get("x-open-evals-artifact-sha256") !== artifactSha256 || !sha(archiveFingerprint)
      || saved.fingerprint !== pin || summary && (summary.archiveFingerprint !== archiveFingerprint || !imported?.equals(raw))) {
    throw bad("system_workspace_archive_readback_mismatch");
  }
  const out = flags.get("--out")!;
  if (summary) return { exitCode: 0, value: { ...summary, replayed,
    artifactWrite: await writePrivateBytes(out, Buffer.from(JSON.stringify(summary) + "\n")) } };
  return { exitCode: 0, value: { archiveId, artifactFingerprint: pin, archiveFingerprint, artifactSha256,
    artifactWrite: await writePrivateBytes(out, raw) } };
}

async function transferWorkspaceStudy(parsed: Parsed, send: ReturnType<typeof workspaceFileRequest>) {
  const flags = parsed.values;
  const studyId = flags.get("--study-id"), pin = flags.get("--record-fingerprint");
  if (!isEngineRunId(studyId) || !sha(pin)) throw bad("system_workspace_study_identity_invalid");
  const path = "/api/v1/system-studies/" + studyId;
  async function replay(packet: ReturnType<typeof readWorkspaceSystemStudyPacket>) {
    try {
      if (packet.evidence.recordFingerprint !== pin) throw new Error();
      const deadline = AbortSignal.timeout(150_000);
      await verifyWorkspaceSystemStudy(packet, raw => verifyLocalCalibration(raw, deadline));
    } catch { throw bad("system_workspace_study_source_invalid"); }
  }
  let receipt: Record<string, unknown> | undefined, replayed: boolean | undefined, original: Buffer | undefined;
  if (parsed.command === "system workspace-study-import") {
    const destination = object(parseWorkspaceJson(await readBytes(flags.get("--file")!, 16 * 1024)));
    if (Object.keys(destination).length !== 3) throw bad("system_workspace_study_destination_invalid");
    const { workspaceId, datasetVersionId, rows } = destination;
    original = await readBytes(flags.get("--source-file")!, WORKSPACE_SYSTEM_STUDY_BYTES);
    const request = { schemaVersion: "workspace-system-study-import-v1", workspaceId, datasetVersionId, rows,
      evidenceJson: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(original) };
    let packet;
    try { packet = readWorkspaceSystemStudyImport(request); }
    catch { throw bad("system_workspace_study_source_invalid"); }
    await replay(packet);
    const response = await send(path, [200, 201], JSON.stringify(request));
    receipt = object(parseWorkspaceJson(response.raw));
    const { systemId, planFingerprint, recordFingerprint, decision, artifactSha256 } = packet.evidence;
    if (!sha(receipt.archiveFingerprint) || !isDeepStrictEqual(receipt, {
      studyId, workspaceId, datasetVersionId, rows: packet.rows, systemId, planFingerprint, recordFingerprint,
      decision, artifactSha256, archiveFingerprint: receipt.archiveFingerprint,
    })) throw bad("system_workspace_study_response_invalid");
    replayed = response.status === 200;
  }
  const { raw, headers } = await send(path, [200]);
  let saved;
  try { saved = readWorkspaceSystemStudyPacket(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)); }
  catch { throw bad("system_workspace_study_response_invalid"); }
  const { systemId, planFingerprint, recordFingerprint, decision, artifactSha256 } = saved.evidence;
  const archiveFingerprint = headers.get("x-open-evals-archive-fingerprint");
  if (headers.get("x-open-evals-system-study-id") !== studyId || headers.get("x-open-evals-artifact-sha256") !== artifactSha256 ||
      !sha(archiveFingerprint) || recordFingerprint !== pin ||
      receipt && (receipt.archiveFingerprint !== archiveFingerprint || !original?.equals(raw))) {
    throw bad("system_workspace_study_readback_mismatch");
  }
  if (!receipt) await replay(saved);
  const output = receipt ? Buffer.from(JSON.stringify(receipt) + "\n") : raw;
  return { exitCode: 0, value: { ...(receipt ? { ...receipt, replayed }
    : { studyId, systemId, planFingerprint, recordFingerprint, decision, artifactSha256, archiveFingerprint }),
  artifactWrite: await writePrivateBytes(flags.get("--out")!, output) } };
}

async function preflightWorkspaceStudy(parsed: Parsed, send: ReturnType<typeof workspaceFileRequest>) {
  const body = await readBytes(parsed.values.get("--file")!, WORKSPACE_SYSTEM_STUDY_BYTES);
  let draft;
  try { draft = readWorkspaceSystemStudyDraft(parseWorkspaceJson(body)); }
  catch { throw bad("system_workspace_study_draft_invalid"); }
  const { raw } = await send("/api/v1/system-studies/preflight", [200], body);
  let receipt;
  try { receipt = readWorkspaceSystemStudyPreflight(parseWorkspaceJson(raw), draft); }
  catch { throw bad("system_workspace_study_response_invalid"); }
  const { request, ...summary } = receipt;
  return { exitCode: 0, value: { ...summary,
    artifactWrite: await writePrivateBytes(parsed.values.get("--out")!, Buffer.from(JSON.stringify(request) + "\n")) } };
}

async function workspaceStudyStep(parsed: Parsed, send: ReturnType<typeof workspaceFileRequest>) {
  const flags = parsed.values;
  const indexText = flags.get("--index");
  let identity;
  try { identity = readWorkspaceSystemStudyStepIdentity(flags.get("--study-id"), indexText); }
  catch { throw bad("system_workspace_study_step_identity_invalid"); }
  const { studyId, index } = identity;
  const approved = object(parseWorkspaceJson(await readBytes(flags.get("--approved-file")!, WORKSPACE_SYSTEM_STUDY_BYTES)));
  const plan = readSystemStudyPlan(approved.plan);
  const pin = systemStudyPlanFingerprint(plan);
  if (approved.expectedStudyFingerprint !== pin) throw bad("system_workspace_study_plan_pin_mismatch");
  const file = flags.get("--file");
  const body = file === undefined ? undefined : await readBytes(file, WORKSPACE_SYSTEM_STUDY_BYTES);
  let sourcePin;
  if (body !== undefined) {
    let draft;
    try { draft = readWorkspaceSystemStudyStep(parseWorkspaceJson(body), index); }
    catch { throw bad("system_workspace_study_step_invalid"); }
    if (draft.expectedStudyFingerprint !== pin || !isDeepStrictEqual(draft.draft.calibration, approved.calibration)) {
      throw bad("system_workspace_study_plan_pin_mismatch");
    }
    sourcePin = draft.workerSourceSha256 ?? undefined;
  }
  const path = `/api/v1/system-studies/${studyId}/steps/${index}`;
  const { raw, status, headers } = await send(path, body === undefined ? [200] : [200, 201, 202, 409, 502], body);
  const response = object(parseWorkspaceJson(raw));
  if (!headers.has("x-open-evals-run-id") && Object.keys(response).length === 2 && response.executionId === studyId &&
      ((response.state === "running" && [200, 202].includes(status)) ||
        (response.state === "outcome_unknown" && [200, 409, 502].includes(status)))) {
    return { exitCode: response.state === "running" ? 0 : 1, value: { studyId, index, state: response.state } };
  }
  if (status !== 200 && status !== 201) throw bad("http_request_failed", status);
  const replayed = body === undefined ? undefined : status === 200;
  if (headers.get("x-open-evals-run-id") !== studyId ||
    (replayed !== undefined && headers.get("x-open-evals-replayed") !== String(replayed))) throw bad("system_workspace_study_response_invalid");
  let result;
  try { result = verifyWorkspaceSystemStudyStep(response, plan, index, sourcePin); }
  catch { throw bad("system_workspace_study_response_invalid"); }
  const { record, checkpoint, completedSteps, totalSteps, fingerprint } = result;
  return { exitCode: "readyForComparison" in record && !record.readyForComparison ? 3 : 0, value: {
    studyId, index, state: checkpoint ? "checkpoint" : "completed", completedSteps, totalSteps, fingerprint,
    ...(replayed === undefined ? {} : { replayed }), artifactWrite: await writePrivateBytes(flags.get("--out")!, raw),
  } };
}

async function finalizeWorkspaceStudy(parsed: Parsed, send: ReturnType<typeof workspaceFileRequest>) {
  const flags = parsed.values;
  const studyId = flags.get("--study-id");
  if (!isEngineRunId(studyId)) throw bad("system_workspace_study_identity_invalid");
  const body = await readBytes(flags.get("--file")!, WORKSPACE_SYSTEM_STUDY_BYTES);
  let selection;
  try { selection = readWorkspaceSystemStudyFinalization(parseWorkspaceJson(body)); }
  catch { throw bad("system_workspace_study_finalization_invalid"); }
  const path = "/api/v1/system-studies/" + studyId;
  const finalized = await send(path + "/finalize", [200, 201], body);
  const { raw, headers } = await send(path, [200]);
  let receipt, decision;
  try {
    receipt = object(parseWorkspaceJson(finalized.raw));
    const packet = readWorkspaceSystemStudyPacket(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw));
    const { workspaceId, archiveFingerprint } = receipt;
    const { systemId, planFingerprint, recordFingerprint, artifactSha256 } = packet.evidence;
    decision = packet.evidence.decision;
    const { expectedTerminalFingerprint: terminalFingerprint, expectedStudyFingerprint, draft: { datasetVersionId, rowIds, calibration } } = selection;
    if (!isSystemStudyIdentity(workspaceId) || !sha(archiveFingerprint) ||
      headers.get("x-open-evals-system-study-id") !== studyId || headers.get("x-open-evals-artifact-sha256") !== artifactSha256 ||
      headers.get("x-open-evals-archive-fingerprint") !== archiveFingerprint || planFingerprint !== expectedStudyFingerprint ||
      packet.verification.record.studyRecordFingerprint !== terminalFingerprint ||
      !isDeepStrictEqual(packet.verification.calibration, calibration) || !isDeepStrictEqual(receipt, {
        studyId, workspaceId, datasetVersionId, rows: rowIds.map(rowId => ({ caseId: rowId, rowId })), systemId, planFingerprint,
        recordFingerprint, decision, artifactSha256, archiveFingerprint, terminalFingerprint,
      })) throw new Error();
    const deadline = AbortSignal.timeout(150_000);
    await verifyWorkspaceSystemStudy(packet, proof => verifyLocalCalibration(proof, deadline));
  } catch { throw bad("system_workspace_study_finalization_readback_invalid"); }
  return { exitCode: decision === "pass" ? 0 : 3, value: { ...receipt, replayed: finalized.status === 200,
    artifactWrite: await writePrivateBytes(flags.get("--out")!, finalized.raw) } };
}

async function transferHarborComparison(parsed: Parsed, send: ReturnType<typeof workspaceFileRequest>) {
  const flags = parsed.values;
  const comparisonId = flags.get("--comparison-id"), pin = flags.get("--record-fingerprint");
  if (!isEngineRunId(comparisonId) || !sha(pin)) throw bad("harbor_comparison_identity_invalid");
  const path = "/api/v1/harbor-comparisons/" + comparisonId;
  const workspaceId = flags.get("--workspace-id");
  const read = (raw: Buffer) => {
    try {
      const packet = readWorkspaceHarborComparison(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw));
      if (packet.evidence.recordFingerprint !== pin) throw new Error();
      return packet;
    } catch { throw bad("harbor_comparison_evidence_invalid"); }
  };
  let original: Buffer | undefined;
  let receipt: Awaited<ReturnType<typeof send>> | undefined;
  if (parsed.command === "system workspace-harbor-comparison-import") {
    if (!isSystemStudyIdentity(workspaceId)) throw bad("harbor_comparison_workspace_invalid");
    original = await readBytes(flags.get("--file")!, WORKSPACE_HARBOR_COMPARISON_BYTES);
    const { evidence: { evidenceJson } } = read(original);
    receipt = await send(path, [200, 201], JSON.stringify({ workspaceId, evidenceJson }));
  }
  const { raw, headers } = await send(path, [200]);
  const { evidence: { suiteId, planFingerprint, recordFingerprint, decision, artifactSha256 }, verification } = read(raw);
  const archiveFingerprint = headers.get("x-open-evals-archive-fingerprint");
  if (!sha(archiveFingerprint) || headers.get("x-open-evals-artifact-sha256") !== artifactSha256 ||
      headers.get("x-open-evals-harbor-comparison-id") !== comparisonId) throw bad("harbor_comparison_readback_mismatch");
  const summary = { comparisonId, suiteId, planFingerprint, recordFingerprint, decision, artifactSha256, archiveFingerprint };
  if (receipt) {
    if (!original?.equals(raw) || !isDeepStrictEqual(parseWorkspaceJson(receipt.raw), { ...summary, workspaceId })) {
      throw bad("harbor_comparison_readback_mismatch");
    }
  } else {
    try { await executeHarbor("comparison-verify", verification, { signal: AbortSignal.timeout(75_000) }); }
    catch { throw bad("harbor_comparison_replay_failed"); }
  }
  return { exitCode: 0, value: { ...summary, ...(receipt ? { replayed: receipt.status === 200 } : {}),
    artifactWrite: await writePrivateBytes(flags.get("--out")!, receipt?.raw ?? raw) } };
}

async function run(parsed: Parsed, env: NonNullable<CliContext["env"]>) {
  const { endpoint, sessionFile } = workspaceSessionOptions(parsed, env);
  if (!sessionFile) throw bad("system_workspace_session_required");
  const study = parsed.command.startsWith("system workspace-study-");
  const studyPreflight = parsed.command === "system workspace-study-preflight";
  const studyStep = parsed.command === "system workspace-study-step";
  const harbor = parsed.command.startsWith("system workspace-harbor-comparison-");
  const send = workspaceFileRequest(endpoint, await readWorkspaceSessionCookie(endpoint, sessionFile),
    studyStep ? WORKSPACE_SYSTEM_STUDY_STEP_BYTES : study ? WORKSPACE_SYSTEM_STUDY_BYTES + (studyPreflight ? 128 * 1024 : 0)
      : harbor ? WORKSPACE_HARBOR_COMPARISON_BYTES : SYSTEM_ARTIFACT_BYTES, "system_workspace_request_timeout");
  if (harbor) return transferHarborComparison(parsed, send);
  if (studyPreflight) return preflightWorkspaceStudy(parsed, send);
  if (studyStep) return workspaceStudyStep(parsed, send);
  if (parsed.command === "system workspace-study-finalize") return finalizeWorkspaceStudy(parsed, send);
  if (study) return transferWorkspaceStudy(parsed, send);
  if (parsed.command === "system workspace-compare") return compareWorkspaceRuns(parsed, send);
  if (parsed.command.startsWith("system workspace-archive-")) return transferWorkspaceArchive(parsed, send);
  const flags = parsed.values;
  if (parsed.command === "system workspace-run") {
    let draft: WorkspaceSystemDraft;
    try {
      draft = readWorkspaceSystemDraft(parseWorkspaceJson(await readBytes(flags.get("--file")!, SYSTEM_REQUEST_BYTES)));
    } catch { throw bad("system_workspace_input_invalid"); }
    const pinFile = flags.get("--pin-source-file");
    if (pinFile && flags.has("--source-file")) throw bad("system_workspace_input_invalid");
    const sourceFile = pinFile ?? flags.get("--source-file");
    const source = sourceFile === undefined ? undefined : await readSavedDatasetInput(sourceFile, draft);
    const caseId = "caseId" in draft ? draft.caseId : draft.rowId;
    if (source && (pinFile || "expectedInputFingerprint" in draft)) {
      let approvedInput;
      try {
        approvedInput = readSystemArtifactRequest({ systemId: draft.systemId, bindingFingerprint: draft.bindingFingerprint,
          caseId, input: source.input }).input;
      } catch { throw bad("system_workspace_reference_input_invalid"); }
      const fingerprint = stableHash(approvedInput, 64);
      if ("expectedInputFingerprint" in draft && draft.expectedInputFingerprint !== fingerprint) {
        throw bad("system_workspace_reference_input_mismatch");
      }
      if (pinFile && draft.schemaVersion === "workspace-system-run-request-v1") {
        draft = { ...draft, schemaVersion: "workspace-system-run-request-v2", expectedInputFingerprint: fingerprint };
      }
    }
    const { status, raw, headers } = await send(base, [200, 201, 202, 409, 502], JSON.stringify(draft));
    if (status === 202) return { exitCode: 0, value: state(raw, draft.runId, ["running"]) };
    if (status === 409 || status === 502) {
      let packet: Record<string, unknown>;
      try {
        packet = object(parseWorkspaceJson(raw));
      } catch { throw bad("http_request_failed", status); }
      const keys = Object.keys(packet).length;
      if (status === 409 && keys === 1 && packet.error === "system_dataset_input_pin_mismatch") {
        throw bad("system_dataset_input_pin_mismatch", status);
      }
      if (keys !== 2 || packet.runId !== draft.runId || packet.state !== "outcome_unknown") {
        throw bad("http_request_failed", status);
      }
      return { exitCode: 1, value: { runId: draft.runId, state: packet.state, status } };
    }
    const saved = artifact(raw, headers, draft.runId);
    const replayed = status === 200;
    if (saved.request.caseId !== caseId || saved.request.systemId !== draft.systemId ||
        saved.request.bindingFingerprint !== draft.bindingFingerprint ||
        headers.get("x-open-evals-replayed") !== String(replayed)) throw bad("system_workspace_response_invalid");
    const inputMatched = "expectedInputFingerprint" in draft
      ? stableHash(saved.request.input, 64) === draft.expectedInputFingerprint
      : !source || isDeepStrictEqual(saved.request.input, source.input);
    if (!inputMatched) {
      throw bad("system_workspace_reference_input_mismatch");
    }
    return { exitCode: ["fail", "infrastructure_error"].includes(saved.decision) ? 3 : 0, value: {
      ...summary(draft.runId, saved), replayed,
      ...(source && { referenceInputMatched: true }),
      artifactWrite: await writePrivateBytes(flags.get("--out")!, raw),
    } };
  }

  const runId = flags.get("--run-id");
  if (!isEngineRunId(runId)) throw bad("system_workspace_run_identity_invalid");
  const exporting = parsed.command === "system workspace-export";
  const expected = flags.get("--artifact-fingerprint");
  if (exporting && !sha(expected)) throw bad("system_workspace_artifact_fingerprint_invalid");
  const { raw, headers } = await send(base + "/" + runId, [200]);
  if (!headers.has("x-open-evals-run-id")) {
    const pending = state(raw, runId, ["running", "outcome_unknown"]);
    if (exporting) throw bad("system_workspace_run_not_completed");
    return { exitCode: 0, value: pending };
  }
  const saved = artifact(raw, headers, runId);
  if (exporting && saved.fingerprint !== expected) throw bad("system_workspace_artifact_pin_mismatch");
  return { exitCode: 0, value: {
    ...summary(runId, saved), ...(exporting && { artifactWrite: await writePrivateBytes(flags.get("--out")!, raw) }),
  } };
}

export function runWorkspaceSystemCli(args: readonly string[], context: CliContext) {
  return runWorkspaceFileCli({ name: "system", commands, help, run }, args, context);
}
