import type { CliContext, CommandSpec, Parsed } from "./cli-args.ts";
import { runWorkspaceCalibration, type WorkspaceCalibrationOperation } from "./workspace-calibration.ts";
import { runWorkspaceFileCli, workspaceSessionOptions } from "./workspace-file-command.ts";

const files = ["--file", "--out"] as const;
export const CALIBRATION_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  "calibration cohort": { flags: [...files, "--session-file"], required: files },
  "calibration packet": { flags: [...files, "--session-file"], required: files },
  "calibration fit": { flags: [...files, "--session-file", "--review-submissions"], required: files },
  "calibration qualify": { flags: [...files, "--session-file", "--fit", "--review-submissions"], required: [...files, "--fit"] },
};

export const CALIBRATION_HELP = [
  "calibration cohort --file cohort-draft.json --out cohort.json",
  "calibration packet --file packet-request.json --out packet.json",
  "calibration fit --file fit-request.json [--review-submissions submissions.json] --out fit.json",
  "calibration qualify --file holdout-request.json --fit fit.json [--review-submissions submissions.json] --out qualification.json",
];

export async function runCalibrationCommand(parsed: Parsed, env: NonNullable<CliContext["env"]>) {
  const { endpoint, sessionFile } = workspaceSessionOptions(parsed, env);
  const command = parsed.command.slice("calibration ".length) as WorkspaceCalibrationOperation;
  const flags = parsed.values;
  const value = await runWorkspaceCalibration(command, { endpoint, sessionFile, file: flags.get("--file")!,
    out: flags.get("--out")!, fitFile: flags.get("--fit"), reviewSubmissions: flags.get("--review-submissions"), env });
  return { exitCode: value.decision === "pass" ? 0 : 3, value };
}

export function runCalibrationCli(args: readonly string[], context: CliContext) {
  return runWorkspaceFileCli({ name: "calibration", commands: CALIBRATION_COMMANDS, help: CALIBRATION_HELP, run: runCalibrationCommand },
    args, context);
}
