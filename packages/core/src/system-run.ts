import { createHash } from "node:crypto";
import { hrtime } from "node:process";
import { isDeepStrictEqual } from "node:util";
import { readDecisionsRubricLevels, readDecisionsRubricOutput } from "./decisions-rubric.ts";
import type { DecisionsRubricLevel } from "./decisions-rubric.ts";
import {
  compareSystemSuiteCost, compareSystemSuiteLatency, compareSystemSuiteTokenUsage,
  readSystemSuiteCostPolicy, readSystemSuiteLatencyLimits, readSystemSuiteTokenLimits,
  systemSuiteCostReasons, systemSuiteLatencyReasons, systemSuiteTokenUsageReasons,
} from "./system-suite-batch.ts";
import type { JsonValue } from "./types";

type OutputKind = "string" | "number" | "boolean" | "object" | "array" | "null";
type EvidencePath = (string | number)[];
type ToolScalar = string | number | boolean | null;

interface ToolEvidencePolicy {
  argumentPaths: { tool: string; paths: EvidencePath[] }[];
}

export interface SystemToolTrace {
  complete: boolean;
  calls: { id: string; tool: string; arguments: { path: EvidencePath; value: ToolScalar }[] }[];
}

export interface SystemNode {
  id: string;
  kind: "llm" | "agent";
  adapter: string;
  provider: string;
  model: string;
  instructions: string;
  dependsOn: string[];
  reads: string[];
  receiveInput: boolean;
  output: { type: OutputKind; required?: Record<string, OutputKind> };
  toolEvidence?: ToolEvidencePolicy;
}

interface SystemGraph {
  id: string;
  concurrency: number;
  nodes: SystemNode[];
  outputs: string[];
}

type CheckSource =
  | { kind: "case_input"; path: EvidencePath }
  | { kind: "node_output"; node: string; path: EvidencePath }
  | { kind: "handoff"; from: string; to: string; path: EvidencePath }
  | { kind: "tool_argument"; node: string; tool: string; occurrence: number; path: EvidencePath };

type ProviderIdentity = { adapter: string; provider: string; model: string };
type JudgeIdentity = ProviderIdentity & { minimumConfidence?: number; decisionRubric?: DecisionsRubricLevel[] };
type CouncilMember = { id: string } & JudgeIdentity;
type SystemTokenUsage = { inputTokens: number; outputTokens: number };
type SemanticCheck = { kind: "semantic"; judge: JudgeIdentity; rubric: string; minimumScore: number;
  evidence: { id: string; source: CheckSource }[]; council?: CouncilMember[]; councilQuorum?: number;
  fallbackJudge?: ProviderIdentity };

type SystemCheck = { id: string; severity: "required" | "diagnostic" } & (
  | { kind: "equals"; source: CheckSource; expected: JsonValue }
  | { kind: "same_value"; source: CheckSource; reference: CheckSource }
  | { kind: "parallel_overlap"; nodes: [string, string] }
  | { kind: "tool_count"; node: string; tool?: string; minimum: number; maximum: number }
  | { kind: "tool_sequence"; node: string; tools: string[]; mode: "exact" | "subsequence" }
  | SemanticCheck
);

export type SystemPlan = SystemGraph & (
  | { schema: "open-evals-system-plan-v1" }
  | { schema: "open-evals-system-plan-v2" | "open-evals-system-plan-v3" | "open-evals-system-plan-v4"
    | "open-evals-system-plan-v5" | "open-evals-system-plan-v6" | "open-evals-system-plan-v7" | "open-evals-system-plan-v8"
    | "open-evals-system-plan-v9" | "open-evals-system-plan-v10" | "open-evals-system-plan-v11" | "open-evals-system-plan-v12";
    checks: SystemCheck[] }
);

export interface SystemNodeReceipt {
  adapter: string;
  provider: string;
  model: string;
  requestId: string;
  output: JsonValue;
  usage?: SystemTokenUsage;
  toolTrace?: SystemToolTrace;
}

export type SystemNodeCall = (request: {
  node: SystemNode;
  evidence: { input?: JsonValue; dependencies: { id: string; output: JsonValue }[] };
  signal: AbortSignal;
}) => Promise<SystemNodeReceipt>;

type JudgeProvenance = ProviderIdentity & { requestId: string; usage?: SystemTokenUsage };
type JudgeReceipt = JudgeProvenance & {
  score: number; rationale: string; citations: { evidenceId: string; quote: string }[];
};
const predicateRefusalQuestions = ["all_criteria_met", "supporting_evidence"] as const;
type DecisionsReceipt = JudgeProvenance & {
  usage: SystemTokenUsage;
  decision: { passProbability: number; evidenceConfidence: number; selectedEvidenceId: string | null }
    | { rubric: ReturnType<typeof readDecisionsRubricOutput>; evidenceConfidence: number | null; selectedEvidenceId: string | null }
    | { refusedQuestions: (typeof predicateRefusalQuestions)[number][] };
};
type JudgeRequest = { checkId: string; judge: JudgeIdentity; rubric: string; evidence: { id: string; value: JsonValue }[];
  recordPredicateRefusals?: true;
  council?: { phase: "member"; memberId: string } | { phase: "adjudicator"; votes: (
    { memberId: string; decision?: DecisionsReceipt["decision"] } & Pick<JudgeReceipt, "score" | "rationale" | "citations">
  )[]; quorum?: { minimumScored: number; abstainedMemberIds: string[] } } };
export type SystemJudgeCall = (request: JudgeRequest & { signal: AbortSignal }) => Promise<JudgeReceipt | DecisionsReceipt>;

type ObservedJudgment = { status: "scored"; receipt: JudgeReceipt & { decision?: DecisionsReceipt["decision"] } }
  | { status: "unavailable"; reason: "decision_abstained"; receipt: DecisionsReceipt }
  | { status: "unavailable"; reason: "judge_error" | "invalid_receipt" };
type CouncilVote = { memberId: string } & ObservedJudgment;
type CouncilEvidence = { votes: CouncilVote[]; handoffHash?: string };
type FallbackEvidence = { primaryReceipt: DecisionsReceipt; handoffHash: string };
type SystemJudgment =
  | { checkId: string; status: "unavailable"; reason: "evidence_unavailable" }
  | ({ checkId: string; evidenceHash: string; council?: CouncilEvidence; fallback?: FallbackEvidence } &
    (ObservedJudgment | { status: "unavailable"; reason: "council_unavailable" }));

type SystemEvent =
  | { type: "started"; nodeId: string; inputHash: string }
  | { type: "completed"; nodeId: string; receipt: SystemNodeReceipt }
  | { type: "failed"; nodeId: string; reason: "invocation_error" | "invalid_output" }
  | { type: "blocked"; nodeId: string; unavailable: string[] };

export interface SystemRunRecord {
  schema: "open-evals-system-run-v1" | "open-evals-system-run-v2" | "open-evals-system-run-v3" | "open-evals-system-run-v4"
    | "open-evals-system-run-v5" | "open-evals-system-run-v6" | "open-evals-system-run-v7" | "open-evals-system-run-v8"
    | "open-evals-system-run-v9" | "open-evals-system-run-v10" | "open-evals-system-run-v11" | "open-evals-system-run-v12";
  planHash: string;
  inputHash: string;
  events: SystemEvent[];
  status: "completed" | "failed";
  outputs: { id: string; output: JsonValue }[];
  evaluation?: SystemEvaluation;
  judgments?: SystemJudgment[];
  timing?: SystemTiming;
  fingerprint: string;
}

interface SystemTiming {
  targetMicros: number | null;
  totalMicros: number;
}

export interface SystemEvaluation {
  passed: boolean;
  checks: {
    id: string;
    kind: SystemCheck["kind"];
    severity: SystemCheck["severity"];
    status: "passed" | "failed" | "unavailable";
    eventIndices: number[];
  }[];
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const MAX_TOOL_CALLS = 64;
const MAX_TOOL_EVIDENCE_BYTES = 16_384;
const OUTPUT_KINDS = new Set(["string", "number", "boolean", "object", "array", "null"]);
const SYSTEM_RUN_SCHEMAS = {
  "open-evals-system-plan-v1": "open-evals-system-run-v1",
  "open-evals-system-plan-v2": "open-evals-system-run-v2",
  "open-evals-system-plan-v3": "open-evals-system-run-v3",
  "open-evals-system-plan-v4": "open-evals-system-run-v4",
  "open-evals-system-plan-v5": "open-evals-system-run-v5",
  "open-evals-system-plan-v6": "open-evals-system-run-v6",
  "open-evals-system-plan-v7": "open-evals-system-run-v7",
  "open-evals-system-plan-v8": "open-evals-system-run-v8",
  "open-evals-system-plan-v9": "open-evals-system-run-v9",
  "open-evals-system-plan-v10": "open-evals-system-run-v10",
  "open-evals-system-plan-v11": "open-evals-system-run-v11",
  "open-evals-system-plan-v12": "open-evals-system-run-v12",
} as const;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

function fields(value: unknown, required: string[], optional: string[] = []) {
  if (!isObject(value) || required.some(key => !Object.hasOwn(value, key))
    || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new Error("Invalid system contract fields");
  }
  return value;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !ID.test(value)) throw new Error("Invalid system identity");
  return value;
}

function identities(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 32) throw new Error("Invalid system dependencies or outputs");
  const ids = Array.from(value, id);
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate system dependencies or outputs");
  return ids;
}

function readPath(raw: unknown, minimum = 0): EvidencePath {
  if (!Array.isArray(raw) || raw.length < minimum || raw.length > 16) throw new Error("Invalid system evidence path");
  return Array.from(raw, key => {
    if (typeof key === "string" && key.length <= 128) return key;
    if (typeof key === "number" && Number.isSafeInteger(key) && key >= 0) return key;
    throw new Error("Invalid system evidence path");
  });
}

function readToolPolicy(raw: unknown): ToolEvidencePolicy {
  const { argumentPaths } = fields(raw, ["argumentPaths"]);
  if (!Array.isArray(argumentPaths) || argumentPaths.length > 16) throw new Error("Invalid tool evidence policy");
  const tools = new Set<string>();
  return { argumentPaths: Array.from(argumentPaths, item => {
    const selection = fields(item, ["tool", "paths"]);
    const tool = id(selection.tool);
    if (tools.has(tool) || !Array.isArray(selection.paths) || !selection.paths.length || selection.paths.length > 8) {
      throw new Error("Invalid tool argument projection");
    }
    const paths = Array.from(selection.paths, path => readPath(path, 1));
    if (new Set(paths.map(path => JSON.stringify(path))).size !== paths.length) throw new Error("Duplicate tool argument path");
    tools.add(tool);
    return { tool, paths };
  }) };
}

function outputKind(value: unknown): OutputKind {
  if (typeof value !== "string" || !OUTPUT_KINDS.has(value)) throw new Error("Invalid system output type");
  return value as OutputKind;
}

function isSystemPlanSchema(value: unknown): value is SystemPlan["schema"] {
  return typeof value === "string" && Object.hasOwn(SYSTEM_RUN_SCHEMAS, value);
}

export function isTimedSystemPlan(schema: unknown): boolean {
  return schema === "open-evals-system-plan-v10" || schema === "open-evals-system-plan-v11" ||
    schema === "open-evals-system-plan-v12";
}

export function readSystemPlan(value: unknown): SystemPlan {
  const plan = fields(value, ["schema", "id", "concurrency", "nodes", "outputs"], ["checks"]);
  const version = plan.schema;
  const rubricAware = version === "open-evals-system-plan-v11" || version === "open-evals-system-plan-v12";
  const timed = isTimedSystemPlan(version);
  const caseEvidence = version === "open-evals-system-plan-v9" || timed;
  const fallbackAware = version === "open-evals-system-plan-v8" || caseEvidence;
  const quorumAware = version === "open-evals-system-plan-v7" || fallbackAware;
  const decisionsAware = version === "open-evals-system-plan-v6" || quorumAware;
  const councilAware = version === "open-evals-system-plan-v5" || decisionsAware;
  const semantic = version === "open-evals-system-plan-v4" || councilAware;
  const toolAware = version === "open-evals-system-plan-v3" || semantic;
  if (!isSystemPlanSchema(version)
    || (version !== "open-evals-system-plan-v1") !== Object.hasOwn(plan, "checks")
    || typeof plan.concurrency !== "number"
    || !Number.isSafeInteger(plan.concurrency) || plan.concurrency < 1 || plan.concurrency > 8
    || !Array.isArray(plan.nodes) || (!caseEvidence && !plan.nodes.length) || plan.nodes.length > 32) {
    throw new Error("Invalid system plan or concurrency");
  }
  const nodes: SystemNode[] = Array.from(plan.nodes, raw => {
    const node = fields(raw, ["id", "kind", "adapter", "provider", "model", "instructions", "dependsOn", "reads", "receiveInput", "output"],
      toolAware ? ["toolEvidence"] : []);
    if ((node.kind !== "llm" && node.kind !== "agent") || typeof node.receiveInput !== "boolean"
      || typeof node.instructions !== "string" || !node.instructions.trim() || Buffer.byteLength(node.instructions) > 32_000) {
      throw new Error("Invalid system node mode or instructions");
    }
    const dependsOn = identities(node.dependsOn), reads = identities(node.reads);
    if (reads.some(read => !dependsOn.includes(read))) throw new Error("A system node can read only declared dependencies");
    const output = fields(node.output, ["type"], ["required"]);
    const type = outputKind(output.type);
    let required: Record<string, OutputKind> | undefined;
    if (Object.hasOwn(output, "required")) {
      if (type !== "object" || !isObject(output.required) || Object.keys(output.required).length > 32) {
        throw new Error("Required fields need an object output contract");
      }
      required = Object.fromEntries(Object.entries(output.required).map(([key, value]) => [id(key), outputKind(value)]));
    }
    const toolEvidence = Object.hasOwn(node, "toolEvidence") ? readToolPolicy(node.toolEvidence) : undefined;
    return { id: id(node.id), kind: node.kind, adapter: id(node.adapter), provider: id(node.provider), model: id(node.model),
      instructions: node.instructions, dependsOn, reads, receiveInput: node.receiveInput, output: { type, ...(required ? { required } : {}) },
      ...(toolEvidence ? { toolEvidence } : {}) };
  });
  const nodeIds = new Set(nodes.map(node => node.id));
  const outputs = identities(plan.outputs);
  if (nodeIds.size !== nodes.length || (nodes.length > 0 && !outputs.length) || outputs.some(out => !nodeIds.has(out))
    || nodes.some(node => node.dependsOn.some(dep => !nodeIds.has(dep)))) {
    throw new Error("Unknown dependencies, outputs or duplicate system nodes");
  }
  const resolved = new Set<string>();
  while (resolved.size < nodes.length) {
    const ready = nodes.filter(node => !resolved.has(node.id) && node.dependsOn.every(dep => resolved.has(dep)));
    if (!ready.length) throw new Error("System dependencies contain a cycle");
    for (const node of ready) resolved.add(node.id);
  }
  const graph = { id: id(plan.id), concurrency: plan.concurrency, nodes, outputs };
  if (version === "open-evals-system-plan-v1") return { schema: version, ...graph };
  const checks = readChecks(plan.checks, nodes, semantic, councilAware ? plan.concurrency : 0,
    decisionsAware, quorumAware, fallbackAware, caseEvidence, rubricAware);
  const result: SystemPlan = { schema: version, ...graph, checks };
  if (semantic) {
    const judgments = semanticChecks(result);
    if ((!timed && !judgments.length) || judgments.length > 8) {
      throw new Error("A semantic system plan needs 1–8 semantic checks");
    }
    if (version === "open-evals-system-plan-v5" && (!judgments.some(check => check.council) || countSystemJudgments(result) > 32)) {
      throw new Error("A version 5 system plan needs a council and at most 32 judge calls");
    }
    if (version === "open-evals-system-plan-v6" && (!judgments.some(check => check.judge.minimumConfidence !== undefined ||
        check.council?.some(member => member.minimumConfidence !== undefined)) || countSystemJudgments(result) > 32)) {
      throw new Error("A version 6 system plan needs a Decisions judge and at most 32 judge calls");
    }
    if (version === "open-evals-system-plan-v7" && (!judgments.some(check => check.councilQuorum !== undefined) || countSystemJudgments(result) > 32)) {
      throw new Error("A version 7 system plan needs an explicit council quorum and at most 32 judge calls");
    }
    if (version === "open-evals-system-plan-v8" && (!judgments.some(check => check.fallbackJudge) || countSystemJudgments(result) > 32)) {
      throw new Error("A version 8 system plan needs a Decisions fallback and at most 32 judge calls");
    }
    if (caseEvidence && countSystemJudgments(result) > 32) throw new Error("A system plan can use at most 32 judge calls");
  }
  return result;
}

function readSystemTiming(value: unknown, hasTargets: boolean): SystemTiming {
  const { targetMicros, totalMicros } = fields(value, ["targetMicros", "totalMicros"]);
  if (typeof totalMicros !== "number" || !Number.isSafeInteger(totalMicros) || totalMicros < 0) {
    throw new Error("Invalid system total duration");
  }
  if (!hasTargets && targetMicros === null) return { targetMicros, totalMicros };
  if (!hasTargets || typeof targetMicros !== "number" || !Number.isSafeInteger(targetMicros) ||
      targetMicros < 0 || targetMicros > totalMicros) {
    throw new Error("Invalid system target duration");
  }
  return { targetMicros, totalMicros };
}

function toolPaths(node: SystemNode, tool: string): EvidencePath[] {
  return node.toolEvidence?.argumentPaths.find(entry => entry.tool === tool)?.paths ?? [];
}

function toolCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_TOOL_CALLS) {
    throw new Error("Invalid tool call count");
  }
  return value;
}

function readJudgeIdentity(raw: unknown, decisionsAware: boolean, rubricAware = false, member = false): JudgeIdentity {
  const required = ["adapter", "provider", "model"];
  if (member) required.push("id");
  const optional = decisionsAware ? ["minimumConfidence"] : [];
  if (rubricAware) optional.push("decisionRubric");
  const item = fields(raw, required, optional);
  const identity = { adapter: id(item.adapter), provider: id(item.provider), model: id(item.model) };
  if (decisionsAware && identity.provider === "openai-decisions") {
    if (!validProbability(item.minimumConfidence) || item.minimumConfidence <= 0.5) {
      throw new Error("Decisions judges require minimumConfidence above 0.5 and at most 1");
    }
    return { ...identity, minimumConfidence: item.minimumConfidence,
      ...(Object.hasOwn(item, "decisionRubric") ? { decisionRubric: readDecisionsRubricLevels(item.decisionRubric) } : {}) };
  }
  if (Object.hasOwn(item, "minimumConfidence")) throw new Error("Only Decisions judges accept minimumConfidence");
  if (Object.hasOwn(item, "decisionRubric")) throw new Error("Only Decisions judges accept decisionRubric");
  return identity;
}

function readCouncil(value: unknown, concurrency: number, decisionsAware: boolean, rubricAware: boolean): CouncilMember[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > concurrency) {
    throw new Error("A system council needs two or more members within the plan's concurrency");
  }
  const members = Array.from(value, raw => {
    if (!isObject(raw)) throw new Error("Invalid system council member");
    return { id: id(raw.id), ...readJudgeIdentity(raw, decisionsAware, rubricAware, true) };
  });
  if (new Set(members.map(member => member.id)).size !== members.length) throw new Error("Duplicate system council member");
  return members;
}

