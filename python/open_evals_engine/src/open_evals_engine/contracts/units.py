"""What, exactly, is being evaluated.

"Row" is not an evaluation unit. A dataset row can carry a single model call, one
turn of an agent, a whole multi-agent trajectory, or an entire ongoing thread,
and those need different evidence, different judges, and different thresholds.
Overloading one word for all of them is how a trajectory quietly gets graded as
if it were a single response.

The unit that most needs its own vocabulary is the **scoped** trajectory:
"events 14 through 27", "only the planner's subtree", "the retrieval phase". A
selector that is re-resolved at read time is not reproducible -- the same
selector over a longer trace selects different events. So selection here is
sealable: it returns the resolved event ids plus a checksum of the source trace,
which a run plan pins alongside the selector itself.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

UnitKind = Literal[
    "llm_call",
    "agent_turn",
    "message_pair",
    "trace_span",
    "trajectory",
    "thread",
    "workflow",
    "multi_agent_run",
    "environment_task",
    "suite",
]

UNIT_KINDS: frozenset[str] = frozenset(
    {
        "llm_call",
        "agent_turn",
        "message_pair",
        "trace_span",
        "trajectory",
        "thread",
        "workflow",
        "multi_agent_run",
        "environment_task",
        "suite",
    }
)

# One line each, so a contract author picks deliberately rather than defaulting.
UNIT_DESCRIPTIONS: dict[str, str] = {
    "llm_call": "One model request and its response.",
    "agent_turn": "One user turn and all agent activity it triggered.",
    "message_pair": "An input/output pair with no trajectory evidence.",
    "trace_span": "An immutable selected subset of one trajectory.",
    "trajectory": "One complete agent run, start to finish.",
    "thread": "An ongoing conversation across many turns.",
    "workflow": "An ordered multi-stage process.",
    "multi_agent_run": "Coordinated work across several agents.",
    "environment_task": "A stateful task in a resettable environment.",
    "suite": "A collection of child runs behind one release decision.",
}

# Units that carry trajectory evidence, and so can host trace assertions.
TRAJECTORY_UNITS: frozenset[str] = frozenset(
    {
        "agent_turn",
        "trace_span",
        "trajectory",
        "workflow",
        "multi_agent_run",
        "environment_task",
    }
)

_EVENT_ID_KEYS = ("id", "event_id", "span_id")
_AGENT_KEYS = ("agent_id", "agent", "agent_name")
_TOOL_KEYS = ("tool", "tool_name", "name")
_TYPE_KEYS = ("type", "event_type", "kind")
_PARENT_KEYS = ("parent_id", "parent_event_id", "parent_span_id")
_PHASE_KEYS = ("phase", "phase_label", "stage")


class EvaluationUnitError(ValueError):
    """A unit specification cannot identify what it claims to evaluate."""


def _first(event: Mapping[str, Any], keys: Sequence[str]) -> Any:
    for key in keys:
        if event.get(key) not in (None, ""):
            return event[key]
    return None


@dataclass(frozen=True)
class TraceSpanSelector:
    """Which part of a trajectory is under evaluation.

    Every filter is an intersection: an event must satisfy all populated
    criteria. Empty tuples mean "no constraint", never "match nothing" -- the
    latter would silently select an empty span and score it.
    """

    trace_id: str | None = None
    start_event_id: str | None = None
    end_event_id: str | None = None
    include_agent_ids: tuple[str, ...] = field(default_factory=tuple)
    include_tool_names: tuple[str, ...] = field(default_factory=tuple)
    include_event_types: tuple[str, ...] = field(default_factory=tuple)
    include_causal_descendants: bool = False
    phase_labels: tuple[str, ...] = field(default_factory=tuple)

    @property
    def is_empty(self) -> bool:
        """True when this selector constrains nothing (i.e. the whole trace)."""
        return not any(
            (
                self.start_event_id,
                self.end_event_id,
                self.include_agent_ids,
                self.include_tool_names,
                self.include_event_types,
                self.phase_labels,
            )
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "trace_id": self.trace_id,
            "start_event_id": self.start_event_id,
            "end_event_id": self.end_event_id,
            "include_agent_ids": list(self.include_agent_ids),
            "include_tool_names": list(self.include_tool_names),
            "include_event_types": list(self.include_event_types),
            "include_causal_descendants": self.include_causal_descendants,
            "phase_labels": list(self.phase_labels),
        }

    def fingerprint(self) -> str:
        return hashlib.sha256(
            json.dumps(self.to_dict(), sort_keys=True).encode("utf-8")
        ).hexdigest()[:16]

    def select(
        self, events: Sequence[Mapping[str, Any]]
    ) -> tuple[Mapping[str, Any], ...]:
        """Return the events this selector covers, in trace order.

        Positional bounds are applied first, then attribute filters, then causal
        expansion -- so ``include_causal_descendants`` pulls in children of what
        survived filtering rather than of the whole trace.
        """
        window = self._apply_bounds(events)
        filtered = tuple(event for event in window if self._matches(event))
        if self.include_causal_descendants:
            filtered = self._with_descendants(filtered, events)
        return filtered

    def _apply_bounds(
        self, events: Sequence[Mapping[str, Any]]
    ) -> tuple[Mapping[str, Any], ...]:
        start_index, end_index = 0, len(events)
        if self.start_event_id is not None:
            start_index = self._index_of(events, self.start_event_id, "start_event_id")
        if self.end_event_id is not None:
            end_index = self._index_of(events, self.end_event_id, "end_event_id") + 1
        if start_index > end_index:
            raise EvaluationUnitError(
                "start_event_id occurs after end_event_id in this trace"
            )
        return tuple(events[start_index:end_index])

    @staticmethod
    def _index_of(
        events: Sequence[Mapping[str, Any]], event_id: str, label: str
    ) -> int:
        for index, event in enumerate(events):
            if str(_first(event, _EVENT_ID_KEYS)) == str(event_id):
                return index
        # A bound naming an event that is not in the trace must fail, not clamp:
        # clamping would silently evaluate a different span than the one pinned.
        raise EvaluationUnitError(f"{label}={event_id!r} is not present in this trace")

    def _matches(self, event: Mapping[str, Any]) -> bool:
        if self.include_agent_ids:
            agent = _first(event, _AGENT_KEYS)
            if agent is None or str(agent) not in self.include_agent_ids:
                return False
        if self.include_tool_names:
            tool = _first(event, _TOOL_KEYS)
            if tool is None or str(tool) not in self.include_tool_names:
                return False
        if self.include_event_types:
            event_type = _first(event, _TYPE_KEYS)
            if event_type is None or str(event_type) not in self.include_event_types:
                return False
        if self.phase_labels:
            phase = _first(event, _PHASE_KEYS)
            if phase is None or str(phase) not in self.phase_labels:
                return False
        return True

    @staticmethod
    def _with_descendants(
        selected: Sequence[Mapping[str, Any]],
        events: Sequence[Mapping[str, Any]],
    ) -> tuple[Mapping[str, Any], ...]:
        """Add every transitive child of the selected events, in trace order."""
        selected_ids = {
            str(event_id)
            for event in selected
            if (event_id := _first(event, _EVENT_ID_KEYS)) is not None
        }
        frontier = set(selected_ids)
        while frontier:
            children = {
                str(event_id)
                for event in events
                if (parent_id := _first(event, _PARENT_KEYS)) is not None
                and str(parent_id) in frontier
                and (event_id := _first(event, _EVENT_ID_KEYS)) is not None
                and str(event_id) not in selected_ids
            }
            if not children:
                break
            selected_ids |= children
            frontier = children
        return tuple(
            event
            for event in events
            if (event_id := _first(event, _EVENT_ID_KEYS)) is not None
            and str(event_id) in selected_ids
        )


@dataclass(frozen=True)
class SealedSpan:
    """A span selection frozen against the exact trace it was resolved from.

    Pinning the selector alone is not enough. The same selector over a trace
    that later gained events selects a different span, so a run would not be
    reproducible. ``source_checksum`` binds the selection to the trace it saw.
    """

    selector_fingerprint: str
    event_ids: tuple[str, ...]
    source_checksum: str
    event_count: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "selector_fingerprint": self.selector_fingerprint,
            "event_ids": list(self.event_ids),
            "source_checksum": self.source_checksum,
            "event_count": self.event_count,
        }


def trace_checksum(events: Sequence[Mapping[str, Any]]) -> str:
    """Stable digest of a trace, independent of key ordering."""
    return hashlib.sha256(
        json.dumps(list(events), sort_keys=True, default=str).encode("utf-8")
    ).hexdigest()[:16]


def seal_span(
    selector: TraceSpanSelector, events: Sequence[Mapping[str, Any]]
) -> SealedSpan:
    """Resolve ``selector`` against ``events`` and freeze the result."""
    selected = selector.select(events)
    if not selected:
        raise EvaluationUnitError(
            "Span selector matched no events; an empty span cannot be evaluated"
        )
    return SealedSpan(
        selector_fingerprint=selector.fingerprint(),
        event_ids=tuple(str(_first(event, _EVENT_ID_KEYS)) for event in selected),
        source_checksum=trace_checksum(events),
        event_count=len(selected),
    )


@dataclass(frozen=True)
class EvaluationUnitSpec:
    """The unit one evaluator scores."""

    kind: UnitKind = "message_pair"
    selector: TraceSpanSelector | None = None

    def __post_init__(self) -> None:
        if self.kind not in UNIT_KINDS:
            raise EvaluationUnitError(
                f"Unknown evaluation unit {self.kind!r}; expected one of "
                f"{sorted(UNIT_KINDS)}"
            )
        if self.selector is not None and self.kind != "trace_span":
            raise EvaluationUnitError(
                f"A span selector is only meaningful for 'trace_span'; "
                f"{self.kind!r} evaluates the whole unit"
            )
        if self.kind == "trace_span":
            if self.selector is None:
                raise EvaluationUnitError(
                    "'trace_span' requires a selector; without one it is a 'trajectory'"
                )
            if self.selector.is_empty:
                raise EvaluationUnitError(
                    "'trace_span' requires a selector that constrains something; "
                    "an unconstrained selector is a 'trajectory'"
                )

    @property
    def carries_trajectory(self) -> bool:
        """Whether trace assertions can be evaluated against this unit."""
        return self.kind in TRAJECTORY_UNITS

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"kind": self.kind}
        if self.selector is not None:
            payload["selector"] = self.selector.to_dict()
        return payload

    def fingerprint(self) -> str:
        return hashlib.sha256(
            json.dumps(self.to_dict(), sort_keys=True).encode("utf-8")
        ).hexdigest()[:16]

    @classmethod
    def from_dict(cls, payload: Mapping[str, Any] | None) -> EvaluationUnitSpec:
        if not payload:
            return cls()
        raw_selector = payload.get("selector")
        selector = None
        if raw_selector:
            selector = TraceSpanSelector(
                trace_id=raw_selector.get("trace_id"),
                start_event_id=raw_selector.get("start_event_id"),
                end_event_id=raw_selector.get("end_event_id"),
                include_agent_ids=tuple(raw_selector.get("include_agent_ids") or ()),
                include_tool_names=tuple(raw_selector.get("include_tool_names") or ()),
                include_event_types=tuple(
                    raw_selector.get("include_event_types") or ()
                ),
                include_causal_descendants=bool(
                    raw_selector.get("include_causal_descendants", False)
                ),
                phase_labels=tuple(raw_selector.get("phase_labels") or ()),
            )
        return cls(kind=payload.get("kind", "message_pair"), selector=selector)


__all__ = (
    "TRAJECTORY_UNITS",
    "UNIT_DESCRIPTIONS",
    "UNIT_KINDS",
    "EvaluationUnitError",
    "EvaluationUnitSpec",
    "SealedSpan",
    "TraceSpanSelector",
    "UnitKind",
    "seal_span",
    "trace_checksum",
)
