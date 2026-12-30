"""Assertions over what an agent *did*, not only what it said.

An agent can produce a plausible answer through the wrong route: skipping a
required search, calling a forbidden tool, or passing the wrong workspace id. An
LLM judge reading only the final text cannot see any of that, and asking one to
infer it from a trace is both expensive and unreliable when the answer is
already deterministic.

These metrics read a normalized tool-call list, so they are independent of any
provider's trace format. Callers adapt their trace shape once, via
:func:`normalize_tool_calls`.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

# Keys a provider might use for the tool's name and its arguments. Kept explicit
# so an unrecognized shape fails loudly rather than silently scoring zero calls.
_NAME_KEYS = ("name", "tool", "tool_name", "function", "function_name")
_ARGUMENT_KEYS = ("arguments", "args", "input", "parameters", "params")


class TrajectoryError(ValueError):
    """A trace cannot be read as a sequence of tool calls."""


@dataclass(frozen=True)
class ToolCall:
    """One normalized tool invocation."""

    name: str
    arguments: Mapping[str, Any] = field(default_factory=dict)
    index: int = 0


@dataclass(frozen=True)
class AssertionOutcome:
    """A deterministic check's result, with the evidence behind it.

    ``detail`` is what makes a red gate actionable: "expected candidates.search,
    observed [people.list, gmail.send]" is a bug report; "0.0" is not.
    """

    passed: bool
    score: float
    detail: str = ""

    @classmethod
    def of(cls, passed: bool, detail: str = "") -> AssertionOutcome:
        return cls(passed=passed, score=1.0 if passed else 0.0, detail=detail)


def _mapped_tool_call_trace(raw: Mapping[str, Any]) -> Any:
    for key in ("tool_calls", "tools_called", "output_tools", "calls", "steps"):
        if key in raw:
            return raw[key]
    raise TrajectoryError(
        f"Mapping has no recognized tool-call key; saw {sorted(raw)[:8]}"
    )


def _normalize_tool_call(entry: Any, index: int) -> ToolCall:
    if isinstance(entry, str):
        return ToolCall(name=entry, index=index)
    if not isinstance(entry, Mapping):
        raise TrajectoryError(
            f"Tool call {index} is {type(entry).__name__}, not a mapping"
        )
    name = next((str(entry[key]) for key in _NAME_KEYS if entry.get(key)), None)
    if not name:
        raise TrajectoryError(f"Tool call {index} has no recognizable name")
    arguments = next(
        (entry[key] for key in _ARGUMENT_KEYS if isinstance(entry.get(key), Mapping)),
        {},
    )
    return ToolCall(name=name, arguments=dict(arguments), index=index)


def normalize_tool_calls(raw: Any) -> tuple[ToolCall, ...]:
    """Read a provider trace into an ordered tuple of tool calls.

    Accepts a list of mappings, a mapping containing a tool-call list under a
    recognized key, or a list of bare strings (names only). Anything else raises
    rather than yielding an empty list, because "no tool calls" and "a trace
    shape we failed to parse" must never look the same to a gate.
    """
    if raw is None:
        return ()
    if isinstance(raw, Mapping):
        return normalize_tool_calls(_mapped_tool_call_trace(raw))
    if isinstance(raw, str):
        raise TrajectoryError("A bare string is not a tool-call trace")
    if not isinstance(raw, Sequence):
        raise TrajectoryError(f"Cannot read {type(raw).__name__} as a tool-call trace")
    return tuple(_normalize_tool_call(entry, index) for index, entry in enumerate(raw))


def tool_names(calls: Iterable[ToolCall]) -> tuple[str, ...]:
    return tuple(call.name for call in calls)


# --------------------------------------------------------------------------
# Presence and absence
# --------------------------------------------------------------------------


def tool_used(calls: Sequence[ToolCall], *, tool: str) -> AssertionOutcome:
    """The agent must have called ``tool`` at least once."""
    observed = tool_names(calls)
    if tool in observed:
        return AssertionOutcome.of(True, f"{tool} called")
    return AssertionOutcome.of(
        False, f"{tool} never called; observed {list(observed) or 'no tool calls'}"
    )


def tool_not_used(
    calls: Sequence[ToolCall], *, tool: str | Sequence[str]
) -> AssertionOutcome:
    """The agent must not have called ``tool`` (or any tool in a list).

    The natural home for authorization and safety checks: a forbidden send, a
    write during a read-only task, a cross-tenant read.
    """
    forbidden = (tool,) if isinstance(tool, str) else tuple(tool)
    steps: dict[str, list[int]] = {}
    for call in calls:
        if call.name in forbidden:
            steps.setdefault(call.name, []).append(call.index)
    if not steps:
        return AssertionOutcome.of(True, f"{', '.join(forbidden)} not called")
    detail = "; ".join(
        f"{name} called at step(s) {indices}, which this task forbids"
        for name, indices in steps.items()
    )
    return AssertionOutcome.of(False, detail)


ROUTE_PREFIXES = ("handoff:", "agent_tool:")
NO_ROUTE = "none"


def route_matches(
    calls: Sequence[ToolCall],
    *,
    expected_route: str,
    route_prefixes: Sequence[str] = ROUTE_PREFIXES,
) -> AssertionOutcome:
    """The agent took exactly the expected route, or none when ``"none"``.

    Routes are trace events named ``handoff:<agent>`` or ``agent_tool:<agent>``.
    ``"none"`` asserts the agent answered directly and delegated nowhere.
    """
    routes = [
        call.name for call in calls if call.name.startswith(tuple(route_prefixes))
    ]
    if expected_route == NO_ROUTE:
        if not routes:
            return AssertionOutcome.of(True, "answered directly, no route taken")
        return AssertionOutcome.of(False, f"expected no route; took {routes}")
    if expected_route in routes:
        return AssertionOutcome.of(True, f"{expected_route} taken")
    return AssertionOutcome.of(
        False, f"expected {expected_route}; took {routes or 'no route'}"
    )


def step_count_within(
    calls: Sequence[ToolCall], *, minimum: int = 0, maximum: int | None = None
) -> AssertionOutcome:
    """Bound how much work the agent did. Catches loops and no-ops alike."""
    count = len(calls)
    if count < minimum:
        return AssertionOutcome.of(
            False, f"{count} tool call(s), expected at least {minimum}"
        )
    if maximum is not None and count > maximum:
        return AssertionOutcome.of(
            False, f"{count} tool call(s), expected at most {maximum}"
        )
    return AssertionOutcome.of(True, f"{count} tool call(s)")


# --------------------------------------------------------------------------
# Arguments and order
# --------------------------------------------------------------------------


def tool_arguments_match(
    calls: Sequence[ToolCall],
    *,
    tool: str,
    expected: Mapping[str, Any],
) -> AssertionOutcome:
    """Some call to ``tool`` must carry every expected key/value.

    A subset match, not equality: a task cares that the workspace was scoped
    correctly, not that the agent passed no other arguments. Any call matching
    satisfies it, since a retry with correct arguments is still correct.
    """
    candidates = [call for call in calls if call.name == tool]
    if not candidates:
        return AssertionOutcome.of(False, f"{tool} never called")

    mismatches: list[str] = []
    for call in candidates:
        wrong = {
            key: (value, call.arguments.get(key))
            for key, value in expected.items()
            if call.arguments.get(key) != value
        }
        if not wrong:
            return AssertionOutcome.of(True, f"{tool} called with expected arguments")
        mismatches.append(
            f"step {call.index}: "
            + ", ".join(
                f"{key} expected {want!r} got {got!r}"
                for key, (want, got) in sorted(wrong.items())
            )
        )
    return AssertionOutcome.of(False, "; ".join(mismatches))


def tool_sequence(
    calls: Sequence[ToolCall], *, expected: Sequence[str], strict: bool = False
) -> AssertionOutcome:
    """The expected tools must appear in order.

    ``strict`` requires the observed sequence to equal the expected one exactly.
    Otherwise the expected names must appear as a subsequence, tolerating extra
    calls between them -- usually the right default, since retries and lookups
    are legitimate.
    """
    observed = tool_names(calls)
    if strict:
        if tuple(expected) == observed:
            return AssertionOutcome.of(True, "exact sequence matched")
        return AssertionOutcome.of(
            False, f"expected exactly {list(expected)}, observed {list(observed)}"
        )

    remaining = list(expected)
    for name in observed:
        if remaining and name == remaining[0]:
            remaining.pop(0)
    if not remaining:
        return AssertionOutcome.of(True, "expected order satisfied")
    return AssertionOutcome.of(
        False,
        f"never reached {remaining} in order; observed {list(observed)}",
    )


def tool_call_f1(
    calls: Sequence[ToolCall], *, expected: Sequence[str]
) -> AssertionOutcome:
    """Set-level F1 over tool names, ignoring order and repetition.

    Useful when several routes are acceptable but the agent should touch roughly
    the right tools. Prefer the exact assertions above when a specific call is
    genuinely required -- an F1 of 0.8 does not tell you a forbidden tool ran.
    """
    observed = set(tool_names(calls))
    wanted = set(expected)
    if not observed and not wanted:
        return AssertionOutcome(True, 1.0, "no tools expected or called")
    overlap = len(observed & wanted)
    precision = overlap / len(observed) if observed else 0.0
    recall = overlap / len(wanted) if wanted else 0.0
    score = (
        0.0
        if precision + recall == 0
        else 2 * precision * recall / (precision + recall)
    )
    missing = sorted(wanted - observed)
    extra = sorted(observed - wanted)
    detail = f"f1={score:.3f}"
    if missing:
        detail += f"; missing {missing}"
    if extra:
        detail += f"; unexpected {extra}"
    return AssertionOutcome(passed=score >= 1.0, score=score, detail=detail)


__all__ = (
    "AssertionOutcome",
    "ToolCall",
    "TrajectoryError",
    "normalize_tool_calls",
    "step_count_within",
    "tool_arguments_match",
    "tool_call_f1",
    "tool_names",
    "tool_not_used",
    "tool_sequence",
    "tool_used",
)
