"""Replay judge repeatability using measurements exported by the archive owner."""

from __future__ import annotations

from typing import Any

from ..artifacts import ArtifactError, _bounded_number, _fingerprint, encode_artifact
from ..judge_scores import _bounded, _MAX_ROWS
from .judge_score_sources import (
    PLAN_BYTES,
    RELEASE_MINIMUM_REPEATS,
    REPEATABILITY_RECORD_SCHEMA,
    _calibration_cohort,
    _repeatability_policy,
    _repeatability_record,
    verify_judge_score_calibration,
)
from .paired import CalibrationCohortExclusions, _exact, _identity, _PIN

PROJECTION_SCHEMA = "open-evals-judge-score-repeatability-projection-v1"
_FIELDS = {
    "schema",
    "calibration_plan_fingerprint",
    "original_record_fingerprint",
    "row_ids",
    "score_threshold",
    "maximum_score_stddev",
    "maximum_decision_flip_pct",
    "trials",
    "source_fingerprints",
    "evidence_fingerprints",
}
_REPLAY_FIELDS = {"projection", "expected_projection_fingerprint"}


def _pin(value: Any) -> str:
    return _identity(value, _PIN)


def project_judge_repeatability(value: Any) -> dict[str, Any]:
    """Verify the original archives and export scores for opaque case IDs."""
    verified = verify_judge_score_calibration(value)
    record = value["record"]
    if record["schema"] != REPEATABILITY_RECORD_SCHEMA:
        raise ArtifactError("judge_score_projection_requires_repeatability")
    request = value["request"]
    trials = request["trials"]
    cohort = _calibration_cohort(trials)
    row_ids = [row["row_id"] for row in trials[0]["report"]["plan"]["rows"]]
    if any(not _PIN.fullmatch(row) for row in row_ids):
        raise ArtifactError("judge_score_projection_requires_opaque_row_ids")
    projection = {
        "schema": PROJECTION_SCHEMA,
        "calibration_plan_fingerprint": request["expected_plan_fingerprint"],
        "original_record_fingerprint": verified["fingerprint"],
        "row_ids": row_ids,
        "score_threshold": record["score_threshold"],
        "maximum_score_stddev": request["plan"]["maximum_score_stddev"],
        "maximum_decision_flip_pct": request["plan"]["maximum_decision_flip_pct"],
        "trials": [
            {
                "report_fingerprint": source["expected_fingerprint"],
                "scores": {
                    row["row_id"]: row["value"] for row in source["report"]["results"]
                },
            }
            for source in trials
        ],
        "source_fingerprints": sorted(cohort.source_fingerprints),
        "evidence_fingerprints": sorted(cohort.evidence_fingerprints),
    }
    return _seal_projection(projection)


def _seal_projection(projection: dict[str, Any]) -> dict[str, Any]:
    _bounded(projection, PLAN_BYTES)
    return {"projection": projection, "fingerprint": _fingerprint(projection)}


def _pins(value: Any) -> list[str]:
    if not isinstance(value, list) or not value:
        raise ArtifactError("invalid_judge_score_projection_fingerprints")
    pins = [_pin(pin) for pin in value]
    if len(set(pins)) != len(pins):
        raise ArtifactError("invalid_judge_score_projection_fingerprints")
    return pins


def _replay(value: Any) -> tuple[dict[str, Any], CalibrationCohortExclusions]:
    _bounded(value, PLAN_BYTES)
    request = _exact(value, _REPLAY_FIELDS)
    projection = _exact(request["projection"], _FIELDS)
    expected = _pin(request["expected_projection_fingerprint"])
    if (
        projection["schema"] != PROJECTION_SCHEMA
        or _fingerprint(projection) != expected
    ):
        raise ArtifactError("judge_score_projection_pin_mismatch")
    plan_pin = _pin(projection["calibration_plan_fingerprint"])
    _pin(projection["original_record_fingerprint"])
    rows = _pins(projection["row_ids"])
    if len(rows) > _MAX_ROWS:
        raise ArtifactError("judge_score_plan_size_outside_limits")
    row_ids = set(rows)
    sources = frozenset(_pins(projection["source_fingerprints"]))
    evidence = frozenset(_pins(projection["evidence_fingerprints"]))
    threshold = projection["score_threshold"]
    _bounded_number(threshold, 0, 100)
    trials = projection["trials"]
    if not isinstance(trials, list) or not 5 <= len(trials) <= 20:
        raise ArtifactError("invalid_judge_score_repeatability_trial_count")
    policy = _repeatability_policy(
        {
            "trial_ids": [f"trial-{index + 1}" for index in range(len(trials))],
            "maximum_score_stddev": projection["maximum_score_stddev"],
            "maximum_decision_flip_pct": projection["maximum_decision_flip_pct"],
        }
    )
    pins, measurements = [], []
    for trial in trials:
        entry = _exact(trial, {"report_fingerprint", "scores"})
        pins.append(_pin(entry["report_fingerprint"]))
        scores = _exact(entry["scores"], row_ids)
        measurements.append(
            {
                row: None if score is None else _bounded_number(score, 0, 100)
                for row, score in scores.items()
            }
        )
    if len(set(pins)) != len(trials) or set(pins) - sources:
        raise ArtifactError("invalid_judge_score_projection_sources")
    record = _repeatability_record(
        plan_pin=plan_pin,
        policy=policy,
        threshold=threshold,
        row_ids=rows,
        source_pins=pins,
        measurements=measurements,
    )
    return record, CalibrationCohortExclusions(frozenset(row_ids), sources, evidence)


def replay_judge_repeatability(value: Any) -> dict[str, Any]:
    """Recompute the numeric check against a separately retained projection pin."""
    return _replay(value)[0]


def replay_projected_repeatability_suite_check(
    value: Any, expected: str, *, for_release: bool
) -> tuple[dict[str, Any], CalibrationCohortExclusions]:
    source = _exact(value, _REPLAY_FIELDS | {"record", "fingerprint"})
    if source["expected_projection_fingerprint"] != expected:
        raise ArtifactError("calibration_suite_judge_score_projection_pin_mismatch")
    record, cohort = _replay({key: source[key] for key in _REPLAY_FIELDS})
    if source["fingerprint"] != record["fingerprint"] or encode_artifact(
        source["record"]
    ) != encode_artifact(record):
        raise ArtifactError("judge_score_projection_record_changed")
    if for_release and record["trial_count"] < RELEASE_MINIMUM_REPEATS:
        raise ArtifactError("judge_score_repeatability_release_requires_ten_trials")
    return record, cohort