function readChecks(value: unknown, nodes: SystemNode[], semantic: boolean, councilConcurrency: number,
  decisionsAware: boolean, quorumAware: boolean, fallbackAware: boolean, caseEvidence: boolean, rubricAware: boolean): SystemCheck[] {
  if (!Array.isArray(value) || !value.length || value.length > 64) {
    throw new Error("A system plan needs 1–64 checks");
  }
  const byId = new Map(nodes.map(node => [node.id, node]));
  const names = new Set<string>();
  function toolNode(raw: unknown): SystemNode {
    const node = byId.get(id(raw));
    if (!node?.toolEvidence) throw new Error("Tool checks need a node with a tool evidence policy");
    return node;
  }
  function readSource(raw: unknown): CheckSource {
    if (!isObject(raw)) throw new Error("Invalid system check source");
    const kind = raw.kind;
    if (kind === "case_input" && caseEvidence) {
      return { kind, path: readPath(fields(raw, ["kind", "path"]).path, 1) };
    }
    if (kind === "tool_argument") {
      const source = fields(raw, ["kind", "node", "tool", "occurrence", "path"]);
      const node = toolNode(source.node);
      const tool = id(source.tool);
      const occurrence = toolCount(source.occurrence);
      const path = readPath(source.path, 1);
      if (!occurrence || !toolPaths(node, tool).some(expected => isDeepStrictEqual(expected, path))) {
        throw new Error("Tool argument source needs a declared path and 1-based occurrence");
      }
      return { kind, node: node.id, tool, occurrence, path };
    }
    if (kind !== "node_output" && kind !== "handoff") throw new Error("Invalid system check source");
    const source = fields(raw, kind === "node_output" ? ["kind", "node", "path"] : ["kind", "from", "to", "path"]);
    const path = readPath(source.path);
    if (kind === "node_output") {
      const node = id(source.node);
      if (!byId.has(node)) throw new Error("Unknown system check node");
      return { kind, node, path };
    }
    const from = id(source.from);
    const to = id(source.to);
    if (!byId.get(to)?.reads.includes(from)) throw new Error("System check needs a declared handoff");
    return { kind, from, to, path };
  }
  return Array.from(value, raw => {
    if (!isObject(raw)) throw new Error("Invalid system check");
    const kind = raw.kind;
    const common = ["id", "severity", "kind"];
    const severity = raw.severity;
    const checkId = id(raw.id);
    if ((severity !== "diagnostic" && severity !== "required") || names.has(checkId)) {
      throw new Error("Invalid severity or duplicate system check");
    }
    names.add(checkId);
    const base = { id: checkId, severity } as const;
    if (kind === "equals") {
      const check = fields(raw, [...common, "source", "expected"]);
      return { ...base, kind, source: readSource(check.source), expected: jsonData(check.expected, 64_000) };
    }
    if (kind === "same_value") {
      const check = fields(raw, [...common, "source", "reference"]);
      return { ...base, kind, source: readSource(check.source), reference: readSource(check.reference) };
    }
    if (kind === "parallel_overlap") {
      const check = fields(raw, [...common, "nodes"]);
      const pair = identities(check.nodes);
      if (pair.length !== 2 || pair.some(node => !byId.has(node))) throw new Error("Overlap check needs two known system nodes");
      return { ...base, kind, nodes: [pair[0], pair[1]] };
    }
    if (kind === "tool_count") {
      const check = fields(raw, [...common, "node", "minimum", "maximum"], ["tool"]);
      const node = toolNode(check.node);
      const minimum = toolCount(check.minimum), maximum = toolCount(check.maximum);
      if (minimum > maximum) throw new Error("Invalid tool count range");
      return { ...base, kind, node: node.id, minimum, maximum, ...(Object.hasOwn(check, "tool") ? { tool: id(check.tool) } : {}) };
    }
    if (kind === "tool_sequence") {
      const check = fields(raw, [...common, "node", "tools", "mode"]);
      const node = toolNode(check.node);
      const { mode, tools } = check;
      if ((mode !== "exact" && mode !== "subsequence") || !Array.isArray(tools) || tools.length > MAX_TOOL_CALLS ||
          (mode === "subsequence" && !tools.length)) throw new Error("Invalid system tool sequence");
      return { ...base, kind, node: node.id, mode, tools: Array.from(tools, id) };
    }
    if (kind === "semantic" && semantic) {
      const optional = quorumAware ? ["council", "councilQuorum"] : councilConcurrency ? ["council"] : [];
      if (fallbackAware) optional.push("fallbackJudge");
      const check = fields(raw, [...common, "judge", "rubric", "minimumScore", "evidence"], optional);
      const judge = readJudgeIdentity(check.judge, decisionsAware, rubricAware);
      const fallbackJudge = Object.hasOwn(check, "fallbackJudge") ? readJudgeIdentity(check.fallbackJudge, false) : undefined;
      if (fallbackJudge && (judge.minimumConfidence === undefined || fallbackJudge.provider === "openai-decisions")) {
        throw new Error("A Decisions fallback requires a Decisions primary and a scoring fallback judge");
      }
      const { rubric, minimumScore, evidence } = check;
      if (typeof rubric !== "string" || !rubric.trim() || Buffer.byteLength(rubric) > 4000 ||
          !validJudgeScore(minimumScore) || (judge.minimumConfidence !== undefined && minimumScore === 0) ||
          !Array.isArray(evidence) || !evidence.length || evidence.length > 8) {
        throw new Error("Invalid semantic check rubric, threshold or evidence");
      }
      const evidenceIds = new Set<string>();
      const sources = Array.from(evidence, entry => {
        const scoped = fields(entry, ["id", "source"]);
        const evidenceId = id(scoped.id);
        if (evidenceIds.has(evidenceId)) throw new Error("Duplicate semantic evidence ID");
        evidenceIds.add(evidenceId);
        return { id: evidenceId, source: readSource(scoped.source) };
      });
      const council = Object.hasOwn(check, "council") ? readCouncil(check.council, councilConcurrency, decisionsAware, rubricAware) : undefined;
      let councilQuorum: number | undefined;
      if (Object.hasOwn(check, "councilQuorum")) {
        const minimum = check.councilQuorum;
        if (!council || typeof minimum !== "number" || !Number.isSafeInteger(minimum) || minimum < 2 || minimum > council.length) {
          throw new Error("A council quorum must be an integer from two through the member count");
        }
        councilQuorum = minimum;
      }
      return { ...base, kind, judge,
        rubric, minimumScore, evidence: sources, ...(council ? { council } : {}),
        ...(councilQuorum !== undefined ? { councilQuorum } : {}), ...(fallbackJudge ? { fallbackJudge } : {}) };
    }
    throw new Error("Unknown system check kind");
  });
}

