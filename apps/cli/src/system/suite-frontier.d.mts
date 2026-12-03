type FrontierPlan = Record<string, unknown>;
type FrontierResult = {
  plan: FrontierPlan;
  planFingerprint: string;
  fingerprint: string;
  decision: "candidate_on_frontier" | "no_candidate_on_frontier";
  frontier: string[];
  arms: { id: string; suiteFingerprint: string }[];
};

export function executeSuiteFrontier(action: "plan", value: unknown, options?: { signal?: AbortSignal }):
  Promise<{ plan: FrontierPlan; planFingerprint: string }>;
export function executeSuiteFrontier(action: "compare", value: unknown, options?: { signal?: AbortSignal }):
  Promise<FrontierResult>;
