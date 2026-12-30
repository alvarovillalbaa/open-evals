"""Read scenario catalogs for synthetic input prompts."""

from __future__ import annotations

import csv
from collections.abc import Iterable, Sequence
from io import StringIO
from typing import Any

from .artifacts import ArtifactError, _fields
from .tabular_datasets import read_pinned_source_bytes
from .workbook import worksheet_rows


def legacy_scenario_csv(text: str) -> list[dict[str, Any]]:
    """Match the local Clous CSV conventions used by saved scenario fixtures."""
    try:
        dialect = csv.Sniffer().sniff(text[:2048], delimiters=";,")
    except csv.Error:
        return list(csv.DictReader(text.splitlines(), delimiter=";"))
    return list(csv.DictReader(text.splitlines(), dialect=dialect))


def scenario_rows_from_cells(
    table: Iterable[Sequence[Any]], *, strict: bool = False
) -> list[dict[str, Any]]:
    rows = iter(table)
    labels = [
        str(value).strip() if value is not None else "" for value in next(rows, ())
    ]
    headers = [
        label or f"column_{index}" for index, label in enumerate(labels, start=1)
    ]
    if strict and (not headers or len(set(headers)) != len(headers)):
        raise ArtifactError("invalid_scenario_table_header")

    result = []
    for cells in rows:
        if strict and len(cells) > len(headers):
            raise ArtifactError("invalid_scenario_table_row")
        row = {}
        for index, value in enumerate(cells):
            if value in (None, ""):
                continue
            key = headers[index] if index < len(headers) else f"column_{index + 1}"
            row[key] = value
        if row or not strict:
            result.append(row)
    return result


def read_scenario_source(
    value: Any, *, max_rows: int, max_bytes: int
) -> list[dict[str, Any]]:
    source_format = value.get("format") if isinstance(value, dict) else None
    base = {"format", "sha256"}
    if source_format == "xlsx":
        fields = base | {"base64", "sheet"}
        source = _fields(value, fields, fields)
        sheet = source["sheet"]
        if not isinstance(sheet, str) or not sheet.strip() or len(sheet) > 31:
            raise ArtifactError("invalid_scenario_table_sheet")
        data = read_pinned_source_bytes(source, binary=True, maximum=max_bytes)
        rows = scenario_rows_from_cells(
            worksheet_rows(
                data,
                sheet,
                max_rows=max_rows + 1,
                max_columns=64,
                max_text_bytes=max_bytes,
            ),
            strict=True,
        )
    elif source_format == "csv":
        fields = base | {"text"}
        source = _fields(value, fields, fields | {"delimiter"})
        delimiter = source.get("delimiter", ",")
        if delimiter not in (",", ";", "\t"):
            raise ArtifactError("invalid_scenario_csv_delimiter")
        data = read_pinned_source_bytes(source, binary=False, maximum=max_bytes)
        try:
            table = csv.DictReader(
                StringIO(data.decode("utf-8-sig"), newline=""),
                delimiter=delimiter,
                strict=True,
            )
            headers = table.fieldnames or []
            if (
                not 1 <= len(headers) <= 64
                or any(not name.strip() for name in headers)
                or len(set(headers)) != len(headers)
            ):
                raise ArtifactError("invalid_scenario_table_header")
            rows = []
            for row in table:
                if None in row or None in row.values():
                    raise ArtifactError("invalid_scenario_table_row")
                if len(rows) == max_rows:
                    raise ArtifactError("synthetic_scenario_count_outside_limits")
                rows.append(row)
        except csv.Error as exc:
            raise ArtifactError("invalid_scenario_csv") from exc
    else:
        raise ArtifactError("invalid_scenario_source")
    if not 1 <= len(rows) <= max_rows:
        raise ArtifactError("synthetic_scenario_count_outside_limits")
    return rows
