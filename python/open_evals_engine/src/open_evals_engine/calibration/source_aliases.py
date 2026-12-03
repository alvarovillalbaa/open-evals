"""Validate the private source bindings for calibration previews and archives."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from .paired import _ID


@dataclass(frozen=True)
class CalibrationSourceAliases:
    evaluator: str
    rows: dict[str, str]
    runs: dict[str, str]


def _source(value: object) -> CalibrationSourceAliases:
    if not isinstance(value, dict) or value.keys() != {"evaluator", "rows", "runs"}:
        raise ValueError("Invalid calibration input fields")
    return CalibrationSourceAliases(value["evaluator"], value["rows"], value["runs"])


def _portable(value: object) -> bool:
    return isinstance(value, str) and _ID.fullmatch(value) is not None


def _distinct_aliases(values: dict[str, str]) -> bool:
    aliases = set(values.values())
    return len(aliases) == len(values) and aliases.isdisjoint(values)


def _valid_rows(rows: dict[str, str]) -> bool:
    return (
        isinstance(rows, dict)
        and all(
            isinstance(row, str) and row and _portable(alias)
            for row, alias in rows.items()
        )
        and _distinct_aliases(rows)
    )


def read_preview_source_aliases(
    sources: object, *, slot: str, is_run_id: Callable[[str], bool]
) -> CalibrationSourceAliases:
    """Read an owner-local binding before looking up a reserved preview run."""
    source = _source(sources)
    runs = source.runs
    if (
        not _portable(slot)
        or not _portable(source.evaluator)
        or not isinstance(runs, dict)
        or slot not in runs
        or not 1 <= len(runs) <= 64
        or any(
            not _portable(alias) or not isinstance(run, str) or not is_run_id(run)
            for alias, run in runs.items()
        )
        or not _distinct_aliases(runs)
        or not isinstance(source.rows, dict)
        or not 1 <= len(source.rows) <= 2048
        or not _valid_rows(source.rows)
    ):
        raise ValueError("Invalid private calibration source aliases")
    return source


def read_archive_source_aliases(
    sources: object, *, protocol: dict[str, Any], is_run_id: Callable[[str], bool]
) -> CalibrationSourceAliases:
    """Require the local aliases to cover the exact cohort and slots of a sealed protocol."""
    return read_reserved_source_aliases(
        sources,
        row_ids=set(protocol["rows"]),
        slots={slot for pair in protocol["runs"] for slot in pair.values()},
        is_run_id=is_run_id,
    )


def read_reserved_source_aliases(
    sources: object,
    *,
    row_ids: set[str],
    slots: set[str],
    is_run_id: Callable[[str], bool],
) -> CalibrationSourceAliases:
    """Resolve owner-local IDs against a sealed row and slot manifest."""
    source = _source(sources)
    if not _portable(source.evaluator):
        raise ValueError("Calibration requires a named evaluator")
    rows, runs = source.rows, source.runs
    if (
        not _valid_rows(rows)
        or set(rows.values()) != row_ids
        or not isinstance(runs, dict)
        or runs.keys() != slots
        or any(not isinstance(run, str) or not is_run_id(run) for run in runs.values())
        or not _distinct_aliases(runs)
    ):
        raise ValueError(
            "Local source aliases must bind the exact reserved rows and runs"
        )
    return source
