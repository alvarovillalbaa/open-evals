#!/usr/bin/env node
const [group, subcommand] = process.argv.slice(2);
const scenarioCommands = new Map([
  ["demo", "run.mjs"], ["replay", "replay.mjs"], ["rejudge", "rejudge.mjs"],
  ["calibrate-jev", "calibration-jev.mjs"], ["audit-judges", "audit-judges.mjs"], ["improve", "improve.mjs"]
]);
if ((group === "scenario" || group === "benchmark") && subcommand === "run") {
  const { runNativeFileCommand } = await import("../src/native-file-runs.mjs");
  process.exitCode = await runNativeFileCommand(group, process.argv.slice(4));
} else if (group === "scenario" && scenarioCommands.has(subcommand)) {
  process.argv.splice(2, 2);
  await import(`../src/scenario/${scenarioCommands.get(subcommand)}`);
} else if (group === "scenario" && ["--help", "-h"].includes(subcommand)) {
  const { scenarioRunUsage } = await import("../src/native-file-runs.mjs");
  process.stdout.write(`open-evals ${scenarioRunUsage}
open-evals scenario demo [--scenarios <file>] [--runtime <module> | --runtime-files <manifest.json>] [--target-config <file> | --model <model> ...] [--planner <model>] [--navigator <model>] [--judge <model>] [--calibrate [--calibration-attempts <5-20>] [--calibration-max-stddev <points>]] [--council-member <id=model> ...] [--judge-protocol criteria-v1|criteria-v2|criteria-v3|criteria-v4] [--plan-out <file> | --execute --out <directory> [--resume-from <prior-directory>]]
open-evals scenario replay <run-directory> <new-report> [--html]
open-evals scenario rejudge <run-directory> [--run-id <id>] [--execute --out <directory>]
open-evals scenario rejudge <rejudge-directory> --replay
open-evals scenario calibrate-jev <run-directory> <runtime-module> <new-report> [--decisions --fallback-model <model> [--execute]]
open-evals scenario audit-judges <run-directory> <cascade-report> <new-report> [--reference-labels <file>]
open-evals scenario improve <runtime-module> <new-run-directory> [previous-run-directory] [--plan <file>]
`);
} else if (group === "suite") {
  const { runSuiteCli } = await import("../src/workspace-suite-command.ts");
  process.exitCode = await runSuiteCli(process.argv.slice(3), {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  });
} else if (group === "gym") {
  const { runGymCli } = await import("../src/workspace-gym-command.ts");
  process.exitCode = await runGymCli(process.argv.slice(3), {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  });
} else if (group === "campaign") {
  const { runCampaignCli } = await import("../src/workspace-campaign-command.ts");
  process.exitCode = await runCampaignCli(process.argv.slice(3), {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  });
} else if (group === "calibration") {
  const { runCalibrationCli } = await import("../src/workspace-calibration-command.ts");
  process.exitCode = await runCalibrationCli(process.argv.slice(3), {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  });
} else if (group === "judge-fallback") {
  const { runJudgeFallbackCli } = await import("../src/workspace-judge-fallback-command.ts");
  process.exitCode = await runJudgeFallbackCli(process.argv.slice(3), {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  });
} else if (group === "login") {
  const { runLoginCli } = await import("../src/workspace-login-command.ts");
  process.exitCode = await runLoginCli(process.argv.slice(3), {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  });
} else if (group === "eval") {
  const { runEvalCli } = await import("../src/workspace-eval-command.ts");
  process.exitCode = await runEvalCli(process.argv.slice(3), {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  });
} else if (group === "dataset") {
  const { runDatasetCli } = await import("../src/workspace-dataset-command.ts");
  process.exitCode = await runDatasetCli(process.argv.slice(3), {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  });
} else if (group === "experiment" || group === "optimize" || group === "release") {
  const { runImproveCli } = await import("../src/workspace-improve-command.ts");
  process.exitCode = await runImproveCli(group, process.argv.slice(3), {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  });
} else if (group === "system" && ["workspace-harbor-start", "workspace-harbor-status", "workspace-harbor-sources"].includes(subcommand)) {
  const { runWorkspaceHarborRunCli } = await import("../src/workspace-harbor-run-command.ts");
  process.exitCode = await runWorkspaceHarborRunCli(process.argv.slice(3), {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  });
} else if (group === "system" && ["workspace-run", "workspace-status", "workspace-export", "workspace-compare",
  "workspace-archive-import", "workspace-archive-export", "workspace-study-preflight", "workspace-study-step",
  "workspace-study-finalize", "workspace-study-import", "workspace-study-export",
  "workspace-harbor-comparison-import", "workspace-harbor-comparison-export"].includes(subcommand)) {
  const { runWorkspaceSystemCli } = await import("../src/workspace-system-command.ts");
  process.exitCode = await runWorkspaceSystemCli(process.argv.slice(3), {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  });
} else if (group === "system") {
  const { systemCommand } = await import("../src/system/command.mjs");
  const { SystemWorkerError } = await import("../src/system/registry.mjs");
  try {
    process.exitCode = await systemCommand(subcommand, process.argv.slice(4));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = error instanceof SystemWorkerError && error.status < 500 ? 2 : 1;
  }
} else if (group === "workers") {
  const { workerCommand } = await import("../src/workers.mjs");
  try {
    process.exitCode = await workerCommand(subcommand, process.argv.slice(4));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
} else if (group === "engine" && subcommand === "judge-score-collect") {
  const { collectJudgeScores } = await import("../src/judge-score-collect.mjs");
  try {
    process.exitCode = await collectJudgeScores(process.argv.slice(4));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
} else if (group === "engine") {
  const { runEngineCommand } = await import("../src/native-file-runs.mjs");
  process.exitCode = await runEngineCommand(process.argv.slice(3));
} else {
  const { register } = await import("tsx/esm/api");
  register();
  await import("../src/index.ts");
}
