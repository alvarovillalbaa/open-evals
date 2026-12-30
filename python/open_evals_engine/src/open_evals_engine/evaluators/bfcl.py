"""Single-turn BFCL evaluation of structured, decoded Python tool calls."""

from __future__ import annotations

import re
from typing import Any

from open_evals_engine.evaluators.trajectory import AssertionOutcome

BFCL_INPUT_SCHEMA = "open-evals-bfcl-input-v1"
BFCL_REFERENCE_SCHEMA = "open-evals-bfcl-reference-v1"
BFCL_SINGLE = frozenset({"simple_python", "multiple", "live_simple", "live_multiple"})
BFCL_PARALLEL = frozenset(
    {"parallel", "parallel_multiple", "live_parallel", "live_parallel_multiple"}
)
BFCL_RELEVANCE = frozenset({"irrelevance", "live_irrelevance", "live_relevance"})
BFCL_CATEGORIES = BFCL_SINGLE | BFCL_PARALLEL | BFCL_RELEVANCE
_NAME = re.compile(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}")
_TYPES = {
    "string": str,
    "integer": int,
    "float": float,
    "boolean": bool,
    "array": list,
    "tuple": list,
    "dict": dict,
    "any": str,
}
_STRIP = str.maketrans("", "", " ,./-_*^")
_LIMIT = 128


def _valid_name(value: object) -> bool:
    return isinstance(value, str) and _NAME.fullmatch(value) is not None


def _tool_table(raw: object) -> dict[str, dict]:
    if not isinstance(raw, list) or len(raw) > _LIMIT:
        raise ValueError("invalid_bfcl_tools")
    tools = {}
    for tool in raw:
        if not isinstance(tool, dict) or not _valid_name(tool.get("name")):
            raise ValueError("invalid_bfcl_tool")
        name = tool["name"]
        contract = tool.get("parameters")
        if name in tools or not isinstance(contract, dict):
            raise ValueError("invalid_bfcl_tool")
        properties, required = contract.get("properties"), contract.get("required")
        if (
            not isinstance(properties, dict)
            or len(properties) > _LIMIT
            or not isinstance(required, list)
            or any(
                not isinstance(key, str) or key not in properties for key in required
            )
        ):
            raise ValueError("invalid_bfcl_parameters")
        for spec in properties.values():
            _parameter_types(spec)
        tools[name] = contract
    return tools


def _parameter_types(spec: object) -> tuple[type, type | None]:
    if not isinstance(spec, dict) or not isinstance(spec.get("type"), str):
        raise ValueError("invalid_bfcl_parameter_type")
    kind = spec["type"]
    if kind not in _TYPES:
        raise ValueError("invalid_bfcl_parameter_type")
    if kind not in {"array", "tuple"}:
        return _TYPES[kind], None
    items = spec.get("items")
    item_type = items.get("type") if isinstance(items, dict) else None
    if not isinstance(item_type, str) or item_type not in _TYPES:
        raise ValueError("invalid_bfcl_parameter_type")
    return list, _TYPES[item_type]


def read_bfcl_case(
    question: object, reference: object
) -> tuple[str, dict[str, dict], list]:
    if (
        not isinstance(question, dict)
        or set(question) != {"schema", "messages", "tools"}
        or question["schema"] != BFCL_INPUT_SCHEMA
        or not isinstance(question["messages"], list)
        or not 1 <= len(question["messages"]) <= 32
        or any(
            not isinstance(message, dict)
            or set(message) != {"role", "content"}
            or not isinstance(message["role"], str)
            or message["role"] not in {"user", "assistant", "system"}
            or not isinstance(message["content"], str)
            for message in question["messages"]
        )
    ):
        raise ValueError("invalid_bfcl_input")
    tools = _tool_table(question["tools"])
    if (
        not isinstance(reference, dict)
        or set(reference) != {"schema", "category", "ground_truth"}
        or reference["schema"] != BFCL_REFERENCE_SCHEMA
        or not isinstance(reference["category"], str)
        or reference["category"] not in BFCL_CATEGORIES
        or not isinstance(reference["ground_truth"], list)
    ):
        raise ValueError("invalid_bfcl_reference")
    category, expected = reference["category"], reference["ground_truth"]
    if category in BFCL_RELEVANCE:
        if expected or (category == "live_relevance" and not tools):
            raise ValueError("invalid_bfcl_ground_truth")
        return category, tools, expected
    if (category in BFCL_SINGLE and len(expected) != 1) or not 1 <= len(
        expected
    ) <= _LIMIT:
        raise ValueError("invalid_bfcl_ground_truth")
    for call in expected:
        if not isinstance(call, dict) or len(call) != 1:
            raise ValueError("invalid_bfcl_ground_truth")
        name, parameters = next(iter(call.items()))
        if name not in tools or not isinstance(parameters, dict):
            raise ValueError("invalid_bfcl_ground_truth")
        contract = tools[name]
        if not set(contract["required"]).issubset(parameters) or any(
            not isinstance(options, list)
            or not options
            or (key not in contract["properties"] and "" not in options)
            for key, options in parameters.items()
        ):
            raise ValueError("invalid_bfcl_ground_truth")
    return category, tools, expected


