import { stableHash } from "./hash.ts";
import { replaySystemArtifact } from "./system-run.ts";
import type { JsonValue } from "./types";

export class SystemSpanInputError extends Error {}

function exact(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new SystemSpanInputError("system_span_input_invalid");
  }
  return value as Record<string, unknown>;
}

/** Project captured tool events from verified graph artifacts without invoking a node. */
export function projectSystemSpanInputs(value: unknown) {
  const { schema, nodeId, sources } = exact(value, ["schema", "nodeId", "sources"]);
  if (schema !== "open-evals-system-span-inputs-request-v1" || typeof nodeId !== "string"
    || !Array.isArray(sources) || !sources.length || sources.length > 100) {
    throw new SystemSpanInputError("system_span_input_invalid");
  }
  let binding: { systemId: string; bindingFingerprint: string } | undefined;
  const cases = new Set<string>();
  const outputs = sources.map(raw => {
    const { artifact, expectedFingerprint } = exact(raw, ["artifact", "expectedFingerprint"]);
    if (typeof expectedFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(expectedFingerprint)) {
      throw new SystemSpanInputError("system_span_source_pin_invalid");
    }
    const source = replaySystemArtifact(artifact);
    if (source.fingerprint !== expectedFingerprint) {
      throw new SystemSpanInputError("system_span_source_pin_mismatch");
    }
    const { caseId, systemId, bindingFingerprint } = source.request;
    binding ??= { systemId, bindingFingerprint };
    if (binding.systemId !== systemId || binding.bindingFingerprint !== bindingFingerprint) {
      throw new SystemSpanInputError("system_span_source_binding_changed");
    }
    if (cases.has(caseId)) throw new SystemSpanInputError("system_span_source_duplicate_case");
    cases.add(caseId);
    const node = source.plan.nodes.find(node => node.id === nodeId);
    const event = source.run.events.find(event => event.nodeId === nodeId && event.type === "completed");
    if (source.run.status !== "completed" || !node || event?.type !== "completed" || !event.receipt.toolTrace?.complete) {
      throw new SystemSpanInputError("system_span_complete_trace_required");
    }
    const labels = { trace_id: expectedFingerprint, phase: nodeId, ...(node.kind === "agent" ? { agent_id: nodeId } : {}) };
    const trace: JsonValue[] = [
      { id: "node", type: "node_capture", ...labels },
      ...event.receipt.toolTrace.calls.map(call => ({
        id: "tool:" + call.id, type: "tool_call", parent_id: "node", name: call.tool, ...labels,
        arguments: Object.fromEntries(call.arguments.map(({ path, value }) => [JSON.stringify(path), { value }])),
      })),
    ];
    return { rowId: caseId, output: null, trace };
  }).sort((left, right) => left.rowId < right.rowId ? -1 : left.rowId === right.rowId ? 0 : 1);
  const body = { schema: "open-evals-system-span-inputs-v1", ...binding!, nodeId, outputs };
  return { ...body, fingerprint: stableHash(body, 64) };
}
