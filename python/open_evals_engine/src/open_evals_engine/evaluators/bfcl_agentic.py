"""Score the last chat message in a captured BFCL agentic response."""

from __future__ import annotations

import re
from typing import Any

from open_evals_engine.evaluators.trajectory import AssertionOutcome

AGENTIC_REFERENCE_SCHEMA = "open-evals-bfcl-agentic-reference-v1"
AGENTIC_TRACE_SCHEMA = "open-evals-bfcl-agentic-trace-v1"
_REMOVE = str.maketrans("", "", ",./-_*^()")


def _standardize(text: str) -> str:
    return text.translate(_REMOVE).lower().replace("'", '"')


def read_agentic_reference(value: Any) -> list[str]:
    if (
        not isinstance(value, dict)
        or set(value) != {"schema", "answers"}
        or value["schema"] != AGENTIC_REFERENCE_SCHEMA
        or not isinstance(value["answers"], list)
        or not 1 <= len(value["answers"]) <= 64
        or any(
            not isinstance(answer, str)
            or len(answer) > 8192
            or not _standardize(answer).strip()
            for answer in value["answers"]
        )
    ):
        raise ValueError("invalid_bfcl_agentic_reference")
    return value["answers"]


def _message(content: Any) -> bool:
    return isinstance(content, str) or (
        isinstance(content, list)
        and len(content) <= 64
        and all(isinstance(item, str) for item in content)
    )


def read_agentic_trace(value: Any) -> list:
    if (
        not isinstance(value, dict)
        or set(value) != {"schema", "turns"}
        or value["schema"] != AGENTIC_TRACE_SCHEMA
        or not isinstance(value["turns"], list)
        or len(value["turns"]) > 64
    ):
        raise ValueError("invalid_bfcl_agentic_trace")
    for turn in value["turns"]:
        if not isinstance(turn, list) or len(turn) > 128:
            raise ValueError("invalid_bfcl_agentic_turn")
        for step in turn:
            if step == {"kind": "tool"}:
                continue
            if (
                not isinstance(step, dict)
                or set(step) != {"kind", "content"}
                or step["kind"] != "message"
                or not _message(step["content"])
            ):
                raise ValueError("invalid_bfcl_agentic_step")
    return value["turns"]


def bfcl_agentic_last_answer(output: Any, *, reference: Any) -> AssertionOutcome:
    answers = read_agentic_reference(reference)
    try:
        turns = read_agentic_trace(output)
    except ValueError:
        return AssertionOutcome.of(False, "bfcl_agentic_invalid_trace")
    if len(turns) != 1:
        return AssertionOutcome.of(False, "bfcl_agentic_inference_error")
    message = next(
        (step["content"] for step in reversed(turns[0]) if step["kind"] == "message"),
        None,
    )
    if not message:
        return AssertionOutcome.of(False, "bfcl_agentic_no_last_message")
    standardized = _standardize(message[0] if isinstance(message, list) else message)
    passed = any(
        re.search(rf"\b{re.escape(_standardize(answer))}\b", standardized)
        for answer in answers
    )
    return AssertionOutcome.of(
        passed,
        "bfcl_agentic_answer_found" if passed else "bfcl_agentic_answer_not_found",
    )
