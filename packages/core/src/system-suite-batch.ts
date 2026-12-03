import type { SystemArtifact, SystemNodeReceipt } from "./system-run";

export const SYSTEM_SUITE_MAX_BATCH = 8;
export const SYSTEM_SUITE_GRAPH_EVALUATOR = "system-case";
export const SYSTEM_SUITE_HARBOR_EVALUATOR = "harbor-task";

export function systemSuiteAggregationManifests(agents: { id: string;
  datasets: { id: string; kind: "graph" | "harbor"; rowIds: string[] }[] }[]) {
  return Object.fromEntries(agents.map(agent => [agent.id, agent.datasets.map(dataset => ({
    dataset: dataset.id,
    dataset_kind: "benchmark",
    evaluators: [{ name: dataset.kind === "harbor" ? SYSTEM_SUITE_HARBOR_EVALUATOR : SYSTEM_SUITE_GRAPH_EVALUATOR }],
    rows: dataset.rowIds,
  }))]));
}

export function scoredSystemCase(artifact: SystemArtifact): boolean | undefined {
  const evaluation = artifact.run.evaluation;
  if (!evaluation || artifact.run.status !== "completed") return undefined;
  const required = evaluation.checks.filter(check => check.severity === "required");
  if (required.length && required.every(check => check.status !== "unavailable")) {
    return evaluation.passed;
  }
}

export function maximumSystemDatasetPassRate(passed: number, observed: number, total: number) {
  // Round the upper bound up to respect the engine's three-place dataset rate.
  return Math.ceil((passed + total - observed) * 100_000 / total) / 1000;
}

export type SystemSuiteDatasetCheck = {
  system_id: string;
  dataset_id: string;
  threshold: number;
  outcomes: boolean[];
};

export function readSystemSuiteDatasetBound(value: unknown, checkCount: number) {
  const result = value as {
    aggregation_fingerprint?: string;
    stop?: { check_index: number; max_possible_score: number | null; threshold: number; reasons: string[] } | null;
  } | null;
  const inRange = (number: unknown) => typeof number === "number" && number >= 0 && number <= 100;
  if (!result || typeof result.aggregation_fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(result.aggregation_fingerprint) ||
      result.stop === undefined) throw new Error("Invalid dataset bound");
  const { stop } = result;
  if (stop !== null && (!Number.isInteger(stop.check_index) || stop.check_index < 0 || stop.check_index >= checkCount ||
      stop.max_possible_score !== null && !inRange(stop.max_possible_score) || !inRange(stop.threshold) ||
      !Array.isArray(stop.reasons) || !stop.reasons.length || stop.reasons.some(reason => typeof reason !== "string"))) {
    throw new Error("Invalid dataset bound");
  }
  return { aggregationFingerprint: result.aggregation_fingerprint, stop };
}

export type SystemSuiteTokenStop = "usage_missing_for_budget_enforcement" | "token_limit_exceeded";
type TokenCounters = { input: bigint; output: bigint; missing: number };
type TokenScope = "targets" | "judges" | "combined";
type UsageReceipt = Pick<SystemNodeReceipt, "provider" | "model" | "usage">;
type ScopedReceipt = [role: Exclude<TokenScope, "combined">, receipt: UsageReceipt | undefined];

function* usageReceipts(artifact: SystemArtifact): Generator<ScopedReceipt> {
  for (const event of artifact.run.events) {
    if (event.type === "completed") yield ["targets", event.receipt];
    if (event.type === "failed") yield ["targets", undefined];
  }
  for (const judgment of artifact.run.judgments ?? []) {
    if ("council" in judgment) {
      for (const vote of judgment.council?.votes ?? []) {
        yield ["judges", "receipt" in vote ? vote.receipt : undefined];
      }
    }
    if ("fallback" in judgment && judgment.fallback) yield ["judges", judgment.fallback.primaryReceipt];
    if ("receipt" in judgment) yield ["judges", judgment.receipt];
    else if (judgment.reason === "judge_error" || judgment.reason === "invalid_receipt") yield ["judges", undefined];
  }
}

function recordUsage(total: TokenCounters, usage: SystemNodeReceipt["usage"]) {
  if (!usage) {
    total.missing++;
    return;
  }
  total.input += BigInt(usage.inputTokens);
  total.output += BigInt(usage.outputTokens);
}

