export interface CliContext {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env?: Readonly<Record<string, string | undefined>>;
}

const VALUE_FLAGS = [
  "--endpoint", "--api-key", "--file", "--out", "--definition-id", "--version-id",
  "--left", "--right", "--candidate-version-id", "--experiment-version-id", "--project-id", "--session-id",
  "--run-id", "--study-id", "--session-file", "--artifact-fingerprint", "--experiment-id", "--fit", "--reason", "--source-file", "--review-submissions",
  "--plan-fingerprint", "--record-fingerprint", "--report", "--baseline", "--candidate", "--pin-source-file",
  "--set-id", "--dataset-id", "--archive-id", "--version-fingerprint", "--package-fingerprint", "--destination-file",
  "--index", "--approved-file", "--comparison-id", "--workspace-id", "--email"
] as const;
export type ValueFlag = typeof VALUE_FLAGS[number];
type Flag = ValueFlag | "--json" | "--help";
export type CommandSpec = { flags: readonly ValueFlag[]; required?: readonly ValueFlag[]; implemented?: false };
const COMMON_FLAGS: readonly Flag[] = ["--endpoint", "--api-key", "--json", "--help"];

export class CliError extends Error {
  readonly code: string;
  readonly option?: Flag;
  readonly status?: number;
  constructor(code: string, option?: Flag, status?: number) {
    super(code);
    this.code = code;
    this.option = option;
    this.status = status;
  }
}

export type Parsed = { command: string; values: Map<ValueFlag, string>; json: boolean; help: boolean };

export function parseArgs(args: readonly string[], commands: Readonly<Record<string, CommandSpec>>): Parsed {
  const values = new Map<ValueFlag, string>();
  const seen = new Set<Flag>();
  const words: string[] = [];
  let help = false, json = false;
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (!token.startsWith("-")) {
      if (!token) throw new CliError("unknown_command");
      words.push(token);
      continue;
    }
    const name = token === "-h" ? "--help" : token;
    if (name !== "--help" && name !== "--json" && !VALUE_FLAGS.includes(name as ValueFlag)) throw new CliError("unknown_flag");
    const flag = name as Flag;
    if (seen.has(flag)) throw new CliError("duplicate_flag", flag);
    seen.add(flag);
    if (flag === "--help") { help = true; continue; }
    if (flag === "--json") { json = true; continue; }
    const value = args[index + 1];
    if (!value || value.startsWith("-")) throw new CliError("missing_flag_value", flag);
    values.set(flag, value);
    index += 1;
  }
  const command = words.join(" ");
  if (!command || command === "help") {
    for (const flag of seen) if (!COMMON_FLAGS.includes(flag)) throw new CliError("unsupported_flag", flag);
    return { command, values, json, help: true };
  }
  const spec = Object.hasOwn(commands, command) ? commands[command] : undefined;
  if (!spec) {
    const groupHelp = help && words.length === 1 && Object.keys(commands).some(known => known.startsWith(`${command} `));
    if (groupHelp) {
      for (const flag of seen) if (!COMMON_FLAGS.includes(flag)) throw new CliError("unsupported_flag", flag);
      return { command, values, json, help: true };
    }
    throw new CliError("unknown_command");
  }
  for (const flag of seen) if (!COMMON_FLAGS.includes(flag) && !spec.flags.includes(flag as ValueFlag)) throw new CliError("unsupported_flag", flag);
  if (!help) {
    if (spec.implemented === false) throw new CliError("command_not_implemented");
    for (const flag of spec.required ?? []) if (!values.has(flag)) throw new CliError("missing_required_flag", flag);
  }
  return { command, values, json, help };
}

export function writeCliError(context: CliContext, jsonErrors: boolean, failure: { error: string; option?: Flag; status?: number }) {
  context.stderr(jsonErrors ? `${JSON.stringify({ ok: false, ...failure }, null, 2)}\n` : `open-evals: ${failure.error}${failure.option ? ` (${failure.option})` : ""}${failure.status ? ` [HTTP ${failure.status}]` : ""}\n`);
}
