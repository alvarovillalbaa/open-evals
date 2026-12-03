import { registerHooks } from "node:module";

// Focused Node verification uses the actual dependency-free provided-output source lane.
const sourceRoot = new URL("../src/", import.meta.url);
const modules = new Set(["./hash", "./custom-evals", "./eval-engine", "./provided-output-runs",
  "./provided-output-comparison", "./provided-output-groups", "./strict-json"]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(sourceRoot.href) && specifier.startsWith("./")) {
      if (!modules.has(specifier)) throw new Error(`Unexpected provided-output source import: ${specifier}`);
      return nextResolve(new URL(`${specifier}.ts`, context.parentURL).href, context);
    }
    return nextResolve(specifier, context);
  }
});