function systemSuiteUsage() {
  const targets = { input: 0n, output: 0n, missing: 0 };
  const judges = { input: 0n, output: 0n, missing: 0 };
  const total = () => targets.input + targets.output + judges.input + judges.output;
  const summarize = (role: TokenCounters) => ({
    inputTokens: role.input.toString(), outputTokens: role.output.toString(), missingReceipts: role.missing,
  });
  return {
    record(artifact: SystemArtifact) {
      for (const [role, receipt] of usageReceipts(artifact)) {
        recordUsage(role === "targets" ? targets : judges, receipt?.usage);
      }
    },
    targets, judges, total,
    summarize() {
      return { reportedTokens: total().toString(), targets: summarize(targets), judges: summarize(judges) };
    },
  };
}

export function measuredSystemUsage(artifact: SystemArtifact) {
  const usage = systemSuiteUsage();
  usage.record(artifact);
  return usage.summarize();
}

export function systemSuiteTokenBudget(maximumTokens: number) {
  const usage = systemSuiteUsage();
  const limit = BigInt(maximumTokens);
  return {
    record: usage.record,
    stopReason(remainingCases: number): SystemSuiteTokenStop | undefined {
      const { targets, judges } = usage;
      if (targets.missing || judges.missing) return "usage_missing_for_budget_enforcement";
      const used = usage.total();
      if (used > limit || used === limit && remainingCases > 0) return "token_limit_exceeded";
    },
    summary() {
      return { maximumTokens, ...usage.summarize() };
    },
  };
}

type SystemSuiteTokenLimit = {
  systemId: string;
  scope: TokenScope;
  maximumIncreaseTokens: number;
  maximumCaseIncreaseTokens?: number;
};

export function readSystemSuiteTokenLimits(value: unknown): SystemSuiteTokenLimit[] {
  const error = () => new Error("Invalid system suite token limits");
  if (!Array.isArray(value) || !value.length || value.length > 48) throw error();
  const unique = new Set<string>();
  const tokenLimit = (limit: unknown): limit is number =>
    typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0;
  return Array.from(value, raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw error();
    const limit = raw as Record<string, unknown>;
    const { systemId, scope, maximumIncreaseTokens, maximumCaseIncreaseTokens } = limit;
    const perCase = Object.hasOwn(limit, "maximumCaseIncreaseTokens");
    if (Object.keys(limit).length !== (perCase ? 4 : 3) ||
        typeof systemId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(systemId) ||
        (scope !== "targets" && scope !== "judges" && scope !== "combined") ||
        !tokenLimit(maximumIncreaseTokens) || perCase && !tokenLimit(maximumCaseIncreaseTokens)) throw error();
    const key = JSON.stringify([systemId, scope]);
    if (unique.has(key)) throw error();
    unique.add(key);
    return { systemId, scope, maximumIncreaseTokens,
      ...(typeof maximumCaseIncreaseTokens === "number" ? { maximumCaseIncreaseTokens } : {}) };
  });
}

function casesBySystem<T>(artifacts: Iterable<SystemArtifact>, selected: Set<string>,
  collect: (artifact: SystemArtifact) => T) {
  const systems = new Map<string, Map<string, T>>();
  for (const artifact of artifacts) {
    const { systemId, caseId } = artifact.request;
    if (!selected.has(systemId)) continue;
    const cases = systems.get(systemId) ?? new Map<string, T>();
    if (cases.has(caseId)) throw new Error("Duplicate graph case in suite usage evidence");
    cases.set(caseId, collect(artifact));
    systems.set(systemId, cases);
  }
  return systems;
}

function scopedUsage(usage: ReturnType<typeof systemSuiteUsage>, scope: TokenScope) {
  if (scope === "combined") return { tokens: usage.total(), missingReceipts: usage.targets.missing + usage.judges.missing };
  const role = usage[scope];
  return { tokens: role.input + role.output, missingReceipts: role.missing };
}

