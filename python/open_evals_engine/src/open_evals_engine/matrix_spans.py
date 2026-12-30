"""Validate recorded trace spans and project the tool-call evidence they cover."""

from __future__ import annotations

from typing import Any

from .contracts.units import EvaluationUnitError, EvaluationUnitSpec, TraceSpanSelector

_MAX_EVENTS = 512
_TEXT_FIELDS = ("trace_id", "start_event_id", "end_event_id")
_LIST_FIELDS = (
    "include_agent_ids",
    "include_tool_names",
    "include_event_types",
    "phase_labels",
)
_DESCENDANTS = "include_causal_descendants"


def _text(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip()) and len(value) <= 256


def read_matrix_span(value: Any) -> TraceSpanSelector:
    """Read the trace unit without coercing ambiguous JSON options."""
    if (
        not isinstance(value, dict)
        or value.keys() != {"kind", "selector"}
        or value["kind"] != "trace_span"
    ):
        raise EvaluationUnitError("invalid_matrix_span_unit")
    selector = value["selector"]
    if (
        not isinstance(selector, dict)
        or selector.keys() - {*_TEXT_FIELDS, *_LIST_FIELDS, _DESCENDANTS}
        or type(selector.get(_DESCENDANTS, False)) is not bool
    ):
        raise EvaluationUnitError("invalid_matrix_span_selector")
    for field in _TEXT_FIELDS:
        token = selector.get(field)
        if token is not None and not _text(token):
            raise EvaluationUnitError("invalid_matrix_span_selector")
    for field in _LIST_FIELDS:
        values = selector.get(field, [])
        if (
            not isinstance(values, list)
            or not all(_text(item) for item in values)
            or len(values) != len(set(values))
        ):
            raise EvaluationUnitError("invalid_matrix_span_selector")
    try:
        unit = EvaluationUnitSpec.from_dict(value)
    except EvaluationUnitError as exc:
        raise EvaluationUnitError("unconstrained_matrix_span_selector") from exc
    assert unit.selector is not None
    return unit.selector


def matrix_span_tools(
    selector: TraceSpanSelector, events: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Resolve one trace and project only its selected, typed tool calls."""
    if not 1 <= len(events) <= _MAX_EVENTS:
        raise EvaluationUnitError("matrix_span_event_count_outside_limits")
    event_ids = set()
    trace_ids = set()
    selection_events: list[dict[str, Any]] = []
    for event in events:
        if (
            not isinstance(event, dict)
            or not _text(event.get("id"))
            or not _text(event.get("type"))
        ):
            raise EvaluationUnitError("invalid_matrix_span_event")
        if event["id"] in event_ids:
            raise EvaluationUnitError("duplicate_matrix_span_event_id")
        event_ids.add(event["id"])
        canonical: dict[str, Any] = {"id": event["id"], "type": event["type"]}
        for field in ("trace_id", "agent_id", "parent_id", "phase"):
            label = event.get(field)
            if label is not None:
                if not _text(label):
                    raise EvaluationUnitError("invalid_matrix_span_event_label")
                canonical[field] = label
        trace_ids.add(canonical.get("trace_id"))
        if event["type"] == "tool_call":
            name, arguments = event.get("name"), event.get("arguments", {})
            if not _text(name) or not isinstance(arguments, dict):
                raise EvaluationUnitError("invalid_matrix_span_tool_call")
            canonical.update(name=name, arguments=arguments)
        selection_events.append(canonical)
    if len(trace_ids) != 1 or (
        selector.trace_id is not None and trace_ids != {selector.trace_id}
    ):
        raise EvaluationUnitError("matrix_span_trace_id_mismatch")
    try:
        selected = selector.select(selection_events)
    except EvaluationUnitError as exc:
        raise EvaluationUnitError("matrix_span_bound_unavailable") from exc
    if not selected:
        raise EvaluationUnitError("matrix_span_empty")
    return [event for event in selected if event["type"] == "tool_call"]