function validJudgeScore(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

function validProbability(value: unknown): value is number {
  return validJudgeScore(value) && value <= 1;
}

function semanticChecks(plan: SystemPlan): (Extract<SystemCheck, { kind: "semantic" }>)[] {
  return plan.schema === "open-evals-system-plan-v1" ? [] : plan.checks.filter(check => check.kind === "semantic");
}

/** Upper bound on provider judge calls for one graph execution. */
export function countSystemJudgments(plan: SystemPlan) {
  return semanticChecks(plan).reduce((count, check) => count + 1 + (check.council?.length ?? 0) + (check.fallbackJudge ? 1 : 0), 0);
}

function jsonData(value: unknown, limit: number, depthLimit = 32): JsonValue {
  let remaining = limit;
  function account(bytes: number) {
    remaining -= bytes;
    if (remaining < 0) throw new Error("System evidence exceeds its size limit");
  }
  function check(item: unknown, depth: number): void {
    if (depth > depthLimit) throw new Error("System evidence exceeds the JSON depth limit");
    if (typeof item === "string") {
      account(Buffer.byteLength(item) + 2);
      return;
    }
    if (item === null || typeof item === "boolean" || typeof item === "number" && Number.isFinite(item)) {
      account(1);
      return;
    }
    if (!Array.isArray(item) && (!isObject(item) || ![null, Object.prototype].includes(Object.getPrototypeOf(item)))) {
      throw new Error("System evidence must be JSON data");
    }
    account(2);
    const entries = Object.getOwnPropertyDescriptors(item);
    const keys = Reflect.ownKeys(entries).filter(key => !Array.isArray(item) || key !== "length");
    if (keys.some(key => typeof key !== "string") || Array.isArray(item)
      && (keys.length !== item.length || keys.some((key, index) => key !== String(index)))) {
      throw new Error("Invalid system evidence keys");
    }
    for (const key of keys) {
      if (!Array.isArray(item)) account(Buffer.byteLength(String(key)) + 3);
      const descriptor = entries[key as keyof typeof entries] as PropertyDescriptor;
      if (!descriptor.enumerable || !("value" in descriptor)) throw new Error("System evidence must be JSON data");
      check(descriptor.value, depth + 1);
    }
  }
  check(value, 0);
  const raw = JSON.stringify(value);
  if (Buffer.byteLength(raw) > limit) throw new Error("System evidence exceeds its size limit");
  return JSON.parse(raw) as JsonValue;
}

function matches(value: unknown, kind: OutputKind): boolean {
  if (kind === "null") return value === null;
  if (kind === "array") return Array.isArray(value);
  if (kind === "object") return isObject(value);
  return typeof value === kind;
}

function valueAtPath(value: unknown, path: EvidencePath): unknown {
  let leaf = value;
  for (const key of path) {
    if (!(Array.isArray(leaf) && typeof key === "number") && !(isObject(leaf) && typeof key === "string")) {
      return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(leaf, key);
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return undefined;
    leaf = descriptor.value;
  }
  return leaf;
}

function toolScalar(value: unknown): ToolScalar {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value === 0 ? 0 : value;
  if (typeof value === "string" && Buffer.byteLength(value) <= 2048) return value;
  throw new Error("Tool argument evidence needs a bounded JSON scalar");
}

function buildToolTrace(node: SystemNode, value: unknown, projected: boolean): SystemToolTrace {
  if (!node.toolEvidence) throw new Error("Tool evidence is outside the declared node policy");
  const { complete, calls } = fields(value, ["complete", "calls"]);
  if (typeof complete !== "boolean" || !Array.isArray(calls) || calls.length > MAX_TOOL_CALLS) throw new Error("Invalid tool trace");
  const ids = new Set<string>();
  const trace: SystemToolTrace = { complete, calls: Array.from(calls, raw => {
    const call = projected ? fields(raw, ["id", "tool", "arguments"]) : fields(raw, ["id", "tool"], ["arguments"]);
    const callId = id(call.id);
    const tool = id(call.tool);
    if (ids.has(callId)) throw new Error("Duplicate tool call ID");
    ids.add(callId);
    const permitted = toolPaths(node, tool);
    if (!projected) {
      const args = permitted.flatMap(path => {
        const selected = valueAtPath(call.arguments, path);
        return selected === undefined ? [] : [{ path: [...path], value: toolScalar(selected) }];
      });
      return { id: callId, tool, arguments: args };
    }
    if (!Array.isArray(call.arguments) || call.arguments.length > permitted.length) throw new Error("Unexpected tool argument evidence");
    const values = new Map<string, ToolScalar>();
    for (const rawArgument of call.arguments) {
      const argument = fields(rawArgument, ["path", "value"]);
      const path = readPath(argument.path, 1);
      const key = JSON.stringify(path);
      if (values.has(key) || !permitted.some(allowed => isDeepStrictEqual(allowed, path))) {
        throw new Error("Tool argument evidence is outside the declared projection");
      }
      values.set(key, toolScalar(argument.value));
    }
    const args = permitted.flatMap(path => {
      const selected = values.get(JSON.stringify(path));
      return selected === undefined ? [] : [{ path, value: selected }];
    });
    return { id: callId, tool, arguments: args };
  }) };
  if (Buffer.byteLength(JSON.stringify(trace)) > MAX_TOOL_EVIDENCE_BYTES) throw new Error("Tool trace exceeds the node evidence limit");
  return trace;
}

/** Convert observed tool calls to the declared receipt before returning a node result. */
export function projectSystemToolTrace(node: SystemNode, trace: unknown): SystemToolTrace {
  return buildToolTrace(node, trace, false);
}

function tokenUsage(value: Record<string, unknown>): SystemTokenUsage | undefined {
  if (!Object.hasOwn(value, "usage")) return undefined;
  const { inputTokens, outputTokens } = fields(value.usage, ["inputTokens", "outputTokens"]);
  if (typeof inputTokens !== "number" || !Number.isSafeInteger(inputTokens) || inputTokens < 0
    || typeof outputTokens !== "number" || !Number.isSafeInteger(outputTokens) || outputTokens < 0) {
    throw new Error("Invalid system token counters");
  }
  return { inputTokens, outputTokens };
}

function nodeReceipt(node: SystemNode, value: unknown): SystemNodeReceipt {
  const item = fields(value, ["adapter", "provider", "model", "requestId", "output"],
    node.toolEvidence ? ["usage", "toolTrace"] : ["usage"]);
  const { adapter, provider, model, requestId } = item;
  if (adapter !== node.adapter || provider !== node.provider || model !== node.model
    || typeof requestId !== "string" || !requestId.trim() || Buffer.byteLength(requestId) > 512) {
    throw new Error("System node receipt does not match its declared adapter");
  }
  const output = jsonData(item.output, 64_000);
  if (!matches(output, node.output.type) || node.output.required && Object.entries(node.output.required)
    .some(([key, kind]) => !isObject(output) || !Object.hasOwn(output, key) || !matches(output[key], kind))) {
    throw new Error("System node output does not match its contract");
  }
  const usage = tokenUsage(item);
  const toolTrace = Object.hasOwn(item, "toolTrace") ? buildToolTrace(node, item.toolTrace, true) : undefined;
  return { adapter: node.adapter, provider: node.provider, model: node.model, requestId, output,
    ...(usage ? { usage } : {}), ...(toolTrace ? { toolTrace } : {}) };
}

function graphEvidence(events: SystemEvent[], input: JsonValue) {
  const started = new Map<string, number>();
  const completed = new Map<string, { index: number; receipt: SystemNodeReceipt }>();
  events.forEach((event, index) => {
    if (event.type === "started") started.set(event.nodeId, index + 1);
    if (event.type === "completed") completed.set(event.nodeId, { index: index + 1, receipt: event.receipt });
  });
  function readSource(source: CheckSource) {
    if (source.kind === "case_input") {
      const value = valueAtPath(input, source.path);
      return { available: value !== undefined, value, indices: [] };
    }
    if (source.kind === "tool_argument") {
      const seen = completed.get(source.node);
      const trace = seen?.receipt.toolTrace;
      const call = trace?.calls.filter(item => item.tool === source.tool)[source.occurrence - 1];
      const value = call?.arguments.find(argument => isDeepStrictEqual(argument.path, source.path))?.value;
      return { available: trace?.complete === true, value, indices: seen ? [seen.index] : [] };
    }
    const producing = completed.get(source.kind === "node_output" ? source.node : source.from);
    const consuming = source.kind === "handoff" ? started.get(source.to) : undefined;
    const available = producing !== undefined && (source.kind === "node_output" || consuming !== undefined);
    const value = valueAtPath(producing?.receipt.output, source.path);
    const indices = [producing?.index, consuming].filter(index => index !== undefined);
    return { available, value, indices };
  }
  return { started, completed, readSource };
}

type ScopedCheck = Extract<SystemCheck, { kind: "semantic" }>;
type EvidenceReader = ReturnType<typeof graphEvidence>["readSource"];

function judgeEvidence(check: ScopedCheck, read: EvidenceReader, schema?: SystemPlan["schema"]) {
  const selected = check.evidence.map(item => ({ id: item.id, ...read(item.source) }));
  const eventIndices = [...new Set(selected.flatMap(item => item.indices))].sort((a, b) => a - b);
  if (selected.some(item => !item.available || item.value === undefined)) return { eventIndices };
  const request: JudgeRequest = { checkId: check.id, judge: check.judge, rubric: check.rubric,
    evidence: selected.map(item => ({ id: item.id, value: item.value as JsonValue })),
    ...(schema === "open-evals-system-plan-v12" ? { recordPredicateRefusals: true } : {}) };
  if (Buffer.byteLength(JSON.stringify(request)) > 128_000) return { eventIndices };
  return { request, eventIndices };
}

const judgeProvenanceFields = ["adapter", "provider", "model", "requestId"];

function judgeProvenance(request: JudgeRequest, item: Record<string, unknown>): JudgeProvenance {
  const { requestId } = item;
  const { adapter, provider, model } = request.judge;
  if (adapter !== item.adapter || provider !== item.provider || model !== item.model ||
      typeof requestId !== "string" || !requestId.trim() || Buffer.byteLength(requestId) > 512) {
    throw new Error("Semantic judge receipt does not match its declared identity");
  }
  const usage = tokenUsage(item);
  return { adapter, provider, model, requestId, ...(usage ? { usage } : {}) };
}

function reserveJudgeReceipt({ provider, requestId }: JudgeProvenance, receipts: Set<string>) {
  const key = JSON.stringify([provider, requestId]);
  if (receipts.has(key)) throw new Error("Duplicate semantic judge receipt ID");
  receipts.add(key);
}

function judgeReceipt(request: JudgeRequest, raw: unknown, receipts: Set<string>): JudgeReceipt {
  const item = fields(raw, [...judgeProvenanceFields, "score", "rationale", "citations"], ["usage"]);
  const provenance = judgeProvenance(request, item);
  const { usage, ...identity } = provenance;
  const { score, rationale, citations } = item;
  if (!validJudgeScore(score) || typeof rationale !== "string" || !rationale.trim() || Buffer.byteLength(rationale) > 800 ||
      !Array.isArray(citations) || !citations.length || citations.length > 8) {
    throw new Error("Invalid semantic judge output format");
  }
  const seenCitations = new Set<string>();
  const grounded = Array.from(citations, rawCitation => {
    const { evidenceId, quote } = fields(rawCitation, ["evidenceId", "quote"]);
    const evidence = request.evidence.find(entry => entry.id === evidenceId);
    if (!evidence || typeof quote !== "string" || !quote.trim() || Buffer.byteLength(quote) > 256 ||
        !(typeof evidence.value === "string" ? evidence.value : JSON.stringify(evidence.value)).includes(quote)) {
      throw new Error("Semantic judge citation is outside its supplied evidence");
    }
    const key = JSON.stringify([evidenceId, quote]);
    if (seenCitations.has(key)) throw new Error("Duplicate semantic judge citation");
    seenCitations.add(key);
    return { evidenceId: evidence.id, quote };
  });
  reserveJudgeReceipt(provenance, receipts);
  return { ...identity, score: score === 0 ? 0 : score, rationale, citations: grounded,
    ...(usage ? { usage } : {}) };
}

function readDecisionScore(request: JudgeRequest, value: unknown): {
  decision: DecisionsReceipt["decision"]; score: number | null; rationale: string;
} {
  const levels = request.judge.decisionRubric;
  if (isObject(value) && Object.hasOwn(value, "refusedQuestions")) {
    const { refusedQuestions: declared } = fields(value, ["refusedQuestions"]);
    const refusedQuestions = Array.isArray(declared) ? predicateRefusalQuestions.filter(question => declared.includes(question)) : [];
    if (!request.recordPredicateRefusals || levels || !refusedQuestions.length || !isDeepStrictEqual(declared, refusedQuestions)) {
      throw new Error("Invalid Decisions predicate refusal receipt");
    }
    return { decision: { refusedQuestions }, score: null, rationale: "Decisions refused a predicate or evidence question." };
  }
  const raw = fields(value, [levels ? "rubric" : "passProbability", "evidenceConfidence", "selectedEvidenceId"]);
  const { evidenceConfidence, selectedEvidenceId } = raw;
  const confidence = validProbability(evidenceConfidence) ? evidenceConfidence || 0 : null;
  const evidence = request.evidence.find(entry => entry.id === selectedEvidenceId);
  const threshold = request.judge.minimumConfidence;
  if (threshold === undefined || (selectedEvidenceId !== null && !evidence) ||
      (confidence === null && !(levels && evidenceConfidence === null && selectedEvidenceId === null))) {
    throw new Error("Invalid Decisions judgment or evidence choice");
  }
  const choice = evidence?.id ?? null;
  if (levels) {
    const rubric = readDecisionsRubricOutput(raw.rubric, levels);
    let score = null;
    if (rubric.type === "score" && rubric.confidence >= threshold) {
      const selected = rubric.probabilities.find(entry => entry.probability >= threshold);
      if (selected) score = levels[selected.value].score;
    }
    return { decision: { rubric, evidenceConfidence: confidence, selectedEvidenceId: choice },
      score, rationale: "Decisions selected this evidence for a confident rubric grade." };
  }
  const { passProbability } = raw;
  if (!validProbability(passProbability) || confidence === null) throw new Error("Invalid Decisions predicate judgment");
  const passed = passProbability >= threshold;
  return { decision: { passProbability: passProbability || 0, evidenceConfidence: confidence, selectedEvidenceId: choice },
    score: passed ? 100 : 1 - passProbability >= threshold ? 0 : null,
    rationale: `Decisions selected this evidence for a confident ${passed ? "pass" : "fail"}.` };
}

function decisionJudgment(request: JudgeRequest, raw: unknown, receipts: Set<string>, archivedScore = false): ObservedJudgment {
  const item = fields(raw, [...judgeProvenanceFields, "decision", "usage"], archivedScore ? ["score", "rationale", "citations"] : []);
  const provenance = judgeProvenance(request, item);
  if (!provenance.usage) throw new Error("Missing Decisions usage");
  const { decision, score, rationale } = readDecisionScore(request, item.decision);
  const receipt: DecisionsReceipt = { ...provenance, usage: provenance.usage, decision };
  reserveJudgeReceipt(receipt, receipts);
  if ("refusedQuestions" in decision) return { status: "unavailable", reason: "decision_abstained", receipt };
  const supporting = request.evidence.find(entry => entry.id === decision.selectedEvidenceId);
  if (supporting && score !== null && decision.evidenceConfidence !== null &&
      decision.evidenceConfidence >= request.judge.minimumConfidence!) {
    const evidence = supporting;
    const source = typeof evidence.value === "string" ? evidence.value : JSON.stringify(evidence.value);
    let quote = "";
    for (const character of source.trimStart()) {
      if (Buffer.byteLength(quote + character) > 256) break;
      quote += character;
    }
    if (quote) return { status: "scored", receipt: { ...receipt, score, rationale,
      citations: [{ evidenceId: evidence.id, quote }] } };
  }
  return { status: "unavailable", reason: "decision_abstained", receipt };
}

function decisionProbability(decision?: DecisionsReceipt["decision"]): number | undefined {
  return decision && "passProbability" in decision ? decision.passProbability : undefined;
}

function readJudgment(request: JudgeRequest, observed: unknown, receipts: Set<string>): ObservedJudgment {
  if (isObject(observed) && observed.status === "scored") {
    if (request.judge.minimumConfidence !== undefined) return decisionJudgment(request, observed.receipt, receipts, true);
    return { status: "scored", receipt: judgeReceipt(request, observed.receipt, receipts) };
  }
  if (isObject(observed) && observed.status === "unavailable" && observed.reason === "decision_abstained") {
    return decisionJudgment(request, observed.receipt, receipts);
  }
  if (isObject(observed) && observed.status === "unavailable" &&
      (observed.reason === "judge_error" || observed.reason === "invalid_receipt")) {
    return { status: "unavailable", reason: observed.reason };
  }
  throw new Error("Unexpected semantic judgment status");
}

async function callJudge(judge: SystemJudgeCall, request: JudgeRequest, signal: AbortSignal) {
  try {
    signal.throwIfAborted();
    return { status: "returned", receipt: await judge({ ...structuredClone(request), signal }) } as const;
  } catch {
    return { status: "unavailable", reason: "judge_error" } as const;
  }
}

function liveJudgment(request: JudgeRequest, observed: Awaited<ReturnType<typeof callJudge>>, receipts: Set<string>): ObservedJudgment {
  if (observed.status === "unavailable") return observed;
  try {
    if (request.judge.minimumConfidence !== undefined) return decisionJudgment(request, observed.receipt, receipts);
    return { status: "scored", receipt: judgeReceipt(request, observed.receipt, receipts) };
  }
  catch { return { status: "unavailable", reason: "invalid_receipt" }; }
}

function memberRequests(request: JudgeRequest, members: CouncilMember[]) {
  return members.map(({ id, ...judge }) => ({
    memberId: id,
    request: { ...request, judge, council: { phase: "member", memberId: id } } satisfies JudgeRequest,
  }));
}

function adjudicatorRequest(request: JudgeRequest, votes: CouncilVote[], minimumScored?: number): JudgeRequest | undefined {
  const summaries = [];
  const abstainedMemberIds: string[] = [];
  for (const vote of votes) {
    if (vote.status === "unavailable") {
      if (minimumScored === undefined || vote.reason !== "decision_abstained") return undefined;
      abstainedMemberIds.push(vote.memberId);
      continue;
    }
    const { score, rationale, citations, decision } = vote.receipt;
    summaries.push({ memberId: vote.memberId, score, rationale, citations, ...(decision ? { decision } : {}) });
  }
  if (minimumScored !== undefined && summaries.length < minimumScored) return undefined;
  return { ...request, council: { phase: "adjudicator", votes: summaries,
    ...(minimumScored !== undefined ? { quorum: { minimumScored, abstainedMemberIds } } : {}) } };
}

async function observeJudge(request: JudgeRequest, receipts: Set<string>, judge: SystemJudgeCall,
  signal: AbortSignal, interrupted: Promise<void>): Promise<ObservedJudgment> {
  const observed = await Promise.race([callJudge(judge, request, signal), interrupted]);
  signal.throwIfAborted();
  if (!observed) throw new Error("System judge did not settle");
  return liveJudgment(request, observed, receipts);
}

type FinalJudgment = ObservedJudgment & { fallback?: FallbackEvidence };

function restoreFinalJudgment(check: ScopedCheck, request: JudgeRequest, entry: Record<string, unknown>,
  receipts: Set<string>): FinalJudgment {
  if (Object.hasOwn(entry, "fallback")) {
    if (!check.fallbackJudge) throw new Error("Unexpected Decisions fallback for this check");
    const archive = fields(entry.fallback, ["primaryReceipt", "handoffHash"]);
    const primary = decisionJudgment(request, archive.primaryReceipt, receipts);
    if (primary.status !== "unavailable" || primary.reason !== "decision_abstained") {
      throw new Error("A Decisions fallback requires a verified primary abstention");
    }
    const fallbackRequest = { ...request, judge: check.fallbackJudge };
    return { ...readJudgment(fallbackRequest, entry, receipts),
      fallback: { primaryReceipt: primary.receipt, handoffHash: hash(fallbackRequest) } };
  }
  const result = readJudgment(request, entry, receipts);
  if (check.fallbackJudge && result.status === "unavailable" && result.reason === "decision_abstained") {
    throw new Error("Missing Decisions fallback evidence for an abstention");
  }
  return result;
}

async function observeSemanticCheck(check: ScopedCheck, request: JudgeRequest, receipts: Set<string>,
  judge: SystemJudgeCall, signal: AbortSignal, interrupted: Promise<void>): Promise<SystemJudgment> {
  const base = { checkId: check.id, evidenceHash: hash(request) };
  let finalRequest = request;
  let council: CouncilEvidence | undefined;
  if (check.council) {
    const members = memberRequests(request, check.council);
    const observed = await Promise.race([
      Promise.all(members.map(member => callJudge(judge, member.request, signal))), interrupted,
    ]);
    signal.throwIfAborted();
    if (!observed) throw new Error("System council did not settle");
    // Validate in plan order so a repeated response ID has a deterministic owner.
    const votes = members.map((member, index) => ({ memberId: member.memberId,
      ...liveJudgment(member.request, observed[index], receipts) }));
    const adjudication = adjudicatorRequest(request, votes, check.councilQuorum);
    if (!adjudication) return { ...base, council: { votes }, status: "unavailable", reason: "council_unavailable" };
    finalRequest = adjudication;
    council = { votes, handoffHash: hash(adjudication) };
  }
  const observed = await observeJudge(finalRequest, receipts, judge, signal, interrupted);
  const identity = { ...base, ...(council ? { council } : {}) };
  if (check.fallbackJudge && observed.status === "unavailable" && observed.reason === "decision_abstained") {
    const fallbackRequest = { ...finalRequest, judge: check.fallbackJudge };
    const fallback = { primaryReceipt: observed.receipt, handoffHash: hash(fallbackRequest) };
    return { ...identity, ...await observeJudge(fallbackRequest, receipts, judge, signal, interrupted), fallback };
  }
  return { ...identity, ...observed };
}

function restoreSemanticCheck(check: ScopedCheck, request: JudgeRequest, entry: Record<string, unknown>,
  receipts: Set<string>): SystemJudgment {
  const base = { checkId: check.id, evidenceHash: hash(request) };
  if (!check.council) return { ...base, ...restoreFinalJudgment(check, request, entry, receipts) };
  const archive = fields(entry.council, ["votes"], ["handoffHash"]).votes;
  if (!Array.isArray(archive) || archive.length !== check.council.length) throw new Error("Missing system council votes");
  const votes = memberRequests(request, check.council).map((member, index) => {
    const vote: unknown = archive[index];
    if (!isObject(vote) || vote.memberId !== member.memberId) throw new Error("Unexpected system council member");
    return { memberId: member.memberId, ...readJudgment(member.request, vote, receipts) };
  });
  const adjudication = adjudicatorRequest(request, votes, check.councilQuorum);
  if (!adjudication) return { ...base, council: { votes }, status: "unavailable", reason: "council_unavailable" };
  return { ...base, council: { votes, handoffHash: hash(adjudication) }, ...restoreFinalJudgment(check, adjudication, entry, receipts) };
}

function evaluateChecks(checks: SystemCheck[], graph: ReturnType<typeof graphEvidence>, judgments: SystemJudgment[]): SystemEvaluation {
  const { started, completed, readSource } = graph;
  const byCheck = new Map(judgments.map(judgment => [judgment.checkId, judgment]));
  const results = checks.map((check): SystemEvaluation["checks"][number] => {
    const base = { id: check.id, kind: check.kind, severity: check.severity };
    if (check.kind === "parallel_overlap") {
      const starts = check.nodes.flatMap(node => started.get(node) ?? []);
      const finishes = check.nodes.flatMap(node => completed.get(node)?.index ?? []);
      const status = finishes.length !== 2 ? "unavailable" :
        Math.max(...starts) < Math.min(...finishes) ? "passed" : "failed";
      return { ...base, status, eventIndices: [...starts, ...finishes].sort((left, right) => left - right) };
    }
    if (check.kind === "tool_count" || check.kind === "tool_sequence") {
      const seen = completed.get(check.node);
      const trace = seen?.receipt.toolTrace;
      const eventIndices = seen ? [seen.index] : [];
      if (!trace?.complete) return { ...base, status: "unavailable", eventIndices };
      const observed = trace.calls.map(call => call.tool);
      let passed: boolean;
      if (check.kind === "tool_count") {
        const count = check.tool ? observed.filter(name => name === check.tool).length : observed.length;
        passed = count >= check.minimum && count <= check.maximum;
      } else if (check.mode === "exact") {
        passed = isDeepStrictEqual(check.tools, observed);
      } else {
        let matched = 0;
        for (const name of observed) if (name === check.tools[matched]) matched++;
        passed = matched === check.tools.length;
      }
      return { ...base, status: passed ? "passed" : "failed", eventIndices };
    }
    if (check.kind === "semantic") {
      const receipt = byCheck.get(check.id);
      const status = receipt?.status !== "scored" ? "unavailable" : receipt.receipt.score >= check.minimumScore ? "passed" : "failed";
      return { ...base, status, eventIndices: judgeEvidence(check, readSource).eventIndices };
    }
    const left = readSource(check.source);
    const right = check.kind === "same_value" ? readSource(check.reference) :
      { available: true, value: check.expected, indices: [] };
    const status = !left.available || !right.available ? "unavailable" :
      left.value !== undefined && right.value !== undefined && isDeepStrictEqual(left.value, right.value) ? "passed" : "failed";
    return { ...base, status, eventIndices: [...new Set([...left.indices, ...right.indices])].sort((a, b) => a - b) };
  });
  return { passed: results.every(result => result.severity === "diagnostic" || result.status === "passed"), checks: results };
}

class SystemTrace {
  readonly plan: SystemPlan;
  readonly input: JsonValue;
  readonly events: SystemEvent[] = [];
  readonly active = new Set<string>();
  readonly completed = new Map<string, SystemNodeReceipt>();
  readonly unavailable = new Set<string>();
  private readonly responseIds = new Set<string>();

  constructor(plan: unknown, input: unknown) {
    this.plan = readSystemPlan(plan);
    this.input = jsonData(input, 400_000);
  }

  start(node: SystemNode) {
    if (this.active.has(node.id) || this.completed.has(node.id) || this.unavailable.has(node.id)
      || this.active.size >= this.plan.concurrency || !node.dependsOn.every(dep => this.completed.has(dep))) {
      throw new Error("System node started before its dependencies or beyond concurrency");
    }
    const evidence = { ...(node.receiveInput ? { input: this.input } : {}),
      dependencies: node.reads.map(dep => ({ id: dep, output: this.completed.get(dep)!.output })) };
    this.active.add(node.id);
    this.events.push({ type: "started", nodeId: node.id, inputHash: hash(evidence) });
    return structuredClone(evidence);
  }

  complete(node: SystemNode, raw: unknown) {
    if (!this.active.has(node.id)) throw new Error("System completion has no invocation");
    const receipt = nodeReceipt(node, raw);
    const identity = JSON.stringify([receipt.provider, receipt.requestId]);
    if (this.responseIds.has(identity)) throw new Error("Duplicate system provider response ID");
    this.responseIds.add(identity);
    this.active.delete(node.id);
    this.completed.set(node.id, receipt);
    this.events.push({ type: "completed", nodeId: node.id, receipt });
  }

  fail(node: SystemNode, reason: "invocation_error" | "invalid_output") {
    if (!this.active.delete(node.id)) throw new Error("System failure has no invocation");
    this.unavailable.add(node.id);
    this.events.push({ type: "failed", nodeId: node.id, reason });
  }

  block(node: SystemNode) {
    const dependencies = node.dependsOn.filter(dep => this.unavailable.has(dep));
    if (!dependencies.length || this.active.has(node.id) || this.completed.has(node.id) || this.unavailable.has(node.id)) {
      throw new Error("Blocked system node needs unavailable upstream work");
    }
    this.unavailable.add(node.id);
    this.events.push({ type: "blocked", nodeId: node.id, unavailable: dependencies });
  }

  async grade(judge: SystemJudgeCall, signal: AbortSignal, interrupted: Promise<void>): Promise<SystemJudgment[]> {
    const graph = graphEvidence(this.events, this.input);
    const receipts = new Set(this.responseIds);
    const judgments: SystemJudgment[] = [];
    for (const check of semanticChecks(this.plan)) {
      signal.throwIfAborted();
      const { request } = judgeEvidence(check, graph.readSource, this.plan.schema);
      if (!request) {
        judgments.push({ checkId: check.id, status: "unavailable", reason: "evidence_unavailable" });
        continue;
      }
      judgments.push(await observeSemanticCheck(check, request, receipts, judge, signal, interrupted));
    }
    return judgments;
  }

  finish(rawJudgments?: unknown, rawTiming?: unknown): SystemRunRecord {
    if (this.active.size || this.completed.size + this.unavailable.size !== this.plan.nodes.length) {
      throw new Error("System evidence does not cover every planned node");
    }
    const status = this.unavailable.size ? "failed" : "completed";
    const outputs = status === "completed"
      ? this.plan.outputs.map(out => ({ id: out, output: this.completed.get(out)!.output })) : [];
    const graph = graphEvidence(this.events, this.input);
    const checks = semanticChecks(this.plan);
    const judgments: SystemJudgment[] = [];
    if (checks.length) {
      if (!Array.isArray(rawJudgments) || rawJudgments.length !== checks.length) throw new Error("Missing semantic judgments");
      const receipts = new Set(this.responseIds);
      for (const [index, check] of checks.entries()) {
        const { request } = judgeEvidence(check, graph.readSource, this.plan.schema);
        const entry: unknown = rawJudgments[index];
        if (!isObject(entry) || entry.checkId !== check.id) throw new Error("Unexpected semantic judgment");
        if (!request) {
          judgments.push({ checkId: check.id, status: "unavailable", reason: "evidence_unavailable" });
          continue;
        }
        judgments.push(restoreSemanticCheck(check, request, entry, receipts));
      }
      if (!isDeepStrictEqual(judgments, rawJudgments)) throw new Error("Semantic receipt evidence differs from replay");
    }
    const timing = isTimedSystemPlan(this.plan.schema) ?
      readSystemTiming(rawTiming, this.plan.nodes.length > 0) : undefined;
    const body = { schema: SYSTEM_RUN_SCHEMAS[this.plan.schema],
      planHash: hash(this.plan), inputHash: hash(this.input), events: this.events, status, outputs,
      ...(this.plan.schema !== "open-evals-system-plan-v1" ? { evaluation: evaluateChecks(this.plan.checks, graph, judgments) } : {}),
      ...(judgments.length ? { judgments } : {}),
      ...(timing ? { timing } : {}) } as const;
    return { ...body, fingerprint: hash(body) };
  }
}

export async function runSystem(plan: unknown, input: JsonValue,
  options: { invoke?: SystemNodeCall; judge?: SystemJudgeCall; signal?: AbortSignal }): Promise<SystemRunRecord> {
  const trace = new SystemTrace(plan, input);
  const callTarget = options.invoke;
  if (trace.plan.nodes.length && typeof callTarget !== "function") throw new Error("Register a system node driver");
  if (countSystemJudgments(trace.plan) && typeof options.judge !== "function") throw new Error("Register a system evidence judge");
  const pending = new Set(trace.plan.nodes);
  const tasks = new Map<string, Promise<void>>();
  const signal = options.signal ?? new AbortController().signal;
  const started = isTimedSystemPlan(trace.plan.schema) ? hrtime.bigint() : undefined;
  const spentMicros = (start: bigint) => Number((hrtime.bigint() - start) / 1_000n);
  async function invoke(node: SystemNode) {
    const evidence = trace.start(node);
    let response: SystemNodeReceipt;
    try {
      response = await callTarget!({ node: structuredClone(node), evidence, signal });
    } catch {
      trace.fail(node, "invocation_error");
      return;
    }
    try {
      trace.complete(node, response);
    } catch {
      trace.fail(node, "invalid_output");
    }
  }

  let stop: () => void = () => undefined;
  const interrupted = new Promise<void>(resolve => { stop = resolve; });
  signal.addEventListener("abort", stop, { once: true });
  try {
    while (pending.size || tasks.size) {
      signal.throwIfAborted();
      let progressed = false;
      for (const node of pending) {
        if (node.dependsOn.some(dep => trace.unavailable.has(dep))) {
          trace.block(node);
        } else {
          if (tasks.size >= trace.plan.concurrency || !node.dependsOn.every(dep => trace.completed.has(dep))) continue;
          const task = invoke(node).finally(() => tasks.delete(node.id));
          tasks.set(node.id, task);
        }
        pending.delete(node);
        progressed = true;
      }
      if (tasks.size) await Promise.race([...tasks.values(), interrupted]);
      else if (pending.size && !progressed) throw new Error("System scheduler has unresolved nodes");
    }
    signal.throwIfAborted();
    const targetMicros = started !== undefined && trace.plan.nodes.length ? spentMicros(started) : null;
    const judgments = options.judge ? await trace.grade(options.judge, signal, interrupted) : undefined;
    if (started === undefined) return trace.finish(judgments);
    signal.throwIfAborted();
    return trace.finish(judgments, { targetMicros, totalMicros: spentMicros(started) });
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export function verifySystemRun(plan: unknown, input: JsonValue, value: unknown): SystemRunRecord {
  const trace = new SystemTrace(plan, input);
  if (!isObject(value) || !Array.isArray(value.events) || value.events.length > 2 * trace.plan.nodes.length) {
    throw new Error("Invalid system run evidence");
  }
  const nodes = new Map(trace.plan.nodes.map(node => [node.id, node]));
  for (const event of value.events) {
    if (!isObject(event) || typeof event.nodeId !== "string") throw new Error("Invalid system event");
    const node = nodes.get(event.nodeId);
    if (!node) throw new Error("Unknown system event node");
    if (event.type === "started") trace.start(node);
    else if (event.type === "completed") trace.complete(node, event.receipt);
    else if (event.type === "blocked") trace.block(node);
    else if (event.type === "failed" && (event.reason === "invocation_error" || event.reason === "invalid_output")) trace.fail(node, event.reason);
    else throw new Error("Unknown system event type");
  }
  const record = trace.finish(value.judgments, value.timing);
  if (!isDeepStrictEqual(record, value)) throw new Error("System run evidence does not match replay");
  return record;
}

export interface SystemArtifactRequest {
  systemId: string;
  bindingFingerprint: string;
  caseId: string;
  input: JsonValue;
}

export interface SystemBindingReference {
  systemId: string;
  planSha256: string;
  driverSha256: string;
  judgeSha256?: string;
  bindingFingerprint: string;
}

export const systemRuntimeIdentitySchema = "open-evals-system-runtime-identity-v1";
export const pinnedSystemRunRequestSchema = "open-evals-system-pinned-request-v1";
export const SYSTEM_WORKER_MAX_RUN_TIMEOUT_MS = 120_000;
export const SYSTEM_WORKER_HTTP_TIMEOUT_MS = SYSTEM_WORKER_MAX_RUN_TIMEOUT_MS + 5_000;

export interface SystemRuntimeIdentity {
  schema: typeof systemRuntimeIdentitySchema;
  sourceManifestSha256: string;
  fileCount: number;
  nodeVersion: string;
}

export interface SystemArtifact {
  schema: "open-evals-system-artifact-v1" | "open-evals-system-artifact-v2" | "open-evals-system-artifact-v3";
  reference: SystemBindingReference;
  request: SystemArtifactRequest;
  plan: SystemPlan;
  run: SystemRunRecord;
  decision: "pass" | "fail" | "completed" | "infrastructure_error";
  runtime?: SystemRuntimeIdentity;
  fingerprint: string;
}

function sha256(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new Error("Invalid SHA-256 system pin");
  return value;
}

export function readSystemRuntimeIdentity(value: unknown): SystemRuntimeIdentity {
  const { schema, sourceManifestSha256, fileCount, nodeVersion } =
    fields(value, ["schema", "sourceManifestSha256", "fileCount", "nodeVersion"]);
  if (schema !== systemRuntimeIdentitySchema || typeof fileCount !== "number" ||
      !Number.isSafeInteger(fileCount) || fileCount < 1 || typeof nodeVersion !== "string" ||
      !/^v\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(nodeVersion) || nodeVersion.length > 128) {
    throw new Error("Invalid system runtime identity");
  }
  return { schema, sourceManifestSha256: sha256(sourceManifestSha256), fileCount, nodeVersion };
}

export function systemBindingReference(plan: SystemPlan, driverSha256: string, judgeSha256?: string): SystemBindingReference {
  if (judgeSha256 !== undefined && !countSystemJudgments(plan)) throw new Error("A separate judge requires semantic checks");
  const reference = { systemId: plan.id, planSha256: hash(plan), driverSha256: sha256(driverSha256),
    ...(judgeSha256 === undefined ? {} : { judgeSha256: sha256(judgeSha256) }) };
  return { ...reference, bindingFingerprint: hash(reference) };
}

export function readSystemArtifactRequest(value: unknown): SystemArtifactRequest {
  const request = fields(value, ["systemId", "bindingFingerprint", "caseId", "input"]);
  return { systemId: id(request.systemId), bindingFingerprint: sha256(request.bindingFingerprint),
    caseId: id(request.caseId), input: jsonData(request.input, 400_000) };
}

function buildSystemArtifact(request: SystemArtifactRequest, plan: SystemPlan, reference: SystemBindingReference,
  run: SystemRunRecord, runtime?: SystemRuntimeIdentity): SystemArtifact {
  const decision = run.status !== "completed" ? "infrastructure_error" :
    run.evaluation ? (run.evaluation.passed ? "pass" : "fail") : "completed";
  const schema = runtime ? "open-evals-system-artifact-v3"
    : reference.judgeSha256 ? "open-evals-system-artifact-v2" : "open-evals-system-artifact-v1";
  const body = { schema, reference, request, plan, run, decision, ...(runtime ? { runtime } : {}) } as const;
  return { ...body, fingerprint: hash(body) };
}

function matchesBinding(request: SystemArtifactRequest, reference: SystemBindingReference) {
  return request.systemId === reference.systemId && request.bindingFingerprint === reference.bindingFingerprint;
}

export async function runSystemArtifact(planInput: unknown, driverSha256: string, requestInput: unknown,
  options: Parameters<typeof runSystem>[2] & { judgeSha256?: string; runtimeIdentity?: SystemRuntimeIdentity }): Promise<SystemArtifact> {
  const plan = readSystemPlan(planInput);
  const request = readSystemArtifactRequest(requestInput);
  const reference = systemBindingReference(plan, driverSha256, options.judgeSha256);
  if (!matchesBinding(request, reference)) throw new Error("System request differs from its binding");
  const runtime = options.runtimeIdentity === undefined ? undefined : readSystemRuntimeIdentity(options.runtimeIdentity);
  const run = await runSystem(plan, request.input, options);
  return buildSystemArtifact(request, plan, reference, run, runtime);
}

export function replaySystemArtifact(value: unknown): SystemArtifact {
  const capturesRuntime = isObject(value) && value.schema === "open-evals-system-artifact-v3";
  const archive = fields(value, ["schema", "reference", "request", "plan", "run", "decision", "fingerprint",
    ...(capturesRuntime ? ["runtime"] : [])]);
  if (!isObject(archive.reference) || (!capturesRuntime &&
      archive.schema !== "open-evals-system-artifact-v1" && archive.schema !== "open-evals-system-artifact-v2")) {
    throw new Error("Invalid system artifact");
  }
  const separateJudge = archive.schema === "open-evals-system-artifact-v2" ||
    (capturesRuntime && Object.hasOwn(archive.reference, "judgeSha256"));
  const runtime = capturesRuntime ? readSystemRuntimeIdentity(archive.runtime) : undefined;
  const request = readSystemArtifactRequest(archive.request);
  const plan = readSystemPlan(archive.plan);
  const reference = systemBindingReference(plan, sha256(archive.reference.driverSha256),
    separateJudge ? sha256(archive.reference.judgeSha256) : undefined);
  if (!matchesBinding(request, reference)) throw new Error("Archived request differs from its binding");
  const run = verifySystemRun(plan, request.input, archive.run);
  const reconstructed = buildSystemArtifact(request, plan, reference, run, runtime);
  if (!isDeepStrictEqual(value, reconstructed)) throw new Error("System artifact differs from replay");
  return reconstructed;
}

/** Select the exact value checked in a replayed archive. */
export function projectSystemCheckedOutput(artifact: SystemArtifact, outputId: string, checkId: string, rawPath: unknown) {
  const { plan, run } = artifact;
  const check = plan.schema === "open-evals-system-plan-v1" ? undefined : plan.checks.find(item => item.id === checkId);
  if (!plan.outputs.includes(outputId) || !check) throw new Error("unknown_system_candidate_output_or_check");
  const path = readPath(rawPath);
  const sources = check.kind === "semantic" ? check.evidence.map(item => item.source)
    : check.kind === "equals" || check.kind === "same_value" ? [check.source] : [];
  const checked = sources.some(source =>
    ((source.kind === "node_output" && source.node === outputId) ||
      (source.kind === "handoff" && source.from === outputId)) && isDeepStrictEqual(source.path, path));
  if (!checked) throw new Error("system_candidate_check_not_bound_to_output");
  return valueAtPath(run.outputs.find(item => item.id === outputId)?.output, path);
}

/** Prepare a judge-only run over one archived check's exact evidence. */
export function prepareSystemRejudge(value: unknown, archived: unknown, binding: StudyBinding) {
  const raw = fields(value, ["schema", "sourceFingerprint", "checkId", "candidate"]);
  if (raw.schema !== "open-evals-system-rejudge-plan-v1") throw new Error("Invalid system rejudge plan");
  const candidate = fields(raw.candidate, ["systemId", "bindingFingerprint"]);
  const checkId = id(raw.checkId);
  const plan = { schema: raw.schema, sourceFingerprint: sha256(raw.sourceFingerprint), checkId,
    candidate: { systemId: id(candidate.systemId), bindingFingerprint: sha256(candidate.bindingFingerprint) } };
  const source = replaySystemArtifact(archived);
  if (source.fingerprint !== plan.sourceFingerprint) throw new Error("System rejudge source pin mismatch");
  const check = semanticChecks(source.plan).find(item => item.id === checkId);
  if (!check) throw new Error("System rejudge requires an original semantic check");
  const { request } = judgeEvidence(check, graphEvidence(source.run.events, source.request.input).readSource, source.plan.schema);
  if (!request) throw new Error("Original scoped judge evidence is unavailable");
  const target = binding.plan;
  const reference = systemBindingReference(target, binding.reference.driverSha256, binding.reference.judgeSha256);
  if (reference.systemId !== plan.candidate.systemId || reference.bindingFingerprint !== plan.candidate.bindingFingerprint ||
      !isDeepStrictEqual(reference, binding.reference) || target.nodes.length !== 0 || target.outputs.length !== 0 ||
      target.schema === "open-evals-system-plan-v1" || target.checks.length !== 1) {
    throw new Error("System rejudge requires an exact judge-only binding");
  }
  const [semantic] = target.checks;
  const expectedEvidence = request.evidence.map(({ id }) => ({ id, source: { kind: "case_input", path: ["evidence", id] } }));
  if (semantic.kind !== "semantic" || semantic.severity !== "required" || semantic.id !== checkId ||
      semantic.rubric !== check.rubric || semantic.minimumScore !== check.minimumScore ||
      !isDeepStrictEqual(semantic.evidence, expectedEvidence)) {
    throw new Error("System rejudge must preserve the original rubric, evidence and threshold");
  }
  const evidenceFingerprint = hash(graphReviewEvidence(request));
  const maximumInvocations = countSystemJudgments(target);
  const approval = { plan, evidenceFingerprint, maximumInvocations };
  return { ...approval, planFingerprint: hash(approval), source,
    request: readSystemArtifactRequest({ ...plan.candidate, caseId: source.request.caseId,
      input: { evidence: Object.fromEntries(request.evidence.map(({ id, value }) => [id, value])) } }) };
}

export function artifactReceiptKeys(artifact: SystemArtifact): Set<string> {
  const keys = new Set<string>();
  const add = ({ provider, requestId }: JudgeProvenance) => keys.add(JSON.stringify([provider, requestId]));
  for (const event of artifact.run.events) if (event.type === "completed") add(event.receipt);
  for (const judgment of artifact.run.judgments ?? []) {
    if ("receipt" in judgment) add(judgment.receipt);
    if ("fallback" in judgment && judgment.fallback) add(judgment.fallback.primaryReceipt);
    if ("council" in judgment) {
      for (const vote of judgment.council?.votes ?? []) if ("receipt" in vote) add(vote.receipt);
    }
  }
  return keys;
}

export function collectSystemRejudge(prepared: ReturnType<typeof prepareSystemRejudge>, archive: unknown) {
  const candidate = replaySystemArtifact(archive);
  if (!isDeepStrictEqual(candidate.request, prepared.request)) throw new Error("System rejudge evidence differs from the plan");
  const priorReceipts = artifactReceiptKeys(prepared.source);
  for (const receipt of artifactReceiptKeys(candidate)) {
    if (priorReceipts.has(receipt)) throw new Error("System rejudge reused an original provider receipt");
  }
  const summary = (artifact: SystemArtifact) => {
    const check = artifact.run.evaluation?.checks.find(item => item.id === prepared.plan.checkId);
    const grade = artifact.run.judgments?.find(item => item.checkId === prepared.plan.checkId);
    return { status: check?.status ?? "unavailable", score: grade?.status === "scored" ? grade.receipt.score : null };
  };
  const { plan, planFingerprint, evidenceFingerprint, maximumInvocations } = prepared;
  const body = { schema: "open-evals-system-rejudge-v1", plan, planFingerprint, evidenceFingerprint, maximumInvocations,
    original: summary(prepared.source), candidateCheck: summary(candidate), candidate, decision: candidate.decision };
  return { ...body, fingerprint: hash(body) };
}

export function verifySystemRejudge(record: unknown, source: unknown, expectedPlanFingerprint: unknown, expectedFingerprint: unknown) {
  if (!isObject(record) || record.fingerprint !== sha256(expectedFingerprint)) throw new Error("System rejudge record pin mismatch");
  const candidate = replaySystemArtifact(record.candidate);
  const prepared = prepareSystemRejudge(record.plan, source, candidate);
  if (prepared.planFingerprint !== sha256(expectedPlanFingerprint)) throw new Error("System rejudge plan pin mismatch");
  const replayed = collectSystemRejudge(prepared, candidate);
  if (!isDeepStrictEqual(record, replayed)) throw new Error("System rejudge differs from replay");
  return { verified: true, planFingerprint: replayed.planFingerprint, fingerprint: replayed.fingerprint, decision: replayed.decision };
}

function readSystemRepeatabilitySelection(value: unknown) {
  if (isObject(value) && value.kind === "node_output") {
    const { nodeId, path } = fields(value, ["kind", "nodeId", "path"]);
    return { kind: "node_output", nodeId: id(nodeId), path: readPath(path) } as const;
  }
  const selection = fields(value, ["kind", "checkId"], ["memberId", "fallback"]);
  if ((selection.kind !== "judge_score" && selection.kind !== "judge_verdict") ||
      (Object.hasOwn(selection, "fallback") && (selection.fallback !== true || Object.hasOwn(selection, "memberId")))) {
    throw new Error("Invalid system repeatability selection");
  }
  return { kind: selection.kind, checkId: id(selection.checkId),
    ...(Object.hasOwn(selection, "memberId") ? { memberId: id(selection.memberId) } : {}),
    ...(selection.fallback === true ? { fallback: true } : {}) } as const;
}

function systemRepeatabilityTarget(artifact: SystemArtifact, selection: ReturnType<typeof readSystemRepeatabilitySelection>,
  measureJudgeGrade: boolean) {
  const graph = graphEvidence(artifact.run.events, artifact.request.input);
  const seen = new Set<string>();
  if (selection.kind === "node_output") {
    const node = artifact.plan.nodes.find(item => item.id === selection.nodeId);
    const receipt = graph.completed.get(selection.nodeId)?.receipt;
    const invocation = artifact.run.events.find(event => event.type === "started" && event.nodeId === selection.nodeId);
    if (!node || !receipt || invocation?.type !== "started") throw new Error("Original node invocation is unavailable");
    const evidence = { ...(node.receiveInput ? { input: artifact.request.input } : {}),
      dependencies: node.reads.map(dep => ({ id: dep, output: graph.completed.get(dep)!.receipt.output })) };
    if (hash(evidence) !== invocation.inputHash) throw new Error("Original scoped node input differs");
    reserveJudgeReceipt(receipt, seen);
    return { kind: "node_output" as const, request: { node, evidence },
      originalValue: valueAtPath(receipt.output, selection.path), originalReceipt: receipt, normalize(raw: unknown) {
      const result = nodeReceipt(node, raw);
      reserveJudgeReceipt(result, seen);
      return { receipt: result, value: valueAtPath(result.output, selection.path) };
    } };
  }

  const check = semanticChecks(artifact.plan).find(item => item.id === selection.checkId);
  const observed = artifact.run.judgments?.find(item => item.checkId === selection.checkId);
  if (!check || !observed || !("evidenceHash" in observed)) throw new Error("Original judge invocation is unavailable");
  const { request: primary } = judgeEvidence(check, graph.readSource, artifact.plan.schema);
  if (!primary || hash(primary) !== observed.evidenceHash) throw new Error("Original scoped judge evidence differs");
  let request: JudgeRequest | undefined = primary;
  let receipt = "receipt" in observed ? observed.receipt : undefined;
  if (selection.memberId !== undefined) {
    request = memberRequests(primary, check.council ?? []).find(member => member.memberId === selection.memberId)?.request;
    const vote = observed.council?.votes.find(item => item.memberId === selection.memberId);
    receipt = vote && "receipt" in vote ? vote.receipt : undefined;
  } else if (check.council) {
    request = observed.council && adjudicatorRequest(primary, observed.council.votes, check.councilQuorum);
    if (request && hash(request) !== observed.council?.handoffHash) throw new Error("Original council handoff differs");
  }
  if (selection.fallback) {
    if (!request || !check.fallbackJudge || !observed.fallback) throw new Error("Original fallback invocation is unavailable");
    request = { ...request, judge: check.fallbackJudge };
    if (hash(request) !== observed.fallback.handoffHash) throw new Error("Original fallback handoff differs");
  } else if (selection.memberId === undefined && observed.fallback) {
    receipt = observed.fallback.primaryReceipt;
  }
  if (!request) throw new Error("Original scoped judge request is unavailable");
  const frozen = request;
  if (receipt) reserveJudgeReceipt(receipt, seen);
  const measure = (score: number, probability?: number) => selection.kind === "judge_verdict"
    ? score >= check.minimumScore : measureJudgeGrade || probability === undefined ? score : probability * 100;
  const originalValue = receipt && "score" in receipt ? measure(receipt.score, decisionProbability(receipt.decision)) : null;
  return { kind: selection.kind, request: frozen, originalValue, originalReceipt: receipt, minimumScore: check.minimumScore,
    normalize(raw: unknown) {
    if (frozen.judge.minimumConfidence === undefined) {
      const receipt = judgeReceipt(frozen, raw, seen);
      return { receipt, value: measure(receipt.score) };
    }
    const result = decisionJudgment(frozen, raw, seen);
    if (!("receipt" in result) || !result.receipt.decision || !result.receipt.usage) throw new Error("Missing Decisions receipt");
    const { adapter, provider, model, requestId, decision, usage } = result.receipt;
    return { receipt: { adapter, provider, model, requestId, decision, usage },
      value: result.status === "scored" ? measure(result.receipt.score, decisionProbability(decision)) : null };
  } };
}

const repeatabilityPlanSchema = "open-evals-system-repeatability-plan-v1";
const repeatabilityRecordSchema = "open-evals-system-repeatability-v1";
const categoricalPlanSchema = "open-evals-system-repeatability-plan-v2";
const categoricalRecordSchema = "open-evals-system-repeatability-v2";
const vectorPlanSchema = "open-evals-system-repeatability-plan-v3";
const vectorRecordSchema = "open-evals-system-repeatability-v3";
const boundaryPlanSchema = "open-evals-system-repeatability-plan-v4";
const boundaryRecordSchema = "open-evals-system-repeatability-v4";
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
type Label = string | boolean;
type RepeatabilityValue = number | Label | readonly number[];
const isLabel = (value: unknown): value is Label => typeof value === "boolean" ||
  (typeof value === "string" && Boolean(value.trim()) && Buffer.byteLength(value) <= 128);
const roundRepeatability = (value: number) => Math.round(value * 1e9) / 1e9;

function readRepeatabilityRange(value: unknown) {
  const { minimum, maximum } = fields(value, ["minimum", "maximum"]);
  if (!finite(minimum) || !finite(maximum) || minimum >= maximum ||
      Math.abs(minimum) > 1e12 || Math.abs(maximum) > 1e12) {
    throw new Error("Invalid system repeatability range");
  }
  return { minimum: minimum || 0, maximum: maximum || 0 };
}

function readRepeatabilityVectorFields(value: unknown) {
  if (!Array.isArray(value) || value.length < 2 || value.length > 16) {
    throw new Error("Provide 2–16 repeatability vector fields");
  }
  const dimensions = value.map(item => {
    const { id: fieldId, path, valueRange, maximumAbsoluteDeviation } =
      fields(item, ["id", "path", "valueRange", "maximumAbsoluteDeviation"]);
    const range = readRepeatabilityRange(valueRange);
    if (!finite(maximumAbsoluteDeviation) || maximumAbsoluteDeviation < 0 ||
        maximumAbsoluteDeviation > range.maximum - range.minimum) {
      throw new Error("Invalid vector field deviation limit");
    }
    return { id: id(fieldId), path: readPath(path), valueRange: range, maximumAbsoluteDeviation: maximumAbsoluteDeviation || 0 };
  });
  if (new Set(dimensions.map(field => field.id)).size !== dimensions.length ||
      new Set(dimensions.map(field => JSON.stringify(field.path))).size !== dimensions.length) {
    throw new Error("Duplicate repeatability vector field");
  }
  return dimensions;
}

type VectorField = ReturnType<typeof readRepeatabilityVectorFields>[number];

function measureRepeatabilityVector(value: unknown, dimensions: readonly VectorField[]) {
  const measured: number[] = [];
  for (const { path, valueRange: { minimum, maximum } } of dimensions) {
    const coordinate = valueAtPath(value, path);
    if (!finite(coordinate) || coordinate < minimum || coordinate > maximum) return null;
    measured.push(coordinate);
  }
  return measured;
}

function readSystemRepeatabilityPlan(value: unknown) {
  const version = isObject(value) ? value.schema : undefined;
  let parameters: string[];
  switch (version) {
    case boundaryPlanSchema: parameters = ["valueRange", "limits"]; break;
    case vectorPlanSchema: parameters = ["fields", "maximumVectorDistancePercent"]; break;
    case categoricalPlanSchema: parameters = ["labels", "minimumAgreementPercent"]; break;
    case repeatabilityPlanSchema: parameters = ["valueRange", "maximumDeviationPercent"]; break;
    default: throw new Error("Unsupported system repeatability plan");
  }
  const input = fields(value, ["schema", "sourceFingerprint", "selection", "trials", ...parameters],
    version === boundaryPlanSchema ? ["threshold"] : []);
  const { schema, sourceFingerprint, selection: selected, trials, labels, minimumAgreementPercent,
    fields: dimensions, maximumVectorDistancePercent, valueRange, maximumDeviationPercent } = input;
  if (!finite(trials) || !Number.isInteger(trials) || trials < 5 || trials > 20) {
    throw new Error("Invalid system repeatability trial count");
  }
  const selection = readSystemRepeatabilitySelection(selected);
  if (schema === vectorPlanSchema) {
    if (selection.kind !== "node_output" || !finite(maximumVectorDistancePercent) ||
        maximumVectorDistancePercent < 0 || maximumVectorDistancePercent > 100) {
      throw new Error("Invalid vector repeatability settings");
    }
    return { schema, sourceFingerprint: sha256(sourceFingerprint), selection, trials,
      fields: readRepeatabilityVectorFields(dimensions), maximumVectorDistancePercent: maximumVectorDistancePercent || 0 } as const;
  }
  if (schema === categoricalPlanSchema) {
    if (!Array.isArray(labels) || labels.length < 2 || labels.length > 32 || !labels.every(isLabel) ||
        new Set(labels).size !== labels.length || selection.kind === "judge_score" ||
        (selection.kind === "judge_verdict" && (labels.length !== 2 || !labels.every(label => typeof label === "boolean"))) ||
        !finite(minimumAgreementPercent) || minimumAgreementPercent < 0 || minimumAgreementPercent > 100) {
      throw new Error("Invalid categorical repeatability settings");
    }
    return { schema, sourceFingerprint: sha256(sourceFingerprint), selection, trials,
      labels: [...labels], minimumAgreementPercent: minimumAgreementPercent || 0 } as const;
  }
  const range = readRepeatabilityRange(valueRange);
  if (selection.kind === "judge_score" && (range.minimum !== 0 || range.maximum !== 100)) {
    throw new Error("Judge repeatability uses the 0–100 scale");
  }
  if (schema === boundaryPlanSchema) {
    if (selection.kind === "judge_verdict" || Object.hasOwn(input, "threshold") !== (selection.kind === "node_output")) {
      throw new Error("Use a declared node threshold or the sealed judge threshold");
    }
    const limits = fields(input.limits,
      ["maximumMedianDeviationPercent", "maximumCentralSpreadPercent", "maximumCrossingRate"],
      ["maximumSourceDeviationPercent"]);
    const { maximumMedianDeviationPercent, maximumCentralSpreadPercent, maximumCrossingRate,
      maximumSourceDeviationPercent } = limits;
    if (!finite(maximumMedianDeviationPercent) || maximumMedianDeviationPercent < 0 || maximumMedianDeviationPercent > 100 ||
        !finite(maximumCentralSpreadPercent) || maximumCentralSpreadPercent < 0 || maximumCentralSpreadPercent > 100 ||
        !finite(maximumCrossingRate) || maximumCrossingRate < 0 || maximumCrossingRate > 1 ||
        (Object.hasOwn(limits, "maximumSourceDeviationPercent") && (!finite(maximumSourceDeviationPercent) ||
          maximumSourceDeviationPercent < 0 || maximumSourceDeviationPercent > 100))) {
      throw new Error("Invalid threshold repeatability limits");
    }
    let threshold;
    if (selection.kind === "node_output") {
      const { value, direction } = fields(input.threshold, ["value", "direction"]);
      if (!finite(value) || value < range.minimum || value > range.maximum ||
          (direction !== "at_least" && direction !== "at_most")) throw new Error("Invalid node threshold");
      threshold = { value: value || 0, direction };
    }
    return { schema, sourceFingerprint: sha256(sourceFingerprint), selection, trials, valueRange: range,
      limits: { maximumMedianDeviationPercent: maximumMedianDeviationPercent || 0,
        maximumCentralSpreadPercent: maximumCentralSpreadPercent || 0, maximumCrossingRate: maximumCrossingRate || 0,
        ...(finite(maximumSourceDeviationPercent) ? { maximumSourceDeviationPercent: maximumSourceDeviationPercent || 0 } : {}) },
      ...(threshold ? { threshold } : {}) } as const;
  }
  if (schema !== repeatabilityPlanSchema || selection.kind === "judge_verdict" ||
      !finite(maximumDeviationPercent) || maximumDeviationPercent < 0 || maximumDeviationPercent > 100) {
    throw new Error("Invalid system repeatability bounds");
  }
  return { schema, sourceFingerprint: sha256(sourceFingerprint), selection, trials,
    valueRange: range, maximumDeviationPercent: maximumDeviationPercent || 0 } as const;
}

export function prepareSystemRepeatability(value: unknown, source: unknown) {
  const plan = readSystemRepeatabilityPlan(value);
  const artifact = replaySystemArtifact(source);
  if (artifact.fingerprint !== plan.sourceFingerprint) throw new Error("Source artifact pin mismatch");
  const target = systemRepeatabilityTarget(artifact, plan.selection, plan.schema === boundaryPlanSchema);
  if (plan.schema === categoricalPlanSchema &&
      (!isLabel(target.originalValue) || !plan.labels.includes(target.originalValue))) {
    throw new Error("The frozen run lacks a declared category");
  }
  if (plan.schema === vectorPlanSchema && !measureRepeatabilityVector(target.originalValue, plan.fields)) {
    throw new Error("The frozen run lacks a complete vector inside the declared ranges");
  }
  let boundary;
  if (plan.schema === boundaryPlanSchema) {
    const threshold = plan.threshold ??
      (target.kind === "judge_score" ? { value: target.minimumScore, direction: "at_least" as const } : undefined);
    const sourceValue = target.originalValue;
    if (!threshold || !finite(sourceValue) || sourceValue < plan.valueRange.minimum || sourceValue > plan.valueRange.maximum) {
      throw new Error("The frozen run lacks a scored threshold outcome");
    }
    boundary = { threshold, sourceValue };
  }
  const evidenceFingerprint = hash(target.request);
  const planFingerprint = hash([plan, evidenceFingerprint]);
  return { plan, planFingerprint, evidenceFingerprint, target, boundary, reference: artifact.reference,
    sourceCaseId: artifact.request.caseId, sourceInputHash: artifact.run.inputHash };
}

type Prepared = ReturnType<typeof prepareSystemRepeatability>;
type Normalized = ReturnType<Prepared["target"]["normalize"]>;
type Trial = { outcome: "receipt"; receipt: Normalized["receipt"]; value: RepeatabilityValue | null }
  | { outcome: "unavailable"; reason: "invocation_error" | "invalid_receipt" };

export function systemRepeatabilityTrial(prepared: Prepared, raw: unknown): Trial {
  const measured = prepared.target.normalize(raw);
  const { plan } = prepared;
  const value = measured.value;
  if (plan.schema === vectorPlanSchema) {
    return { outcome: "receipt", receipt: measured.receipt, value: measureRepeatabilityVector(value, plan.fields) };
  }
  if (plan.schema === categoricalPlanSchema) {
    return { outcome: "receipt", receipt: measured.receipt,
      value: isLabel(value) && plan.labels.includes(value) ? value : null };
  }
  const { minimum, maximum } = plan.valueRange;
  return { outcome: "receipt", receipt: measured.receipt,
    value: finite(value) && value >= minimum && value <= maximum ? value : null };
}

function numericRepeatabilityStatistics(measured: readonly RepeatabilityValue[], minimum: number, maximum: number) {
  const scaled = measured.map(value => {
    if (typeof value !== "number") throw new Error("Expected a numeric repeatability trial");
    return (value - minimum) / (maximum - minimum) * 100;
  });
  const mean = scaled.reduce((sum, score) => sum + score, 0) / scaled.length;
  const deviations = scaled.map(score => Math.abs(score - mean));
  return { meanPercent: roundRepeatability(mean),
    variancePercentSquared: roundRepeatability(deviations.reduce((sum, deviation) => sum + deviation ** 2, 0) / deviations.length),
    maximumDeviationPercent: roundRepeatability(Math.max(...deviations)) };
}

function boundaryRepeatabilityStatistics(measured: readonly RepeatabilityValue[], minimum: number, maximum: number,
  boundary: NonNullable<Prepared["boundary"]>, measureSourceDeviation: boolean) {
  const { threshold, sourceValue } = boundary;
  const passes = (value: number) => threshold.direction === "at_least" ? value >= threshold.value : value <= threshold.value;
  const sourcePassed = passes(sourceValue);
  let crossings = 0;
  const scaled = measured.map(value => {
    if (!finite(value)) throw new Error("Expected a scored threshold trial");
    if (passes(value) !== sourcePassed) crossings++;
    return (value - minimum) / (maximum - minimum) * 100;
  }).sort((left, right) => left - right);
  const percentile = (fraction: number) => {
    const position = (scaled.length - 1) * fraction;
    const lower = Math.floor(position);
    return scaled[lower] + (scaled[Math.ceil(position)] - scaled[lower]) * (position - lower);
  };
  const p05 = percentile(0.05), median = percentile(0.5), p95 = percentile(0.95);
  const sourcePercent = (sourceValue - minimum) / (maximum - minimum) * 100;
  return {
    p05Percent: roundRepeatability(p05), medianPercent: roundRepeatability(median), p95Percent: roundRepeatability(p95),
    centralSpreadPercent: roundRepeatability(p95 - p05),
    maximumMedianDeviationPercent: roundRepeatability(Math.max(...scaled.map(score => Math.abs(score - median)))),
    threshold, sourcePassed, crossings, crossingRate: roundRepeatability(crossings / scaled.length),
    ...(measureSourceDeviation ? { sourcePercent: roundRepeatability(sourcePercent),
      maximumSourceDeviationPercent: roundRepeatability(Math.max(sourcePercent - scaled[0], scaled.at(-1)! - sourcePercent)) } : {}),
  };
}

function categoricalRepeatabilityStatistics(measured: readonly RepeatabilityValue[], labels: readonly Label[], sourceLabel: unknown) {
  const counts = labels.map(label => ({ label, count: measured.filter(value => value === label).length }));
  const matches = counts.find(category => category.label === sourceLabel);
  if (!matches || counts.reduce((sum, category) => sum + category.count, 0) !== measured.length) {
    throw new Error("Expected declared categories in repeatability trials");
  }
  const agreeingPairs = counts.reduce((sum, { count }) => sum + count * (count - 1), 0);
  return { sourceLabel: matches.label, counts,
    agreementPercent: roundRepeatability(matches.count * 100 / measured.length),
    pairwiseAgreementPercent: roundRepeatability(agreeingPairs * 100 / (measured.length * (measured.length - 1))) };
}

function vectorRepeatabilityStatistics(measured: readonly RepeatabilityValue[], dimensions: readonly VectorField[], original: unknown) {
  const source = measureRepeatabilityVector(original, dimensions);
  if (!source) throw new Error("Invalid frozen repeatability vector");
  const vectors = measured.map(vector => {
    if (!Array.isArray(vector) || vector.length !== dimensions.length || !vector.every(finite)) {
      throw new Error("Expected a complete numeric vector trial");
    }
    return vector;
  });
  const displacements = vectors.map(vector => vector.map((coordinate, index) => Math.abs(coordinate - source[index])));
  const fields = dimensions.map(({ id, maximumAbsoluteDeviation }, index) => ({
    id, sourceValue: source[index], maximumAbsoluteDeviation: Math.max(...displacements.map(delta => delta[index])),
    withinTolerance: vectors.every(vector => vector[index] >= source[index] - maximumAbsoluteDeviation &&
      vector[index] <= source[index] + maximumAbsoluteDeviation),
  }));
  const vectorDistancesPercent = displacements.map(delta => roundRepeatability(100 * Math.sqrt(
    delta.reduce((total, distance, index) => {
      const { minimum, maximum } = dimensions[index].valueRange;
      return total + (distance / (maximum - minimum)) ** 2;
    }, 0) / dimensions.length,
  )));
  return { fields, vectorDistancesPercent, maximumVectorDistancePercent: Math.max(...vectorDistancesPercent) };
}

export function collectSystemRepeatability(prepared: Prepared, trials: readonly Trial[]) {
  const { plan, planFingerprint, evidenceFingerprint } = prepared;
  const measured = trials.flatMap(trial => trial.outcome === "receipt" && trial.value !== null
    ? [trial.value] : []);
  const status = trials.length === plan.trials ? "completed" : "pending";
  let statistics = null;
  let decision: "stable" | "unstable" | "inconclusive" | null = status === "completed" ? "inconclusive" : null;
  if (status === "completed" && measured.length === plan.trials) {
    if (plan.schema === boundaryPlanSchema) {
      if (!prepared.boundary) throw new Error("Missing frozen threshold");
      const { maximumMedianDeviationPercent, maximumCentralSpreadPercent, maximumCrossingRate,
        maximumSourceDeviationPercent } = plan.limits;
      statistics = boundaryRepeatabilityStatistics(measured, plan.valueRange.minimum, plan.valueRange.maximum,
        prepared.boundary, maximumSourceDeviationPercent !== undefined);
      decision = statistics.maximumMedianDeviationPercent <= maximumMedianDeviationPercent &&
        statistics.centralSpreadPercent <= maximumCentralSpreadPercent && statistics.crossingRate <= maximumCrossingRate &&
        (maximumSourceDeviationPercent === undefined ||
          (statistics.maximumSourceDeviationPercent ?? Infinity) <= maximumSourceDeviationPercent)
        ? "stable" : "unstable";
    } else if (plan.schema === vectorPlanSchema) {
      statistics = vectorRepeatabilityStatistics(measured, plan.fields, prepared.target.originalValue);
      decision = statistics.maximumVectorDistancePercent <= plan.maximumVectorDistancePercent &&
        statistics.fields.every(field => field.withinTolerance)
        ? "stable" : "unstable";
    } else if (plan.schema === categoricalPlanSchema) {
      statistics = categoricalRepeatabilityStatistics(measured, plan.labels, prepared.target.originalValue);
      decision = statistics.agreementPercent >= plan.minimumAgreementPercent ? "stable" : "unstable";
    } else {
      statistics = numericRepeatabilityStatistics(measured, plan.valueRange.minimum, plan.valueRange.maximum);
      decision = statistics.maximumDeviationPercent <= plan.maximumDeviationPercent ? "stable" : "unstable";
    }
  }
  const schema = plan.schema === boundaryPlanSchema ? boundaryRecordSchema : plan.schema === vectorPlanSchema ? vectorRecordSchema :
    plan.schema === categoricalPlanSchema ? categoricalRecordSchema : repeatabilityRecordSchema;
  const body = { schema, plan, planFingerprint, evidenceFingerprint, status, decision,
    measuredTrials: measured.length, statistics, trials };
  return { ...body, fingerprint: hash(body) };
}

export function replaySystemRepeatability(prepared: Prepared, value: unknown) {
  const archived = fields(value, ["schema", "plan", "planFingerprint", "evidenceFingerprint", "status", "decision",
    "measuredTrials", "statistics", "trials", "fingerprint"]);
  if (!Array.isArray(archived.trials) || archived.trials.length < 1 || archived.trials.length > prepared.plan.trials) {
    throw new Error("Invalid system repeatability trial coverage");
  }
  const trials = archived.trials.map((raw: unknown): Trial => {
    if ((raw as { outcome?: unknown } | null)?.outcome === "receipt") {
      return systemRepeatabilityTrial(prepared, fields(raw, ["outcome", "receipt", "value"]).receipt);
    }
    const { outcome, reason } = fields(raw, ["outcome", "reason"]);
    if (outcome !== "unavailable" || (reason !== "invocation_error" && reason !== "invalid_receipt")) {
      throw new Error("Invalid system repeatability trial");
    }
    return { outcome, reason };
  });
  const replay = collectSystemRepeatability(prepared, trials);
  if (!isDeepStrictEqual(replay, archived)) throw new Error("System repeatability differs from replay");
  return replay;
}

export function verifyPinnedSystemRepeatability(source: unknown, value: unknown, planFingerprint: string, recordFingerprint: string) {
  if (!isObject(value) || value.fingerprint !== sha256(recordFingerprint)) throw new Error("Repeatability report pin mismatch");
  const prepared = prepareSystemRepeatability(value.plan, source);
  if (prepared.planFingerprint !== sha256(planFingerprint)) throw new Error("Repeatability plan pin mismatch");
  const record = replaySystemRepeatability(prepared, value);
  return { stable: record.status === "completed" && record.decision === "stable",
    sourceFingerprint: prepared.plan.sourceFingerprint, sourceCaseId: prepared.sourceCaseId,
    sourceInputHash: prepared.sourceInputHash, reference: prepared.reference };
}

export function prepareSystemRepeatabilityCohort(value: unknown) {
  const schema = "open-evals-system-repeatability-cohort-plan-v1";
  const { schema: supplied, cases, minimumAgreementPercent, minimumKappa } =
    fields(value, ["schema", "cases", "minimumAgreementPercent", "minimumKappa"]);
  if (supplied !== schema || !Array.isArray(cases) || cases.length < 2 || cases.length > 32 ||
      !finite(minimumAgreementPercent) || minimumAgreementPercent < 0 || minimumAgreementPercent > 100 ||
      !finite(minimumKappa) || minimumKappa < -1 || minimumKappa > 1) {
    throw new Error("Invalid repeatability cohort policy");
  }
  const pins = cases.map(value => {
    const { sourceFingerprint, planFingerprint } = fields(value, ["sourceFingerprint", "planFingerprint"]);
    return { sourceFingerprint: sha256(sourceFingerprint), planFingerprint: sha256(planFingerprint) };
  });
  if (new Set(pins.map(pin => pin.sourceFingerprint)).size !== pins.length) {
    throw new Error("Duplicate repeatability cohort case");
  }
  const plan = { schema, cases: pins, minimumAgreementPercent: minimumAgreementPercent || 0,
    minimumKappa: minimumKappa || 0 };
  return { plan, planFingerprint: hash(plan) };
}

export function collectSystemRepeatabilityCohort(value: unknown, sources: unknown, expectedPlanFingerprint: unknown) {
  const { plan, planFingerprint } = prepareSystemRepeatabilityCohort(value);
  if (sha256(expectedPlanFingerprint) !== planFingerprint || !Array.isArray(sources) || sources.length !== plan.cases.length) {
    throw new Error("Repeatability cohort evidence differs from the sealed plan");
  }
  const caseIds = new Set<string>(), inputHashes = new Set<string>(), receipts = new Set<string>();
  const cases = plan.cases.map((pin, index) => {
    const { source, record, expectedRecordFingerprint } = fields(sources[index], ["source", "record", "expectedRecordFingerprint"]);
    if (!isObject(record) || record.fingerprint !== sha256(expectedRecordFingerprint)) {
      throw new Error("Repeatability report pin mismatch");
    }
    const prepared = prepareSystemRepeatability(record.plan, source);
    const { plan: trialPlan, target, sourceCaseId: caseId, sourceInputHash: inputHash } = prepared;
    if (trialPlan.schema !== categoricalPlanSchema || trialPlan.sourceFingerprint !== pin.sourceFingerprint ||
        prepared.planFingerprint !== pin.planFingerprint || caseIds.has(caseId) || inputHashes.has(inputHash) ||
        !isLabel(target.originalValue) || !target.originalReceipt) {
      throw new Error("Invalid or duplicate categorical cohort case");
    }
    caseIds.add(caseId);
    inputHashes.add(inputHash);
    reserveJudgeReceipt(target.originalReceipt, receipts);
    const verified = replaySystemRepeatability(prepared, record);
    if (verified.status !== "completed") throw new Error("Finish each case before collecting the cohort");
    const observations = verified.trials.map(trial => {
      if (trial.outcome !== "receipt") return null;
      reserveJudgeReceipt(trial.receipt, receipts);
      return isLabel(trial.value) ? trial.value : null;
    });
    const instrument = { bindingFingerprint: prepared.reference.bindingFingerprint,
      selection: trialPlan.selection, labels: trialPlan.labels, trials: trialPlan.trials };
    return { instrument, observations, sourceLabel: target.originalValue,
      evidence: { ...pin, caseId, recordFingerprint: verified.fingerprint } };
  });
  const { instrument } = cases[0];
  if (cases.some(item => !isDeepStrictEqual(item.instrument, instrument))) {
    throw new Error("Use a single binding, selection, label set and repetition count for the cohort");
  }
  const n = cases.length;
  const diverse = new Set(cases.map(item => item.sourceLabel)).size > 1;
  const marginalCounts = instrument.labels.map(label => cases.filter(item => item.sourceLabel === label).length);
  const repetitions = Array.from({ length: instrument.trials }, (_, index) => {
    const observed = cases.map(item => item.observations[index]);
    const measured = observed.filter(isLabel).length;
    const matches = cases.filter((item, i) => item.sourceLabel === observed[i]).length;
    const expectedNumerator = instrument.labels.reduce((sum, label, i) =>
      sum + marginalCounts[i] * observed.filter(value => value === label).length, 0);
    const kappa = measured === n && diverse
      ? roundRepeatability((matches * n - expectedNumerator) / (n * n - expectedNumerator)) : null;
    return { repetition: index + 1, measured, matches, kappa };
  });
  const expected = n * instrument.trials;
  const measured = repetitions.reduce((sum, trial) => sum + trial.measured, 0);
  const matches = repetitions.reduce((sum, trial) => sum + trial.matches, 0);
  const agreementPercent = roundRepeatability(matches * 100 / expected);
  const minimumObservedKappa = measured === expected && diverse
    ? Math.min(...repetitions.map(trial => trial.kappa!)) : null;
  const decision = minimumObservedKappa === null ? "inconclusive" :
    agreementPercent >= plan.minimumAgreementPercent && minimumObservedKappa >= plan.minimumKappa ? "stable" : "unstable";
  const body = { schema: "open-evals-system-repeatability-cohort-v1", plan, planFingerprint, instrument,
    cases: cases.map(item => item.evidence), repetitions, expected, measured, matches, agreementPercent, minimumObservedKappa, decision };
  return { ...body, fingerprint: hash(body) };
}

export function verifySystemRepeatabilityCohort(record: unknown, sources: unknown,
  expectedPlanFingerprint: unknown, expectedRecordFingerprint: unknown) {
  if (!isObject(record) || record.fingerprint !== sha256(expectedRecordFingerprint)) {
    throw new Error("Repeatability cohort report pin mismatch");
  }
  const verified = collectSystemRepeatabilityCohort(record.plan, sources, expectedPlanFingerprint);
  if (!isDeepStrictEqual(verified, record)) throw new Error("Repeatability cohort differs from replay");
  return { verified: true, fingerprint: verified.fingerprint, planFingerprint: verified.planFingerprint, decision: verified.decision };
}

export const SYSTEM_RELEASE_INPUT_BYTES = 24 * 1024 * 1024;
const RELEASE_ENVELOPE_DEPTH = 48;
const RELEASE_ARMS = ["baseline", "candidate"] as const;
const RELEASE_RESOURCE_FIELDS = ["tokenLimits", "costPolicy", "latencyLimits"];
export const SYSTEM_STUDY_PLAN_BYTES = 512 * 1024;

function releaseThreshold(value: unknown): number {
  if (typeof value !== "number" || !(value >= 0 && value <= 100)) throw new Error("Invalid system release threshold");
  return value;
}

function readReleaseRepeatability(value: unknown, selectedCases: Set<string>) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) {
    throw new Error("Invalid system release repeatability plan");
  }
  const repeatability = value.map(raw => {
    const entry = fields(raw, ["caseId", "planFingerprint", "recordFingerprint"]);
    const caseId = id(entry.caseId);
    if (!selectedCases.has(caseId)) throw new Error("Repeatability requires an approved candidate case");
    return { caseId, planFingerprint: sha256(entry.planFingerprint), recordFingerprint: sha256(entry.recordFingerprint) };
  });
  if (new Set(repeatability.map(entry => entry.planFingerprint)).size !== repeatability.length
    || new Set(repeatability.map(entry => entry.recordFingerprint)).size !== repeatability.length) {
    throw new Error("Duplicate system release repeatability requirement");
  }
  return repeatability;
}

function readSystemReleaseResources(plan: Record<string, unknown>, systemId: string) {
  const tokenLimits = Object.hasOwn(plan, "tokenLimits") ? readSystemSuiteTokenLimits(plan.tokenLimits) : undefined;
  const costPolicy = Object.hasOwn(plan, "costPolicy") ? readSystemSuiteCostPolicy(plan.costPolicy) : undefined;
  const latencyLimits = Object.hasOwn(plan, "latencyLimits") ? readSystemSuiteLatencyLimits(plan.latencyLimits) : undefined;
  const limits = [...(tokenLimits ?? []), ...(costPolicy?.limits ?? []), ...(latencyLimits ?? [])];
  if (!limits.length || limits.some(limit => limit.systemId !== systemId)) {
    throw new Error("System release resource limits must apply to the selected system");
  }
  return { ...(tokenLimits ? { tokenLimits } : {}), ...(costPolicy ? { costPolicy } : {}),
    ...(latencyLimits ? { latencyLimits } : {}) };
}

function readSystemReleaseCalibrationPins(value: unknown): SystemReleaseCalibrationPin[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) {
    throw new Error("Invalid system release calibration plan");
  }
  const pins = value.map(raw => {
    return calibrationPin(fields(raw, ["checkId", "qualificationFingerprint"], ["stage"]));
  });
  if (new Set(pins.map(calibrationTargetKey)).size !== pins.length
    || new Set(pins.map(releaseCalibrationEvidenceKey)).size !== pins.length) {
    throw new Error("Duplicate system release calibration check");
  }
  return pins;
}

export function readSystemReleasePlan(value: unknown) {
  const versionFour = isObject(value) && value.schema === "open-evals-system-release-plan-v4";
  const plan = fields(value, ["schema", "systemId", "baselineBindingFingerprint", "candidateBindingFingerprint",
    "absoluteThreshold", "maximumRegression", "cases"], ["calibration", "repeatability",
    ...(versionFour ? RELEASE_RESOURCE_FIELDS : [])]);
  const baselineBindingFingerprint = sha256(plan.baselineBindingFingerprint);
  const candidateBindingFingerprint = sha256(plan.candidateBindingFingerprint);
  if (baselineBindingFingerprint === candidateBindingFingerprint
    || !Array.isArray(plan.cases) || plan.cases.length < 1 || plan.cases.length > 32) {
    throw new Error("A system release plan needs two distinct bindings and 1–32 cases");
  }
  const cases = plan.cases.map(raw => {
    const entry = fields(raw, ["caseId", "inputHash", "baselineFingerprint", "candidateFingerprint"]);
    return { caseId: id(entry.caseId), inputHash: sha256(entry.inputHash),
      baselineFingerprint: sha256(entry.baselineFingerprint), candidateFingerprint: sha256(entry.candidateFingerprint) };
  });
  if (new Set(cases.map(entry => entry.caseId)).size !== cases.length) throw new Error("Duplicate system release case");
  const common = { systemId: id(plan.systemId), baselineBindingFingerprint, candidateBindingFingerprint,
    absoluteThreshold: releaseThreshold(plan.absoluteThreshold), maximumRegression: releaseThreshold(plan.maximumRegression), cases };
  const hasRepeatability = Object.hasOwn(plan, "repeatability");
  const hasCalibration = Object.hasOwn(plan, "calibration");
  if (plan.schema === "open-evals-system-release-plan-v1" && !hasCalibration && !hasRepeatability) {
    return { schema: "open-evals-system-release-plan-v1", ...common } as const;
  }
  const calibration = hasCalibration ? readSystemReleaseCalibrationPins(plan.calibration) : undefined;
  if (plan.schema === "open-evals-system-release-plan-v2" && calibration && !hasRepeatability) {
    return { schema: "open-evals-system-release-plan-v2", ...common, calibration } as const;
  }
  if (plan.schema !== "open-evals-system-release-plan-v3" && !versionFour) {
    throw new Error("Invalid system release repeatability plan");
  }
  const selectedCases = new Set(cases.map(entry => entry.caseId));
  if (!versionFour) {
    const repeatability = readReleaseRepeatability(plan.repeatability, selectedCases);
    return { schema: "open-evals-system-release-plan-v3", ...common, ...(calibration ? { calibration } : {}), repeatability } as const;
  }
  const repeatability = hasRepeatability ? readReleaseRepeatability(plan.repeatability, selectedCases) : undefined;
  return { schema: "open-evals-system-release-plan-v4", ...common, ...(calibration ? { calibration } : {}),
    ...(repeatability ? { repeatability } : {}), ...readSystemReleaseResources(plan, common.systemId) } as const;
}

export function systemReleasePlanFingerprint(value: unknown): string {
  return hash(readSystemReleasePlan(value));
}

type SystemReleasePlan = ReturnType<typeof readSystemReleasePlan>;
type ReleaseArm = typeof RELEASE_ARMS[number];

function readSystemStudyRepeatability(value: unknown, caseIds: Set<string>) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) {
    throw new Error("Invalid system study repeatability requirements");
  }
  const requirements = value.map(entry => {
    const rule = fields(entry, ["id", "caseId", "policy"]);
    const caseId = id(rule.caseId);
    if (!caseIds.has(caseId) || !isObject(rule.policy) || Object.hasOwn(rule.policy, "sourceFingerprint")) {
      throw new Error("System study repeatability requires a selected case and an unbound policy");
    }
    const { sourceFingerprint: _source, ...policy } = readSystemRepeatabilityPlan({
      ...rule.policy, sourceFingerprint: "0".repeat(64),
    });
    return { id: id(rule.id), caseId, policy };
  });
  if (new Set(requirements.map(rule => rule.id)).size !== requirements.length
    || new Set(requirements.map(rule => hash([rule.caseId, rule.policy]))).size !== requirements.length) {
    throw new Error("Duplicate system study repeatability requirement");
  }
  return requirements;
}

