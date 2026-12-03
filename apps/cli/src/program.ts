import { OpenEvalsClient, OpenEvalsHttpError, normalizePromptEndpoint } from "@open-evals/sdk";
import {
  PromptFileError, diffPromptDetails, makePromptReviewFile, readPromptDefinitionFile,
  readPromptDetailFile, readPromptDraftFile, readPromptReviewFile, writePromptJsonFile
} from "./prompt-files";
import { WorkspaceEvalCliError } from "./workspace-session";

import { CliError, parseArgs, writeCliError, type CliContext, type CommandSpec, type ValueFlag } from "./cli-args";
import { runSuiteCommand, SUITE_COMMANDS, SUITE_HELP } from "./workspace-suite-command";
import { runGymCommand, GYM_COMMANDS, GYM_HELP } from "./workspace-gym-command";
import { runCampaignCommand, CAMPAIGN_COMMANDS, CAMPAIGN_HELP } from "./workspace-campaign-command";
import { runCalibrationCommand, CALIBRATION_COMMANDS, CALIBRATION_HELP } from "./workspace-calibration-command";
import { runJudgeFallbackCommand, JUDGE_FALLBACK_COMMANDS, JUDGE_FALLBACK_HELP } from "./workspace-judge-fallback-command";
import { runWorkspaceLogin, LOGIN_COMMANDS, LOGIN_HELP } from "./workspace-login-command";
import { runEvalCommand, EVAL_COMMANDS, EVAL_HELP } from "./workspace-eval-command";
import { runImproveCommand, IMPROVE_COMMANDS, IMPROVE_HELP } from "./workspace-improve-command.ts";

export type { CliContext } from "./cli-args";

const COMMANDS: Readonly<Record<string, CommandSpec>> = {
  doctor: { flags: [] },
  ...EVAL_COMMANDS,
  ...SUITE_COMMANDS,
  ...GYM_COMMANDS,
  ...CAMPAIGN_COMMANDS,
  "scenario run": { flags: ["--file"], required: ["--file"] },
  "benchmark run": { flags: ["--file"], required: ["--file"] },
  "benchmark list": { flags: [] },
  "benchmark import": { flags: ["--file", "--source-file", "--out", "--session-file"], required: ["--file", "--source-file", "--out"] },
  "benchmark inputs": { flags: ["--file", "--out", "--session-file"], required: ["--file", "--out"] },
  "prompt create": { flags: ["--file"], required: ["--file"] },
  "prompt preview": { flags: ["--definition-id", "--file", "--out"], required: ["--definition-id", "--file", "--out"] },
  "prompt push": { flags: ["--file"], required: ["--file"] },
  "prompt pull": { flags: ["--definition-id", "--version-id", "--out"], required: ["--definition-id"] },
  "prompt diff": { flags: ["--left", "--right"], required: ["--left", "--right"] },
  "prompt resolve": {
    flags: ["--definition-id", "--candidate-version-id", "--experiment-version-id", "--project-id", "--session-id"],
    required: ["--definition-id"]
  },
  ...LOGIN_COMMANDS,
  ...CALIBRATION_COMMANDS,
  ...JUDGE_FALLBACK_COMMANDS,
  ...IMPROVE_COMMANDS,
};

