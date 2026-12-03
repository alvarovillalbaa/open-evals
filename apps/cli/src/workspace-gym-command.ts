import {
  checkGymJudgmentWorkerResponse, readGymReleaseWorkerReport, readWorkspaceGymDraft, readWorkspaceGymEpisode,
  readWorkspaceGymJudgmentSelection, readWorkspaceGymRelease,
  WORKSPACE_GYM_JUDGE_VIEW_BYTES, WORKSPACE_GYM_JUDGMENT_REQUEST_BYTES, WORKSPACE_GYM_JUDGMENT_RESPONSE_BYTES,
  WORKSPACE_GYM_PLAN_BYTES, WORKSPACE_GYM_RECORD_BYTES, WORKSPACE_GYM_RELEASE_BYTES,
} from "../../../packages/core/src/workspace-gym-run.ts";
import { isEngineRunId } from "../../../packages/core/src/workspace-engine-run.ts";
import { readGymStudyEvidence } from "../../../packages/core/src/workspace-gym-study.ts";
import { textHash } from "../../../packages/core/src/hash.ts";
import { parseJsonWithUniqueKeys } from "../../../packages/core/src/strict-json.ts";
import type { CliContext, CommandSpec, Parsed } from "./cli-args.ts";
import { readBytes, writePrivateBytes } from "./private-files.ts";
import { runWorkspaceFileCli, workspaceFileRequest, workspaceSessionOptions } from "./workspace-file-command.ts";
import { readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-session.ts";

export const GYM_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  "gym run": { flags: ["--file", "--out", "--session-file"], required: ["--file", "--out"] },
  "gym status": { flags: ["--run-id", "--session-file"], required: ["--run-id"] },
  "gym export": { flags: ["--run-id", "--artifact-fingerprint", "--out", "--session-file"],
    required: ["--run-id", "--artifact-fingerprint", "--out"] },
  "gym compare": { flags: ["--file", "--out", "--session-file"], required: ["--file", "--out"] },
  "gym judge-case": { flags: ["--run-id", "--file", "--out", "--session-file"], required: ["--run-id", "--file", "--out"] },
  "gym judgment-verify": { flags: ["--run-id", "--file", "--out", "--session-file"], required: ["--run-id", "--file", "--out"] },
  "gym study-import": { flags: ["--study-id", "--file", "--artifact-fingerprint", "--session-file"],
    required: ["--study-id", "--file", "--artifact-fingerprint"] },
  "gym study-export": { flags: ["--study-id", "--artifact-fingerprint", "--out", "--session-file"],
    required: ["--study-id", "--artifact-fingerprint", "--out"] },
};

export const GYM_HELP = [
  "gym run --file draft.json --out episode.json",
  "gym status --run-id ID",
  "gym export --run-id ID --artifact-fingerprint SHA256 --out episode.json",
  "gym compare --file comparison-request.json --out comparison.json",
  "gym judge-case --run-id ID --file case-request.json --out judge-case.json",
  "gym judgment-verify --run-id ID --file proof.json --out receipt.json",
  "gym study-import --study-id ID --file study-evidence.json --artifact-fingerprint SHA256",
  "gym study-export --study-id ID --artifact-fingerprint SHA256 --out study-evidence.json",
];

const base = "/api/v1/gym-runs";
const bad = (code: string) => new WorkspaceEvalCliError(code);
const text = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

async function input<T>(file: string, maximum: number, parse: (value: unknown) => T) {
  try {
    const body = text(await readBytes(file, maximum));
    return { body, value: parse(parseJsonWithUniqueKeys(body)) };
  } catch { throw bad("gym_input_invalid"); }
}

function episode(raw: Buffer) {
  try { return readWorkspaceGymEpisode(text(raw)); }
  catch { throw bad("gym_response_invalid"); }
}

function episodeState(raw: Buffer, runId: string, statusOnly: boolean) {
  let value: unknown;
  try { value = parseJsonWithUniqueKeys(text(raw)); }
  catch { throw bad("gym_response_invalid"); }
  const state = value as { runId?: unknown; state?: unknown } | null;
  if (!state || Object.keys(state).length !== 2 || state.runId !== runId ||
      state.state !== "running" && !(statusOnly && state.state === "outcome_unknown")) throw bad("gym_response_invalid");
  return { runId, state: state.state };
}

async function runGymStudyCommand(parsed: Parsed, request: ReturnType<typeof workspaceFileRequest>) {
  const flags = parsed.values;
  const studyId = flags.get("--study-id");
  const expected = flags.get("--artifact-fingerprint");
  if (!isEngineRunId(studyId)) throw bad("gym_study_identity_invalid");
  if (!expected || !/^[a-f0-9]{64}$/.test(expected)) throw bad("gym_artifact_fingerprint_invalid");
  const path = "/api/v1/gym-studies/" + studyId;
  if (parsed.command === "gym study-import") {
    const { body, value } = await input(flags.get("--file")!, WORKSPACE_GYM_RELEASE_BYTES, readGymStudyEvidence);
    if (expected !== value.recordFingerprint) throw bad("gym_study_record_pin_mismatch");
    const { raw, status } = await request(path, [200, 201],
      `{"expectedRecordFingerprint":${JSON.stringify(expected)},"evidence":${body}}`);
    const result = parseJsonWithUniqueKeys(text(raw)) as Record<string, unknown> | null;
    const artifactSha256 = textHash(body, 64);
    if (!result || result.studyId !== studyId || result.recordFingerprint !== expected ||
        result.planFingerprint !== value.planFingerprint || result.decision !== value.decision ||
        result.artifactSha256 !== artifactSha256) throw bad("gym_study_response_invalid");
    return { exitCode: value.decision === "pass" ? 0 : 3,
      value: { studyId, ...value, artifactSha256, replayed: status === 200 } };
  }

  const { raw, headers } = await request(path, [200]);
  const body = text(raw);
  const saved = readGymStudyEvidence(parseJsonWithUniqueKeys(body));
  const artifactSha256 = textHash(body, 64);
  if (headers.get("x-open-evals-gym-study-id") !== studyId ||
      headers.get("x-open-evals-artifact-sha256") !== artifactSha256) throw bad("gym_study_response_invalid");
  if (expected !== saved.recordFingerprint) throw bad("gym_study_record_pin_mismatch");
  return { exitCode: 0, value: { studyId, ...saved, artifactSha256,
    artifactWrite: await writePrivateBytes(flags.get("--out")!, raw) } };
}

