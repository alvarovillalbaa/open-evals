"""Run BFCL turn boundaries in a registered gym fixture."""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from copy import deepcopy
from dataclasses import dataclass
from typing import Any

from open_evals_engine.artifacts import ArtifactError
from open_evals_engine.bfcl import _digest
from open_evals_engine.evaluators.bfcl_multiturn import MULTITURN_TRACE_SCHEMA
from open_evals_engine.gym_episode import Transition

_METHOD = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,127}")


@dataclass(frozen=True)
class BfclTool:
    declaration: dict | None
    invoke: Callable[[list, dict], str]


def read_call(value: Any) -> tuple[str, list, dict]:
    if (
        not isinstance(value, dict)
        or set(value) != {"name", "args", "kwargs"}
        or not isinstance(value["name"], str)
        or not _METHOD.fullmatch(value["name"])
        or not isinstance(value["args"], list)
        or not isinstance(value["kwargs"], dict)
    ):
        raise ValueError("invalid_bfcl_gym_call")
    return value["name"], value["args"], value["kwargs"]


def invoke_tool_batch(
    action: Any, tools: Mapping[str, BfclTool], remaining: int
) -> list[str]:
    if not isinstance(action, dict) or set(action) != {"calls"}:
        raise ValueError("invalid_bfcl_gym_action")
    calls = action["calls"]
    if not isinstance(calls, list) or not 1 <= len(calls) <= remaining:
        raise ValueError("invalid_bfcl_gym_call_batch")
    parsed = [read_call(call) for call in calls]
    if any(name not in tools for name, _, _ in parsed):
        raise ValueError("bfcl_gym_tool_unavailable")
    responses = []
    for name, args, kwargs in parsed:
        response = tools[name].invoke(args, kwargs)
        if not isinstance(response, str):
            raise ArtifactError("invalid_bfcl_gym_tool_response")
        response.encode("utf-8")
        responses.append(response)
    return responses


class BfclGymEnvironment:
    """Expose tool responses to the policy and keep scored state in the fixture."""

    def __init__(
        self,
        messages: list[list[dict]],
        *,
        reset_simulator: Callable[[int], None],
        tools_at: Callable[[int], Mapping[str, BfclTool]],
        state_digests: Callable[[], dict[str, dict[str, str]]],
    ):
        self._messages = deepcopy(messages)
        self._reset_simulator = reset_simulator
        self._tools_at = tools_at
        self._state_digests = state_digests
        self._turns: list[dict] = []
        self._steps: list[list[str]] = []
        self._tools: dict[str, BfclTool] = {}

    def _prompt(self) -> dict:
        turn = len(self._turns)
        self._tools = dict(self._tools_at(turn))
        return {
            "kind": "prompt",
            "turn": turn,
            "messages": self._messages[turn],
            "tools": [
                tool.declaration
                for tool in self._tools.values()
                if tool.declaration is not None
            ],
        }

    def reset(self, seed: int) -> dict:
        self._reset_simulator(seed)
        self._turns.clear()
        self._steps.clear()
        return self._prompt()

    def step(self, action: Any) -> Transition:
        if len(self._turns) >= len(self._messages):
            raise ValueError("bfcl_gym_turns_exhausted")
        if action == {"end_turn": True} and action["end_turn"] is True:
            self._turns.append(
                {"steps": self._steps, "state": deepcopy(self._state_digests())}
            )
            self._steps = []
            if len(self._turns) == len(self._messages):
                return Transition({"kind": "complete"}, 0, True, False)
            return Transition(self._prompt(), 0, False, False)
        responses = invoke_tool_batch(
            action, self._tools, 128 - sum(map(len, self._steps))
        )
        self._steps.append(
            [_digest(response.encode("utf-8")) for response in responses]
        )
        return Transition(
            {"kind": "results", "turn": len(self._turns), "responses": responses},
            0,
            False,
            False,
        )

    def assertion_state(self) -> dict:
        return {
            "bfcl_multi_turn": {"schema": MULTITURN_TRACE_SCHEMA, "turns": self._turns}
        }