export function compareSystemSuiteTokenUsage(limits: SystemSuiteTokenLimit[], baseline: Iterable<SystemArtifact>,
  candidate: Iterable<SystemArtifact>) {
  const selected = new Set(limits.map(limit => limit.systemId));
  const collect = (artifact: SystemArtifact) => {
    const usage = systemSuiteUsage();
    usage.record(artifact);
    return usage;
  };
  const before = casesBySystem(baseline, selected, collect);
  const after = casesBySystem(candidate, selected, collect);
  return limits.map(limit => {
    const { systemId, scope, maximumIncreaseTokens, maximumCaseIncreaseTokens } = limit;
    const left = before.get(systemId), right = after.get(systemId);
    if (!left?.size || !right || left.size !== right.size) throw new Error("System suite usage requires paired graph cases");
    const baseline = { tokens: 0n, missingReceipts: 0 };
    const candidate = { tokens: 0n, missingReceipts: 0 };
    const incompleteCases: string[] = [];
    const regressedCases: { caseId: string; increaseTokens: string }[] = [];
    const caseLimit = maximumCaseIncreaseTokens === undefined ? undefined : BigInt(maximumCaseIncreaseTokens);
    for (const [caseId, leftUsage] of left) {
      const rightUsage = right.get(caseId);
      if (!rightUsage) throw new Error("System suite usage requires paired graph cases");
      const a = scopedUsage(leftUsage, scope), b = scopedUsage(rightUsage, scope);
      baseline.tokens += a.tokens;
      baseline.missingReceipts += a.missingReceipts;
      candidate.tokens += b.tokens;
      candidate.missingReceipts += b.missingReceipts;
      const increase = b.tokens - a.tokens;
      if (a.missingReceipts || b.missingReceipts) incompleteCases.push(caseId);
      else if (caseLimit !== undefined && increase > caseLimit) regressedCases.push({ caseId, increaseTokens: increase.toString() });
    }
    const increase = candidate.tokens - baseline.tokens;
    const incomplete = incompleteCases.length > 0;
    return {
      systemId, scope,
      baseline: { reportedTokens: baseline.tokens.toString(), missingReceipts: baseline.missingReceipts },
      candidate: { reportedTokens: candidate.tokens.toString(), missingReceipts: candidate.missingReceipts },
      increaseTokens: incomplete ? null : increase.toString(), incompleteCases, regressedCases,
      decision: incomplete ? "incomplete" : regressedCases.length || increase > BigInt(maximumIncreaseTokens) ? "fail" : "pass",
    };
  });
}

export function systemSuiteTokenUsageReasons(usage: ReturnType<typeof compareSystemSuiteTokenUsage>) {
  return [
    ...(usage.some(result => result.decision === "incomplete") ? ["graph_token_usage_incomplete"] : []),
    ...(usage.some(result => result.decision === "fail") ? ["graph_token_regression_exceeded"] : []),
  ];
}

export const SYSTEM_COST_RATE_UNITS = 1_000_000n;
const rateIdentity = (provider: string, model: string) => JSON.stringify([provider, model]);
const costId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);
const costInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
type CostRate = {
  provider: string;
  model: string;
  inputMicrousdPerMillion: number;
  outputMicrousdPerMillion: number;
};
type CostLimit = {
  systemId: string;
  scope: TokenScope;
  maximumIncreaseMicrousd: number;
  maximumCaseIncreaseMicrousd?: number;
};
type CostPolicy = { rates: CostRate[]; limits: CostLimit[] };

function costFields(value: unknown, keys: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error("Invalid system suite cost policy");
  }
  return value as Record<string, unknown>;
}

export function readSystemSuiteCostPolicy(value: unknown): CostPolicy {
  const { rates, limits } = costFields(value, ["rates", "limits"]);
  const invalid = () => new Error("Invalid system suite cost policy");
  if (!Array.isArray(limits) || !limits.length || limits.length > 48) throw invalid();
  const scoped = new Set<string>();
  return {
    rates: readSystemCostRates(rates),
    limits: limits.map((raw): CostLimit => {
      const perCase = raw && Object.hasOwn(raw, "maximumCaseIncreaseMicrousd");
      const { systemId, scope, maximumIncreaseMicrousd, maximumCaseIncreaseMicrousd } = costFields(raw, [
        "systemId", "scope", "maximumIncreaseMicrousd", ...(perCase ? ["maximumCaseIncreaseMicrousd"] : []),
      ]);
      if (!costId(systemId) || (scope !== "targets" && scope !== "judges" && scope !== "combined") ||
          !costInteger(maximumIncreaseMicrousd) || perCase && !costInteger(maximumCaseIncreaseMicrousd)) throw invalid();
      const key = JSON.stringify([systemId, scope]);
      if (scoped.has(key)) throw invalid();
      scoped.add(key);
      return { systemId, scope, maximumIncreaseMicrousd,
        ...(typeof maximumCaseIncreaseMicrousd === "number" ? { maximumCaseIncreaseMicrousd } : {}) };
    }),
  };
}

