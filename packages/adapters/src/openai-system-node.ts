import type { JsonValue, SystemNodeCall } from "@open-evals/core";
import { parseJsonWithUniqueKeys } from "@open-evals/core/strict-json";
import { projectSystemToolTrace } from "@open-evals/core/system-run";
import { createOpenAIAgentsRuntime, type OpenAIAgentsOptions } from "@open-evals/adapters/openai-agents";

export interface OpenAIAgentsNodeTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(input: unknown, options: { signal: AbortSignal }): JsonValue | Promise<JsonValue>;
}

type Invocation = { toolCall?: { callId?: string; arguments?: string }; signal?: AbortSignal };

const toolName = /^[A-Za-z0-9_-]{1,64}$/;
const callIdentity = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;

export function openAIAgentsSystemNode({ toolsByNode = {}, maxAgentTurns = 4, ...options }: OpenAIAgentsOptions & {
  toolsByNode?: Readonly<Record<string, readonly OpenAIAgentsNodeTool[]>>;
  maxAgentTurns?: number;
}): SystemNodeCall {
  if (!Number.isSafeInteger(maxAgentTurns) || maxAgentTurns < 1 || maxAgentTurns > 8) {
    throw new Error("Set an agent turn limit between 1 and 8");
  }
  const { run, tool } = createOpenAIAgentsRuntime(options);
  const registrations = new Map(Object.entries(toolsByNode).map(([id, definitions]) => {
    const list = definitions.map(definition => {
      if (!toolName.test(definition.name) || !definition.description?.trim() ||
          definition.parameters?.type !== "object" || typeof definition.execute !== "function") {
        throw new Error("Register named function tools with object parameters");
      }
      return { ...definition, parameters: structuredClone(definition.parameters) };
    });
    if (new Set(list.map(definition => definition.name)).size !== list.length) {
      throw new Error("Duplicate OpenAI Agents tool in node registration");
    }
    return [id, list] as const;
  }));

  return async ({ node, evidence, signal }) => {
    if (node.adapter !== options.adapter || node.provider !== "openai") {
      throw new Error("OpenAI Agents node identity mismatch");
    }
    signal.throwIfAborted();
    const definitions = registrations.get(node.id) ?? [];
    if (node.kind === "llm" && definitions.length) throw new Error("LLM nodes cannot register agent tools");
    const calls: { id: string; tool: string; arguments: unknown }[] = [];
    const seen = new Set<string>();
    const tools = definitions.map(({ name, description, parameters, execute }) => tool({
      name, description, parameters, strict: true, errorFunction: null,
      async execute(_parsed: unknown, _context: unknown, details?: Invocation) {
        const active = details?.signal ? AbortSignal.any([signal, details.signal]) : signal;
        active.throwIfAborted();
        const id = details?.toolCall?.callId;
        const args = details?.toolCall?.arguments;
        if (!id || !callIdentity.test(id) || seen.has(id) || seen.size >= 64 ||
            typeof args !== "string" || Buffer.byteLength(args) > 32_000) {
          throw new Error("OpenAI Agents tool call lacks bounded identity or arguments");
        }
        const input = parseJsonWithUniqueKeys(args);
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          throw new Error("OpenAI Agents tool arguments must be an object");
        }
        seen.add(id);
        if (node.toolEvidence) calls.push({ id, tool: name, arguments: structuredClone(input) });
        const result = await execute(input, { signal: active });
        active.throwIfAborted();
        if (Buffer.byteLength(JSON.stringify(result)) > 64_000) {
          throw new Error("OpenAI Agents tool result exceeds its transport limit");
        }
        return result;
      },
    }));
    const plain = node.output.type === "string";
    const { output, requestId, usage } = await run({
      model: node.model, input: JSON.stringify(evidence), signal,
      maxTurns: node.kind === "llm" ? 1 : maxAgentTurns,
      agent: { name: node.id, tools, instructions: node.instructions + (plain ? "" :
        "\n\nReturn only JSON for this output contract: " + JSON.stringify(node.output)) },
    });
    if (typeof output !== "string") throw new Error("OpenAI Agents node did not return a final output");
    return { adapter: node.adapter, provider: node.provider, model: node.model, requestId, usage,
      output: (plain ? output : parseJsonWithUniqueKeys(output)) as JsonValue,
      ...(node.toolEvidence ? { toolTrace: projectSystemToolTrace(node, { complete: true, calls }) } : {}),
    };
  };
}
