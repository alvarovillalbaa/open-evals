"""Cohort gates, because a global mean hides the failure that matters.

A target at 0.91 overall can be at 0.62 in Spanish, or fail every row that
touches a high-risk tool, and still ship. Averages are the wrong instrument for
finding that: the cohort is small by definition, so its failure is small in the
mean and invisible at the gate.

Slice predicates are declarative rather than arbitrary code. A gate that can run
caller-supplied expressions is a gate that can be argued with, and it turns
every eval contract into an execution surface. The supported operators below are
deliberately narrow; anything needing more belongs in a registered metric.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from math import isfinite
from typing import Any, Literal

Operator = Literal[
    "equals",
    "not_equals",
    "in",
    "not_in",
    "contains",
    "intersects",
    "gte",
    "lte",
    "gt",
    "lt",
    "exists",
]


class SliceError(ValueError):
    """A slice definition cannot be evaluated as written."""


def _label_key(value: Any) -> tuple[bool, Any]:
    # JSON booleans have their own identity. Integer and decimal spellings of
    # the same JSON number still compare equally.
    return type(value) is bool, value


def _matches_operator(
    operator: Operator,
    actual: Any,
    expected: Any,
) -> bool:
    match operator:
        case "equals":
            return _label_key(actual) == _label_key(expected)
        case "not_equals":
            return _label_key(actual) != _label_key(expected)
        case "in":
            return _label_key(actual) in map(_label_key, _as_sequence(expected))
        case "not_in":
            return _label_key(actual) not in map(_label_key, _as_sequence(expected))
        case "contains":
            if isinstance(actual, str):
                return isinstance(expected, str) and expected in actual
            return _is_container(actual) and _label_key(expected) in map(
                _label_key, actual
            )
        case "intersects":
            if not _is_container(actual):
                return False
            keys = set(map(_label_key, _as_sequence(actual)))
            return not keys.isdisjoint(map(_label_key, _as_sequence(expected)))
        case "gte" | "lte" | "gt" | "lt":
            return _compare(operator, actual, expected)
    raise SliceError(f"Unsupported slice operator {operator!r}")


@dataclass(frozen=True)
class SliceCondition:
    """One declarative predicate over a row's attributes.

    ``field`` is a dotted path into the row's slice attributes, so a contract
    can select on ``input.locale`` or ``thread.turn_count`` without the slice
    layer knowing what those mean.
    """

    field: str
    operator: Operator
    value: Any = None

    def matches(self, attributes: Mapping[str, Any]) -> bool:
        actual = _resolve(attributes, self.field)

        if self.operator == "exists":
            return (actual is not None) == bool(
                self.value if self.value is not None else True
            )
        if actual is None:
            # A row missing the attribute is outside the slice, never inside it:
            # silently including it would let an empty cohort look healthy.
            return False
        return _matches_operator(self.operator, actual, self.value)


@dataclass(frozen=True)
class SliceGate:
    """The bar this cohort must clear on its own."""

    pass_rate_min: float | None = None
    mean_score_min: float | None = None
    critical_failures_max: int | None = None
    minimum_rows: int = 1

    def evaluate(self, observed: SliceResult) -> tuple[bool, list[str]]:
        reasons: list[str] = []
        if observed.row_count < self.minimum_rows:
            # Too few rows to judge. Reported, never silently passed: a cohort
            # that vanished from the dataset is a dataset defect.
            return False, [
                f"{observed.row_count} row(s) below the minimum {self.minimum_rows}"
            ]
        if self.pass_rate_min is not None and observed.pass_rate < self.pass_rate_min:
            reasons.append(
                f"pass rate {observed.pass_rate:.4f} below {self.pass_rate_min:.4f}"
            )
        if (
            self.mean_score_min is not None
            and observed.mean_score is not None
            and observed.mean_score < self.mean_score_min
        ):
            reasons.append(
                f"mean score {observed.mean_score:.4f} below {self.mean_score_min:.4f}"
            )
        if (
            self.critical_failures_max is not None
            and observed.critical_failures > self.critical_failures_max
        ):
            reasons.append(
                f"{observed.critical_failures} critical failure(s) exceed "
                f"{self.critical_failures_max}"
            )
        return not reasons, reasons


@dataclass(frozen=True)
class SliceDefinition:
    """A named cohort and the bar it must clear."""

    id: str
    where: tuple[SliceCondition, ...] = field(default_factory=tuple)
    gates: SliceGate = field(default_factory=SliceGate)
    description: str = ""

    def matches(self, attributes: Mapping[str, Any]) -> bool:
        """All conditions must hold; an empty ``where`` matches every row."""
        return all(condition.matches(attributes) for condition in self.where)

    @classmethod
    def from_dict(cls, payload: Mapping[str, Any]) -> SliceDefinition:
        raw_where = payload.get("where") or []
        conditions = tuple(
            SliceCondition(
                field=str(item["field"]),
                operator=item["operator"],
                value=item.get("value"),
            )
            for item in raw_where
        )
        raw_gates = payload.get("gates") or {}
        return cls(
            id=str(payload["id"]),
            where=conditions,
            gates=SliceGate(
                pass_rate_min=raw_gates.get("pass_rate_min"),
                mean_score_min=raw_gates.get("mean_score_min"),
                critical_failures_max=raw_gates.get("critical_failures_max"),
                minimum_rows=int(raw_gates.get("minimum_rows", 1)),
            ),
            description=str(payload.get("description") or ""),
        )


@dataclass(frozen=True)
class SliceResult:
    """What one cohort actually scored."""

    slice_id: str
    row_count: int
    passed_rows: int
    critical_failures: int
    mean_score: float | None
    gate_passed: bool = True
    reasons: tuple[str, ...] = field(default_factory=tuple)

    @property
    def pass_rate(self) -> float:
        if not self.row_count:
            return 0.0
        return self.passed_rows / self.row_count

    def to_dict(self) -> dict[str, Any]:
        return {
            "slice_id": self.slice_id,
            "row_count": self.row_count,
            "passed_rows": self.passed_rows,
            "pass_rate": round(self.pass_rate, 6),
            "mean_score": (
                None if self.mean_score is None else round(self.mean_score, 6)
            ),
            "critical_failures": self.critical_failures,
            "gate_passed": self.gate_passed,
            "reasons": list(self.reasons),
        }


@dataclass(frozen=True)
class SliceRow:
    """One row reduced to what slicing needs."""

    row_id: str
    attributes: Mapping[str, Any]
    passed: bool
    score: float | None = None
    critical_failure: bool = False


def evaluate_slices(
    definitions: Sequence[SliceDefinition], rows: Sequence[SliceRow]
) -> tuple[SliceResult, ...]:
    """Score every cohort independently and apply its own gate."""
    results: list[SliceResult] = []
    for definition in definitions:
        members = [row for row in rows if definition.matches(row.attributes)]
        scores = [row.score for row in members if row.score is not None]
        observed = SliceResult(
            slice_id=definition.id,
            row_count=len(members),
            passed_rows=sum(1 for row in members if row.passed),
            critical_failures=sum(1 for row in members if row.critical_failure),
            mean_score=(sum(scores) / len(scores)) if scores else None,
        )
        gate_passed, reasons = definition.gates.evaluate(observed)
        results.append(
            SliceResult(
                slice_id=observed.slice_id,
                row_count=observed.row_count,
                passed_rows=observed.passed_rows,
                critical_failures=observed.critical_failures,
                mean_score=observed.mean_score,
                gate_passed=gate_passed,
                reasons=tuple(reasons),
            )
        )
    return tuple(results)


def worst_slices(
    results: Sequence[SliceResult], *, limit: int = 5
) -> tuple[SliceResult, ...]:
    """Cohorts most in need of attention, failing gates first.

    What a release report should lead with: the global mean is the number least
    likely to tell you something you did not already know.
    """
    return tuple(
        sorted(results, key=lambda item: (item.gate_passed, item.pass_rate))[:limit]
    )


def _resolve(attributes: Mapping[str, Any], path: str) -> Any:
    current: Any = attributes
    for part in path.split("."):
        if isinstance(current, Mapping) and part in current:
            current = current[part]
        else:
            return None
    return current


def _as_sequence(value: Any) -> Sequence[Any]:
    if value is None:
        return ()
    if isinstance(value, (list, tuple, set, frozenset)):
        return tuple(value)
    return (value,)


def _is_container(value: Any) -> bool:
    return isinstance(value, (str, list, tuple, set, frozenset))


def _compare(operator: str, actual: Any, expected: Any) -> bool:
    if not all(
        type(operand) is int or type(operand) is float and isfinite(operand)
        for operand in (actual, expected)
    ):
        raise SliceError(
            f"Operator {operator!r} needs finite numeric operands, got "
            f"{actual!r} and {expected!r}"
        )
    match operator:
        case "gte":
            return actual >= expected
        case "lte":
            return actual <= expected
        case "gt":
            return actual > expected
        case "lt":
            return actual < expected
    return False


__all__ = (
    "Operator",
    "SliceCondition",
    "SliceDefinition",
    "SliceError",
    "SliceGate",
    "SliceResult",
    "SliceRow",
    "evaluate_slices",
    "worst_slices",
)
