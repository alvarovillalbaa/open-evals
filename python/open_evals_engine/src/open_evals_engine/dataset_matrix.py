"""Bind provided observations to an independently pinned fixture selection."""

from __future__ import annotations

from typing import Any

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    _identifier,
    read_matrix_plan,
    validate_json,
    verify_record,
)
from open_evals_engine.dataset_preparation import (
    PINNED_ROWS_BYTES,
    _select_prepared_dataset_rows,
)

REQUEST_SCHEMA = "open-evals-dataset-matrix-request-v1"
MATRIX_REQUEST_BYTES = PINNED_ROWS_BYTES + PLAN_BYTES
MATRIX_VERIFY_BYTES = MATRIX_REQUEST_BYTES + RECORD_BYTES + 4096


def prepare_dataset_matrix(value: Any) -> dict[str, Any]:
    """Bind exactly one supplied output to each selected row in selection order."""
    fields = {"schema", "selection", "selection_fingerprint", "matrix", "observations"}
    request = _fields(value, fields, fields)
    if request["schema"] != REQUEST_SCHEMA:
        raise ArtifactError("unsupported_dataset_matrix_request")
    matrix = request["matrix"]
    if (
        not isinstance(matrix, dict)
        or {"rows", "dataset", "dataset_kind"} & matrix.keys()
    ):
        raise ArtifactError("dataset_matrix_requires_unbound_template")
    observations = request["observations"]
    if not isinstance(observations, list) or not 1 <= len(observations) <= 128:
        raise ArtifactError("matrix_size_outside_limits")
    selection, dataset, rows = _select_prepared_dataset_rows(request["selection"])
    if request["selection_fingerprint"] != selection["fingerprint"]:
        raise ArtifactError("dataset_matrix_selection_pin_mismatch")

    by_row = {}
    for observation in observations:
        item = _fields(observation, {"row_id", "output"}, {"row_id", "output", "trace"})
        row_id = _identifier(item["row_id"])
        if row_id in by_row or item["output"] is None:
            raise ArtifactError("invalid_dataset_matrix_observation")
        try:
            validate_json(item)
        except UnicodeError as exc:
            raise ArtifactError("invalid_json_text") from exc
        by_row[row_id] = item
    if by_row.keys() != set(selection["row_ids"]):
        raise ArtifactError("dataset_matrix_observation_membership_mismatch")

    bound_rows = []
    for row in rows:
        item = by_row[row["row_id"]]
        bound_rows.append(
            {
                **row,
                "output": item["output"],
                "trace": item.get("trace", []),
                "observation_provenance": {
                    "kind": "provided_dataset_observation",
                    "selection_fingerprint": selection["fingerprint"],
                    "observation_fingerprint": _fingerprint(item),
                },
            }
        )
    plan, _, _ = read_matrix_plan(
        {
            **matrix,
            "dataset": dataset["name"],
            "dataset_kind": dataset["kind"],
            "rows": bound_rows,
        }
    )
    return {
        "plan": plan,
        "plan_fingerprint": _fingerprint(plan),
        "selection_fingerprint": selection["fingerprint"],
    }


def verify_dataset_matrix(value: Any) -> dict[str, Any]:
    """Replay the exact fixture binding and the native scoring record."""
    fields = {"request", "record", "expected_record_fingerprint"}
    proof = _fields(value, fields, fields)
    prepared = prepare_dataset_matrix(proof["request"])
    record = proof["record"]
    expected = proof["expected_record_fingerprint"]
    if (
        not isinstance(expected, str)
        or not isinstance(record, dict)
        or record.get("fingerprint") != expected
    ):
        raise ArtifactError("dataset_matrix_record_pin_mismatch")
    if record.get("plan_fingerprint") != prepared["plan_fingerprint"]:
        raise ArtifactError("dataset_matrix_plan_mismatch")
    return {
        **verify_record(record),
        "plan_fingerprint": prepared["plan_fingerprint"],
        "selection_fingerprint": prepared["selection_fingerprint"],
    }
