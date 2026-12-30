"""Validate a saved evaluation plan against independently held execution pins."""

from __future__ import annotations

from collections.abc import Collection
from typing import Any

from .contracts.units import UNIT_KINDS

_EVENT_FIELDS = ("start_event_id", "end_event_id")
_SELECTOR_LISTS = (
    "include_agent_ids",
    "include_tool_names",
    "include_event_types",
    "phase_labels",
)


class BoundRunPlanError(ValueError):
    """Identify the first invalid plan field without depending on storage or localization."""

    def __init__(
        self, code: str, field: str = "plan_snapshot", *, member: str | None = None
    ) -> None:
        super().__init__(code)
        self.code = code
        self.field = field
        self.member = member


def _object(value: object, code: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise BoundRunPlanError(code)
    return value


def _text(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _unique_texts(value: object) -> bool:
    return (
        isinstance(value, list)
        and all(_text(item) for item in value)
        and len(value) == len(set(value))
    )


def _positive_integer(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 1


def _validate_unit(value: object, unit_kinds: Collection[str]) -> None:
    unit = _object(value, "unit_object")
    kind = unit.get("kind")
    if not isinstance(kind, str) or kind not in unit_kinds:
        raise BoundRunPlanError("unit_kind")
    selector = unit.get("selector")
    if kind != "trace_span":
        if selector is not None:
            raise BoundRunPlanError("selector_for_non_span")
        return

    selector = _object(selector, "selector_object")
    for name in ("trace_id", *_EVENT_FIELDS):
        bound = selector.get(name)
        if bound is not None and not _text(bound):
            raise BoundRunPlanError("selector_text", member=name)
    for name in _SELECTOR_LISTS:
        if not _unique_texts(selector.get(name)):
            raise BoundRunPlanError("selector_list", member=name)
    if not any(selector.get(name) for name in (*_EVENT_FIELDS, *_SELECTOR_LISTS)):
        raise BoundRunPlanError("selector_unconstrained")


def validate_bound_run_plan(
    plan: object,
    *,
    execution_adapter: str,
    row_limit: int | None,
    dataset_name: str,
    dataset_kind: str,
    dataset_fingerprint: str,
    calibration_enabled: bool,
    eval_set_name: str,
    unit_kinds: Collection[str] = UNIT_KINDS,
) -> None:
    """Validate one saved dataset binding and its execution, sampling and unit fields.

    The caller gets the expected values from its authoritative run and dataset
    records. Use the caller's accepted unit names for older stored plans.
    """
    snapshot = _object(plan, "plan_object")
    execution = _object(snapshot.get("execution"), "execution_object")
    for name in ("adapter", "provider", "target_execution_location"):
        if not _text(execution.get(name)):
            raise BoundRunPlanError("execution_text", member=name)
    if not _positive_integer(execution.get("provider_version")):
        raise BoundRunPlanError("provider_version")
    concurrency = execution.get("concurrency")
    if concurrency is not None and not _positive_integer(concurrency):
        raise BoundRunPlanError("concurrency")
    if execution.get("adapter") != execution_adapter:
        raise BoundRunPlanError("adapter_pin", "execution_adapter_key")

    sampling = _object(snapshot.get("sampling"), "sampling_object")
    for name in ("source", "strategy"):
        if not _text(sampling.get(name)):
            raise BoundRunPlanError("sampling_text", member=name)
    if sampling.get("row_limit") != row_limit:
        raise BoundRunPlanError("row_limit_pin")
    if not _unique_texts(sampling.get("row_ids")):
        raise BoundRunPlanError("row_ids")

    datasets = snapshot.get("datasets")
    if not isinstance(datasets, list) or len(datasets) != 1:
        raise BoundRunPlanError("dataset_count")
    dataset = _object(datasets[0], "dataset_object")
    expected = {
        "name": dataset_name,
        "dataset_kind": dataset_kind,
        "fingerprint": dataset_fingerprint,
        "source_path": None,
    }
    if any(dataset.get(name) != value for name, value in expected.items()):
        raise BoundRunPlanError("dataset_pin")

    _validate_unit(snapshot.get("unit"), unit_kinds)
    calibration = _object(snapshot.get("calibration"), "calibration_object")
    if calibration.get("enabled") != calibration_enabled:
        raise BoundRunPlanError("calibration_pin", "calibration_key")
    if snapshot.get("eval_set_name") != eval_set_name:
        raise BoundRunPlanError("eval_set_pin", "grader_key")
