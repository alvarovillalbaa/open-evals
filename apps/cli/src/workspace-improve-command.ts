import type { CliContext, CommandSpec, Parsed } from "./cli-args.ts";
import { runWorkspaceExperiment } from "./workspace-experiments.ts";
import { runWorkspaceFileCli, workspaceSessionOptions } from "./workspace-file-command.ts";
import { runWorkspaceOptimizer } from "./workspace-optimize.ts";
import { runWorkspaceRelease } from "./workspace-release.ts";
import { runWorkspaceReleaseEvidence } from "./workspace-release-evidence-command.ts";

const file = ["--file"] as const;
const files = ["--file", "--out"] as const;
const byExperiment = ["--experiment-id", "--file", "--out"] as const;
const releaseDecision = ["--file", "--reason", "--out"] as const;
const scoped = (required: CommandSpec["flags"]): CommandSpec => ({ flags: [...required, "--session-file"], required });

export const IMPROVE_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  "optimize start": scoped(files),
  "optimize status": scoped(["--run-id"]),
  "experiment prepare": scoped(files),
  "experiment enroll": scoped(file),
  "experiment seal": scoped(files),
  "experiment analyze": scoped(files),
  "experiment status": scoped(["--experiment-id"]),
  "experiment continue": scoped(byExperiment),
  "experiment qualified-evidence": scoped(byExperiment),
  "release evidence-plan": scoped(files),
  "release evidence-check": scoped(["--file", "--plan-fingerprint", "--out"]),
  "release request": scoped(files),
  "release status": { flags: [...files, "--session-file"], required: file },
  "release approve": scoped(releaseDecision),
  "release reject": scoped(releaseDecision),
  "release apply": scoped(files),
};

export const IMPROVE_HELP = [
  "optimize start --file approved-study.json --out study.json",
  "optimize status --run-id ID",
  "experiment prepare --file study-request.json --out review.json",
  "experiment enroll --file review.json",
  "experiment seal --file review.json --out cohort.json",
  "experiment analyze --file review.json --out report.json",
  "experiment status --experiment-id ID",
  "experiment continue --experiment-id ID --file next-round.json --out continuation.json",
  "experiment qualified-evidence --experiment-id ID --file qualified-launch.json --out comparison.json",
  "release evidence-plan --file routing-input.json --out evidence-plan.json",
  "release evidence-check --file completed-evidence.json --plan-fingerprint SHA256 --out evidence-report.json",
  "release request --file release-request.json --out review.json",
  "release status --file release-request.json [--out status.json]",
  "release approve --file review.json --reason REASON --out approved.json",
  "release reject --file review.json --reason REASON --out rejected.json",
  "release apply --file approved.json --out receipt.json",
];

export async function runImproveCommand(parsed: Parsed, env: NonNullable<CliContext["env"]>) {
  const { command, values } = parsed;
  const options = { ...workspaceSessionOptions(parsed, env), file: values.get("--file"), out: values.get("--out") };
  if (command === "release evidence-plan" || command === "release evidence-check") {
    return runWorkspaceReleaseEvidence(command === "release evidence-plan" ? "plan" : "check", {
      ...options, file: options.file!, out: options.out!, expectedPlanFingerprint: values.get("--plan-fingerprint"),
    });
  }
  let value;
  if (command.startsWith("release ")) {
    value = await runWorkspaceRelease(command.slice("release ".length),
      { ...options, file: options.file!, reason: values.get("--reason") });
  } else if (command.startsWith("optimize ")) {
    value = await runWorkspaceOptimizer(command, { ...options, runId: values.get("--run-id") });
  } else {
    value = await runWorkspaceExperiment(command, { ...options, experimentId: values.get("--experiment-id") });
  }
  return { exitCode: 0, value };
}

export function runImproveCli(group: "experiment" | "optimize" | "release", args: readonly string[], context: CliContext) {
  return runWorkspaceFileCli({
    name: group, commands: IMPROVE_COMMANDS, help: IMPROVE_HELP.filter(line => line.startsWith(group + " ")), run: runImproveCommand,
  }, args, context);
}
