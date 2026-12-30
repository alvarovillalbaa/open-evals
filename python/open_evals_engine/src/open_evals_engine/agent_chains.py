"""Run ordered agent chains with a caller-supplied invoker or archived replies."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Protocol

from .artifacts import (
    RECORD_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    parse_artifact,
    read_matrix_case,
    read_matrix_plan,
    validate_json,
    verify_record,
)
from .contracts import extract_text

PLAN_SCHEMA = "open-evals-agent-chain-plan-v1"
REPLAY_SCHEMA = "open-evals-agent-chain-replay-v1"
MATRIX_SCHEMA = "open-evals-agent-chain-matrix-request-v1"
MATRIX_VERIFY_BYTES = 2 * RECORD_BYTES + 4096
_PLAN_FIELDS = {"schema", "row_id", "input", "agents"}
_STEP_FIELDS = {"step", "agent_id", "input", "output", "status", "conversation_id"}
_MAX_STEPS = 48
_TEXT_BYTES = 16 * 1024
_PLAN_BYTES = 64 * 1024


class AgentStepReply(Protocol):
    @property
    def response_text(self) -> str | None: ...

    @property
    def status(self) -> str: ...

    @property
    def conversation_id(self) -> str | None: ...


def run_ordered_agent_chain(
    case_input: Any,
    agents: Sequence[str],
    invoke: Callable[[int, str, str], AgentStepReply],
) -> tuple[str, list[dict[str, Any]]]:
    """Record every invocation and forward the most recent non-empty reply."""
    current_input = extract_text(case_input)
    final_output = ""
    trace = []
    for index, agent in enumerate(agents):
        agent_id = str(agent)
        reply = invoke(index, agent_id, current_input)
        trace.append(
            {
                "step": index,
                "agent_id": agent_id,
                "input": current_input,
                "output": reply.response_text,
                "status": reply.status,
                "conversation_id": reply.conversation_id,
            }
        )
        if reply.response_text:
            final_output = current_input = reply.response_text
    return final_output, trace


def chain_trace_events(runtime_trace: Any) -> list[dict[str, Any]]:
    """Project runtime delegations and tool calls into named trajectory events."""
    if not isinstance(runtime_trace, dict):
        return list(runtime_trace or []) if isinstance(runtime_trace, list) else []
    prefixes = {"handoff": "handoff", "agents_as_tools": "agent_tool", "hitl": "hitl"}
    events: list[dict[str, Any]] = []
    for subagent in runtime_trace.get("subagents") or []:
        if not isinstance(subagent, dict) or not subagent.get("name"):
            continue
        prefix = prefixes.get(str(subagent.get("subagent_type") or ""), "subagent")
        events.append(
            {
                "name": f"{prefix}:{subagent['name']}",
                "type": "delegation",
                "status": subagent.get("status"),
            }
        )
    seen = {event["name"] for event in events}
    for agent in runtime_trace.get("handoff_chain") or []:
        name = f"handoff:{agent}"
        if agent and name not in seen:
            events.append({"name": name, "type": "delegation"})
            seen.add(name)
    for call in runtime_trace.get("tool_calls") or []:
        if isinstance(call, dict) and call.get("tool_name"):
            events.append(
                {
                    "name": str(call["tool_name"]),
                    "type": "tool_call",
                    "arguments": call.get("parameters") or {},
                    "error": call.get("error"),
                }
            )
    return events


def _check_text(value: Any) -> None:
    try:
        if not isinstance(value, str) or len(value.encode("utf-8")) > _TEXT_BYTES:
            raise ArtifactError("invalid_agent_chain_text")
    except UnicodeError as exc:
        raise ArtifactError("invalid_agent_chain_text") from exc


def plan_agent_chain(value: Any) -> dict[str, Any]:
    request = _fields(value, _PLAN_FIELDS, _PLAN_FIELDS)
    agents = request["agents"]
    if request["schema"] != PLAN_SCHEMA:
        raise ArtifactError("unsupported_agent_chain_plan")
    if not isinstance(agents, list) or not 1 <= len(agents) <= _MAX_STEPS:
        raise ArtifactError("agent_chain_length_outside_limits")
    for agent in agents:
        _identifier(agent)
    _identifier(request["row_id"])
    try:
        validate_json(request)
        plan = parse_artifact(encode_artifact(request), _PLAN_BYTES)
    except UnicodeError as exc:
        raise ArtifactError("invalid_agent_chain_text") from exc
    start = extract_text(plan["input"])
    _check_text(start)
    if not start.strip():
        raise ArtifactError("agent_chain_input_empty")
    return {**plan, "fingerprint": _fingerprint(plan)}


@dataclass(frozen=True)
class _ArchivedReply:
    response_text: str | None
    status: str
    conversation_id: str | None


def replay_agent_chain(value: Any) -> dict[str, Any]:
    """Check the order and input linkage and project a canonical matrix case."""
    fields = {"plan", "expected_plan_fingerprint", "observations"}
    request = _fields(value, fields, fields)
    sealed_fields = _PLAN_FIELDS | {"fingerprint"}
    sealed = _fields(request["plan"], sealed_fields, sealed_fields)
    plan = plan_agent_chain({key: sealed[key] for key in _PLAN_FIELDS})
    if plan != sealed or request["expected_plan_fingerprint"] != plan["fingerprint"]:
        raise ArtifactError("agent_chain_plan_pin_mismatch")
    observations = request["observations"]
    if not isinstance(observations, list) or len(observations) != len(plan["agents"]):
        raise ArtifactError("agent_chain_observation_count_mismatch")

    def observed(index: int, agent_id: str, prompt: str) -> AgentStepReply:
        reply = _fields(observations[index], _STEP_FIELDS, _STEP_FIELDS)
        _check_text(reply["input"])
        if (
            type(reply["step"]) is not int
            or reply["step"] != index
            or reply["agent_id"] != agent_id
            or reply["input"] != prompt
        ):
            raise ArtifactError("agent_chain_observation_link_mismatch")
        if reply["output"] is not None:
            _check_text(reply["output"])
        _identifier(reply["status"])
        if reply["conversation_id"] is not None:
            _identifier(reply["conversation_id"])
        return _ArchivedReply(
            reply["output"], reply["status"], reply["conversation_id"]
        )

    output, steps = run_ordered_agent_chain(plan["input"], plan["agents"], observed)
    case = {
        "row_id": plan["row_id"],
        "input": plan["input"],
        "output": output,
        "trace": [
            {**step, "name": f"agent:{step['agent_id']}", "type": "agent_step"}
            for step in steps
        ],
        "metadata": {"agent_chain_plan_fingerprint": plan["fingerprint"]},
    }
    read_matrix_case(case)
    body = {
        "schema": REPLAY_SCHEMA,
        "scope": "archived_observations",
        "plan_fingerprint": plan["fingerprint"],
        "observations_fingerprint": _fingerprint(steps),
        "case": case,
    }
    return {**body, "fingerprint": _fingerprint(body)}


def prepare_agent_chain_matrix(value: Any) -> dict[str, Any]:
    """Build a native matrix exclusively from independently pinned chain archives."""
    fields = {"schema", "matrix", "chains"}
    request = _fields(value, fields, fields)
    if request["schema"] != MATRIX_SCHEMA:
        raise ArtifactError("unsupported_agent_chain_matrix_schema")
    matrix = request["matrix"]
    if not isinstance(matrix, dict) or "rows" in matrix:
        raise ArtifactError("agent_chain_matrix_requires_rowless_template")
    chains = request["chains"]
    if not isinstance(chains, list) or not 1 <= len(chains) <= 128:
        raise ArtifactError("matrix_size_outside_limits")

    rows = []
    source_fields = {"source", "expected_replay_fingerprint"}
    for chain in chains:
        item = _fields(chain, source_fields, source_fields | {"expected"})
        replay = replay_agent_chain(item["source"])
        if item["expected_replay_fingerprint"] != replay["fingerprint"]:
            raise ArtifactError("agent_chain_replay_pin_mismatch")
        row = {key: value for key, value in replay["case"].items() if key != "metadata"}
        if "expected" in item:
            row["expected"] = item["expected"]
        row["observation_provenance"] = {
            "kind": "agent_chain",
            "plan_fingerprint": replay["plan_fingerprint"],
            "observations_fingerprint": replay["observations_fingerprint"],
            "replay_fingerprint": replay["fingerprint"],
        }
        rows.append(row)
    plan, _, _ = read_matrix_plan({**matrix, "rows": rows})
    return {"plan": plan, "plan_fingerprint": _fingerprint(plan)}


def verify_agent_chain_matrix(value: Any) -> dict[str, Any]:
    """Replay the source binding and verify the independently pinned native run."""
    fields = {"request", "record", "expected_record_fingerprint"}
    proof = _fields(value, fields, fields)
    prepared = prepare_agent_chain_matrix(proof["request"])
    record = proof["record"]
    expected = proof["expected_record_fingerprint"]
    if (
        not isinstance(expected, str)
        or not isinstance(record, dict)
        or record.get("fingerprint") != expected
    ):
        raise ArtifactError("agent_chain_matrix_record_pin_mismatch")
    if record.get("plan_fingerprint") != prepared["plan_fingerprint"]:
        raise ArtifactError("agent_chain_matrix_plan_mismatch")
    verified = verify_record(record)
    return {
        **verified,
        "scope": "archived_observations",
        "plan_fingerprint": prepared["plan_fingerprint"],
    }
