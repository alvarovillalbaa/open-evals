"""Bind paired calibration to the engine's own frozen matrices and receipts."""

from __future__ import annotations

from hashlib import sha256
from typing import Any

from open_evals_engine.artifacts import (
    ArtifactError,
    encode_artifact,
    read_matrix_plan,
    validate_evaluators,
    verify_record,
)
from open_evals_engine.calibration.paired import (
    PROTOCOL_SCHEMA,
    execute_pair_protocol,
    prepare_pair_protocol,
)
from open_evals_engine.matrix import metrics_for_case

_SIDES = ("baseline", "candidate")


def _exact(value: Any, keys: set[str]) -> dict[str, Any]:
    if not isinstance(value, dict) or value.keys() != keys:
        raise ArtifactError("invalid_calibration_matrix_fields")
    return value


def _fingerprint(value: Any) -> str:
    return sha256(encode_artifact(value)).hexdigest()


def _source(value: Any, evaluator: Any) -> dict[str, Any]:
    plan, specs, cases = read_matrix_plan(value)
    spec = next((item for item in specs if item.name == evaluator), None)
    if spec is None or any(
        not metrics_for_case((spec,), case.to_vars()) for case in cases
    ):
        raise ArtifactError("calibration_evaluator_does_not_cover_cohort")
    definition = next(item for item in plan["evaluators"] if item["name"] == evaluator)
    instrument = {
        "evaluator": definition,
        "implementation": validate_evaluators({"evaluators": [definition]}),
    }
    if "unit" in plan:
        instrument["unit"] = plan["unit"]
    if "stop_policy" in plan:
        instrument["execution"] = {
            "stop_policy": plan["stop_policy"],
            "threshold": plan["threshold"],
            "ordered_row_ids": [case.row_id for case in cases],
        }
    return {
        "id": plan["eval_set"],
        "dataset": {"name": plan["dataset"], "kind": plan["dataset_kind"]},
        "rows": {case.row_id: case.to_vars() for case in cases},
        "instrument_sha256": _fingerprint(instrument),
    }


def _shared_rows(
    baseline: dict[str, Any], candidate: dict[str, Any], check: str
) -> dict[str, str]:
    before, after = baseline["rows"], candidate["rows"]
    if baseline["dataset"] != candidate["dataset"] or before.keys() != after.keys():
        raise ArtifactError("calibration_matrix_cohort_changed")
    if check == "golden":
        for row_id, row in before.items():
            expected = after[row_id]["expected"]
            if row["expected"] is not None or expected in (None, ""):
                raise ArtifactError("calibration_matrix_golden_view_invalid")
        before = {
            row_id: {**row, "expected": after[row_id]["expected"]}
            for row_id, row in before.items()
        }
    if encode_artifact(before) != encode_artifact(after):
        raise ArtifactError("calibration_matrix_cohort_changed")
    return {
        row_id: _fingerprint({"dataset": candidate["dataset"], "row": row})
        for row_id, row in after.items()
    }


def _pairs(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list) or not 1 <= len(value) <= 32:
        raise ArtifactError("invalid_calibration_matrix_pairs")
    return [_exact(pair, set(_SIDES)) for pair in value]


def prepare_matrix_calibration(value: Any) -> dict[str, Any]:
    """Freeze a paired protocol by inspecting, without running, native matrix plans."""
    request = _exact(value, {"check", "threshold", "evaluator", "pairs"})
    check = request["check"]
    cohort: dict[str, Any] = {}
    runs = []
    for pair in _pairs(request["pairs"]):
        sources = {side: _source(pair[side], request["evaluator"]) for side in _SIDES}
        rows = _shared_rows(sources["baseline"], sources["candidate"], check)
        pins = {side: sources[side]["instrument_sha256"] for side in _SIDES}
        current = {
            "rows": rows,
            "dataset_sha256": _fingerprint(
                {"dataset": sources["candidate"]["dataset"], "rows": rows}
            ),
            "instruments": pins,
        }
        if cohort and current != cohort:
            raise ArtifactError("calibration_matrix_repetition_changed")
        cohort = current
        runs.append({side: sources[side]["id"] for side in _SIDES})
    return prepare_pair_protocol(
        {
            "schema": PROTOCOL_SCHEMA,
            "check": check,
            "threshold": request["threshold"],
            "runs": runs,
            **cohort,
        }
    )


def execute_matrix_calibration(value: Any) -> dict[str, Any]:
    """Replay each original matrix, then grade only the selected evaluator."""
    request = _exact(value, {"protocol", "protocol_fingerprint", "evaluator", "pairs"})
    sealed = prepare_pair_protocol(request["protocol"])
    protocol = sealed["protocol"]
    if sealed["fingerprint"] != request["protocol_fingerprint"]:
        raise ArtifactError("calibration_matrix_protocol_changed")
    evaluator, check = request["evaluator"], protocol["check"]
    records, plans = [], []
    observed = _pairs(request["pairs"])
    if len(observed) != len(protocol["runs"]):
        raise ArtifactError("calibration_matrix_protocol_changed")
    for pair in observed:
        record_pair = {}
        for side in _SIDES:
            source = _exact(pair[side], {"record", "fingerprint"})
            record = source["record"]
            result = verify_record(record)
            if source["fingerprint"] != result["fingerprint"]:
                raise ArtifactError("calibration_matrix_source_pin_mismatch")
            if record.get("unexecuted_row_ids") or (
                record.get("batch_progress") or {}
            ).get("stop_reason"):
                raise ArtifactError("calibration_matrix_stopped_by_policy")
            record_pair[side] = record
        records.append(record_pair)
        plans.append({side: record_pair[side]["plan"] for side in _SIDES})
    prepared = prepare_matrix_calibration(
        {
            "check": check,
            "threshold": protocol["threshold"],
            "evaluator": evaluator,
            "pairs": plans,
        }
    )
    if prepared["fingerprint"] != sealed["fingerprint"]:
        raise ArtifactError("calibration_matrix_protocol_changed")
    pairs = []
    for record_pair in records:
        pair = {}
        for side in _SIDES:
            record = record_pair[side]
            rows = {}
            for result in record["results"]:
                if result["evaluator_name"] != evaluator:
                    continue
                row_id, passed = result["row_id"], result["passed"]
                if type(passed) is not bool:
                    raise ArtifactError("calibration_matrix_metric_unavailable")
                value = (
                    ("pass" if passed else "fail")
                    if check == "labels"
                    else result["value"]
                )
                rows[row_id] = {
                    "value": value,
                    "evidence_sha256": protocol["rows"][row_id],
                }
            pair[side] = {
                "id": record["plan"]["eval_set"],
                "source_sha256": record["fingerprint"],
                "instrument_sha256": protocol["instruments"][side],
                "rows": rows,
            }
        pairs.append(pair)
    return execute_pair_protocol(
        {
            "protocol": protocol,
            "protocol_fingerprint": sealed["fingerprint"],
            "pairs": pairs,
        }
    )
