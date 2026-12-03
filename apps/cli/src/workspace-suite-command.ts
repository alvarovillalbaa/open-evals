import type { CliContext, CommandSpec, Parsed } from "./cli-args.ts";
import { runWorkspaceFileCli, workspaceSessionOptions } from "./workspace-file-command.ts";
import { runWorkspaceSuite } from "./workspace-suite.ts";

export const SUITE_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  "suite approve": { flags: ["--file", "--out", "--session-file"], required: ["--file", "--out"] },
  "suite status": { flags: ["--run-id", "--out", "--session-file"], required: ["--run-id"] },
  "suite step": { flags: ["--file", "--out", "--session-file"], required: ["--file", "--out"] },
  "suite cancel": { flags: ["--file", "--out", "--session-file"], required: ["--file", "--out"] },
  "suite report": { flags: ["--file", "--source-file", "--out", "--session-file"], required: ["--file", "--out"] },
  "suite case": { flags: ["--run-id", "--artifact-fingerprint", "--out", "--session-file"], required: ["--run-id", "--artifact-fingerprint", "--out"] },
  "suite compare-plan": { flags: ["--file", "--out", "--session-file"], required: ["--file", "--out"] },
  "suite compare": { flags: ["--file", "--out", "--session-file"], required: ["--file", "--out"] },
  "suite compare-case": { flags: ["--file", "--out", "--session-file"], required: ["--file", "--out"] },
  "suite review": { flags: ["--file", "--out", "--session-file"], required: ["--file", "--out"] },
  "suite review-get": { flags: ["--run-id", "--out", "--session-file"], required: ["--run-id", "--out"] },
  "suite frontier": { flags: ["--file", "--out", "--session-file"], required: ["--file", "--out"] },
};

export const SUITE_HELP = [
  "suite approve --file draft.json --out approval.json",
  "suite status --run-id ID [--out progress.json]",
  "suite step --file progress.json --out next-progress.json",
  "suite cancel --file progress.json --out cancelled.json",
  "suite report --file ready.json [--source-file harbor-sources.json] --out report.json",
  "suite case --run-id ID --artifact-fingerprint SHA256 --out case.json",
  "suite compare-plan --file selection.json --out comparison-plan.json",
  "suite compare --file comparison-request.json --out comparison.json",
  "suite compare-case --file case-request.json --out paired-case.json",
  "suite review --file review-request.json --out review.json",
  "suite review-get --run-id ID --out review.json",
  "suite frontier --file frontier-selection.json --out frontier-proof.json",
];

export async function runSuiteCommand(parsed: Parsed, env: Readonly<Record<string, string | undefined>>) {
  const flags = parsed.values;
  return runWorkspaceSuite(parsed.command.slice("suite ".length), {
    ...workspaceSessionOptions(parsed, env),
    file: flags.get("--file"),
    sourceFile: flags.get("--source-file"),
    out: flags.get("--out"),
    runId: flags.get("--run-id"),
    artifactFingerprint: flags.get("--artifact-fingerprint"),
  });
}

export function runSuiteCli(args: readonly string[], context: CliContext) {
  return runWorkspaceFileCli({ name: "suite", commands: SUITE_COMMANDS, help: SUITE_HELP, run: runSuiteCommand }, args, context);
}
