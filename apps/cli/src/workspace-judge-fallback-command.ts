import { isDeepStrictEqual } from "node:util";
import { ENGINE_RECORD_BYTES } from "../../../packages/core/src/workspace-engine-run.ts";
import {
  isJudgeFallbackFingerprint, isJudgeFallbackOperation, JUDGE_FALLBACK_BYTES, readJudgeFallbackProof,
  readJudgeFallbackReply, readWorkspaceJudgeFallbackReceipt,
} from "../../../packages/core/src/workspace-judge-fallback.ts";
import { CliError, type CliContext, type CommandSpec, type Parsed } from "./cli-args.ts";
import { readBytes, writePrivateBytes } from "./private-files.ts";
import { parseWorkspaceJson, runWorkspaceFileCli, workspaceFileRequest, workspaceSessionOptions } from "./workspace-file-command.ts";
import { readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-session.ts";

const group = "judge-fallback";
const replayPath = "/api/v1/judge-fallback";
const receiptPath = "/api/v1/judge-fallback-receipts";
const outputBytes = 2 * ENGINE_RECORD_BYTES;
const files = ["--file", "--out"] as const;
const fileCommand = { flags: [...files, "--session-file"], required: files } as const;
const getFlags = ["--record-fingerprint", "--out"] as const;

export const JUDGE_FALLBACK_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  "judge-fallback plan": fileCommand,
  "judge-fallback route": fileCommand,
  "judge-fallback run": fileCommand,
  "judge-fallback verify": fileCommand,
  "judge-fallback retain": fileCommand,
  "judge-fallback get": { flags: [...getFlags, "--session-file"], required: getFlags },
};

export const JUDGE_FALLBACK_HELP = [
  ...["plan", "route", "run", "verify", "retain"].map(operation => group + " " + operation + " --file PATH --out PATH"),
  "judge-fallback get --record-fingerprint HASH --out PATH",
];

export async function runJudgeFallbackCommand(parsed: Parsed, env: NonNullable<CliContext["env"]>) {
  const { endpoint, sessionFile } = workspaceSessionOptions(parsed, env);
  if (!sessionFile) throw new CliError("missing_required_flag", "--session-file");
  const cookie = await readWorkspaceSessionCookie(endpoint, sessionFile);
  const request = workspaceFileRequest(endpoint, cookie, outputBytes, "judge_fallback_request_timed_out");
  const out = parsed.values.get("--out")!;
  const command = parsed.command.slice(group.length + 1);
  if (command === "get") {
    const fingerprint = parsed.values.get("--record-fingerprint");
    if (!isJudgeFallbackFingerprint(fingerprint)) throw new CliError("judge_fallback_fingerprint_invalid", "--record-fingerprint");
    const { raw } = await request(receiptPath + "/" + fingerprint, [200]);
    const receipt = readWorkspaceJudgeFallbackReceipt(parseWorkspaceJson(raw));
    if (receipt?.resultFingerprint !== fingerprint) throw new WorkspaceEvalCliError("invalid_response");
    return { exitCode: 0, value: { fingerprint, decision: receipt.decision,
      artifactWrite: await writePrivateBytes(out, raw, outputBytes) } };
  }
  const operation = command === "retain" ? "verify" : command;
  if (!isJudgeFallbackOperation(operation)) throw new CliError("unknown_command");
  const input = await readBytes(parsed.values.get("--file")!, JUDGE_FALLBACK_BYTES[operation]);
  const value = parseWorkspaceJson(input);
  const expected = operation === "verify" ? readJudgeFallbackProof(value) : undefined;
  const { raw } = await (command === "retain"
    ? request(receiptPath, [200, 201], input)
    : request(replayPath + "/" + operation, [200], input));
  const result = parseWorkspaceJson(raw);
  let summary;
  if (command === "retain") {
    const receipt = readWorkspaceJudgeFallbackReceipt(result);
    if (!receipt || !isDeepStrictEqual(receipt, expected)) throw new WorkspaceEvalCliError("invalid_response");
    summary = { fingerprint: receipt.resultFingerprint, decision: receipt.decision };
  } else {
    summary = readJudgeFallbackReply(operation, result, expected);
  }
  return { exitCode: operation === "run" && summary.decision !== "pass" ? 3 : 0,
    value: { ...summary, artifactWrite: await writePrivateBytes(out, raw, outputBytes) } };
}

export function runJudgeFallbackCli(args: readonly string[], context: CliContext) {
  return runWorkspaceFileCli({ name: group, commands: JUDGE_FALLBACK_COMMANDS, help: JUDGE_FALLBACK_HELP,
    run: runJudgeFallbackCommand }, args, context);
}
