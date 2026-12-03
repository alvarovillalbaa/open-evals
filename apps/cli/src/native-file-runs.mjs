import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { devNull } from "node:os";
import { parseArgs } from "node:util";

export const scenarioRunUsage = "scenario run --file PATH --scenario-registry FILE --execute [--out PATH]";
export const benchmarkRunUsage = "benchmark run --file PATH [--kind native|sources|sequence|harbor] [--out PATH]";

const benchmarkEngines = new Map([
  ["native", "suite-run"],
  ["sources", "suite-source-run"],
  ["sequence", "suite-sequence-run"],
]);

async function runEngineServer(python, args) {
  const child = spawn(python, args, { stdio: "inherit" });
  const interrupt = () => child.kill("SIGINT");
  const terminate = () => child.kill("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    const [status] = await once(child, "exit");
    return status ?? 1;
  } catch (error) {
    if (error.code === "ENOENT") process.stderr.write("Open Evals Engine requires Python 3.12 or later.\n");
    return 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

export function runEngineCommand(args) {
  const sourceMode = args[0] === "distribution-source-attest" ||
    (args[0] === "serve" && args.some(arg => arg === "--source-lock" || arg.startsWith("--source-lock=")));
  const cacheOptions = sourceMode ? ["-B", "-X", `pycache_prefix=${devNull}`] : [];
  const python = process.env.OPEN_EVALS_PYTHON ?? "python3";
  const engineArgs = ["-P", ...cacheOptions, "-m", "open_evals_engine", ...args];
  if (args[0] === "serve") return runEngineServer(python, engineArgs);
  const { status, error } = spawnSync(python, engineArgs, { stdio: "inherit" });
  if (error?.code === "ENOENT") process.stderr.write("Open Evals Engine requires Python 3.12 or later.\n");
  return status ?? 1;
}

export async function runNativeFileCommand(group, args) {
  const scenario = group === "scenario";
  const usage = scenario ? scenarioRunUsage : benchmarkRunUsage;
  const json = args.includes("--json");
  function invalid(error) {
    process.stderr.write(json
      ? JSON.stringify({ ok: false, error, usage: "open-evals " + usage }) + "\n"
      : error + "\nopen-evals " + usage + "\n");
    return 2;
  }
  let values, tokens;
  try {
    ({ values, tokens } = parseArgs({ args, tokens: true, options: {
      file: { type: "string" }, out: { type: "string" }, help: { type: "boolean", short: "h" }, json: { type: "boolean" },
      ...(scenario ? { "scenario-registry": { type: "string" }, execute: { type: "boolean" } }
        : { kind: { type: "string", default: "native" } }),
    } }));
  } catch {
    return invalid("invalid_native_run_arguments");
  }
  if (new Set(tokens.map(token => token.name)).size !== tokens.length) return invalid("duplicate_native_run_option");
  if (values.help) {
    process.stdout.write(json ? JSON.stringify({ commands: [usage] }) + "\n" : "open-evals " + usage + "\n");
    return 0;
  }
  if (!values.file || values.out === "") return invalid("native_run_requires_file");
  const fileArgs = [values.file, ...(values.out === undefined ? [] : ["--out", values.out])];

  if (scenario) {
    if (!values["scenario-registry"] || !values.execute) return invalid("scenario_requires_registry_and_execute");
    fileArgs.push("--scenario-registry", values["scenario-registry"]);
  } else {
    const operation = benchmarkEngines.get(values.kind);
    if (operation) return runEngineCommand([operation, ...fileArgs]);
    if (values.kind !== "harbor") return invalid("unknown_benchmark_kind");
  }
  const { systemCommand } = await import("./system/command.mjs");
  const { SystemWorkerError } = await import("./system/registry.mjs");
  try {
    return await systemCommand(scenario ? "campaign-run" : "harbor-run", fileArgs);
  } catch (error) {
    process.stderr.write(json ? JSON.stringify({ ok: false, error: error.message }) + "\n" : error.message + "\n");
    return error instanceof SystemWorkerError && error.status < 500 ? 2 : 1;
  }
}
