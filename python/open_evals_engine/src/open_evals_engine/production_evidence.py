"""Shared source-mapping and reviewed case projection for production cohorts."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import Any

from open_evals_engine.artifacts import _fingerprint
from open_evals_engine.contracts import EvalCase

_MATERIALIZER_METADATA = {"row_checksum", "dataset_role"}


class SourceMappingError(ValueError):
    """The reviewed case set does not match the claimed source receipts."""


class MaterializedMappingError(ValueError):
    """The source-to-row mapping differs from the approved mapping."""


class MaterializedContentError(ValueError):
    """Materialization changed content bound by the review."""


def production_source_mapping(
    cases: Sequence[EvalCase], sources: Sequence[dict[str, str]]
) -> dict[str, dict[str, str]]:
    expected = {item["id"]: item["checksum"] for item in sources}
    mapped: dict[str, dict[str, str]] = {}
    row_ids: set[str] = set()
    for case in cases:
        metadata = case.metadata or {}
        source_id = str(metadata.get("source_invocation_id") or "")
        checksum = str(metadata.get("source_invocation_checksum") or "")
        row_id = str(metadata.get("row_id") or "")
        if (
            not row_id
            or row_id in row_ids
            or source_id in mapped
            or expected.get(source_id) != checksum
            or case.output in (None, "", [], {})
        ):
            raise SourceMappingError("dataset_does_not_match_claimed_sources")
        row_ids.add(row_id)
        mapped[source_id] = {"checksum": checksum, "row_id": row_id}
    if set(mapped) != set(expected) or len(expected) != len(sources):
        raise SourceMappingError("dataset_does_not_match_claimed_sources")
    return mapped


def reviewed_case_metadata(metadata: dict[str, Any]) -> dict[str, Any]:
    return {
        key: value
        for key, value in metadata.items()
        if key not in _MATERIALIZER_METADATA
    }


def reviewed_case_payload(case: EvalCase) -> dict[str, Any]:
    return {**vars(case), "metadata": reviewed_case_metadata(case.metadata)}


def verify_production_materialization(
    reviewed: Sequence[EvalCase],
    materialized: Sequence[EvalCase],
    sources: Sequence[dict[str, str]],
    *,
    expected_mapping_sha256: str,
    fingerprint: Callable[[Any], str] = _fingerprint,
) -> None:
    """Require both case sets to match the pinned mapping and reviewed content."""
    if not sources:
        raise SourceMappingError("dataset_does_not_match_claimed_sources")
    approved = production_source_mapping(reviewed, sources)
    actual = production_source_mapping(materialized, sources)
    if approved != actual or fingerprint(actual) != expected_mapping_sha256:
        raise MaterializedMappingError("materialized_source_mapping_changed")
    content_by_row = {
        case.row_id: fingerprint(reviewed_case_payload(case)) for case in reviewed
    }
    for case in materialized:
        if fingerprint(reviewed_case_payload(case)) != content_by_row[case.row_id]:
            raise MaterializedContentError("materialized_content_changed_after_review")