const HELP = {
  commands: [
    "doctor",
    ...LOGIN_HELP,
    ...EVAL_HELP,
    ...SUITE_HELP,
    ...GYM_HELP,
    ...CAMPAIGN_HELP,
    ...CALIBRATION_HELP,
    ...JUDGE_FALLBACK_HELP,
    ...IMPROVE_HELP,
    "scenario run --file PATH --scenario-registry FILE --execute [--out PATH]",
    "benchmark run --file PATH [--kind native|sources|sequence|harbor] [--out PATH]", "benchmark list",
    "benchmark import --file source.json --source-file data.jsonl --out receipt.json",
    "benchmark inputs --file receipt.json --out inputs.json",
    "prompt create --file definition.json",
    "prompt preview --definition-id ID --file draft.json --out reviewed.json",
    "prompt push --file reviewed.json",
    "prompt pull --definition-id ID [--version-id ID] [--out pulled.json]",
    "prompt diff --left left-pull.json --right right-pull.json",
    "prompt resolve --definition-id ID [--candidate-version-id ID] [--experiment-version-id ID] [--project-id ID] [--session-id ID]"
  ],
  globalOptions: ["--endpoint URL", "--api-key KEY", "--json", "--help", "-h"],
  environment: ["OPEN_EVALS_URL", "OPEN_EVALS_API_KEY", "OPEN_EVALS_SESSION_FILE"],
  notes: [
    "Eval, calibration, optimize, experiment, and release commands accept --session-file PATH for authorized workspace sessions.",
    "Login writes a private workspace session file after prompting for a password or reading it from stdin.",
    "Suite and judge-fallback commands require a workspace session file.",
    "Gym and campaign commands require a workspace session file.",
    "Send trace evidence through the SDK. See /evals/sdk on your configured OpenEvals service.",
    "Prompt push requires a reviewed artifact and the same configured endpoint. It does not preview again or activate a release.",
    "File output does not overwrite different existing contents. Retry uses the same stored IDs and reviewed input.",
    "Prompt diff is offline. Doctor checks configuration only and makes no health request."
  ],
  notImplemented: Object.entries(COMMANDS).filter(([, spec]) => spec.implemented === false).map(([name]) => name)
};

