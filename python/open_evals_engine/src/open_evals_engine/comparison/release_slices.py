"""Compile cohort membership at approval and apply it to paired release rows."""

from __future__ import annotations

from typing import Any

from ..artifacts import (
    ArtifactError,
    _bounded_number,
    _case_path,
    _fields,
    _fingerprint,
    _identifier,
)
from .slices import (
    SliceCondition,
    SliceDefinition,
    SliceError,
    SliceGate,
    SliceRow,
    evaluate_slices,
)

_MAX_SLICES = 32
_MAX_ROWS = 4096
_SCALAR = {bool, int, float, str}
_FLOORS = {"pass_rate_min", "mean_score_min", "p10_score_min"}
_COUNTS = {"critical_failures_max", "minimum_rows"}


def _gates(value: Any) -> dict:
    gates = _fields(value, set(), _FLOORS | _COUNTS)
    if not gates:
        raise ArtifactError("release_slice_requires_gate")
    for key in _FLOORS & gates.keys():
        _bounded_number(gates[key], 0, 1)
    for key in _COUNTS & gates.keys():
        count = gates[key]
        minimum = 1 if key == "minimum_rows" else 0
        if type(count) is not int or not minimum <= count <= _MAX_ROWS:
            raise ArtifactError("invalid_release_slice_count")
    return gates


def _condition(value: Any) -> SliceCondition:
    raw = _fields(value, {"field", "operator", "value"}, {"field", "operator", "value"})
    name, operator, expected = _case_path(raw["field"]), raw["operator"], raw["value"]
    if operator in ("equals", "not_equals", "contains"):
        valid = type(expected) in _SCALAR
    elif operator in ("in", "not_in", "intersects"):
        valid = (
            isinstance(expected, list)
            and 1 <= len(expected) <= 64
            and all(type(item) in _SCALAR for item in expected)
        )
    elif operator in ("gte", "lte", "gt", "lt"):
        valid = type(expected) in (int, float)
    else:
        valid = operator == "exists" and type(expected) is bool
    if not valid:
        raise ArtifactError("invalid_release_slice_condition")
    return SliceCondition(field=name, operator=operator, value=expected)


def _definitions(value: Any) -> list[dict]:
    if not isinstance(value, list) or not 1 <= len(value) <= _MAX_SLICES:
        raise ArtifactError("invalid_release_slice_count")
    return value


def compile_release_slices(value: Any, executed: list[str]) -> dict:
    """Seal membership from the approved row attributes before comparing verdicts."""
    fields = {"definitions", "row_attributes"}
    catalog = _fields(value, fields, fields)
    attributes = catalog["row_attributes"]
    if (
        not isinstance(attributes, dict)
        or attributes.keys() != set(executed)
        or any(not isinstance(labels, dict) for labels in attributes.values())
    ):
        raise ArtifactError("release_slice_attributes_do_not_match_manifest")
    compiled = {}
    for raw in _definitions(catalog["definitions"]):
        fields = {"id", "where", "gates"}
        definition = _fields(raw, fields, fields)
        name = _identifier(definition["id"])
        where = definition["where"]
        if name in compiled or not isinstance(where, list) or not 1 <= len(where) <= 16:
            raise ArtifactError("invalid_release_slice_definition")
        gates = _gates(definition["gates"])
        selector = SliceDefinition(name, tuple(_condition(item) for item in where))
        try:
            members = sorted(
                row for row, labels in attributes.items() if selector.matches(labels)
            )
        except (SliceError, TypeError) as exc:
            raise ArtifactError("invalid_release_slice_attributes") from exc
        compiled[name] = {"id": name, "row_ids": members, "gates": gates}
    return {
        "catalog_fingerprint": _fingerprint(catalog),
        "slices": [compiled[name] for name in sorted(compiled)],
    }


def _measure(
    name: str, rows: dict, selected: list[str], critical: set[str], gates: dict
) -> dict:
    observations = [
        SliceRow(
            row_id=key,
            attributes={},
            passed=rows[key]["passed"],
            score=rows[key]["score"] / 100,
            critical_failure=key in critical and not rows[key]["passed"],
        )
        for key in selected
    ]
    slice_gate = SliceGate(
        **{key: value for key, value in gates.items() if key != "p10_score_min"}
    )
    result = evaluate_slices(
        [SliceDefinition(id=name, gates=slice_gate)], observations
    )[0].to_dict()
    scores = sorted(row.score for row in observations)
    # Nearest-rank 10th percentile, with the minimum for cohorts of at most ten.
    p10 = scores[(len(scores) - 1) // 10] if scores else None
    result["p10_score"] = None if p10 is None else round(p10, 6)
    if p10 is not None and "p10_score_min" in gates and p10 < gates["p10_score_min"]:
        result["gate_passed"] = False
        result["reasons"].append(
            f"p10 score {p10:.4f} below {gates['p10_score_min']:.4f}"
        )
    return result


def evaluate_release_slices(value: Any, paired_plan: dict) -> dict:
    """Score the identical pinned members in both arms and gate the candidate."""
    fields = {"catalog_fingerprint", "slices"}
    plan = _fields(value, fields, fields)
    pin = plan["catalog_fingerprint"]
    if not isinstance(pin, str) or len(pin) != 64 or set(pin) - set("0123456789abcdef"):
        raise ArtifactError("invalid_release_slice_catalog_fingerprint")
    arms = {
        side: {row["row_id"]: row for row in paired_plan[side]["rows"]}
        for side in ("baseline", "candidate")
    }
    critical = {
        key for rows in arms.values() for key, row in rows.items() if row["critical"]
    }
    results = {}
    for raw in _definitions(plan["slices"]):
        fields = {"id", "row_ids", "gates"}
        spec = _fields(raw, fields, fields)
        name = _identifier(spec["id"])
        selected = spec["row_ids"]
        if (
            name in results
            or not isinstance(selected, list)
            or len(selected) > _MAX_ROWS
        ):
            raise ArtifactError("invalid_release_slice_definition")
        ids = [_identifier(key) for key in selected]
        if ids != sorted(set(ids)) or set(ids) - arms["candidate"].keys():
            raise ArtifactError("release_slice_rows_do_not_match_manifest")
        gates = _gates(spec["gates"])
        results[name] = {
            side: _measure(name, rows, ids, critical, gates)
            for side, rows in arms.items()
        }
    failed = sorted(
        name
        for name, report in results.items()
        if not report["candidate"]["gate_passed"]
    )
    return {
        "decision": "fail" if failed else "pass",
        "failed": failed,
        "results": results,
    }
