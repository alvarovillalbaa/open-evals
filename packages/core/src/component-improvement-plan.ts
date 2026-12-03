import type { CampaignRequestDTO } from "./campaign-preparation";
import type { PromptVersion } from "./types";
import { improvementBinding } from "./improvement-evidence.mjs";
import { textHash } from "./hash";
import { promptVersionSemanticFingerprint } from "./prompt-authoring";
import { promptRecord, promptText } from "./prompt-composition";

const settings = [
  "model", "budgetMicrousd", "rounds", "minimumRounds", "reflection", "selection", "tokenCaps", "ruleEdits", "datasets", "search",
] as const;

function searchVersion(value: unknown): number {
  const search = promptRecord(value, "component_improvement_search", [
    "algorithm", "width", "population", "offspring", "parents", "seed", "componentId", "baselineComponentSha256",
    "trainInputSha256", "validationInputSha256", "replacement",
    "engineVersion", "maxMetricCalls",
  ]);
  switch (search.algorithm) {
    case "beam": return 9;
    case "genetic": return 10;
    case "pareto-reflection": return 11;
    case "fixed-component": return 12;
    case "gepa": return 13;
    case "tpe": return 14;
    case "smac": return 15;
    default: throw new Error("Unknown component improvement search policy");
  }
}

/** Maps a reviewed component on a canonical saved version into an operator-reviewable run plan. */
export function prepareComponentImprovementPlan(
  baseline: PromptVersion, request: CampaignRequestDTO, options: unknown,
) {
  const { definitionId, baselineVersionId, baselineSemanticFingerprint, requestId, requestFingerprint } = request;
  if (!request.baselineVerified || !["pending", "approved"].includes(request.status) || baseline.definitionId !== definitionId ||
    baseline.id !== baselineVersionId || baseline.contentHash !== request.baselineContentHash ||
    promptVersionSemanticFingerprint(baseline) !== baselineSemanticFingerprint) {
    throw new Error("Component request and saved prompt version do not match");
  }
  const selected = baseline.components.find(component => component.id === request.componentId);
  if (!selected || selected.locked) throw new Error("The requested component must be editable");
  // Storage verification rejects NUL in authored input. Use it as an internal
  // marker to reuse the compiler's materialized layout even for duplicate text.
  const marked = promptText(baseline.components.map(component => component.id === selected.id
    ? { ...component, content: "\0" } : component));
  const start = marked.indexOf("\0");
  if (start < 0 || marked.lastIndexOf("\0") !== start ||
    marked.slice(0, start) + selected.content + marked.slice(start + 1) !== baseline.compiledText) {
    throw new Error("The compiled prompt does not contain the reviewed component boundary");
  }
  const draft = promptRecord(options, "component_improvement", ["campaignId", "driverSha256", "settings", "attributionScope"]);
  const end = start + selected.content.length;
  if (Object.hasOwn(draft, "attributionScope")) {
    const pin = promptRecord(draft.attributionScope, "component_attribution_scope", ["componentId", "start", "end", "baselinePromptSha256"]);
    if (pin.componentId !== selected.id || pin.start !== start || pin.end !== end ||
      pin.baselinePromptSha256 !== textHash(baseline.compiledText, 64)) {
      throw new Error("Attribution scope differs from the saved component");
    }
  }
  const config = promptRecord(draft.settings, "component_improvement_settings", settings);
  const { ruleEdits, ...executionSettings } = config;
  const plan = {
    version: Object.hasOwn(config, "search") ? searchVersion(config.search) : 7,
    ...executionSettings,
    prompts: { baseline: baseline.compiledText, ruleEdits },
    component: {
      id: selected.id, start, end, objective: request.objective,
      source: { definitionId, baselineVersionId, baselineSemanticFingerprint, requestId, requestFingerprint },
    },
  };
  return { plan, reference: improvementBinding(draft.campaignId, plan, draft.driverSha256) };
}