export async function runGymCommand(parsed: Parsed, env: NonNullable<CliContext["env"]>) {
  const { endpoint, sessionFile } = workspaceSessionOptions(parsed, env);
  if (!sessionFile) throw bad("gym_session_required");
  const verifyJudgment = parsed.command === "gym judgment-verify";
  const judging = verifyJudgment || parsed.command === "gym judge-case";
  const study = parsed.command.startsWith("gym study-");
  const request = workspaceFileRequest(endpoint, await readWorkspaceSessionCookie(endpoint, sessionFile),
    study ? WORKSPACE_GYM_RELEASE_BYTES : judging ? WORKSPACE_GYM_JUDGMENT_RESPONSE_BYTES : WORKSPACE_GYM_RECORD_BYTES,
    "gym_request_timeout");
  if (study) return runGymStudyCommand(parsed, request);
  const flags = parsed.values;
  const out = flags.get("--out");
  if (parsed.command === "gym compare") {
    const { body, value } = await input(flags.get("--file")!, WORKSPACE_GYM_RELEASE_BYTES, readWorkspaceGymRelease);
    const { raw } = await request(base + "/compare", [200], body);
    let report;
    try { report = readGymReleaseWorkerReport(text(raw), value.plan); }
    catch { throw bad("gym_response_invalid"); }
    return { exitCode: report.decision === "pass" ? 0 : 3, value: {
      decision: report.decision, fingerprint: report.fingerprint, planFingerprint: report.plan_fingerprint,
      artifactWrite: await writePrivateBytes(out!, raw),
    } };
  }

  if (parsed.command === "gym run") {
    const { body, value } = await input(flags.get("--file")!, WORKSPACE_GYM_PLAN_BYTES, readWorkspaceGymDraft);
    const { status, headers, raw } = await request(base, [200, 201, 202], body);
    if (status === 202) return { exitCode: 0, value: episodeState(raw, value.runId, false) };
    const saved = episode(raw);
    const replayed = status === 200;
    if (headers.get("x-open-evals-run-id") !== value.runId || saved.rowId !== value.rowId ||
        headers.get("x-open-evals-replayed") !== String(replayed)) throw bad("gym_response_invalid");
    return { exitCode: saved.decision === "pass" ? 0 : 3, value: {
      runId: value.runId, state: "completed", ...saved, replayed, artifactWrite: await writePrivateBytes(out!, raw),
    } };
  }

  const runId = flags.get("--run-id");
  if (!isEngineRunId(runId)) throw bad("gym_run_identity_invalid");
  if (judging) {
    const { body, value } = await input(flags.get("--file")!,
      verifyJudgment ? WORKSPACE_GYM_JUDGMENT_REQUEST_BYTES : WORKSPACE_GYM_JUDGE_VIEW_BYTES,
      selection => readWorkspaceGymJudgmentSelection(selection, verifyJudgment));
    const operation = verifyJudgment ? "/judgment/verify" : "/judge-case";
    const { raw } = await request(base + "/" + runId + operation, [200], body);
    let summary;
    try { summary = checkGymJudgmentWorkerResponse(text(raw), value); }
    catch { throw bad("gym_judgment_response_invalid"); }
    return { exitCode: "decision" in summary && summary.decision !== "pass" ? 3 : 0, value: {
      runId, episodeFingerprint: value.episodeFingerprint, ...summary,
      artifactWrite: await writePrivateBytes(out!, raw),
    } };
  }
  const exporting = parsed.command === "gym export";
  const expected = flags.get("--artifact-fingerprint");
  if (exporting && (!expected || !/^[a-f0-9]{64}$/.test(expected))) throw bad("gym_artifact_fingerprint_invalid");
  const { raw, headers } = await request(base + "/" + runId, [200]);
  if (!headers.has("x-open-evals-run-id")) {
    const pending = episodeState(raw, runId, true);
    if (exporting) throw bad("gym_episode_not_completed");
    return { exitCode: 0, value: pending };
  }
  if (headers.get("x-open-evals-run-id") !== runId) throw bad("gym_response_invalid");
  const saved = episode(raw);
  if (exporting && saved.fingerprint !== expected) throw bad("gym_artifact_pin_mismatch");
  return { exitCode: 0, value: { runId, state: "completed", ...saved,
    ...(exporting ? { artifactWrite: await writePrivateBytes(out!, raw) } : {}) } };
}

export function runGymCli(args: readonly string[], context: CliContext) {
  return runWorkspaceFileCli({ name: "gym", commands: GYM_COMMANDS, help: GYM_HELP, run: runGymCommand }, args, context);
}