export function readSystemStudyPlan(value: unknown) {
  const payload = jsonData(value, SYSTEM_STUDY_PLAN_BYTES, RELEASE_ENVELOPE_DEPTH);
  const resources = isObject(payload) && payload.schema === "open-evals-system-study-plan-v2";
  const calibrated = isObject(payload) && payload.schema === "open-evals-system-study-plan-v3";
  const repeated = isObject(payload) && payload.schema === "open-evals-system-study-plan-v4";
  const plan = fields(payload, ["schema", "systemId",
    "baselineBindingFingerprint", "candidateBindingFingerprint", "absoluteThreshold", "maximumRegression",
    "maximumInvocations", "cases", ...(calibrated ? ["calibration"] : []), ...(repeated ? ["repeatability"] : [])],
    repeated ? [...RELEASE_RESOURCE_FIELDS, "calibration"] : resources || calibrated ? RELEASE_RESOURCE_FIELDS : []);
  const baselineBindingFingerprint = sha256(plan.baselineBindingFingerprint);
  const candidateBindingFingerprint = sha256(plan.candidateBindingFingerprint);
  if ((!resources && !calibrated && !repeated && plan.schema !== "open-evals-system-study-plan-v1")
    || baselineBindingFingerprint === candidateBindingFingerprint
    || typeof plan.maximumInvocations !== "number" || !Number.isSafeInteger(plan.maximumInvocations)
    || plan.maximumInvocations < 2 || plan.maximumInvocations > 512
    || !Array.isArray(plan.cases) || plan.cases.length < 1 || plan.cases.length > 32) {
    throw new Error("Invalid system study plan bounds");
  }
  const cases = plan.cases.map(raw => {
    const entry = fields(raw, ["caseId", "input"]);
    return { caseId: id(entry.caseId), input: jsonData(entry.input, 400_000) };
  });
  const caseIds = new Set(cases.map(entry => entry.caseId));
  if (caseIds.size !== cases.length) throw new Error("Duplicate system study case");
  const common = { systemId: id(plan.systemId), baselineBindingFingerprint, candidateBindingFingerprint,
    absoluteThreshold: releaseThreshold(plan.absoluteThreshold), maximumRegression: releaseThreshold(plan.maximumRegression),
    maximumInvocations: plan.maximumInvocations, cases };
  if (repeated) {
    const limits = RELEASE_RESOURCE_FIELDS.some(key => Object.hasOwn(plan, key)) ? readSystemReleaseResources(plan, common.systemId) : {};
    const calibration = Object.hasOwn(plan, "calibration") ? readSystemReleaseCalibrationPins(plan.calibration) : undefined;
    return { schema: "open-evals-system-study-plan-v4", ...common, ...(calibration ? { calibration } : {}), ...limits,
      repeatability: readSystemStudyRepeatability(plan.repeatability, caseIds) } as const;
  }
  if (calibrated) {
    const limits = RELEASE_RESOURCE_FIELDS.some(key => Object.hasOwn(plan, key)) ? readSystemReleaseResources(plan, common.systemId) : {};
    return { schema: "open-evals-system-study-plan-v3", ...common,
      calibration: readSystemReleaseCalibrationPins(plan.calibration), ...limits } as const;
  }
  return resources
    ? { schema: "open-evals-system-study-plan-v2", ...common, ...readSystemReleaseResources(plan, common.systemId) } as const
    : { schema: "open-evals-system-study-plan-v1", ...common } as const;
}

