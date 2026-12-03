"""Verify stable row references across pinned fixture dataset versions."""

from __future__ import annotations

from hashlib import sha256
from typing import Any

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    validate_json,
)
from open_evals_engine.dataset_materializer import _canonical_json_bytes
from open_evals_engine.dataset_preparation import _KINDS, _MAX_ROWS, _prepare_source
from open_evals_engine.datasets import ROW_KEYS

REFERENCE_AUDIT_BYTES = 2 * PLAN_BYTES + 256 * 1024
REQUEST_SCHEMA = "open-evals-dataset-reference-audit-request-v1"
REPORT_SCHEMA = "open-evals-dataset-reference-audit-report-v1"
MAPPED_REQUEST_SCHEMA = "open-evals-dataset-reference-audit-request-v2"
MAPPED_REPORT_SCHEMA = "open-evals-dataset-reference-audit-report-v2"
_ID_ALIASES = ("row_id", "id", "case_id")


def _read_dataset(value: Any, kind: str) -> tuple[dict[str, Any], dict[str, str]]:
    fields = {"dataset_id", "version", "source"}
    dataset = _fields(value, fields, fields)
    dataset_id = _identifier(dataset["dataset_id"])
    version = _identifier(dataset["version"])
    rows, source = _prepare_source(dataset["source"], kind)
    indexed = {}
    for row in rows:
        if row.keys() - ROW_KEYS:
            raise ArtifactError("invalid_dataset_reference_row")
        metadata = row.get("metadata") or {}
        aliases = (row.get("id"), *(metadata.get(name) for name in _ID_ALIASES))
        ids = {_identifier(item) for item in aliases if item not in (None, "")}
        if len(ids) != 1:
            raise ArtifactError("dataset_reference_requires_unambiguous_authored_id")
        (row_id,) = ids
        if row_id in indexed:
            raise ArtifactError("duplicate_dataset_reference_source_row")
        payload = {
            name: item for name, item in row.items() if name not in ("id", "metadata")
        }
        payload["metadata"] = {
            name: item for name, item in metadata.items() if name not in _ID_ALIASES
        }
        indexed[row_id] = sha256(_canonical_json_bytes(payload)).hexdigest()
    return {
        "dataset_id": dataset_id,
        "version": version,
        "source": source,
        "row_count": len(rows),
    }, indexed


def _selection(value: Any) -> list:
    if not isinstance(value, list) or not 1 <= len(value) <= _MAX_ROWS:
        raise ArtifactError("invalid_dataset_reference_audit_selection")
    return value


def _mapped_selection(value: Any) -> tuple[list[tuple[str, str]], dict[str, str]]:
    fields = {"review_ref", "row_links", "sha256"}
    mapping = _fields(value, fields, fields)
    review_ref = _identifier(mapping["review_ref"])
    links = _selection(mapping["row_links"])
    pin = _fingerprint({"review_ref": review_ref, "row_links": links})
    if mapping["sha256"] != pin:
        raise ArtifactError("dataset_reference_mapping_pin_mismatch")
    pair_fields = {"baseline_row_id", "candidate_row_id"}
    pairs = []
    for item in links:
        link = _fields(item, pair_fields, pair_fields)
        pairs.append(
            (
                _identifier(link["baseline_row_id"]),
                _identifier(link["candidate_row_id"]),
            )
        )
    return pairs, {"review_ref": review_ref, "sha256": pin}


def audit_dataset_references(value: Any) -> dict[str, Any]:
    """Replay two pinned sources and report exact reference continuity."""
    try:
        validate_json(value)
        if len(encode_artifact(value)) > REFERENCE_AUDIT_BYTES:
            raise ArtifactError("artifact_too_large")
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    mapped = isinstance(value, dict) and value.get("schema") == MAPPED_REQUEST_SCHEMA
    fields = {
        "schema",
        "kind",
        "baseline",
        "candidate",
        "mapping" if mapped else "row_ids",
    }
    request = _fields(value, fields, fields)
    if not mapped and request["schema"] != REQUEST_SCHEMA:
        raise ArtifactError("unsupported_dataset_reference_audit_request")
    kind = request["kind"]
    if not isinstance(kind, str) or kind not in _KINDS:
        raise ArtifactError("invalid_dataset_reference_audit_selection")
    mapping_receipt = None
    if mapped:
        pairs, mapping_receipt = _mapped_selection(request["mapping"])
    else:
        row_ids = [_identifier(row_id) for row_id in _selection(request["row_ids"])]
        pairs = [(row_id, row_id) for row_id in row_ids]
    baseline_ids = {baseline_id for baseline_id, _ in pairs}
    if len(baseline_ids) != len(pairs) or len(
        {candidate_id for _, candidate_id in pairs}
    ) != len(pairs):
        raise ArtifactError("duplicate_dataset_reference_audit_selection")

    baseline, before = _read_dataset(request["baseline"], kind)
    candidate, after = _read_dataset(request["candidate"], kind)
    if not baseline_ids.issubset(before):
        raise ArtifactError("dataset_reference_missing_from_baseline")
    results = []
    counts = dict.fromkeys(("unchanged", "changed", "missing"), 0)
    for baseline_id, candidate_id in pairs:
        prior = before[baseline_id]
        current = after.get(candidate_id)
        status = (
            "missing"
            if current is None
            else "unchanged"
            if current == prior
            else "changed"
        )
        counts[status] += 1
        identifiers = (
            {"baseline_row_id": baseline_id, "candidate_row_id": candidate_id}
            if mapped
            else {"row_id": baseline_id}
        )
        results.append(
            {
                **identifiers,
                "status": status,
                "baseline_row_sha256": prior,
                "candidate_row_sha256": current,
            }
        )
    report = {
        "schema": MAPPED_REPORT_SCHEMA if mapped else REPORT_SCHEMA,
        "kind": kind,
        "baseline": baseline,
        "candidate": candidate,
        "rows": results,
        "counts": counts,
        "decision": "fail" if counts["changed"] or counts["missing"] else "pass",
    }
    if mapping_receipt is not None:
        report["mapping"] = mapping_receipt
    return {**report, "fingerprint": _fingerprint(report)}
