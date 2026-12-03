import { normalizeHttpEndpoint } from "../../../packages/sdk/src/http-endpoint.ts";
import { parseJsonWithUniqueKeys } from "../../../packages/core/src/strict-json.ts";
import { CliError, parseArgs, writeCliError, type CliContext, type CommandSpec, type Parsed } from "./cli-args.ts";
import { PromptFileError } from "./private-files.ts";
import { readWorkspaceResponse, WorkspaceEvalCliError } from "./workspace-session.ts";

type Env = NonNullable<CliContext["env"]>;
type Group = { name: string; commands: Readonly<Record<string, CommandSpec>>; help: readonly string[]; options?: readonly string[];
  run: (parsed: Parsed, env: Env) => Promise<{ exitCode: number; value: unknown }> };

export function workspaceEndpoint(parsed: Parsed, env: Env) {
  try { return normalizeHttpEndpoint(parsed.values.get("--endpoint") ?? env.OPEN_EVALS_URL ?? "http://127.0.0.1:3216"); }
  catch { throw new CliError("prompt_endpoint_invalid", undefined, 0); }
}

export function workspaceSessionOptions(parsed: Parsed, env: Env) {
  const flags = parsed.values;
  if (flags.has("--api-key")) throw new CliError("unsupported_flag", "--api-key");
  return { endpoint: workspaceEndpoint(parsed, env), sessionFile: flags.get("--session-file") ?? env.OPEN_EVALS_SESSION_FILE };
}

export function parseWorkspaceJson(bytes: Buffer) {
  return parseJsonWithUniqueKeys(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
}

export function workspaceFileRequest(endpoint: string, cookie: string | undefined, maximum: number, timeoutCode: string,
  deadline?: AbortSignal) {
  return async (path: string, statuses: readonly number[], body?: Buffer | string) => {
    const signal = deadline ?? AbortSignal.timeout(150_000);
    try {
      const reply = await fetch(endpoint + path, {
        method: body === undefined ? "GET" : "POST", body: typeof body === "string" ? body : body && new Uint8Array(body),
        redirect: "error", cache: "no-store", signal,
        headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      });
      if (!statuses.includes(reply.status)) {
        await reply.body?.cancel().catch(() => undefined);
        throw new WorkspaceEvalCliError("http_request_failed", reply.status);
      }
      return { status: reply.status, headers: reply.headers, raw: await readWorkspaceResponse(reply, maximum) };
    } catch (error) {
      if (error instanceof WorkspaceEvalCliError) throw error;
      throw new WorkspaceEvalCliError(signal.aborted ? timeoutCode : "request_failed");
    }
  };
}

export async function runWorkspaceFileCli(group: Group, args: readonly string[], context: CliContext) {
  try {
    const parsed = parseArgs([group.name, ...args], group.commands);
    if (parsed.help) {
      context.stdout(parsed.json
        ? JSON.stringify({ commands: group.help, options: group.options ?? ["--endpoint URL", "--session-file PATH", "--json"] }, null, 2) + "\n"
        : group.help.map(line => "open-evals " + line).join("\n") + "\n");
      return 0;
    }
    const { exitCode, value } = await group.run(parsed, context.env ?? process.env);
    context.stdout(JSON.stringify(value, null, 2) + "\n");
    return exitCode;
  } catch (error) {
    const failure = error instanceof CliError ? { error: error.code, option: error.option, status: error.status }
      : error instanceof WorkspaceEvalCliError ? { error: error.code, status: error.status }
      : error instanceof PromptFileError ? { error: error.code }
      : { error: "command_failed" };
    writeCliError(context, args.includes("--json"), failure);
    return 1;
  }
}
