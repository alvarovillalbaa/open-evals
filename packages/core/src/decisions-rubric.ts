export type DecisionsRubricLevel = { label: string; value: number; score: number };
type LevelProbability = { value: number; label: string; probability: number };
export type DecisionsRubricOutput = { type: "refusal" } | {
  type: "score"; confidence: number; score: number; probabilities: LevelProbability[];
};

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function probability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function readDecisionsRubricLevels(value: unknown): DecisionsRubricLevel[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > 10) {
    throw new Error("A Decisions rubric requires 2–10 ordered levels");
  }
  const labels = new Set<string>();
  let previous = -1;
  return Array.from(value, (entry: unknown, index) => {
    if (!record(entry) || Object.keys(entry).length !== 3 || entry.value !== index ||
        typeof entry.label !== "string" || !entry.label.trim() || Buffer.byteLength(entry.label) > 256 ||
        labels.has(entry.label) || typeof entry.score !== "number" || !Number.isFinite(entry.score) ||
        entry.score < 0 || entry.score <= previous || entry.score > 100) {
      throw new Error("Invalid or unordered Decisions rubric levels");
    }
    labels.add(entry.label);
    previous = entry.score;
    return { label: entry.label, value: index, score: entry.score || 0 };
  });
}

export function readDecisionsRubricOutput(value: unknown, levels: readonly DecisionsRubricLevel[]): DecisionsRubricOutput {
  if (record(value) && value.type === "refusal" && Object.keys(value).length === 1) {
    return { type: "refusal" as const };
  }
  if (!record(value) || Object.keys(value).length !== 4 || value.type !== "score" ||
      typeof value.score !== "number" || !Number.isFinite(value.score) || value.score < 0 ||
      value.score > levels.length - 1 || !probability(value.confidence) ||
      !Array.isArray(value.probabilities) || value.probabilities.length !== levels.length) {
    throw new Error("Invalid Decisions rubric score");
  }
  const ordered = new Map<number, LevelProbability>();
  for (const entry of value.probabilities) {
    if (!record(entry) || Object.keys(entry).length !== 3 || typeof entry.value !== "number" ||
        !Number.isSafeInteger(entry.value) || ordered.has(entry.value) ||
        typeof entry.label !== "string" || levels[entry.value]?.label !== entry.label ||
        !probability(entry.probability)) {
      throw new Error("Invalid Decisions rubric level");
    }
    ordered.set(entry.value, { value: entry.value, label: entry.label, probability: entry.probability });
  }
  const probabilities = [...ordered.values()].sort((first, second) => first.value - second.value);
  const total = probabilities.reduce((sum, entry) => sum + entry.probability, 0);
  const mean = probabilities.reduce((sum, entry) => sum + entry.value * entry.probability, 0);
  if (Math.abs(total - 1) > 0.001 || Math.abs(mean - value.score) > 0.001) {
    throw new Error("Invalid Decisions rubric distribution");
  }
  return { type: "score" as const, confidence: value.confidence, score: value.score, probabilities };
}
