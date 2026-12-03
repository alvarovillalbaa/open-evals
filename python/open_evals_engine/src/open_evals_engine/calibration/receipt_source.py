"""Collect paired calibration measurements from archived judge receipts."""

from __future__ import annotations

import re
from hmac import compare_digest
from typing import Any

from open_evals_engine.artifacts import PLAN_BYTES, ArtifactError, encode_artifact
from open_evals_engine.calibration.paired import (
    EXACT_PROTOCOL_SCHEMA,
    _PIN,
    _SIDES,
    PROTOCOL_SCHEMA,
    _exact,
    _identity,
    _score,
    prepare_pair_protocol,
)

_RESPONSE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,191}")
_MEASUREMENT_FIELDS = {
    "passed",
    "score",
    "cached",
    "response_id",
    "rubric_sha256",
    "evidence_sha256",
    "instrument_sha256",
}


def read_receipt_pair_protocol(sealed: Any, expected: Any) -> dict[str, Any]:
    """Verify the independently retained protocol before reading archives."""
    source = _exact(sealed, {"protocol", "fingerprint"})
    rebuilt = prepare_pair_protocol(source["protocol"])
    protocol = rebuilt["protocol"]
    if protocol["schema"] not in (PROTOCOL_SCHEMA, EXACT_PROTOCOL_SCHEMA) or protocol[
        "check"
    ] not in (
        "labels",
        "stability",
    ):
        raise ArtifactError("receipt_calibration_requires_stability_or_labels")
    expected = _identity(expected, _PIN)
    if source["fingerprint"] != expected or not compare_digest(
        rebuilt["fingerprint"], expected
    ):
        raise ArtifactError("receipt_calibration_protocol_pin_mismatch")
    threshold = protocol["threshold"]
    if threshold.is_integer():
        protocol["threshold"] = int(threshold)
    return protocol


def prepare_receipt_pair_input(value: Any) -> dict[str, Any]:
    """Project independently sourced measurements into the paired input format."""
    request = _exact(
        value, {"sealed_protocol", "expected_protocol_fingerprint", "runs"}
    )
    pin = request["expected_protocol_fingerprint"]
    protocol = read_receipt_pair_protocol(request["sealed_protocol"], pin)
    expected = {pair[side]: side for pair in protocol["runs"] for side in _SIDES}
    runs = request["runs"]
    if not isinstance(runs, list) or len(runs) != len(expected):
        raise ArtifactError("receipt_calibration_run_coverage_mismatch")

    indexed = {}
    sources, responses = set(), set()
    for entry in runs:
        run = _exact(entry, {"id", "source_sha256", "rows"})
        slot = run["id"]
        if not isinstance(slot, str) or slot not in expected or slot in indexed:
            raise ArtifactError("receipt_calibration_run_coverage_mismatch")
        source = _identity(run["source_sha256"], _PIN)
        if source in sources:
            raise ArtifactError("receipt_calibration_source_reused")
        sources.add(source)
        instrument = protocol["instruments"][expected[slot]]
        observations = {}
        for alias, raw in _exact(run["rows"], set(protocol["rows"])).items():
            measurement = _exact(raw, _MEASUREMENT_FIELDS)
            response = _identity(measurement["response_id"], _RESPONSE)
            _identity(measurement["rubric_sha256"], _PIN)
            if response in responses:
                raise ArtifactError("receipt_calibration_response_reused")
            responses.add(response)
            if (
                type(measurement["passed"]) is not bool
                or measurement["cached"] is not False
                or measurement["evidence_sha256"] != protocol["rows"][alias]
                or measurement["instrument_sha256"] != instrument
            ):
                raise ArtifactError("receipt_calibration_measurement_mismatch")
            raw_score = measurement["score"]
            score = (
                _score(raw_score)
                if raw_score is not None or protocol["check"] == "stability"
                else None
            )
            observed = (
                ("pass" if measurement["passed"] else "fail")
                if protocol["check"] == "labels"
                else score
            )
            observations[alias] = {
                "evidence_sha256": measurement["evidence_sha256"],
                "value": observed,
            }
        indexed[slot] = {
            "id": slot,
            "source_sha256": source,
            "instrument_sha256": instrument,
            "rows": observations,
        }

    output = {
        "protocol": protocol,
        "protocol_fingerprint": pin,
        "pairs": [
            {side: indexed[pair[side]] for side in _SIDES} for pair in protocol["runs"]
        ],
    }
    if len(encode_artifact(output)) + 1 > PLAN_BYTES:
        raise ArtifactError("receipt_calibration_input_too_large")
    return output