/** The executable supplies process streams; this module neither runs a command nor changes exitCode on import. */
export async function runCli(args: readonly string[], context: CliContext): Promise<number> {
  if (args[0] === "harbor") {
    const { runHarborCli } = await import("./harbor");
    return runHarborCli(args.slice(1), context);
  }
  const jsonErrors = args.includes("--json");
  let client: OpenEvalsClient | undefined;
  try {
    const parsed = parseArgs(args, COMMANDS);
    const output = (value: unknown) => context.stdout(`${JSON.stringify(value, null, 2)}\n`);
    if (parsed.help) {
      context.stdout(parsed.json ? `${JSON.stringify(HELP, null, 2)}\n` : [
        "OpenEvals", "", ...HELP.commands.map(command => `  ${command}`), "",
        `Global options: ${HELP.globalOptions.join(", ")}`,
        `Environment: ${HELP.environment.join(", ")}`, "", ...HELP.notes,
        "", `Not implemented: ${HELP.notImplemented.join(", ")}`, ""
      ].join("\n"));
      return 0;
    }
    if (parsed.command === "scenario run" || parsed.command === "benchmark run") {
      throw new CliError("native_file_run_requires_executable");
    }
    const flag = (name: ValueFlag) => parsed.values.get(name);
    if (parsed.command === "prompt diff") {
      const left = await readPromptDetailFile(flag("--left")!);
      const right = await readPromptDetailFile(flag("--right")!);
      output(diffPromptDetails(left, right));
      return 0;
    }

    const env = context.env ?? process.env;
    if (parsed.command === "login") {
      const { exitCode, value } = await runWorkspaceLogin(parsed, context);
      output(value);
      return exitCode;
    }
    if (parsed.command.startsWith("suite ")) {
      const { exitCode, value } = await runSuiteCommand(parsed, env);
      output(value);
      return exitCode;
    }
    if (parsed.command.startsWith("gym ")) {
      const { exitCode, value } = await runGymCommand(parsed, env);
      output(value);
      return exitCode;
    }
    if (parsed.command.startsWith("campaign ")) {
      const { exitCode, value } = await runCampaignCommand(parsed, env);
      output(value);
      return exitCode;
    }
    if (parsed.command.startsWith("calibration ")) {
      const { exitCode, value } = await runCalibrationCommand(parsed, env);
      output(value);
      return exitCode;
    }
    if (parsed.command.startsWith("judge-fallback ")) {
      const { exitCode, value } = await runJudgeFallbackCommand(parsed, env);
      output(value);
      return exitCode;
    }
    if (parsed.command.startsWith("eval ")) {
      const { exitCode, value } = await runEvalCommand(parsed, env);
      output(value);
      return exitCode;
    }
    if (Object.hasOwn(IMPROVE_COMMANDS, parsed.command)) {
      const { exitCode, value } = await runImproveCommand(parsed, env);
      output(value);
      return exitCode;
    }
    const endpoint = normalizePromptEndpoint(flag("--endpoint") ?? env.OPEN_EVALS_URL ?? "http://127.0.0.1:3216");
    const apiKey = flag("--api-key") ?? env.OPEN_EVALS_API_KEY;
    if (parsed.command === "doctor") {
      output({ status: "configuration_only", endpoint, apiKeyConfigured: Boolean(apiKey), networkChecked: false });
      return 0;
    }
    if (parsed.command === "benchmark import" || parsed.command === "benchmark inputs") {
      const explicitApiKey = flag("--api-key");
      const explicitSessionFile = flag("--session-file");
      if (explicitSessionFile && explicitApiKey) throw new CliError("benchmark_credentials_conflict");
      const { importWorkspaceBenchmark, exportWorkspaceBenchmarkInputs } = await import("./workspace-benchmark");
      const connection = {
        endpoint, apiKey, sessionFile: explicitSessionFile ?? (explicitApiKey ? undefined : env.OPEN_EVALS_SESSION_FILE),
        out: flag("--out")!,
      };
      output(parsed.command === "benchmark import"
        ? await importWorkspaceBenchmark({ ...connection, manifest: flag("--file")!, sourceFile: flag("--source-file")! })
        : await exportWorkspaceBenchmarkInputs(connection, flag("--file")!));
      return 0;
    }
    client = new OpenEvalsClient({ endpoint, apiKey });
    switch (parsed.command) {
      case "prompt create": {
        const input = await readPromptDefinitionFile(flag("--file")!);
        output(await client.createPromptDefinition(input));
        break;
      }
      case "prompt preview": {
        const definitionId = flag("--definition-id")!;
        const input = await readPromptDraftFile(flag("--file")!);
        const preview = await client.previewPromptVersion(definitionId, input);
        const review = makePromptReviewFile(endpoint, definitionId, input, preview);
        const artifactWrite = await writePromptJsonFile(flag("--out")!, review);
        output({ artifactWrite, definitionId, versionId: review.input.versionId, requestFingerprint: review.preview.requestFingerprint, previewFingerprint: review.preview.previewFingerprint });
        break;
      }
      case "prompt push": {
        const review = await readPromptReviewFile(flag("--file")!, endpoint);
        output(await client.savePromptVersion(review.definitionId, review.input, review.preview.previewFingerprint));
        break;
      }
      case "prompt pull": {
        const definitionId = flag("--definition-id")!;
        const detail = await client.getPromptDefinition(definitionId, flag("--version-id"));
        const path = flag("--out");
        if (path) output({ artifactWrite: await writePromptJsonFile(path, detail), definitionId, versionId: detail.selectedVersion?.id ?? null });
        else output(detail);
        break;
      }
      case "prompt resolve": {
        output(await client.resolvePromptJson({
          definitionId: flag("--definition-id")!,
          ...(flag("--candidate-version-id") ? { candidateVersionId: flag("--candidate-version-id")! } : {}),
          ...(flag("--experiment-version-id") ? { experimentVersionId: flag("--experiment-version-id")! } : {}),
          ...(flag("--project-id") ? { projectId: flag("--project-id")! } : {}),
          ...(flag("--session-id") ? { sessionId: flag("--session-id")! } : {})
        }));
        break;
      }
      case "benchmark list": {
        output(await legacyJson(fetch(`${endpoint}/api/v1/benchmarks`, {
          headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
          redirect: "error", signal: AbortSignal.timeout(30_000)
        })));
        break;
      }
      default: throw new CliError("unknown_command");
    }
    return 0;
  } catch (error) {
    const failure = error instanceof CliError ? { error: error.code, ...(error.option ? { option: error.option } : {}), ...(error.status !== undefined ? { status: error.status } : {}) }
      : error instanceof PromptFileError ? { error: error.code }
      : error instanceof WorkspaceEvalCliError ? { error: error.code, ...(error.status === undefined ? {} : { status: error.status }) }
      : error instanceof OpenEvalsHttpError ? { error: error.code, status: error.status }
      : { error: "command_failed" };
    writeCliError(context, jsonErrors, failure);
    return 1;
  } finally { client?.close(); }
}

async function legacyJson(operation: Promise<Response>): Promise<unknown> {
  let response: Response;
  try { response = await operation; }
  catch { throw new CliError("request_failed"); }
  if (!response.ok) throw new CliError("http_request_failed", undefined, response.status);
  try { return await response.json(); }
  catch { throw new CliError("invalid_response"); }
}
