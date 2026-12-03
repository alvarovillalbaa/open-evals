import { lstat } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { isWorkspaceRole } from "../../../packages/core/src/auth.ts";
import {
  isWorkspaceLoginEmail, readWorkspaceLoginCredentials, WORKSPACE_LOGIN_PASSWORD_BYTES,
} from "../../../packages/core/src/workspace-login.ts";
import { isLoopbackHttpEndpoint, isWorkspaceSessionCookie } from "../../../packages/sdk/src/http-endpoint.ts";
import { CliError, type CliContext, type CommandSpec, type Parsed } from "./cli-args.ts";
import { writePrivateBytes } from "./private-files.ts";
import { parseWorkspaceJson, runWorkspaceFileCli, workspaceEndpoint, workspaceFileRequest } from "./workspace-file-command.ts";
import { WORKSPACE_SESSION_BYTES, WorkspaceEvalCliError } from "./workspace-session.ts";

const flags = ["--email", "--out"] as const;
export const LOGIN_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  login: { flags, required: flags },
};
export const LOGIN_HELP = ["login --email EMAIL --out SESSION_FILE"];

async function readPassword(stderr: CliContext["stderr"]) {
  if (process.stdin.isTTY) {
    const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
    const reader = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 });
    const signal = new AbortController();
    reader.once("SIGINT", () => signal.abort());
    reader.once("close", () => signal.abort());
    stderr("Password: ");
    try {
      return await reader.question("", { signal: signal.signal });
    } catch {
      throw new CliError("workspace_login_cancelled");
    } finally {
      reader.close();
      silent.end();
      stderr("\n");
    }
  }
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of process.stdin) {
      const bytes = Buffer.from(chunk);
      length += bytes.length;
      if (length > WORKSPACE_LOGIN_PASSWORD_BYTES + 2) throw new Error();
      chunks.push(bytes);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length)).replace(/\r?\n$/, "");
  } catch {
    throw new CliError("workspace_login_password_invalid");
  }
}

async function requireNewSessionFile(path: string) {
  try {
    await lstat(path);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
    throw new CliError("workspace_login_output_unavailable", "--out");
  }
  throw new CliError("workspace_login_output_exists", "--out");
}

function sessionCookie(headers: Headers) {
  const pairs = headers.getSetCookie().map(line => line.split(";", 1)[0])
    .filter(pair => /^sb-[a-zA-Z0-9_-]+-auth-token(?:\.[0-9]+)?=.+$/.test(pair));
  const value = pairs.join("; ");
  if (!isWorkspaceSessionCookie(value)) throw new WorkspaceEvalCliError("workspace_login_cookie_invalid");
  return value;
}

export async function runWorkspaceLogin(parsed: Parsed, context: CliContext) {
  if (parsed.values.has("--api-key")) throw new CliError("unsupported_flag", "--api-key");
  const endpoint = workspaceEndpoint(parsed, context.env ?? process.env);
  if (!endpoint.startsWith("https://") && !isLoopbackHttpEndpoint(endpoint)) {
    throw new CliError("workspace_login_requires_https", "--endpoint");
  }
  const email = parsed.values.get("--email");
  if (!isWorkspaceLoginEmail(email)) throw new CliError("workspace_login_email_invalid", "--email");
  const out = parsed.values.get("--out")!;
  await requireNewSessionFile(out);
  const credentials = readWorkspaceLoginCredentials({ email, password: await readPassword(context.stderr) });
  if (!credentials) throw new CliError("workspace_login_password_invalid");
  const budget = AbortSignal.timeout(30_000);
  const start = workspaceFileRequest(endpoint, undefined, WORKSPACE_SESSION_BYTES, "workspace_login_timed_out", budget);
  const issued = await start("/api/v1/auth/login", [200], JSON.stringify(credentials));
  const login = parseWorkspaceJson(issued.raw);
  if (!login || typeof login !== "object" || !("authenticated" in login) || login.authenticated !== true) {
    throw new WorkspaceEvalCliError("workspace_login_response_invalid");
  }
  const cookie = sessionCookie(issued.headers);
  const check = workspaceFileRequest(endpoint, cookie, WORKSPACE_SESSION_BYTES, "workspace_login_timed_out", budget);
  const session = await check("/api/v1/auth/session", [200]);
  const value = parseWorkspaceJson(session.raw);
  if (!value || typeof value !== "object" || !("authKind" in value) || value.authKind !== "supabase" ||
      !("authenticated" in value) || value.authenticated !== true || !("workspaceId" in value) ||
      typeof value.workspaceId !== "string" || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(value.workspaceId) ||
      !("role" in value) || !isWorkspaceRole(value.role)) {
    throw new WorkspaceEvalCliError("workspace_login_session_invalid");
  }
  await writePrivateBytes(out, Buffer.from(cookie + "\n"), WORKSPACE_SESSION_BYTES);
  return { exitCode: 0, value: { authenticated: true, workspaceId: value.workspaceId, role: value.role } };
}

export function runLoginCli(args: readonly string[], context: CliContext) {
  return runWorkspaceFileCli({ name: "login", commands: LOGIN_COMMANDS, help: LOGIN_HELP,
    options: ["--endpoint URL", "--json"],
    run: (parsed, env) => runWorkspaceLogin(parsed, { ...context, env }) }, args, context);
}
