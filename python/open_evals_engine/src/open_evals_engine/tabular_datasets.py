"""Read bounded fixture tables using the canonical evaluation case fields."""

from __future__ import annotations

import csv
from base64 import b64decode
from collections.abc import Iterable, Sequence
from hashlib import sha256
from io import StringIO
from typing import Any

from .artifacts import PLAN_BYTES, ArtifactError, parse_artifact
from .datasets import ROW_KEYS
from .workbook import worksheet_rows

MAX_ROWS = 1024
_JSON_FIELDS = frozenset({"history", "metadata", "trace"})
_OPTIONAL_JSON_FIELDS = frozenset({"input", "output", "expected", "context"})


def read_pinned_source_bytes(
    source: dict[str, Any], *, binary: bool, maximum: int = PLAN_BYTES
) -> bytes:
    payload = source["base64" if binary else "text"]
    if (
        not isinstance(payload, str)
        or binary
        and len(payload) > ((maximum + 2) // 3) * 4
    ):
        raise ArtifactError("invalid_dataset_preparation_source")
    try:
        data = b64decode(payload, validate=True) if binary else payload.encode("utf-8")
    except ValueError as exc:
        raise ArtifactError("invalid_dataset_preparation_source") from exc
    if len(data) > maximum:
        raise ArtifactError("artifact_too_large")
    if source["sha256"] != sha256(data).hexdigest():
        raise ArtifactError("dataset_source_pin_mismatch")
    return data


def read_json_columns(value: Any) -> list[str]:
    if (
        not isinstance(value, list)
        or len(value) > len(_OPTIONAL_JSON_FIELDS)
        or any(
            not isinstance(name, str) or name not in _OPTIONAL_JSON_FIELDS
            for name in value
        )
        or len(set(value)) != len(value)
    ):
        raise ArtifactError("invalid_tabular_json_columns")
    return sorted(value)


def _field_name(label: object) -> str:
    if not isinstance(label, str):
        raise ArtifactError("invalid_tabular_header")
    name = label.strip().lower()
    return "expected" if name == "expected output" else name


def _table_rows(
    lines: Iterable[Sequence[Any]], json_columns: list[str], *, sparse: bool
) -> list[dict[str, Any]]:
    iterator = iter(lines)
    headers = tuple(_field_name(label) for label in next(iterator, ()))
    names = set(headers)
    if "input" not in names or names - ROW_KEYS or len(names) != len(headers):
        raise ArtifactError("invalid_tabular_header")
    if set(json_columns) - names:
        raise ArtifactError("invalid_tabular_json_columns")

    rows = []
    json_fields = _JSON_FIELDS.union(json_columns)
    for cells in iterator:
        if not cells or all(cell in (None, "") for cell in cells):
            continue
        if len(rows) == MAX_ROWS:
            raise ArtifactError("dataset_row_count_outside_limits")
        if sparse:
            if any(cell is not None for cell in cells[len(headers) :]):
                raise ArtifactError("invalid_tabular_row_width")
        elif len(cells) != len(headers):
            raise ArtifactError("invalid_tabular_row_width")
        row = {}
        for name, cell in zip(headers, cells):
            if cell is None or cell == "":
                continue
            if name in json_fields:
                if not isinstance(cell, str):
                    raise ArtifactError("invalid_tabular_json_cell")
                row[name] = parse_artifact(cell.encode("utf-8"), PLAN_BYTES)
            elif type(cell) in (str, int, float, bool):
                row[name] = cell
            else:
                raise ArtifactError("invalid_tabular_cell_type")
        rows.append(row)
    return rows


def read_csv_rows(
    text: str, delimiter: str, json_columns: list[str]
) -> list[dict[str, Any]]:
    try:
        lines = csv.reader(StringIO(text, newline=""), delimiter=delimiter, strict=True)
        return _table_rows(lines, json_columns, sparse=False)
    except csv.Error as exc:
        raise ArtifactError("invalid_dataset_csv") from exc


def read_workbook_rows(
    data: bytes, sheet_name: str, json_columns: list[str]
) -> list[dict[str, Any]]:
    return _table_rows(
        worksheet_rows(
            data, sheet_name, max_rows=MAX_ROWS + 1, max_columns=len(ROW_KEYS)
        ),
        json_columns,
        sparse=True,
    )