export function readSystemCostRates(value: unknown): CostRate[] {
  const invalid = () => new Error("Invalid system cost rates");
  if (!Array.isArray(value) || !value.length || value.length > 128) throw invalid();
  const priced = new Set<string>();
  return value.map(raw => {
    const { provider, model, inputMicrousdPerMillion, outputMicrousdPerMillion } = costFields(raw, [
      "provider", "model", "inputMicrousdPerMillion", "outputMicrousdPerMillion",
    ]);
    if (!costId(provider) || !costId(model) ||
        !costInteger(inputMicrousdPerMillion) || !costInteger(outputMicrousdPerMillion)) throw invalid();
    const key = rateIdentity(provider, model);
    if (priced.has(key)) throw invalid();
    priced.add(key);
    return { provider, model, inputMicrousdPerMillion, outputMicrousdPerMillion };
  });
}

type CostCounter = { units: bigint; missingUsage: number; missingRates: number };
const costCounter = (): CostCounter => ({ units: 0n, missingUsage: 0, missingRates: 0 });

function addCost(into: CostCounter, from: CostCounter) {
  into.units += from.units;
  into.missingUsage += from.missingUsage;
  into.missingRates += from.missingRates;
}

export function formatSystemCostMicrousd(units: bigint) {
  const absolute = units < 0n ? -units : units;
  const rest = (absolute % SYSTEM_COST_RATE_UNITS).toString().padStart(6, "0").replace(/0+$/, "");
  return (units < 0n ? "-" : "") + (absolute / SYSTEM_COST_RATE_UNITS).toString() + (rest ? "." + rest : "");
}

export function systemCaseCostPricer(sourceRates: CostRate[]) {
  const rates = new Map(sourceRates.map(rate => [rateIdentity(rate.provider, rate.model), rate]));
  return (artifact: SystemArtifact) => {
    const counters = { targets: costCounter(), judges: costCounter(), combined: costCounter() };
    for (const [role, receipt] of usageReceipts(artifact)) {
      const total = counters[role];
      if (!receipt?.usage) {
        total.missingUsage++;
        continue;
      }
      const rate = rates.get(rateIdentity(receipt.provider, receipt.model));
      if (!rate) {
        total.missingRates++;
        continue;
      }
      total.units += BigInt(receipt.usage.inputTokens) * BigInt(rate.inputMicrousdPerMillion) +
        BigInt(receipt.usage.outputTokens) * BigInt(rate.outputMicrousdPerMillion);
    }
    addCost(counters.combined, counters.targets);
    addCost(counters.combined, counters.judges);
    return counters;
  };
}

export function compareSystemSuiteCost(policy: CostPolicy, baseline: Iterable<SystemArtifact>,
  candidate: Iterable<SystemArtifact>) {
  const selected = new Set(policy.limits.map(limit => limit.systemId));
  const collect = systemCaseCostPricer(policy.rates);
  const before = casesBySystem(baseline, selected, collect);
  const after = casesBySystem(candidate, selected, collect);
  return policy.limits.map(({ systemId, scope, maximumIncreaseMicrousd, maximumCaseIncreaseMicrousd }) => {
    const left = before.get(systemId), right = after.get(systemId);
    if (!left?.size || !right || left.size !== right.size) throw new Error("System suite cost requires paired graph cases");
    const baseline = costCounter(), candidate = costCounter();
    const incompleteCases: string[] = [];
    const regressedCases: { caseId: string; increaseMicrousd: string }[] = [];
    const caseLimit = maximumCaseIncreaseMicrousd === undefined ? undefined : BigInt(maximumCaseIncreaseMicrousd) * SYSTEM_COST_RATE_UNITS;
    for (const [caseId, leftCosts] of left) {
      const rightCosts = right.get(caseId);
      if (!rightCosts) throw new Error("System suite cost requires paired graph cases");
      const a = leftCosts[scope], b = rightCosts[scope];
      addCost(baseline, a);
      addCost(candidate, b);
      const increase = b.units - a.units;
      if (a.missingUsage || b.missingUsage || a.missingRates || b.missingRates) incompleteCases.push(caseId);
      else if (caseLimit !== undefined && increase > caseLimit) regressedCases.push({ caseId, increaseMicrousd: formatSystemCostMicrousd(increase) });
    }
    const delta = candidate.units - baseline.units;
    const incomplete = incompleteCases.length > 0;
    const summary = ({ units, missingUsage, missingRates }: CostCounter) => ({
      knownMicrousd: formatSystemCostMicrousd(units), missingUsage, missingRates,
    });
    return {
      systemId, scope, baseline: summary(baseline), candidate: summary(candidate),
      increaseMicrousd: incomplete ? null : formatSystemCostMicrousd(delta), incompleteCases, regressedCases,
      decision: incomplete ? "incomplete" : regressedCases.length || delta > BigInt(maximumIncreaseMicrousd) * SYSTEM_COST_RATE_UNITS ? "fail" : "pass",
    };
  });
}

