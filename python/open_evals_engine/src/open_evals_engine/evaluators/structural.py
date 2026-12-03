"""Deterministic checks over an output's structure and exact content.

The cheapest, most reliable evaluators available: a classifier that must emit
one of five labels, an output that must parse as JSON, a score that must fall in
0..100. Running an LLM judge over any of these is slower, costlier, and less
accurate than checking directly -- and a judge can be argued out of a correct
verdict in a way that ``==`` cannot.
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping, Sequence
from datetime import date, datetime
from typing import Any

from open_evals_engine.evaluators.trajectory import AssertionOutcome


class StructuralError(ValueError):
    """A structural check is configured in a way that cannot be evaluated."""


_CALENDAR_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_OFFSET_TIMESTAMP = re.compile(
    _CALENDAR_DATE.pattern
    + r"T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?"
    + r"(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])"
)


# --------------------------------------------------------------------------
# Exact and textual
# --------------------------------------------------------------------------


def text_equals(output: Any, reference: Any) -> AssertionOutcome:
    if not isinstance(reference, str):
        raise StructuralError("Text equality requires a string reference")
    matched = isinstance(output, str) and output == reference
    return AssertionOutcome.of(
        matched, "exact text match" if matched else "text did not match exactly"
    )


def text_contains(output: Any, reference: Any) -> AssertionOutcome:
    if not isinstance(reference, str) or not reference:
        raise StructuralError("Text containment requires a nonempty string reference")
    matched = isinstance(output, str) and reference in output
    return AssertionOutcome.of(
        matched, "literal substring found" if matched else "literal substring absent"
    )


def text_field(output: Any, path: str) -> Any:
    """Read one explicitly selected field of a captured structured output."""
    if (
        not isinstance(path, str)
        or path.startswith("$")
        or any(not part for part in path.split("."))
    ):
        raise StructuralError("Text field checks require a dotted field path")
    if not isinstance(output, (Mapping, list)):
        raise StructuralError("Text field checks require a structured output")
    try:
        return _resolve_path(output, path)
    except KeyError as exc:
        raise StructuralError("Selected text field is missing from the output") from exc


def equals(
    output: Any, expected: Any, *, case_sensitive: bool = True
) -> AssertionOutcome:
    if isinstance(output, str) and isinstance(expected, str) and not case_sensitive:
        matched = output.strip().casefold() == expected.strip().casefold()
    else:
        matched = output == expected
    return AssertionOutcome.of(
        matched, "exact match" if matched else f"expected {expected!r}, got {output!r}"
    )


def contains_all(
    output: str, needles: Sequence[str], *, case_sensitive: bool = True
) -> AssertionOutcome:
    haystack = output if case_sensitive else output.casefold()
    missing = [
        needle
        for needle in needles
        if (needle if case_sensitive else needle.casefold()) not in haystack
    ]
    return AssertionOutcome.of(
        not missing, "all present" if not missing else f"missing {missing}"
    )


def contains_any(
    output: str, needles: Sequence[str], *, case_sensitive: bool = True
) -> AssertionOutcome:
    haystack = output if case_sensitive else output.casefold()
    found = [
        needle
        for needle in needles
        if (needle if case_sensitive else needle.casefold()) in haystack
    ]
    return AssertionOutcome.of(
        bool(found), f"found {found}" if found else f"none of {list(needles)} present"
    )


def matches_regex(output: str, pattern: str) -> AssertionOutcome:
    try:
        compiled = re.compile(pattern)
    except re.error as exc:
        raise StructuralError(f"Invalid regex {pattern!r}: {exc}") from exc
    matched = bool(compiled.search(output))
    return AssertionOutcome.of(
        matched, "pattern matched" if matched else f"no match for {pattern!r}"
    )


# --------------------------------------------------------------------------
# JSON shape
# --------------------------------------------------------------------------


def is_valid_json(output: Any) -> AssertionOutcome:
    """Structured output is valid by construction; text must parse as JSON."""
    if isinstance(output, (Mapping, list)):
        return AssertionOutcome.of(True, "structured output")
    try:
        json.loads(output)
    except (TypeError, json.JSONDecodeError) as exc:
        return AssertionOutcome.of(False, f"not valid JSON: {exc}")
    return AssertionOutcome.of(True, "valid JSON")


def json_path_equals(output: Any, *, path: str, expected: Any) -> AssertionOutcome:
    """Compare one dotted path inside a JSON payload.

    The classifier workhorse: ``$.classification == "rejected"`` is a complete,
    deterministic check that needs no model at all.
    """
    payload = _as_payload(output)
    try:
        actual = _resolve_path(payload, path)
    except KeyError as exc:
        return AssertionOutcome.of(False, f"path {path} not present ({exc})")
    matched = actual == expected
    return AssertionOutcome.of(
        matched,
        f"{path} == {expected!r}"
        if matched
        else f"{path}: expected {expected!r}, got {actual!r}",
    )


def has_keys(output: Any, *, keys: Sequence[str]) -> AssertionOutcome:
    # Text that is not JSON has no keys: that is a verdict, not an error.
    try:
        payload = _as_payload(output)
    except StructuralError:
        return AssertionOutcome.of(False, "output is not a JSON object")
    if not isinstance(payload, Mapping):
        return AssertionOutcome.of(False, "output is not an object")
    missing = [key for key in keys if key not in payload]
    return AssertionOutcome.of(
        not missing, "all keys present" if not missing else f"missing keys {missing}"
    )


def numeric_within(
    output: Any,
    *,
    minimum: float | None = None,
    maximum: float | None = None,
    path: str | None = None,
) -> AssertionOutcome:
    """Bound a numeric output, optionally at a JSON path."""
    value = output
    if path:
        payload = _as_payload(output)
        try:
            value = _resolve_path(payload, path)
        except KeyError as exc:
            return AssertionOutcome.of(False, f"path {path} not present ({exc})")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return AssertionOutcome.of(False, f"{value!r} is not numeric")
    if minimum is not None and value < minimum:
        return AssertionOutcome.of(False, f"{value} below minimum {minimum}")
    if maximum is not None and value > maximum:
        return AssertionOutcome.of(False, f"{value} above maximum {maximum}")
    return AssertionOutcome.of(True, f"{value} within bounds")


def temporal_within(
    output: Any,
    *,
    minimum: str | None = None,
    maximum: str | None = None,
    path: str | None = None,
) -> AssertionOutcome:
    """Check inclusive bounds for a calendar date or an offset-aware instant."""
    if minimum is None and maximum is None:
        raise StructuralError("Temporal bounds require a minimum or maximum")
    if path is not None and (not isinstance(path, str) or not path):
        raise StructuralError("Temporal field checks require a dotted path")
    try:
        lower = _parse_temporal(minimum) if minimum is not None else None
        upper = _parse_temporal(maximum) if maximum is not None else None
    except ValueError as exc:
        raise StructuralError("Invalid temporal bound") from exc
    if lower is not None and upper is not None:
        if type(lower) is not type(upper):
            raise StructuralError("Temporal bounds must have the same kind")
        if lower > upper:
            raise StructuralError("Temporal minimum exceeds maximum")
    try:
        raw = _resolve_path(_as_payload(output), path) if path is not None else output
        observed = _parse_temporal(raw)
    except (KeyError, ValueError):
        return AssertionOutcome.of(False, "missing or invalid temporal output")
    if type(observed) is not type(lower if lower is not None else upper):
        return AssertionOutcome.of(False, "temporal output has a different kind")
    matched = (lower is None or observed >= lower) and (
        upper is None or observed <= upper
    )
    return AssertionOutcome.of(
        matched, "within temporal bounds" if matched else "outside temporal bounds"
    )


def _parse_temporal(value: Any) -> date | datetime:
    if isinstance(value, str):
        if _CALENDAR_DATE.fullmatch(value):
            return date.fromisoformat(value)
        if _OFFSET_TIMESTAMP.fullmatch(value):
            return datetime.fromisoformat(value)
    raise ValueError("Expected a calendar date or offset-aware timestamp")


def one_of(
    output: Any, *, allowed: Sequence[Any], path: str | None = None
) -> AssertionOutcome:
    """Constrain an output to a closed label set. The classifier gate."""
    value = output
    if path:
        payload = _as_payload(output)
        try:
            value = _resolve_path(payload, path)
        except KeyError as exc:
            return AssertionOutcome.of(False, f"path {path} not present ({exc})")
    matched = value in allowed
    return AssertionOutcome.of(
        matched,
        f"{value!r} allowed" if matched else f"{value!r} not in {list(allowed)}",
    )


def set_equals(output: Sequence[Any], expected: Sequence[Any]) -> AssertionOutcome:
    actual, wanted = set(output), set(expected)
    if actual == wanted:
        return AssertionOutcome.of(True, "sets match")
    detail = []
    if missing := sorted(map(str, wanted - actual)):
        detail.append(f"missing {missing}")
    if extra := sorted(map(str, actual - wanted)):
        detail.append(f"unexpected {extra}")
    return AssertionOutcome.of(False, "; ".join(detail))


def is_subset_of(output: Sequence[Any], allowed: Sequence[Any]) -> AssertionOutcome:
    extra = sorted(map(str, set(output) - set(allowed)))
    return AssertionOutcome.of(
        not extra, "subset satisfied" if not extra else f"unexpected {extra}"
    )


# --------------------------------------------------------------------------


def _as_payload(output: Any) -> Any:
    if isinstance(output, (Mapping, list)):
        return output
    if isinstance(output, str):
        try:
            return json.loads(output)
        except json.JSONDecodeError as exc:
            raise StructuralError(f"Output is not JSON: {exc}") from exc
    return output


def _resolve_path(payload: Any, path: str) -> Any:
    """Resolve a dotted path, tolerating a leading ``$.`` and list indices."""
    current = payload
    for part in path.removeprefix("$").strip(".").split("."):
        if not part:
            continue
        if isinstance(current, Mapping):
            if part not in current:
                raise KeyError(part)
            current = current[part]
        elif isinstance(current, Sequence) and not isinstance(current, str):
            try:
                current = current[int(part)]
            except (ValueError, IndexError) as exc:
                raise KeyError(part) from exc
        else:
            raise KeyError(part)
    return current


__all__ = (
    "StructuralError",
    "contains_all",
    "contains_any",
    "equals",
    "has_keys",
    "is_subset_of",
    "is_valid_json",
    "json_path_equals",
    "matches_regex",
    "numeric_within",
    "one_of",
    "set_equals",
    "temporal_within",
    "text_contains",
    "text_equals",
    "text_field",
)
