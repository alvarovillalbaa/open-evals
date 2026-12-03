"""Measure dataset coverage for a declared inventory without running targets."""

from __future__ import annotations

from collections import defaultdict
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
from open_evals_engine.dataset_preparation import _replay_prepared_dataset

COVERAGE_BYTES = 4 * PLAN_BYTES
REQUEST_SCHEMA = "open-evals-dataset-coverage-request-v1"
REPORT_SCHEMA = "open-evals-dataset-coverage-report-v1"
_MAX_TARGETS = 512
_MAX_PREPARATIONS = 512
_MAX_ROWS = 16_384
_TARGET_KINDS = {"llm_call", "agent", "system"}
_MINIMUMS = {
    "minimum_rows": "row_count",
    "minimum_adversarial_rows": "adversarial_count",
    "minimum_reference_rows": "reference_count",
}


def _read_inventory(value: Any) -> dict[str, dict[str, Any]]:
    if not isinstance(value, list) or not 1 <= len(value) <= _MAX_TARGETS:
        raise ArtifactError("dataset_coverage_inventory_size_outside_limits")
    inventory = {}
    fields = {"target", "kind", *_MINIMUMS}
    for entry in value:
        item = _fields(entry, fields, fields)
        target = _identifier(item["target"])
        kind = item["kind"]
        if not isinstance(kind, str) or kind not in _TARGET_KINDS:
            raise ArtifactError("invalid_dataset_coverage_target_kind")
        if target in inventory:
            raise ArtifactError("duplicate_dataset_coverage_target")
        for key in _MINIMUMS:
            minimum = item[key]
            lower = 1 if key == "minimum_rows" else 0
            if type(minimum) is not int or not lower <= minimum <= _MAX_ROWS:
                raise ArtifactError("invalid_dataset_coverage_minimum")
        inventory[target] = dict(item)
    return dict(sorted(inventory.items()))


def audit_dataset_coverage(value: Any) -> dict[str, Any]:
    """Replay every pinned preparation and count stable rows once per target."""
    try:
        validate_json(value)
        if len(encode_artifact(value)) > COVERAGE_BYTES:
            raise ArtifactError("artifact_too_large")
    except UnicodeError as exc:
        raise ArtifactError("invalid_json_text") from exc
    fields = {"schema", "inventory", "datasets"}
    request = _fields(value, fields, fields)
    if request["schema"] != REQUEST_SCHEMA:
        raise ArtifactError("unsupported_dataset_coverage_request")
    inventory = _read_inventory(request["inventory"])
    datasets = request["datasets"]
    if not isinstance(datasets, list) or len(datasets) > _MAX_PREPARATIONS:
        raise ArtifactError("dataset_coverage_preparations_outside_limits")
    fingerprints: dict[str, set[str]] = defaultdict(set)
    rows: dict[str, dict[str, tuple[str, str, bool]]] = defaultdict(dict)
    remaining = _MAX_ROWS
    for entry in datasets:
        fields = {"target", "source"}
        binding = _fields(entry, fields, fields)
        target = _identifier(binding["target"])
        record = _replay_prepared_dataset(binding["source"])
        fingerprint = record["fingerprint"]
        if fingerprint in fingerprints[target]:
            raise ArtifactError("duplicate_dataset_coverage_preparation")
        fingerprints[target].add(fingerprint)
        remaining -= record["row_count"]
        if remaining < 0:
            raise ArtifactError("dataset_coverage_rows_outside_limits")
        kind = record["dataset"]["kind"]
        for row in record["rows"]:
            key = row["row_id"]
            labelled = row["expected"] not in (None, "", [], {})
            metadata = {
                name: item
                for name, item in row["metadata"].items()
                if name not in {"dataset_name", "row_index"}
            }
            evidence = (kind, _fingerprint({**row, "metadata": metadata}), labelled)
            if rows[target].setdefault(key, evidence) != evidence:
                raise ArtifactError("conflicting_dataset_coverage_row")

    targets = []
    for target, definition in inventory.items():
        evidence = rows[target].values()
        counts = {
            "row_count": len(evidence),
            "adversarial_count": sum(kind == "adversarial" for kind, _, _ in evidence),
            "reference_count": sum(labelled for _, _, labelled in evidence),
        }
        targets.append(
            {
                **definition,
                **counts,
                "dataset_fingerprints": sorted(fingerprints[target]),
                "unmet": [
                    key
                    for key, count in _MINIMUMS.items()
                    if counts[count] < definition[key]
                ],
            }
        )
    orphans = [
        {"target": target, "dataset_fingerprints": sorted(fingerprints[target])}
        for target in sorted(fingerprints.keys() - inventory.keys())
    ]
    report = {
        "schema": REPORT_SCHEMA,
        "inventory_fingerprint": _fingerprint(list(inventory.values())),
        "targets": targets,
        "orphan_datasets": orphans,
        "decision": "fail"
        if orphans or any(item["unmet"] for item in targets)
        else "pass",
    }
    return {**report, "fingerprint": _fingerprint(report)}
