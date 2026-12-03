"""Read literal cells from one bounded SpreadsheetML worksheet."""

from __future__ import annotations

import math
import posixpath
import re
from collections.abc import Iterator
from io import BytesIO
from typing import Any
from xml.etree.ElementTree import Element, ParseError, TreeBuilder, XMLParser, parse
from zipfile import BadZipFile, ZipFile
from zlib import error as ZipInflateError

from .artifacts import PLAN_BYTES, RECORD_BYTES, ArtifactError

_SPREADSHEET_NS = {
    "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
    "http://purl.oclc.org/ooxml/spreadsheetml/main",
}
_DOCUMENT_REL_NS = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "http://purl.oclc.org/ooxml/officeDocument/relationships",
)
_REL_NS = "{http://schemas.openxmlformats.org/package/2006/relationships}"
_CELL_REF = re.compile(r"([A-Z]{1,3})([1-9][0-9]{0,6})")
_ROW_REF = re.compile(r"[1-9][0-9]{0,6}")
_DECIMAL = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]+)?")
_STRING_INDEX = re.compile(r"[0-9]{1,6}")
_XSTRING_ESCAPE = re.compile(r"_x([0-9a-fA-F]{4})_")


class _WorkbookTree(TreeBuilder):
    def __init__(self) -> None:
        super().__init__()
        self.nodes = 0

    def start(self, tag: str, attrs: dict[str, str]) -> Element:
        self.nodes += 1
        if self.nodes > 65_536:
            raise ArtifactError("xlsx_dataset_xml_outside_limits")
        return super().start(tag, attrs)

    def doctype(self, name: str, pubid: str | None, system: str | None) -> None:
        raise ArtifactError("invalid_dataset_xlsx")


def _xml(archive: ZipFile, path: str) -> Element:
    with archive.open(path) as member:
        return parse(member, parser=XMLParser(target=_WorkbookTree())).getroot()


def _relationships(archive: ZipFile, part: str = "") -> list[Element]:
    directory, name = posixpath.split(part)
    root = _xml(archive, posixpath.join(directory, "_rels", name + ".rels"))
    if root.tag != _REL_NS + "Relationships":
        raise ArtifactError("invalid_dataset_xlsx")
    entries = root.findall(_REL_NS + "Relationship")
    if len({entry.get("Id") for entry in entries}) != len(entries):
        raise ArtifactError("invalid_dataset_xlsx")
    return entries


def _relation_target(
    entries: list[Element],
    kind: str,
    part: str = "",
    *,
    identity: str | None = None,
    required: bool = True,
) -> str | None:
    types = {namespace + "/" + kind for namespace in _DOCUMENT_REL_NS}
    matches = [
        entry
        for entry in entries
        if entry.get("Type") in types
        and (identity is None or identity == entry.get("Id"))
    ]
    if not matches and not required:
        return None
    if len(matches) != 1:
        raise ArtifactError("invalid_dataset_xlsx")
    target = matches[0].get("Target", "")
    if (
        matches[0].get("TargetMode", "Internal") != "Internal"
        or not target
        or "//" in target
        or any(mark in target for mark in ":\\#?")
    ):
        raise ArtifactError("invalid_dataset_xlsx")
    resolved = posixpath.normpath(
        target.lstrip("/")
        if target.startswith("/")
        else posixpath.join(posixpath.dirname(part), target)
    )
    if resolved in (".", "..") or resolved.startswith("../"):
        raise ArtifactError("invalid_dataset_xlsx")
    return resolved


def _decode_text(value: str) -> str:
    if not _XSTRING_ESCAPE.search(value):
        return value
    decoded = _XSTRING_ESCAPE.sub(lambda match: chr(int(match[1], 16)), value)
    return decoded.encode("utf-16-le", "surrogatepass").decode("utf-16-le")


def _text(value: Element, tag: str) -> str:
    return "".join(
        _decode_text(text.text or "")
        for text in (*value.findall(tag + "t"), *value.findall(f"{tag}r/{tag}t"))
    )


def _cell_value(cell: Element, tag: str, strings: list[str]) -> Any:
    kind, value = cell.get("t", "n"), cell.findtext(tag + "v")
    if kind == "e" or cell.find(tag + "f") is not None:
        raise ArtifactError("invalid_xlsx_formula_or_error_cell")
    if kind == "inlineStr":
        inline = cell.find(tag + "is")
        return None if inline is None else _text(inline, tag)
    if value is None or value == "":
        return None
    if kind == "s" and _STRING_INDEX.fullmatch(value):
        return strings[int(value)]
    if kind == "str":
        return _decode_text(value)
    if kind == "d":
        return value
    if kind == "b" and value in ("0", "1"):
        return value == "1"
    if kind == "n" and len(value) <= 64 and _DECIMAL.fullmatch(value):
        number = float(value)
        if math.isfinite(number):
            return int(value) if not any(mark in value for mark in ".Ee") else number
    raise ArtifactError("invalid_tabular_cell_type")


