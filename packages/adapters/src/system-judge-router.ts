import type { SystemJudgeCall } from "@open-evals/core";

type JudgeLimits = {
  maxRequestBytes?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
};

export interface SystemJudgeRoute {
  adapter: string;
  provider: string;
  model: string;
  invoke: SystemJudgeCall;
  limits?: Readonly<JudgeLimits>;
}

const limitNames = new Set(["maxRequestBytes", "maxInputTokens", "maxOutputTokens"]);
const routeKey = ({ adapter, provider, model }: Pick<SystemJudgeRoute, "adapter" | "provider" | "model">) =>
  JSON.stringify([adapter, provider, model]);

/** Dispatch a graph judgment only to an exact, operator-configured route. */
export function routeSystemJudges(routes: readonly SystemJudgeRoute[]): SystemJudgeCall {
  if (!routes.length) throw new Error("Register at least one system judge route");
  const configured = new Map<string, Pick<SystemJudgeRoute, "invoke"> & { limits: JudgeLimits }>();
  for (const route of routes) {
    const { adapter, provider, model, invoke, limits = {} } = route;
    if (![adapter, provider, model].every(value => typeof value === "string" && value.trim()) ||
        typeof invoke !== "function") {
      throw new Error("A system judge route requires an adapter, provider, model and invocation");
    }
    if (!limits || typeof limits !== "object" || Array.isArray(limits) ||
        Object.entries(limits).some(([name, value]) =>
          !limitNames.has(name) || (value !== undefined &&
            (!Number.isSafeInteger(value) || value < (name === "maxRequestBytes" ? 1 : 0))))) {
      throw new Error("Invalid system judge limits");
    }
    const key = routeKey(route);
    if (configured.has(key)) throw new Error("Duplicate system judge route");
    configured.set(key, { invoke, limits: { ...limits } });
  }

  return async request => {
    const { signal, ...scoped } = request;
    signal.throwIfAborted();
    const route = configured.get(routeKey(scoped.judge));
    if (!route) throw new Error("System judge identity is not registered");
    const { maxRequestBytes, maxInputTokens, maxOutputTokens } = route.limits;
    if (maxRequestBytes !== undefined && Buffer.byteLength(JSON.stringify(scoped)) > maxRequestBytes) {
      throw new Error("Scoped system judge request exceeds its byte limit");
    }
    const receipt = await route.invoke(request);
    signal.throwIfAborted();
    const { usage } = receipt;
    if ((maxInputTokens !== undefined && !withinLimit(usage?.inputTokens, maxInputTokens)) ||
        (maxOutputTokens !== undefined && !withinLimit(usage?.outputTokens, maxOutputTokens))) {
      throw new Error("System judge usage is missing, invalid or exceeds its token limit");
    }
    return receipt;
  };
}

function withinLimit(tokens: number | undefined, limit: number): boolean {
  return typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0 && tokens <= limit;
}