export function systemSuiteCostReasons(cost: ReturnType<typeof compareSystemSuiteCost>) {
  return [
    ...(cost.some(result => result.decision === "incomplete") ? ["graph_cost_evidence_incomplete"] : []),
    ...(cost.some(result => result.decision === "fail") ? ["graph_cost_regression_exceeded"] : []),
  ];
}

type LatencyLimit = {
  systemId: string;
  scope: "targets" | "full_case";
  maximumP95IncreaseMicros: number;
  maximumCaseIncreaseMicros?: number;
};

export function readSystemSuiteLatencyLimits(value: unknown): LatencyLimit[] {
  const invalid = () => new Error("Invalid system suite latency limits");
  if (!Array.isArray(value) || !value.length || value.length > 32) throw invalid();
  const seen = new Set<string>();
  return Array.from(value, raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid();
    const perCase = Object.hasOwn(raw, "maximumCaseIncreaseMicros");
    const { systemId, scope, maximumP95IncreaseMicros, maximumCaseIncreaseMicros } = raw;
    if (Object.keys(raw).length !== (perCase ? 4 : 3) ||
        !costId(systemId) || (scope !== "targets" && scope !== "full_case") ||
        !costInteger(maximumP95IncreaseMicros) || perCase && !costInteger(maximumCaseIncreaseMicros)) throw invalid();
    const key = JSON.stringify([systemId, scope]);
    if (seen.has(key)) throw invalid();
    seen.add(key);
    return { systemId, scope, maximumP95IncreaseMicros,
      ...(perCase ? { maximumCaseIncreaseMicros } : {}) };
  });
}

function latencyP95(samples: number[]) {
  samples.sort((left, right) => left - right);
  return samples[Math.ceil(samples.length * 95 / 100) - 1]!;
}

export function compareSystemSuiteLatency(limits: LatencyLimit[], baseline: Iterable<SystemArtifact>,
  candidate: Iterable<SystemArtifact>) {
  const selected = new Set(limits.map(limit => limit.systemId));
  const collect = (artifact: SystemArtifact) => ({
    targets: artifact.run.status === "completed" ? artifact.run.timing?.targetMicros ?? null : null,
    full_case: scoredSystemCase(artifact) !== undefined ? artifact.run.timing?.totalMicros ?? null : null,
  });
  const before = casesBySystem(baseline, selected, collect);
  const after = casesBySystem(candidate, selected, collect);
  return limits.map(({ systemId, scope, maximumP95IncreaseMicros, maximumCaseIncreaseMicros }) => {
    const left = before.get(systemId), right = after.get(systemId);
    if (!left?.size || !right || left.size !== right.size) throw new Error("System suite latency requires paired graph cases");
    const baselineSamples: number[] = [], candidateSamples: number[] = [];
    const incompleteCases: string[] = [];
    const regressedCases: { caseId: string; increaseMicros: number }[] = [];
    for (const [caseId, leftCase] of left) {
      const rightCase = right.get(caseId);
      if (!rightCase) throw new Error("System suite latency requires paired graph cases");
      const a = leftCase[scope], b = rightCase[scope];
      if (a === null || b === null) {
        incompleteCases.push(caseId);
        continue;
      }
      baselineSamples.push(a);
      candidateSamples.push(b);
      if (maximumCaseIncreaseMicros !== undefined && b - a > maximumCaseIncreaseMicros) {
        regressedCases.push({ caseId, increaseMicros: b - a });
      }
    }
    const complete = incompleteCases.length === 0;
    const baselineP95Micros = complete ? latencyP95(baselineSamples) : null;
    const candidateP95Micros = complete ? latencyP95(candidateSamples) : null;
    const increaseP95Micros = baselineP95Micros === null || candidateP95Micros === null
      ? null : candidateP95Micros - baselineP95Micros;
    return {
      systemId, scope, baselineP95Micros, candidateP95Micros, increaseP95Micros,
      pairedSamples: baselineSamples.length, incompleteCases, regressedCases,
      decision: increaseP95Micros === null ? "incomplete" :
        regressedCases.length || increaseP95Micros > maximumP95IncreaseMicros ? "fail" : "pass",
    };
  });
}

export function systemSuiteLatencyReasons(latency: ReturnType<typeof compareSystemSuiteLatency>) {
  return [
    ...(latency.some(result => result.decision === "incomplete") ? ["graph_latency_evidence_incomplete"] : []),
    ...(latency.some(result => result.decision === "fail") ? ["graph_latency_regression_exceeded"] : []),
  ];
}