def _sheet_values(
    sheet: Element, tag: str, strings: list[str], max_rows: int, max_columns: int
) -> Iterator[list[Any]]:
    rows = sheet.find(tag + "sheetData")
    if sheet.tag != tag + "worksheet" or rows is None:
        raise ArtifactError("invalid_dataset_xlsx")
    prior_row = 0
    for row in rows.findall(tag + "row"):
        row_ref = row.get("r", str(prior_row + 1))
        if not _ROW_REF.fullmatch(row_ref) or int(row_ref) <= prior_row:
            raise ArtifactError("invalid_dataset_xlsx")
        row_number = int(row_ref)
        if row_number > max_rows:
            raise ArtifactError("dataset_row_count_outside_limits")
        for _ in range(prior_row + 1, row_number):
            yield []
        prior_row = row_number

        cells: list[Any] = []
        prior_column = 0
        for cell in row.findall(tag + "c"):
            column = prior_column + 1
            if (address := cell.get("r")) is not None:
                ref = _CELL_REF.fullmatch(address)
                if not ref or int(ref[2]) != row_number:
                    raise ArtifactError("invalid_dataset_xlsx")
                column = 0
                for letter in ref[1]:
                    column = 26 * column + ord(letter) - ord("A") + 1
            if not prior_column < column <= 16_384:
                raise ArtifactError("invalid_dataset_xlsx")
            prior_column = column
            value = _cell_value(cell, tag, strings)
            if value is None:
                continue
            if column > max_columns:
                raise ArtifactError("invalid_tabular_row_width")
            cells.extend([None] * (column - len(cells) - 1))
            cells.append(value)
        yield cells


def worksheet_rows(
    data: bytes,
    sheet_name: str,
    *,
    max_rows: int,
    max_columns: int,
    max_text_bytes: int = RECORD_BYTES,
) -> Iterator[list[Any]]:
    try:
        with ZipFile(BytesIO(data)) as archive:
            members = archive.infolist()
            if (
                len(members) > 128
                or len({item.filename for item in members}) != len(members)
                or sum(item.file_size for item in members) > 8 * PLAN_BYTES
                or any(item.flag_bits & 1 for item in members)
            ):
                raise ArtifactError("xlsx_dataset_archive_outside_limits")
            workbook_path = _relation_target(_relationships(archive), "officeDocument")
            assert workbook_path is not None
            workbook = _xml(archive, workbook_path)
            if not workbook.tag.startswith("{") or "}" not in workbook.tag:
                raise ArtifactError("invalid_dataset_xlsx")
            ns, local = workbook.tag[1:].split("}", 1)
            if ns not in _SPREADSHEET_NS or local != "workbook":
                raise ArtifactError("invalid_dataset_xlsx")
            tag = "{" + ns + "}"
            selected = [
                sheet
                for sheet in workbook.findall(f"{tag}sheets/{tag}sheet")
                if sheet.get("name") == sheet_name
            ]
            if len(selected) != 1:
                raise ArtifactError("xlsx_dataset_sheet_not_found")
            [sheet] = selected
            ids = [sheet.get("{" + namespace + "}id") for namespace in _DOCUMENT_REL_NS]
            ids = [identity for identity in ids if identity]
            if len(ids) != 1:
                raise ArtifactError("invalid_dataset_xlsx")
            entries = _relationships(archive, workbook_path)
            sheet_path = _relation_target(
                entries, "worksheet", workbook_path, identity=ids[0]
            )
            assert sheet_path is not None
            strings_path = _relation_target(
                entries, "sharedStrings", workbook_path, required=False
            )
            strings = (
                []
                if strings_path is None
                else [
                    _text(item, tag)
                    for item in _xml(archive, strings_path).findall(tag + "si")
                ]
            )
            for row in _sheet_values(
                _xml(archive, sheet_path), tag, strings, max_rows, max_columns
            ):
                for cell in row:
                    if isinstance(cell, str):
                        max_text_bytes -= len(cell.encode("utf-8"))
                        if max_text_bytes < 0:
                            raise ArtifactError("xlsx_dataset_cells_outside_limits")
                yield row
    except ArtifactError:
        raise
    except (
        BadZipFile,
        ParseError,
        ZipInflateError,
        EOFError,
        OSError,
        KeyError,
        IndexError,
        ValueError,
        RuntimeError,
    ) as exc:
        raise ArtifactError("invalid_dataset_xlsx") from exc
