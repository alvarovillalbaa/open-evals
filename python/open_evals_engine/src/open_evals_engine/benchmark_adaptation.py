"""Seal and replay row lineage between reviewed benchmark revisions."""

from __future__ import annotations

import json
import re
from typing import Any

from .artifacts import (
    RECORD_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    encode_artifact,
    validate_json,
)
from .dataset_materializer import _canonical_json_bytes
from .dataset_revision_artifact import prepare_dataset_revision

REQUEST_SCHEMA = "open-evals-benchmark-adaptation-request-v1"
RECORD_SCHEMA = "open-evals-benchmark-adaptation-v1"
VERIFY_BYTES = 2 * RECORD_BYTES + 4096
_PIN = re.compile(r"[0-9a-f]{64}")
# A cardinality of 2 means two or more rows on that side.
_CARDINALITIES = {
    "retained": (1, 1),
    "transformed": (1, 1),
    "split": (1, 2),
    "merged": (2, 1),
    "excluded": (1, 0),
    "not_applicable": (1, 0),
    "new_local_task": (0, 1),
}
_REVISION_METADATA = {
    "dataset_name",
    "id",
    "row_id",
    "case_id",
    "row_checksum",
    "provenance",
    "creator",
    "reviewer",
    "approved_at",
    "source_reason",
}


def _pin(value: Any) -> str:
    if not isinstance(value, str) or not _PIN.fullmatch(value):
        raise ArtifactError("invalid_benchmark_adaptation_pin")
    return value


def _revision(value: Any) -> tuple[dict[str, Any], dict[str, bytes]]:
    fields = {"request", "expected_fingerprint"}
    source = _fields(value, fields, fields)
    pin = _pin(source["expected_fingerprint"])
    replayed = prepare_dataset_revision(source["request"])
    if replayed["fingerprint"] != pin:
        raise ArtifactError("benchmark_adaptation_revision_pin_mismatch")
    cases = {}
    for line in replayed["rows_jsonl"].split("\n")[:-1]:
        row = json.loads(line)
        metadata = row["metadata"]
        row["metadata"] = {
            name: item
            for name, item in metadata.items()
            if name not in _REVISION_METADATA
        }
        cases[metadata["row_id"]] = _canonical_json_bytes(row)
    plan = replayed["plan"]
    return {
        "fingerprint": pin,
        "dataset_key": plan["dataset_key"],
        "rows_checksum": plan["rows_checksum"],
        "row_count": plan["row_count"],
    }, cases


def _index_lineage_ids(ids: Any, rows: dict[str, bytes], covered: set[str]) -> None:
    if not isinstance(ids, list):
        raise ArtifactError("invalid_benchmark_adaptation_row_ids")
    for row_id in ids:
        if not isinstance(row_id, str) or row_id not in rows:
            raise ArtifactError("benchmark_adaptation_unknown_row")
        if row_id in covered:
            raise ArtifactError("benchmark_adaptation_duplicate_row")
        covered.add(row_id)


def _lineage(
    value: Any, parent: dict[str, bytes], child: dict[str, bytes]
) -> dict[str, int]:
    if not isinstance(value, list) or not 1 <= len(value) <= len(parent) + len(child):
        raise ArtifactError("invalid_benchmark_adaptation_lineage")
    counts = dict.fromkeys(_CARDINALITIES, 0)
    parent_covered: set[str] = set()
    child_covered: set[str] = set()
    fields = {"kind", "parent_rows", "child_rows"}
    for item in value:
        entry = _fields(item, fields, fields | {"reason"})
        kind = entry["kind"]
        if not isinstance(kind, str) or kind not in _CARDINALITIES:
            raise ArtifactError("invalid_benchmark_adaptation_relation")
        if "reason" in entry:
            reason = entry["reason"]
            if not isinstance(reason, str) or not reason.strip() or len(reason) > 1024:
                raise ArtifactError("invalid_benchmark_adaptation_reason")
        parent_ids, child_ids = entry["parent_rows"], entry["child_rows"]
        _index_lineage_ids(parent_ids, parent, parent_covered)
        _index_lineage_ids(child_ids, child, child_covered)
        if (min(len(parent_ids), 2), min(len(child_ids), 2)) != _CARDINALITIES[kind]:
            raise ArtifactError("benchmark_adaptation_cardinality_mismatch")
        if kind in ("retained", "transformed"):
            same = parent[parent_ids[0]] == child[child_ids[0]]
            if same != (kind == "retained"):
                raise ArtifactError("benchmark_adaptation_content_mismatch")
        counts[kind] += 1
    if parent_covered != parent.keys() or child_covered != child.keys():
        raise ArtifactError("benchmark_adaptation_coverage_mismatch")
    return counts


def _prepare_adaptation(
    value: Any,
) -> tuple[dict[str, Any], dict[str, bytes], dict[str, bytes]]:
    fields = {"schema", "parent", "child", "transformation", "lineage"}
    request = _fields(value, fields, fields)
    if request["schema"] != REQUEST_SCHEMA:
        raise ArtifactError("unsupported_benchmark_adaptation_request")
    transformation = _fields(
        request["transformation"], {"ref", "sha256"}, {"ref", "sha256"}
    )
    ref = transformation["ref"]
    if not isinstance(ref, str) or not ref.strip() or len(ref) > 1024:
        raise ArtifactError("invalid_benchmark_adaptation_transformation")
    _pin(transformation["sha256"])
    parent, parent_rows = _revision(request["parent"])
    child, child_rows = _revision(request["child"])
    if parent["fingerprint"] == child["fingerprint"]:
        raise ArtifactError("benchmark_adaptation_identical_revisions")
    counts = _lineage(request["lineage"], parent_rows, child_rows)
    body = {
        "schema": RECORD_SCHEMA,
        "comparability": "non_comparable",
        "parent": parent,
        "child": child,
        "transformation": transformation,
        "lineage": request["lineage"],
        "counts": counts,
    }
    try:
        validate_json(body)
        if len(encode_artifact(body)) > RECORD_BYTES - 1024:
            raise ArtifactError("artifact_too_large")
    except UnicodeError as exc:
        raise ArtifactError("invalid_benchmark_adaptation_text") from exc
    return {**body, "fingerprint": _fingerprint(body)}, parent_rows, child_rows


def prepare_benchmark_adaptation(value: Any) -> dict[str, Any]:
    """Bind a complete, non-comparable adaptation to two exact reviewed revisions."""
    return _prepare_adaptation(value)[0]


def _verify_adaptation(
    value: Any,
) -> tuple[dict[str, Any], dict[str, bytes], dict[str, bytes]]:
    fields = {"request", "record", "expected_fingerprint"}
    proof = _fields(value, fields, fields)
    expected = _pin(proof["expected_fingerprint"])
    reproduced, parent, child = _prepare_adaptation(proof["request"])
    if reproduced["fingerprint"] != expected:
        raise ArtifactError("benchmark_adaptation_record_pin_mismatch")
    try:
        validate_json(proof["record"])
        if encode_artifact(proof["record"]) != encode_artifact(reproduced):
            raise ArtifactError("benchmark_adaptation_record_replay_mismatch")
    except UnicodeError as exc:
        raise ArtifactError("invalid_benchmark_adaptation_text") from exc
    return reproduced, parent, child


def verify_benchmark_adaptation(value: Any) -> dict[str, Any]:
    reproduced, _, _ = _verify_adaptation(value)
    return {
        "verified": True,
        "scope": "reviewed_revision_lineage",
        "fingerprint": reproduced["fingerprint"],
        "comparability": reproduced["comparability"],
    }
