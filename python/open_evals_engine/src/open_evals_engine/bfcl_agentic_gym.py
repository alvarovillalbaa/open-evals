"""Run and replay BFCL web-search and memory queries in registered gyms."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from copy import deepcopy
from typing import Any

from open_evals_engine.artifacts import (
    ArtifactError,
    _fields,
    _identifier,
    encode_artifact,
    read_matrix_plan,
)
from open_evals_engine.bfcl import _digest
from open_evals_engine.bfcl_agentic import (
    BFCL_AGENTIC_INPUTS_SCHEMA,
    _CAPTURE_SCHEMA,
    _prepared,
    bfcl_agentic_matrix,
)
from open_evals_engine.bfcl_gym import BfclTool, invoke_tool_batch
from open_evals_engine.bfcl_gym_replay import _episode
from open_evals_engine.evaluators.bfcl_agentic import (
    AGENTIC_TRACE_SCHEMA,
    read_agentic_trace,
)
from open_evals_engine.gym_episode import (
    AGENT_PLAN_SCHEMA,
    GymEpisodeRunner,
    Transition,
    _read_plan,
    encode_episode,
    read_gym_agent_pin,
)
from open_evals_engine.gym_release import _case_instrument

_SOURCE = {"source", "expected_fingerprint"}
_OPTIONS = {"episode_id", "seed", "max_steps"}
_OPTIONAL = {"max_evidence_value_bytes", "stop_policy"}
_TASK = {"row_id", "bfcl_source_fingerprint", "bfcl_agentic_input_sha256"}
_GATE = {"expected_end": "terminated", "min_reward": 0, "state_equals": []}
_MAX_TOOL_CALLS = 128
_COMPLETE = {"kind": "complete"}


def _material(query: dict, prerequisites: dict) -> dict:
    return {
        "query": query,
        "memory_preparation": prerequisites.get(query.get("scenario")),
    }


def _case_task(source: dict, query: dict) -> dict:
    material = _material(query, source["memory_prerequisites"])
    return {
        "row_id": query["id"],
        "bfcl_source_fingerprint": source["fingerprint"],
        "bfcl_agentic_input_sha256": _digest(encode_artifact(material)),
    }


def _plan(task: dict, fixture: Any, agent: Any, options: dict) -> dict:
    return _read_plan(
        {
            "schema": AGENT_PLAN_SCHEMA,
            "row_id": task["row_id"],
            "fixture": fixture,
            "agent": agent,
            "task": task,
            "gate": _GATE,
            **{key: options[key] for key in _OPTIONS | _OPTIONAL if key in options},
        }
    )


def prepare_bfcl_agentic_gym_plan(value: Any) -> dict:
    fields = _SOURCE | _OPTIONS | {"row_id", "fixture", "agent"}
    request = _fields(value, fields, fields | _OPTIONAL)
    source = _prepared(request["source"], request["expected_fingerprint"])
    row_id = _identifier(request["row_id"])
    row = next((item for item in source["rows"] if item["row_id"] == row_id), None)
    if row is None:
        raise ArtifactError("bfcl_agentic_gym_unknown_case")
    return _plan(
        _case_task(source, row["input"]), request["fixture"], request["agent"], request
    )


def _bound_material(inputs: Any, task: Any) -> dict:
    task = _fields(task, _TASK, _TASK)
    fields = {
        "schema",
        "category",
        "source_fingerprint",
        "rows",
        "memory_prerequisites",
    }
    inputs = _fields(inputs, fields, fields)
    if (
        inputs["schema"] != BFCL_AGENTIC_INPUTS_SCHEMA
        or inputs["source_fingerprint"] != task["bfcl_source_fingerprint"]
        or not isinstance(inputs["rows"], list)
        or not isinstance(inputs["memory_prerequisites"], dict)
    ):
        raise ArtifactError("bfcl_agentic_gym_input_pin_mismatch")
    query = None
    for row in inputs["rows"]:
        row = _fields(row, {"row_id", "input"}, {"row_id", "input"})
        if row["row_id"] == task["row_id"]:
            if query is not None or not isinstance(row["input"], dict):
                raise ArtifactError("bfcl_agentic_gym_input_pin_mismatch")
            query = row["input"]
    if query is None:
        raise ArtifactError("bfcl_agentic_gym_input_pin_mismatch")
    material = _material(query, inputs["memory_prerequisites"])
    if _digest(encode_artifact(material)) != task["bfcl_agentic_input_sha256"]:
        raise ArtifactError("bfcl_agentic_gym_input_pin_mismatch")
    return deepcopy(material)


def _message_step(content: Any) -> dict:
    return {"kind": "message", "content": content}


def _trace(steps: list[dict]) -> dict:
    return {"schema": AGENTIC_TRACE_SCHEMA, "turns": [steps]}


class BfclAgenticGymEnvironment:
    """Open a fresh tool world from the pinned, target-facing input projection."""

    def __init__(
        self,
        inputs: Any,
        task: Any,
        open_tools: Callable[[int, dict], Mapping[str, BfclTool]],
    ):
        self._material = _bound_material(inputs, task)
        self._open_tools = open_tools
        self._tools: dict[str, BfclTool] = {}
        self._remaining = 0
        self._complete = False

    def reset(self, seed: int) -> dict:
        self._tools = dict(self._open_tools(seed, deepcopy(self._material)))
        self._remaining = _MAX_TOOL_CALLS
        self._complete = False
        return {
            "kind": "prompt",
            "messages": deepcopy(self._material["query"]["question"][0]),
            "tools": [
                deepcopy(tool.declaration)
                for tool in self._tools.values()
                if tool.declaration is not None
            ],
        }

    def step(self, action: Any) -> Transition:
        if self._complete:
            raise ValueError("bfcl_agentic_gym_already_complete")
        if (
            isinstance(action, dict)
            and set(action) == {"end_turn"}
            and action["end_turn"] is True
        ):
            self._complete = True
            return Transition(dict(_COMPLETE), 0, True, False)
        if isinstance(action, dict) and set(action) in ({"message"}, {"final_message"}):
            field = next(iter(action))
            read_agentic_trace(_trace([_message_step(action[field])]))
            self._complete = field == "final_message"
            observation = (
                dict(_COMPLETE) if self._complete else {"kind": "message_recorded"}
            )
            return Transition(observation, 0, self._complete, False)
        responses = invoke_tool_batch(action, self._tools, self._remaining)
        self._remaining -= len(responses)
        return Transition({"kind": "results", "responses": responses}, 0, False, False)

    def assertion_state(self) -> dict:
        return {}


def _observed_trace(record: dict) -> dict:
    if record["end"] == "action_rejected":
        return _trace([])
    steps = []
    for step in record["steps"]:
        action = step["action"]
        observation = step["observation"]
        if not isinstance(action, dict):
            raise ArtifactError("bfcl_agentic_gym_transition_mismatch")
        if set(action) == {"calls"}:
            response = _fields(
                observation, {"kind", "responses"}, {"kind", "responses"}
            )
            if (
                response["kind"] != "results"
                or not isinstance(action["calls"], list)
                or not action["calls"]
                or not isinstance(response["responses"], list)
                or len(response["responses"]) != len(action["calls"])
                or any(not isinstance(item, str) for item in response["responses"])
            ):
                raise ArtifactError("bfcl_agentic_gym_transition_mismatch")
            steps.append({"kind": "tool"})
        elif set(action) == {"message"} and observation == {"kind": "message_recorded"}:
            steps.append(_message_step(action["message"]))
        elif (
            set(action) == {"final_message"}
            and observation == _COMPLETE
            and step["terminated"]
        ):
            steps.append(_message_step(action["final_message"]))
        elif not (
            set(action) == {"end_turn"}
            and action["end_turn"] is True
            and observation == _COMPLETE
            and step["terminated"]
        ):
            raise ArtifactError("bfcl_agentic_gym_transition_mismatch")
    return _trace(steps)


def bfcl_agentic_gym_matrix(value: Any, runner: GymEpisodeRunner) -> dict:
    matrix_fields = _SOURCE | {"dataset", "eval_set", "threshold"}
    fields = matrix_fields | {"fixture", "agent", "cases"}
    request = _fields(value, fields, fields)
    source = _prepared(request["source"], request["expected_fingerprint"])
    agent = read_gym_agent_pin(request["agent"])
    rows = {row["row_id"]: row["input"] for row in source["rows"]}
    cases = request["cases"]
    if not isinstance(cases, list) or len(cases) != len(rows):
        raise ArtifactError("bfcl_agentic_gym_episode_coverage_mismatch")
    records = {}
    episode_ids = set()
    traces = {}
    for raw in cases:
        case = _fields(raw, {"row_id", "observed"}, {"row_id", "observed"})
        row_id = _identifier(case["row_id"])
        if row_id not in rows or row_id in records:
            raise ArtifactError("bfcl_agentic_gym_episode_coverage_mismatch")
        record = _episode(case["observed"], row_id)
        plan = record["plan"]
        expected = _plan(
            _case_task(source, rows[row_id]), request["fixture"], agent, plan
        )
        if (
            encode_episode(plan) != encode_episode(expected)
            or plan["episode_id"] in episode_ids
        ):
            raise ArtifactError("bfcl_agentic_gym_episode_plan_mismatch")
        episode_ids.add(plan["episode_id"])
        records[row_id] = record
        traces[row_id] = _observed_trace(record)

    archive = encode_artifact(
        {
            "schema": _CAPTURE_SCHEMA,
            "source_fingerprint": source["fingerprint"],
            "target_fingerprint": agent["fingerprint"],
            "rows": [{"row_id": row_id, "trace": traces[row_id]} for row_id in rows],
        }
    )
    matrix = bfcl_agentic_matrix(
        {
            **{key: request[key] for key in matrix_fields},
            "expected_target_fingerprint": agent["fingerprint"],
            "observations": {
                "text": archive.decode("utf-8"),
                "sha256": _digest(archive),
            },
        }
    )
    for row in matrix["rows"]:
        record = records[row["row_id"]]
        runner.verify(record)
        row["metadata"].update(
            {
                "bfcl_gym_fixture_id": request["fixture"]["id"],
                "bfcl_gym_fixture_fingerprint": request["fixture"]["fingerprint"],
                "bfcl_gym_instrument_sha256": _digest(
                    encode_episode(_case_instrument(record["plan"]))
                ),
                "bfcl_gym_opening_sha256": _digest(encode_episode(record["opening"])),
            }
        )
        row["observation_provenance"].update(
            {
                "bfcl_gym_observed_episode_fingerprint": record["fingerprint"],
                "bfcl_gym_observed_episode_end": record["end"],
                "bfcl_gym_observed_episode_decision": record["decision"],
            }
        )
    return read_matrix_plan(matrix)[0]