def _standard(value: Any) -> Any:
    return (
        value.translate(_STRIP).lower().replace("'", '"')
        if isinstance(value, str)
        else value
    )


def _type_matches(
    value: Any, choices: list, expected: type, element: type | None = None
) -> tuple[bool, bool]:
    first = next((type(item) for item in choices if item != ""), None)
    alternate = first is not None and first is not expected
    if type(value) is expected:
        if element is None or any(
            isinstance(choice, list)
            and all(_type_matches(item, choice, element)[0] for item in value)
            for choice in choices
        ):
            return True, alternate
    return first is not None and type(value) is first, True


def _dictionary_matches(value: dict, choice: object) -> bool:
    if not isinstance(choice, dict) or not set(value).issubset(choice):
        return False
    return all(
        isinstance(options, list)
        and (
            _standard(value[key]) in [_standard(item) for item in options]
            if key in value
            else "" in options
        )
        for key, options in choice.items()
    )


def _parameter_matches(value: Any, choices: list, spec: dict) -> bool:
    expected, element = _parameter_types(spec)
    if expected is float and type(value) is int:
        value = float(value)
    matched, alternate = _type_matches(value, choices, expected, element)
    if not matched:
        return False
    if alternate:
        return value in choices
    if expected is dict:
        return any(_dictionary_matches(value, choice) for choice in choices)
    if element is dict:
        return any(
            isinstance(choice, list)
            and len(choice) == len(value)
            and all(
                _dictionary_matches(item, allowed)
                for item, allowed in zip(value, choice, strict=True)
            )
            for choice in choices
        )
    if expected is list:
        return any(
            isinstance(choice, list)
            and [_standard(item) for item in value]
            == [_standard(item) for item in choice]
            for choice in choices
        )
    return (
        _standard(value) in [_standard(item) for item in choices]
        if expected is str
        else value in choices
    )


def _call_matches(call: dict, expected: dict, tools: dict) -> bool:
    name, choices = next(iter(expected.items()))
    if name != call["name"]:
        return False
    parameters = call["arguments"]
    contract = tools[name]
    return (
        set(contract["required"]).issubset(parameters)
        and set(parameters).issubset(choices)
        and set(parameters).issubset(contract["properties"])
        and all(key in parameters or "" in options for key, options in choices.items())
        and all(
            _parameter_matches(value, choices[key], contract["properties"][key])
            for key, value in parameters.items()
        )
    )


def bfcl_python_calls(
    output: object, *, question: object, reference: object
) -> AssertionOutcome:
    category, tools, expected = read_bfcl_case(question, reference)
    if (
        not isinstance(output, list)
        or len(output) > _LIMIT
        or any(
            not isinstance(call, dict)
            or set(call) != {"name", "arguments"}
            or not _valid_name(call["name"])
            or not isinstance(call["arguments"], dict)
            or len(call["arguments"]) > _LIMIT
            for call in output
        )
    ):
        return AssertionOutcome.of(False, "bfcl_invalid_decoded_calls")
    if category in BFCL_RELEVANCE:
        passed = bool(output) == (category == "live_relevance")
        return AssertionOutcome.of(passed, "bfcl_relevance")
    if len(output) != len(expected):
        return AssertionOutcome.of(False, "bfcl_wrong_call_count")
    remaining = list(output)
    for allowed in expected:
        for index, call in enumerate(remaining):
            if _call_matches(call, allowed, tools):
                remaining.pop(index)
                break
        else:
            return AssertionOutcome.of(False, "bfcl_tool_or_argument_mismatch")
    return AssertionOutcome.of(True, "bfcl_calls_matched")