type SystemStudyPlan = ReturnType<typeof readSystemStudyPlan>;
type StudyBinding = { plan: SystemPlan; reference: SystemBindingReference };
type StudyRepeatability = ReturnType<typeof readSystemStudyRepeatability>[number];

export function systemStudyPlanFingerprint(plan: SystemStudyPlan) {
  return hash(plan);
}

function instrumentEvidence(plan: SystemPlan, checks: SystemCheck[]) {
  const nodes = new Set<string>();
  function select(source: CheckSource) {
    if (source.kind === "handoff") { nodes.add(source.from); nodes.add(source.to); }
    else if (source.kind !== "case_input") nodes.add(source.node);
  }
  for (const check of checks) {
    if (check.kind === "semantic") check.evidence.forEach(item => select(item.source));
    else if (check.kind === "parallel_overlap") check.nodes.forEach(node => nodes.add(node));
    else if (check.kind === "tool_count" || check.kind === "tool_sequence") nodes.add(check.node);
    else {
      select(check.source);
      if (check.kind === "same_value") select(check.reference);
    }
  }
  const nodeById = new Map(plan.nodes.map(node => [node.id, node]));
  return [...nodes].sort().map(nodeId => {
    const { output, toolEvidence } = nodeById.get(nodeId)!;
    return { nodeId, output, toolEvidence: toolEvidence ?? null };
  });
}

