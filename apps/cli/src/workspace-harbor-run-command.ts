import {
  HARBOR_EXECUTION_ARTIFACT_BYTES, HARBOR_EXECUTION_REQUEST_BYTES,
  readHarborExecutionReceipt, readHarborExecutionRequest, readHarborExecutionSources,
} from "../../../packages/core/src/harbor-execution.ts";
import type { CliContext, CommandSpec, Parsed } from "./cli-args.ts";
import { readBytes, writePrivateBytes } from "./private-files.ts";
import { executeHarbor } from "./system/harbor.mjs";
import { parseWorkspaceJson, runWorkspaceFileCli, workspaceFileRequest, workspaceSessionOptions } from "./workspace-file-command.ts";
import { readWorkspaceSessionCookie, WorkspaceEvalCliError } from "./workspace-session.ts";

const commands: Readonly<Record<string, CommandSpec>> = {
  "system workspace-harbor-start": { flags: ["--file", "--out", "--session-file"], required: ["--file"] },
  "system workspace-harbor-status": { flags: ["--file", "--out", "--session-file"], required: ["--file"] },
  "system workspace-harbor-sources": { flags: ["--file", "--out", "--session-file"], required: ["--file", "--out"] },
};
const help = ["system workspace-harbor-start --file request.json [--out receipt.json]",
  "system workspace-harbor-status --file request.json [--out receipt.json]",
  "system workspace-harbor-sources --file request.json --out approved-run.json"];
const base = "/api/v1/harbor-runs";
const bad = (code: string) => new WorkspaceEvalCliError(code);

async function run(parsed: Parsed, env: NonNullable<CliContext["env"]>) {
  const { endpoint, sessionFile } = workspaceSessionOptions(parsed, env);
  if (!sessionFile) throw bad("harbor_execution_session_required");
  const rawRequest = await readBytes(parsed.values.get("--file")!, HARBOR_EXECUTION_REQUEST_BYTES);
  let request;
  try { request = readHarborExecutionRequest(parseWorkspaceJson(rawRequest)); }
  catch { throw bad("harbor_execution_request_invalid"); }
  const send = workspaceFileRequest(endpoint, await readWorkspaceSessionCookie(endpoint, sessionFile),
    HARBOR_EXECUTION_ARTIFACT_BYTES, "harbor_execution_request_timeout");
  const launching = parsed.command === "system workspace-harbor-start";
  const execution = `${base}/${request.executionId}`;
  const status = await (launching ? send(base, [200, 201, 202], rawRequest) : send(execution, [200]));
  let receipt;
  try { receipt = readHarborExecutionReceipt(parseWorkspaceJson(status.raw), request); }
  catch { throw bad("harbor_execution_receipt_invalid"); }
  const out = parsed.values.get("--out");
  if (parsed.command === "system workspace-harbor-sources") {
    if (receipt.state !== "completed") throw bad("harbor_execution_sources_unavailable");
    const { raw, headers } = await send(`${execution}/sources`, [200]);
    let evidence;
    try {
      if (headers.get("x-open-evals-run-id") !== request.executionId) throw new Error();
      evidence = readHarborExecutionSources(parseWorkspaceJson(raw), receipt);
      const pinned = await executeHarbor("source-pin", evidence.sources);
      if (!("sourceFingerprint" in pinned) || pinned.sourceFingerprint !== evidence.expectedSourceFingerprint) throw new Error();
    } catch { throw bad("harbor_execution_sources_invalid"); }
    return { exitCode: 0, value: { ...request, sourceFingerprint: evidence.expectedSourceFingerprint,
      artifactWrite: await writePrivateBytes(out!, raw) } };
  }
  const decision = receipt.state === "completed" ? receipt.record.decision : undefined;
  const blocked = receipt.state === "failed" || receipt.state === "outcome_unavailable" || (decision && decision !== "pass");
  return { exitCode: blocked ? 3 : 0, value: { ...request, state: receipt.state, decision,
    ...("fingerprint" in receipt ? { fingerprint: receipt.fingerprint } : {}),
    ...(out ? { artifactWrite: await writePrivateBytes(out, status.raw) } : {}) } };
}

export function runWorkspaceHarborRunCli(args: readonly string[], context: CliContext) {
  return runWorkspaceFileCli({ name: "system", commands, help, run }, args, context);
}
