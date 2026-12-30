"""State and execution-response scoring for captured BFCL trajectories."""

from __future__ import annotations

import re
from collections import Counter
from typing import Any

from open_evals_engine.evaluators.trajectory import AssertionOutcome

MULTITURN_TRACE_SCHEMA = "open-evals-bfcl-multi-turn-trace-v1"
_SHA256 = re.compile(r"[0-9a-f]{64}")
_PUBLIC_NAME = re.compile(r"[a-zA-Z][a-zA-Z0-9_]{0,127}")
_MAX_TURNS = 64
_MAX_EXECUTIONS = 128


def _digest(value: Any) -> bool:
    return isinstance(value, str) and _SHA256.fullmatch(value) is not None


def _public_name(value: Any) -> bool:
    return isinstance(value, str) and _PUBLIC_NAME.fullmatch(value) is not None


def _state(value: Any) -> bool:
    return (
        isinstance(value, dict)
        and len(value) <= 16
        and all(
            _public_name(name)
            and isinstance(attributes, dict)
            and len(attributes) <= 128
            and all(
                _public_name(key) and _digest(sha) for key, sha in attributes.items()
            )
            for name, attributes in value.items()
        )
    )


def read_multiturn_trace(trace: Any, *, allow_empty: bool = False) -> list[dict]:
    if (
        not isinstance(trace, dict)
        or set(trace) != {"schema", "turns"}
        or trace["schema"] != MULTITURN_TRACE_SCHEMA
        or not isinstance(trace["turns"], list)
        or len(trace["turns"]) > _MAX_TURNS
        or (not trace["turns"] and not allow_empty)
    ):
        raise ValueError("invalid_bfcl_multi_turn_trace")
    for turn in trace["turns"]:
        if not isinstance(turn, dict) or set(turn) != {"steps", "state"}:
            raise ValueError("invalid_bfcl_multi_turn_step")
        steps = turn["steps"]
        if (
            not isinstance(steps, list)
            or len(steps) > _MAX_EXECUTIONS
            or any(not isinstance(step, list) for step in steps)
            or sum(map(len, steps)) > _MAX_EXECUTIONS
            or any(not _digest(sha) for step in steps for sha in step)
            or not _state(turn["state"])
        ):
            raise ValueError("invalid_bfcl_multi_turn_step")
    return trace["turns"]


def _empty(steps: list) -> bool:
    return steps == [] or steps == [[]]


def _same_state(observed: dict, expected: dict) -> bool:
    return observed.keys() == expected.keys() and all(
        all(observed[name].get(key) == sha for key, sha in attributes.items())
        for name, attributes in expected.items()
    )


def bfcl_multi_turn_replay(output: Any, *, reference: Any) -> AssertionOutcome:
    expected = read_multiturn_trace(reference)
    try:
        observed = read_multiturn_trace(output, allow_empty=True)
    except ValueError:
        return AssertionOutcome.of(False, "bfcl_multi_turn_invalid_observation")
    if len(observed) != len(expected):
        return AssertionOutcome.of(False, "bfcl_multi_turn_turn_coverage")

    cumulative = Counter()
    for index, (turn, target) in enumerate(zip(observed, expected, strict=True)):
        cumulative.update(sha for step in turn["steps"] for sha in step)
        if _empty(target["steps"]):
            continue
        if _empty(turn["steps"]):
            return AssertionOutcome.of(False, f"bfcl_multi_turn_missing_calls:{index}")
        if not _same_state(turn["state"], target["state"]):
            return AssertionOutcome.of(False, f"bfcl_multi_turn_state_mismatch:{index}")
        required = Counter(sha for step in target["steps"] for sha in step)
        if not required <= cumulative:
            return AssertionOutcome.of(
                False, f"bfcl_multi_turn_response_mismatch:{index}"
            )
    return AssertionOutcome.of(True, "bfcl_multi_turn_matched")