export function systemReleaseInstrument(plan: SystemPlan, reference: SystemBindingReference) {
  if (plan.schema === "open-evals-system-plan-v1" || !plan.checks.some(check => check.severity === "required")) {
    throw new Error("System release evidence requires at least one required check");
  }
  const semantic = plan.checks.some(check => check.kind === "semantic");
  return { schema: plan.schema, checks: plan.checks, evidence: instrumentEvidence(plan, plan.checks),
    ...(semantic ? reference.judgeSha256
      ? { judgeSha256: reference.judgeSha256 }
      : { driverSha256: reference.driverSha256 }
    : {}) };
}

export function systemStudyInvocationLimit(study: SystemStudyPlan, baseline: StudyBinding, candidate: StudyBinding) {
  const left = systemReleaseInstrument(baseline.plan, baseline.reference);
  const right = systemReleaseInstrument(candidate.plan, candidate.reference);
  if (!isDeepStrictEqual(left, right)) throw new Error("System release comparison instrument differs between bindings");
  if ("latencyLimits" in study && study.latencyLimits) {
    if (!isTimedSystemPlan(left.schema)) {
      throw new Error("System study latency limits require timed graph bindings");
    }
    if (study.latencyLimits.some(limit => limit.scope === "targets")
      && (!baseline.plan.nodes.length || !candidate.plan.nodes.length)) {
      throw new Error("System study target latency limits require live target nodes in both bindings");
    }
  }
  const invocations = study.cases.length * (baseline.plan.nodes.length + countSystemJudgments(baseline.plan)
    + candidate.plan.nodes.length + countSystemJudgments(candidate.plan))
    + (study.schema === "open-evals-system-study-plan-v4" ? study.repeatability.reduce((count, rule) => {
      const selection = rule.policy.selection;
      if (selection.kind === "node_output") {
        if (!candidate.plan.nodes.some(node => node.id === selection.nodeId)) throw new Error("Unknown candidate repeatability node");
      } else {
        const check = semanticChecks(candidate.plan).find(item => item.id === selection.checkId);
        if (!check || (selection.fallback && !check.fallbackJudge)
          || (selection.memberId && !check.council?.some(member => member.id === selection.memberId))) {
          throw new Error("Unknown candidate repeatability judge");
        }
      }
      return count + rule.policy.trials;
    }, 0) : 0);
  if (invocations > study.maximumInvocations) throw new Error("System study exceeds the approved invocation budget");
  return invocations;
}

export function completeReleaseEvidence(artifact: SystemArtifact): artifact is SystemArtifact & {
  run: SystemRunRecord & { evaluation: SystemEvaluation };
} {
  const { status, evaluation } = artifact.run;
  return status === "completed" && evaluation !== undefined &&
    !evaluation.checks.some(check => check.severity === "required" && check.status === "unavailable");
}

export function prepareSystemStudyRepeatability(rule: StudyRepeatability, candidate: SystemArtifact) {
  if (rule.caseId !== candidate.request.caseId) throw new Error("System study repeatability case mismatch");
  if (!completeReleaseEvidence(candidate)) return null;
  try {
    return prepareSystemRepeatability({ ...rule.policy, sourceFingerprint: candidate.fingerprint }, candidate);
  } catch {
    return null;
  }
}

function replayStudyRepeatability(study: SystemStudyPlan, candidates: SystemArtifact[], evidence: unknown,
  measuredCount?: number) {
  if (study.schema !== "open-evals-system-study-plan-v4") {
    if (evidence !== undefined) throw new Error("Unexpected system study repeatability");
    return undefined;
  }
  const rules = measuredCount === undefined ? study.repeatability : study.repeatability.slice(0, measuredCount);
  const supplied = fields(evidence, rules.map(rule => rule.id));
  const byCase = new Map(candidates.map(artifact => [artifact.request.caseId, artifact]));
  return Object.fromEntries(rules.map(rule => {
    const prepared = prepareSystemStudyRepeatability(rule, byCase.get(rule.caseId)!);
    if (!prepared) {
      if (supplied[rule.id] !== null) throw new Error("Unexpected repeatability measurement for an unavailable source");
      return [rule.id, null];
    }
    const record = replaySystemRepeatability(prepared, supplied[rule.id]);
    if (record.status !== "completed") throw new Error("System study repeatability requires completed trials");
    return [rule.id, record];
  }));
}

type StudySources = Record<ReleaseArm, SystemArtifact[]>;

function bindSystemStudySources(study: SystemStudyPlan, sources: StudySources, count: number) {
  if (count < 1 || count > study.cases.length || RELEASE_ARMS.some(arm => sources[arm].length !== count)) {
    throw new Error("System study case coverage mismatch");
  }
  const invocationLimit = systemStudyInvocationLimit(study, sources.baseline[0], sources.candidate[0]);
  const cases = study.cases.slice(0, count).map(({ caseId, input }, index) => {
    const inputHash = hash(input);
    const baseline = sources.baseline[index];
    const candidate = sources.candidate[index];
    for (const [artifact, binding] of [[baseline, study.baselineBindingFingerprint],
      [candidate, study.candidateBindingFingerprint]] as const) {
      if (artifact.reference.systemId !== study.systemId || artifact.reference.bindingFingerprint !== binding
        || artifact.request.caseId !== caseId || artifact.run.inputHash !== inputHash) {
        throw new Error("System study source differs from its sealed case");
      }
    }
    return { caseId, inputHash, baselineFingerprint: baseline.fingerprint, candidateFingerprint: candidate.fingerprint };
  });
  return { invocationLimit, cases };
}

export const systemStudyCheckpointSchema = "open-evals-system-study-checkpoint-v1";

export function collectSystemStudyCheckpoint(study: SystemStudyPlan, sources: StudySources, repeatabilityEvidence?: unknown) {
  const caseCount = sources.baseline.length;
  const { invocationLimit } = bindSystemStudySources(study, sources, caseCount);
  const runtime = sources.baseline[0].runtime;
  if (RELEASE_ARMS.some(arm => sources[arm].some(artifact => !isDeepStrictEqual(artifact.runtime, runtime)))) {
    throw new Error("System study checkpoint contains different worker identities");
  }
  const ruleCount = study.schema === "open-evals-system-study-plan-v4" ? study.repeatability.length : 0;
  const measuredCount = isObject(repeatabilityEvidence) ? Object.keys(repeatabilityEvidence).length : 0;
  const totalSteps = study.cases.length + ruleCount;
  const completedSteps = caseCount + measuredCount;
  if (completedSteps >= totalSteps || measuredCount > ruleCount || (measuredCount && caseCount !== study.cases.length)) {
    throw new Error("System study checkpoint is not an unfinished ordered prefix");
  }
  const repeatability = replayStudyRepeatability(study, sources.candidate, repeatabilityEvidence, measuredCount);
  const body = { schema: systemStudyCheckpointSchema, studyFingerprint: systemStudyPlanFingerprint(study),
    invocationLimit, completedSteps, totalSteps, sources, ...(repeatability ? { repeatability } : {}) };
  return { ...body, fingerprint: hash(body) };
}

export function replaySystemStudyCheckpoint(study: SystemStudyPlan, value: unknown, expectedFingerprint: unknown) {
  const archive = fields(value, ["schema", "studyFingerprint", "invocationLimit", "completedSteps", "totalSteps", "sources", "fingerprint"],
    ["repeatability"]);
  if (archive.schema !== systemStudyCheckpointSchema || archive.studyFingerprint !== systemStudyPlanFingerprint(study)
    || archive.fingerprint !== sha256(expectedFingerprint)) throw new Error("System study checkpoint pin mismatch");
  const { baseline, candidate } = fields(archive.sources, [...RELEASE_ARMS]);
  if (!Array.isArray(baseline) || !Array.isArray(candidate) || baseline.length !== candidate.length
    || !baseline.length || baseline.length > study.cases.length) throw new Error("System study checkpoint case coverage mismatch");
  const record = collectSystemStudyCheckpoint(study, { baseline: baseline.map(replaySystemArtifact),
    candidate: candidate.map(replaySystemArtifact) }, archive.repeatability);
  if (!isDeepStrictEqual(record, archive)) throw new Error("System study checkpoint differs from replay");
  return record;
}

export function verifySystemStudyCheckpoint(value: unknown) {
  const request = fields(jsonData(value, SYSTEM_RELEASE_INPUT_BYTES, RELEASE_ENVELOPE_DEPTH),
    ["plan", "expectedStudyFingerprint", "record", "expectedFingerprint"]);
  const study = readSystemStudyPlan(request.plan);
  if (systemStudyPlanFingerprint(study) !== sha256(request.expectedStudyFingerprint)) throw new Error("System study pin mismatch");
  const { studyFingerprint, fingerprint, invocationLimit, completedSteps, totalSteps } =
    replaySystemStudyCheckpoint(study, request.record, request.expectedFingerprint);
  return { verified: true, studyFingerprint, fingerprint, invocationLimit, completedSteps, totalSteps };
}

export function collectSystemStudy(study: SystemStudyPlan, sources: StudySources, repeatabilityEvidence?: unknown) {
  const { invocationLimit, cases } = bindSystemStudySources(study, sources, study.cases.length);
  const repeatability = replayStudyRepeatability(study, sources.candidate, repeatabilityEvidence);
  const { schema: _schema, maximumInvocations: _maximumInvocations, cases: _studyCases,
    repeatability: _requirements, ...policy } = { repeatability: undefined, ...study };
  const schema = RELEASE_RESOURCE_FIELDS.some(key => Object.hasOwn(policy, key)) ? "open-evals-system-release-plan-v4"
    : "calibration" in policy ? "open-evals-system-release-plan-v2" : "open-evals-system-release-plan-v1";
  const plan = readSystemReleasePlan({ ...policy, cases, schema });
  const readyForComparison = RELEASE_ARMS.every(arm => sources[arm].every(completeReleaseEvidence));
  const body = { schema: repeatability ? "open-evals-system-study-v2" : "open-evals-system-study-v1",
    study, studyFingerprint: systemStudyPlanFingerprint(study),
    invocationLimit, readyForComparison, plan, sources, ...(repeatability ? { repeatability } : {}) } as const;
  return { ...body, fingerprint: hash(body) };
}

export function replaySystemStudy(value: unknown, expectedStudyFingerprint: unknown) {
  const archive = fields(value, ["schema", "study", "studyFingerprint", "invocationLimit", "readyForComparison",
    "plan", "sources", "fingerprint"], ["repeatability"]);
  const study = readSystemStudyPlan(archive.study);
  const studyFingerprint = systemStudyPlanFingerprint(study);
  if (sha256(expectedStudyFingerprint) !== studyFingerprint) throw new Error("System study pin mismatch");
  const sources = fields(archive.sources, [...RELEASE_ARMS]);
  function replay(arm: ReleaseArm) {
    const artifacts = sources[arm];
    if (!Array.isArray(artifacts) || artifacts.length !== study.cases.length) throw new Error("System study case coverage mismatch");
    return artifacts.map(replaySystemArtifact);
  }
  const record = collectSystemStudy(study, { baseline: replay("baseline"), candidate: replay("candidate") }, archive.repeatability);
  if (!isDeepStrictEqual(archive, record)) throw new Error("System study differs from replay");
  return record;
}

export function verifySystemStudy(value: unknown) {
  const request = fields(jsonData(value, SYSTEM_RELEASE_INPUT_BYTES, RELEASE_ENVELOPE_DEPTH), ["record", "expectedStudyFingerprint"]);
  const { studyFingerprint, fingerprint, readyForComparison } = replaySystemStudy(request.record, request.expectedStudyFingerprint);
  return { verified: true, studyFingerprint, fingerprint, readyForComparison };
}

function releaseCases(plan: SystemReleasePlan, value: unknown, arm: ReleaseArm) {
  const binding = arm === "baseline" ? plan.baselineBindingFingerprint : plan.candidateBindingFingerprint;
  const manifest = new Map(plan.cases.map(entry => [entry.caseId, entry]));
  if (!Array.isArray(value) || value.length !== manifest.size) throw new Error("System release case coverage mismatch");
  const cases = new Map<string, { artifact: SystemArtifact; evaluation: SystemEvaluation }>();
  for (const raw of value) {
    const artifact = replaySystemArtifact(raw);
    const { caseId } = artifact.request;
    const approved = manifest.get(caseId);
    if (!approved || cases.has(caseId) || artifact.reference.systemId !== plan.systemId || artifact.reference.bindingFingerprint !== binding
      || artifact.fingerprint !== approved[arm === "baseline" ? "baselineFingerprint" : "candidateFingerprint"]
      || artifact.run.inputHash !== approved.inputHash) throw new Error("System release artifact does not match the approved case");
    if (!completeReleaseEvidence(artifact)) {
      throw new Error("System release requires complete required-check evidence");
    }
    cases.set(caseId, { artifact, evaluation: artifact.run.evaluation });
  }
  return cases;
}

function compareReleaseCase(before: SystemEvaluation, after: SystemEvaluation, caseId: string) {
  return { caseId, baselinePassed: before.passed, candidatePassed: after.passed,
    checks: before.checks.map(({ id, kind, severity, status }, index) => ({
      id, kind, severity, baseline: status, candidate: after.checks[index].status,
    })) };
}

type VerifyCalibration = (raw: string) => Promise<unknown>;
type GraphReviewEvidence = { input: null; output: JudgeRequest["evidence"]; rubric: string };
type SystemCalibrationExclusions = { caseIds: ReadonlySet<string>; sourcePins: ReadonlySet<string>;
  evidencePins?: ReadonlySet<string>; artifacts?: readonly SystemArtifact[] };
type ReleaseCalibrationStage = { kind: "member"; memberId: string } | { kind: "primary" | "adjudicator" | "fallback" };
export type SystemReleaseCalibrationPin = { checkId: string; qualificationFingerprint: string; stage?: ReleaseCalibrationStage };

export function readSystemCalibrationStage(value: unknown): ReleaseCalibrationStage {
  if (isObject(value) && value.kind === "member") {
    return { kind: "member", memberId: id(fields(value, ["kind", "memberId"]).memberId) };
  }
  const { kind } = fields(value, ["kind"]);
  if (kind === "primary" || kind === "adjudicator" || kind === "fallback") return { kind };
  throw new Error("Unsupported system release calibration stage");
}

function calibrationPin(entry: Record<string, unknown>): SystemReleaseCalibrationPin {
  return { checkId: id(entry.checkId), qualificationFingerprint: sha256(entry.qualificationFingerprint),
    ...(Object.hasOwn(entry, "stage") ? { stage: readSystemCalibrationStage(entry.stage) } : {}) };
}

const calibrationTargetKey = ({ checkId, stage }: SystemReleaseCalibrationPin) => JSON.stringify([checkId, stage ?? null]);
const releaseCalibrationEvidenceKey = (pin: SystemReleaseCalibrationPin) => pin.stage ? pin.qualificationFingerprint : pin.checkId;

export function readSystemSuiteCalibrationPins(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) throw new Error("Invalid system suite calibration pins");
  const checks = new Set<string>();
  return value.map(raw => {
    const entry = fields(raw, ["systemId", "checkId", "qualificationFingerprint"], ["stage"]);
    const pin = { systemId: id(entry.systemId), ...calibrationPin(entry) };
    const key = JSON.stringify([pin.systemId, calibrationTargetKey(pin)]);
    if (checks.has(key)) throw new Error("Duplicate system suite calibration check");
    checks.add(key);
    return pin;
  });
}

export function readSystemSuiteCalibrationSources(pins: SystemReleaseCalibrationPin[] | undefined, value: unknown) {
  if (value === undefined) return undefined;
  if (!pins) throw new Error("Unexpected system suite calibration");
  return fields(value, [], [...new Set(pins.map(pin => pin.qualificationFingerprint))]);
}

export async function verifySystemReleaseCalibration(pin: SystemReleaseCalibrationPin, left: StudyBinding, right: StudyBinding,
  raw: unknown, excluded: SystemCalibrationExclusions,
  verify?: VerifyCalibration) {
  const { qualificationFingerprint } = pin;
  const instrument = releaseCalibrationInstrument(left, pin);
  if (!isDeepStrictEqual(instrument, releaseCalibrationInstrument(right, pin))) {
    throw new Error("System release calibration instrument differs between arms");
  }
  const evidence = raw !== undefined && excluded.artifacts
    ? graphReleaseReviewEvidence(excluded.artifacts, left.reference.systemId, pin.checkId) : undefined;
  return replayPinnedJudgeQualification(qualificationFingerprint, instrument, raw, excluded, verify, evidence);
}

export async function replayPinnedJudgeQualification(qualificationFingerprint: string,
  instrument: { provider: string; model: string; prompt_sha256: string }, raw: unknown,
  excluded: Pick<SystemCalibrationExclusions, "caseIds" | "sourcePins" | "evidencePins">,
  verify?: VerifyCalibration, observed: readonly GraphReviewEvidence[] = []) {
  if (raw === undefined) return "missing";
  if (typeof raw !== "string" || Buffer.byteLength(raw) > 4 * 1024 * 1024 || !verify) {
    throw new Error("Invalid system release calibration evidence");
  }
  const record = JSON.parse(raw);
  const fitPlan = record?.fit?.plan;
  if (record?.schema !== "open-evals-judge-calibration-qualification-v2" || record.fingerprint !== qualificationFingerprint
    || !isDeepStrictEqual(instrument, fitPlan?.instrument) || record.fit?.threshold !== 0.5
    || !isDeepStrictEqual(fitPlan?.policy?.thresholds, [0.5]) || !Array.isArray(fitPlan?.calibration_rows)
    || !Array.isArray(record.holdout_rows) || [...fitPlan.calibration_rows, ...record.holdout_rows]
      .some(row => excluded.caseIds.has(row?.id) || excluded.sourcePins.has(row?.source_sha256) ||
        excluded.evidencePins?.has(row?.evidence_sha256))) {
    throw new Error("System release qualification does not match the pinned policy or overlaps the release cases");
  }
  const receipt = fields(await verify(raw), ["verified", "fingerprint", "decision"]);
  if (receipt.verified !== true || receipt.fingerprint !== qualificationFingerprint || receipt.decision !== record.decision
    || !["pass", "fail", "inconclusive"].includes(record.decision)) throw new Error("Invalid system qualification replay receipt");
  if (observed.length) {
    const pins = [...new Set([...fitPlan.calibration_rows, ...record.holdout_rows].map(row => sha256(row.evidence_sha256)))];
    for (let offset = 0; offset < observed.length; offset += 16) {
      const batch = observed.slice(offset, offset + 16);
      const overlap = fields(await verify(JSON.stringify({
        schema: "open-evals-calibration-evidence-disjointness-v1",
        qualification_evidence_sha256: pins,
        release_evidence: batch,
      })), ["verified", "observed_count"]);
      if (overlap.verified !== true || overlap.observed_count !== batch.length) {
        throw new Error("Invalid calibration evidence disjointness receipt");
      }
    }
  }
  return record.decision as "pass" | "fail" | "inconclusive";
}

async function evaluateReleaseCalibration(pins: SystemReleaseCalibrationPin[] | undefined, left: StudyBinding, right: StudyBinding,
  supplied: unknown, excluded: Parameters<typeof verifySystemReleaseCalibration>[4], verify?: VerifyCalibration) {
  if (!pins) {
    if (supplied !== undefined) throw new Error("Unexpected system release calibration");
    return undefined;
  }
  const evidence = supplied === undefined ? {} : fields(supplied, [], pins.map(releaseCalibrationEvidenceKey));
  const results = [];
  for (const requirement of pins) {
    const key = releaseCalibrationEvidenceKey(requirement);
    const raw = Object.hasOwn(evidence, key) ? evidence[key] : undefined;
    const decision = await verifySystemReleaseCalibration(requirement, left, right, raw, excluded, verify);
    results.push({ ...requirement, decision });
  }
  return results;
}

function releaseCalibration(plan: SystemReleasePlan, left: StudyBinding, right: StudyBinding, supplied: unknown,
  verify?: VerifyCalibration, artifacts?: readonly SystemArtifact[]) {
  return evaluateReleaseCalibration("calibration" in plan ? plan.calibration : undefined, left, right, supplied, {
    caseIds: new Set(plan.cases.map(entry => entry.caseId)),
    sourcePins: new Set(plan.cases.flatMap(entry => [entry.baselineFingerprint, entry.candidateFingerprint])),
    artifacts,
  }, verify);
}

export function verifySystemStudyCalibration(study: SystemStudyPlan, left: StudyBinding, right: StudyBinding,
  supplied: unknown, verify: VerifyCalibration) {
  return evaluateReleaseCalibration("calibration" in study ? study.calibration : undefined, left, right, supplied, {
    caseIds: new Set(study.cases.map(entry => entry.caseId)), sourcePins: new Set(),
  }, verify);
}

async function buildSystemReleaseComparison(plan: SystemReleasePlan, raw: unknown, supplied?: unknown, verify?: VerifyCalibration) {
  const repeatabilityPins = "repeatability" in plan ? plan.repeatability : undefined;
  const sources = fields(raw, [...RELEASE_ARMS], repeatabilityPins ? ["repeatability"] : []);
  const baseline = releaseCases(plan, sources.baseline, "baseline");
  const candidate = releaseCases(plan, sources.candidate, "candidate");
  const first = plan.cases[0].caseId;
  const left = baseline.get(first)!.artifact;
  const right = candidate.get(first)!.artifact;
  // Each arm has one binding. A combined driver remains the instrument for
  // older semantic runs, while a separate judge has its own runtime pin.
  const instrument = systemReleaseInstrument(left.plan, left.reference);
  if (!isDeepStrictEqual(instrument, systemReleaseInstrument(right.plan, right.reference))) {
    throw new Error("System release comparison instrument differs between bindings");
  }
  const cases = plan.cases.map(({ caseId }) => compareReleaseCase(baseline.get(caseId)!.evaluation, candidate.get(caseId)!.evaluation, caseId));
  const baselinePassed = cases.filter(entry => entry.baselinePassed).length;
  const candidatePassed = cases.filter(entry => entry.candidatePassed).length;
  const baselinePassRate = baselinePassed / cases.length * 100;
  const candidatePassRate = candidatePassed / cases.length * 100;
  const delta = (candidatePassed - baselinePassed) / cases.length * 100;
  const requiredRegressions = cases.flatMap(({ caseId, checks }) => checks
    .filter(check => check.severity === "required" && check.baseline === "passed" && check.candidate === "failed")
    .map(({ id }) => ({ caseId, checkId: id })));
  const reasons = [];
  if (candidatePassRate < plan.absoluteThreshold) reasons.push("absolute_threshold_failed");
  if (delta < -plan.maximumRegression) reasons.push("maximum_regression_exceeded");
  if (requiredRegressions.length) reasons.push("required_check_regression");
  const calibration = await releaseCalibration(plan, left, right, supplied, verify,
    "calibration" in plan && plan.calibration ? [...baseline.values(), ...candidate.values()].map(entry => entry.artifact) : undefined);
  if (calibration?.some(check => check.decision !== "pass")) reasons.push("required_calibration_not_passed");
  let repeatability;
  if (repeatabilityPins) {
    const evidence = Object.hasOwn(sources, "repeatability")
      ? fields(sources.repeatability, [], repeatabilityPins.map(pin => pin.planFingerprint)) : {};
    repeatability = repeatabilityPins.map(pin => {
      if (!Object.hasOwn(evidence, pin.planFingerprint)) return { ...pin, decision: "missing" as const };
      const { stable } = verifyPinnedSystemRepeatability(candidate.get(pin.caseId)!.artifact,
        evidence[pin.planFingerprint], pin.planFingerprint, pin.recordFingerprint);
      return { ...pin, decision: stable ? "pass" as const : "fail" as const };
    });
    if (repeatability.some(check => check.decision !== "pass")) reasons.push("required_repeatability_not_passed");
  }
  const resources = plan.schema === "open-evals-system-release-plan-v4";
  let tokenUsage, estimatedCost, latency;
  if (resources) {
    const before = plan.cases.map(({ caseId }) => baseline.get(caseId)!.artifact);
    const after = plan.cases.map(({ caseId }) => candidate.get(caseId)!.artifact);
    if (plan.tokenLimits) {
      tokenUsage = compareSystemSuiteTokenUsage(plan.tokenLimits, before, after);
      reasons.push(...systemSuiteTokenUsageReasons(tokenUsage));
    }
    if (plan.costPolicy) {
      estimatedCost = compareSystemSuiteCost(plan.costPolicy, before, after);
      reasons.push(...systemSuiteCostReasons(estimatedCost));
    }
    if (plan.latencyLimits) {
      latency = compareSystemSuiteLatency(plan.latencyLimits, before, after);
      reasons.push(...systemSuiteLatencyReasons(latency));
    }
  }
  const body = {
    schema: resources ? "open-evals-system-release-comparison-v4"
      : repeatabilityPins ? "open-evals-system-release-comparison-v3"
      : calibration ? "open-evals-system-release-comparison-v2" : "open-evals-system-release-comparison-v1",
    plan, planFingerprint: hash(plan),
    instrumentFingerprint: hash(instrument),
    decision: reasons.length ? "fail" : "pass",
    ...(calibration ? { calibration } : {}),
    ...(repeatability ? { repeatability } : {}),
    ...(tokenUsage ? { tokenUsage } : {}),
    ...(estimatedCost ? { estimatedCost } : {}),
    ...(latency ? { latency } : {}),
    report: { baselinePassed, candidatePassed, baselinePassRate, candidatePassRate, delta, requiredRegressions, reasons, cases },
  } as const;
  return { ...body, fingerprint: hash(body) };
}

export function compareSystemRelease(value: unknown, verify?: VerifyCalibration) {
  const request = fields(jsonData(value, SYSTEM_RELEASE_INPUT_BYTES, RELEASE_ENVELOPE_DEPTH), ["plan", "sources"], ["calibration"]);
  return buildSystemReleaseComparison(readSystemReleasePlan(request.plan), request.sources, request.calibration, verify);
}

export async function verifySystemRelease(value: unknown, verify?: VerifyCalibration) {
  const request = fields(jsonData(value, SYSTEM_RELEASE_INPUT_BYTES, RELEASE_ENVELOPE_DEPTH), ["record", "sources", "expectedPlanFingerprint"],
    ["calibration"]);
  const record = fields(request.record, ["schema", "plan", "planFingerprint", "instrumentFingerprint", "decision", "report", "fingerprint"],
    ["calibration", "repeatability", "tokenUsage", "estimatedCost", "latency"]);
  const plan = readSystemReleasePlan(record.plan);
  const planFingerprint = hash(plan);
  if (record.planFingerprint !== planFingerprint
    || sha256(request.expectedPlanFingerprint) !== planFingerprint) throw new Error("System release plan pin mismatch");
  const replayed = await buildSystemReleaseComparison(plan, request.sources, request.calibration, verify);
  if (!isDeepStrictEqual(record, replayed)) throw new Error("System release comparison differs from replay");
  return { verified: true, planFingerprint, fingerprint: replayed.fingerprint, decision: replayed.decision };
}

async function buildSystemStudyRelease(archive: unknown, expectedStudyFingerprint: unknown, expectedRecordFingerprint: unknown,
  supplied: unknown, verify?: VerifyCalibration) {
  const study = replaySystemStudy(archive, expectedStudyFingerprint);
  if (study.fingerprint !== sha256(expectedRecordFingerprint)) throw new Error("System study record pin mismatch");
  const comparison = study.readyForComparison
    ? await buildSystemReleaseComparison(study.plan, study.sources, supplied, verify) : null;
  const calibration = comparison ? comparison.calibration
    : await releaseCalibration(study.plan, study.sources.baseline[0], study.sources.candidate[0], supplied, verify,
      [...study.sources.baseline, ...study.sources.candidate]);
  const repeatability = study.study.schema === "open-evals-system-study-plan-v4" ? study.study.repeatability.map(({ id, caseId }) => {
    const record = study.repeatability?.[id];
    return { id, caseId, decision: record ? record.decision === "stable" ? "pass" : "fail" : "unavailable",
      ...(record ? { planFingerprint: record.planFingerprint, recordFingerprint: record.fingerprint } : {}) };
  }) : undefined;
  const repeatabilityFailed = repeatability?.some(item => item.decision !== "pass") ?? false;
  const version = study.study.schema.replace("-plan-", "-release-");
  const reasons = comparison?.report.reasons ?? ["required_check_evidence_unavailable",
    ...(calibration?.some(item => item.decision !== "pass") ? ["required_calibration_not_passed"] : [])];
  const body = {
    schema: version,
    systemId: study.study.systemId,
    planFingerprint: study.studyFingerprint,
    studyRecordFingerprint: study.fingerprint,
    decision: repeatabilityFailed ? "fail" : comparison?.decision ?? "fail",
    comparisonFingerprint: comparison?.fingerprint ?? null,
    unavailableCases: {
      baseline: study.sources.baseline.filter(source => !completeReleaseEvidence(source)).length,
      candidate: study.sources.candidate.filter(source => !completeReleaseEvidence(source)).length,
    },
    ...(version !== "open-evals-system-study-release-v1" ? { reasons: [
      ...reasons, ...(repeatabilityFailed ? ["required_repeatability_not_passed"] : []),
    ] } : {}),
    ...(calibration ? { calibration } : {}),
    ...(repeatability ? { repeatability } : {}),
  } as const;
  return { ...body, fingerprint: hash(body) };
}

export function createSystemStudyRelease(value: unknown, verify?: VerifyCalibration) {
  const request = fields(jsonData(value, SYSTEM_RELEASE_INPUT_BYTES, RELEASE_ENVELOPE_DEPTH),
    ["record", "expectedStudyFingerprint", "expectedRecordFingerprint"], ["calibration"]);
  return buildSystemStudyRelease(request.record, request.expectedStudyFingerprint, request.expectedRecordFingerprint, request.calibration, verify);
}

export async function verifySystemStudyRelease(value: unknown, verify?: VerifyCalibration) {
  const request = fields(jsonData(value, SYSTEM_RELEASE_INPUT_BYTES, RELEASE_ENVELOPE_DEPTH),
    ["record", "sources", "expectedPlanFingerprint"], ["calibration"]);
  const { study } = fields(request.sources, ["study"]);
  const report = fields(request.record, ["schema", "systemId", "planFingerprint", "studyRecordFingerprint",
    "decision", "comparisonFingerprint", "unavailableCases", "fingerprint"], ["reasons", "calibration", "repeatability"]);
  const replayed = await buildSystemStudyRelease(study, request.expectedPlanFingerprint, report.studyRecordFingerprint, request.calibration, verify);
  if (!isDeepStrictEqual(report, replayed)) throw new Error("System study release differs from replay");
  return { verified: true, planFingerprint: replayed.planFingerprint, fingerprint: replayed.fingerprint, decision: replayed.decision };
}

type CalibrationTarget = { memberId: string | null; fallback?: true; cascade?: true; policy?: true; stage?: ReleaseCalibrationStage };

function policyCalibrationTarget(check: ScopedCheck): CalibrationTarget {
  return check.fallbackJudge ? { memberId: null, cascade: true } : { memberId: null, policy: true };
}

function calibrationStageTarget(check: ScopedCheck, stage: ReleaseCalibrationStage) {
  const judge = stage.kind === "member" ? check.council?.find(member => member.id === stage.memberId)
    : stage.kind === "fallback" ? check.fallbackJudge
    : (stage.kind === "adjudicator") === Boolean(check.council) ? check.judge : undefined;
  if (!judge) throw new Error("System calibration stage is not declared by the check");
  const target: CalibrationTarget = { memberId: stage.kind === "member" ? stage.memberId : null,
    ...(stage.kind === "fallback" ? { fallback: true as const } : {}), stage };
  return { judge, target };
}

function releaseCalibrationInstrument(binding: StudyBinding, { checkId, stage }: SystemReleaseCalibrationPin) {
  const check = semanticChecks(binding.plan).find(item => item.id === checkId && item.severity === "required");
  if (!check) throw new Error("System release calibration requires a required semantic check");
  const { judge, target } = stage ? calibrationStageTarget(check, stage)
    : { judge: check.judge, target: policyCalibrationTarget(check) };
  return systemCalibrationInstrument(binding, check, judge, target);
}

function systemCalibrationInstrument(artifact: StudyBinding, check: ScopedCheck, judge: JudgeIdentity, target: CalibrationTarget) {
  const policy = target.cascade || target.policy;
  return { provider: policy ? "open-evals" : judge.provider,
    model: target.cascade ? "decisions-fallback" : target.policy ? "system-check" : judge.model,
    prompt_sha256: hash(artifact.reference.judgeSha256
      ? { judgeSha256: artifact.reference.judgeSha256, schema: artifact.plan.schema,
        check, evidence: instrumentEvidence(artifact.plan, [check]), ...target }
      : { binding: artifact.reference.bindingFingerprint, checkId: check.id, ...target }) };
}

function graphReviewEvidence(request: JudgeRequest): GraphReviewEvidence {
  return { input: null, output: request.evidence, rubric: request.rubric };
}

function graphReleaseReviewEvidence(artifacts: readonly SystemArtifact[], systemId: string, checkId: string) {
  return artifacts.flatMap(artifact => {
    if (artifact.reference.systemId !== systemId) return [];
    const check = semanticChecks(artifact.plan).find(item => item.id === checkId);
    if (!check) throw new Error("System release artifact is missing its calibration check");
    const { request } = judgeEvidence(check, graphEvidence(artifact.run.events, artifact.request.input).readSource, artifact.plan.schema);
    return request ? [graphReviewEvidence(request)] : [];
  });
}

/** Project original graph evidence and the observed judgment for independent review. */
export function projectSystemCalibrationCase(value: unknown, selection: {
  fingerprint: string; checkId: string; group: string; memberId?: string;
  fallback?: true; cascade?: true; policy?: true; stage?: unknown;
}) {
  const artifact = replaySystemArtifact(value);
  if (artifact.fingerprint !== sha256(selection.fingerprint)) throw new Error("System artifact differs from the retained fingerprint");
  const checkId = id(selection.checkId);
  const group = id(selection.group);
  const check = semanticChecks(artifact.plan).find(item => item.id === checkId);
  if (!check) throw new Error("A calibration case requires a semantic check");
  const stage = selection.stage === undefined ? undefined : readSystemCalibrationStage(selection.stage);
  const selectedStage = stage ? calibrationStageTarget(check, stage) : undefined;
  const memberId = selectedStage ? selectedStage.target.memberId : selection.memberId === undefined ? null : id(selection.memberId);
  const fallback = selectedStage?.target.fallback === true || selection.fallback === true;
  const cascade = selection.cascade === true;
  const policy = selection.policy === true;
  if ((selection.fallback !== undefined && selection.fallback !== true) || (selection.cascade !== undefined && !cascade) ||
      (selection.policy !== undefined && !policy) || ((fallback || cascade) && !check.fallbackJudge) ||
      [selection.fallback, cascade, policy, selection.memberId !== undefined, stage].filter(Boolean).length > 1) {
    throw new Error("Select a single declared calibration target");
  }
  const judge: JudgeIdentity | undefined = selectedStage?.judge ?? (fallback ? check.fallbackJudge
    : memberId === null ? check.judge : check.council?.find(member => member.id === memberId));
  if (!judge) throw new Error("Unknown council member for this calibration case");
  const { request } = judgeEvidence(check, graphEvidence(artifact.run.events, artifact.request.input).readSource, artifact.plan.schema);
  if (!request) throw new Error("Original scoped evidence is unavailable for review");
  const judgment = artifact.run.judgments?.find(item => item.checkId === checkId);
  const escalation = judgment && "fallback" in judgment ? judgment.fallback : undefined;
  const observed = fallback ? (escalation ? judgment : undefined)
    : memberId === null ? judgment : judgment && "council" in judgment
      ? judgment.council?.votes.find(vote => vote.memberId === memberId) : undefined;
  const receipt = memberId === null && !fallback && !cascade && !policy && escalation ? escalation.primaryReceipt
    : observed && "receipt" in observed ? observed.receipt : undefined;
  const decision = receipt?.decision;
  let score: number | null = null;
  if (cascade || policy) {
    const status = artifact.run.evaluation?.checks.find(result => result.id === checkId)?.status;
    if (status === "passed" || status === "failed") score = status === "passed" ? 1 : 0;
  } else if (stage) {
    const escalatedPrimary = memberId === null && !fallback && escalation !== undefined;
    if (!escalatedPrimary && observed?.status === "scored") score = Number(observed.receipt.score >= check.minimumScore);
  } else if (decision && "passProbability" in decision && judge.minimumConfidence !== undefined) {
    const selected = request.evidence.find(item => item.id === decision.selectedEvidenceId);
    const supported = selected && (typeof selected.value !== "string" || Boolean(selected.value.trim()));
    if (supported && decision.evidenceConfidence >= judge.minimumConfidence) score = decision.passProbability;
  } else if (receipt && "score" in receipt) {
    score = receipt.score / 100;
  }
  const target = selectedStage?.target ?? (cascade || policy
    ? policyCalibrationTarget(check) : { memberId, ...(fallback ? { fallback: true as const } : {}) });
  return {
    schema: "open-evals-system-calibration-case-v1",
    id: artifact.request.caseId,
    group,
    source_sha256: artifact.fingerprint,
    instrument: systemCalibrationInstrument(artifact, check, judge, target),
    evidence: graphReviewEvidence(request),
    observation: receipt ? {
      request_id: `receipt:${hash([receipt.provider, receipt.requestId])}`,
      score,
    } : null,
  };
}
