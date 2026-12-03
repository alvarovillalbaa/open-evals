"""Replay a closed scheduler checkpoint over one approved suite window."""

from __future__ import annotations

from typing import Any

from ..artifacts import PLAN_BYTES, RECORD_BYTES, ArtifactError
from ..calibration.paired import CalibrationCohortExclusions
from .release import _PIN, _bounded_source_artifact, _digest, _exact, _identity
from .suite_release import replay_engine_suite

KIND = "scheduled-suite"
PLAN_SCHEMA = "open-evals-scheduled-suite-window-v1"
SNAPSHOT_SCHEMA = "open-evals-scheduled-suite-snapshot-v1"
RECORD_SCHEMA = "open-evals-scheduled-suite-observation-v1"
OBSERVATION_BYTES = 2 * RECORD_BYTES + PLAN_BYTES
_PLAN_FIELDS = {
    "schema",
    "suite_id",
    "suite_plan_fingerprint",
    "opens_at_ms",
    "due_at_ms",
}
_SNAPSHOT_FIELDS = {"schema", "window_fingerprint", "closed_at_ms", "completion"}


def _timestamp(value: Any) -> int:
    if type(value) is not int or not 0 <= value <= 253_402_300_799_999:
        raise ArtifactError("invalid_scheduled_suite_timestamp")
    return value


def prepare_suite_window(value: Any) -> dict:
    plan = _exact(value, _PLAN_FIELDS)
    _identity(plan["suite_id"])
    _identity(plan["suite_plan_fingerprint"], _PIN)
    if plan["schema"] != PLAN_SCHEMA or _timestamp(plan["opens_at_ms"]) >= _timestamp(
        plan["due_at_ms"]
    ):
        raise ArtifactError("invalid_scheduled_suite_window")
    pin = _digest(plan)
    return {"plan": plan, "plan_fingerprint": pin, "release_id": f"suite-window:{pin}"}


def pin_suite_window_snapshot(value: Any) -> dict:
    """Pin the scheduler's complete checkpoint after it closes the window."""
    _bounded_source_artifact(value, OBSERVATION_BYTES)
    snapshot = _exact(value, _SNAPSHOT_FIELDS)
    if snapshot["schema"] != SNAPSHOT_SCHEMA:
        raise ArtifactError("invalid_scheduled_suite_snapshot")
    _identity(snapshot["window_fingerprint"], _PIN)
    close = _timestamp(snapshot["closed_at_ms"])
    if snapshot["completion"] is not None:
        completion = _exact(snapshot["completion"], {"completed_at_ms", "suite"})
        if not isinstance(completion["suite"], dict):
            raise ArtifactError("invalid_scheduled_suite_completion")
        if _timestamp(completion["completed_at_ms"]) > close:
            raise ArtifactError("scheduled_suite_completion_after_snapshot")
    return {"snapshot_fingerprint": _digest(snapshot)}


def _observe(request: dict) -> tuple[dict, CalibrationCohortExclusions]:
    window = prepare_suite_window(request["plan"])
    plan = window["plan"]
    pin = _identity(request["expected_plan_fingerprint"], _PIN)
    snapshot = request["snapshot"]
    snapshot_pin = _identity(request["expected_snapshot_fingerprint"], _PIN)
    if pin != window["plan_fingerprint"]:
        raise ArtifactError("scheduled_suite_window_pin_mismatch")
    if (
        pin_suite_window_snapshot(snapshot)["snapshot_fingerprint"] != snapshot_pin
        or snapshot["window_fingerprint"] != pin
    ):
        raise ArtifactError("scheduled_suite_snapshot_pin_mismatch")
    if snapshot["closed_at_ms"] < plan["due_at_ms"]:
        raise ArtifactError("scheduled_suite_window_still_open")

    completed_at = suite_fingerprint = None
    suite_decision = "fail"
    cohort = CalibrationCohortExclusions(frozenset(), frozenset())
    if snapshot["completion"] is not None:
        completion = snapshot["completion"]
        completed_at = completion["completed_at_ms"]
        if completed_at < plan["opens_at_ms"]:
            raise ArtifactError("scheduled_suite_completion_before_window")
        suite, cohort = replay_engine_suite(
            completion["suite"], plan["suite_id"], plan["suite_plan_fingerprint"]
        )
        suite_fingerprint = suite["source_fingerprint"]
        suite_decision = suite["decision"]
    timely = completed_at is not None and completed_at < plan["due_at_ms"]
    body = {
        "schema": RECORD_SCHEMA,
        **window,
        "snapshot_fingerprint": snapshot_pin,
        "closed_at_ms": snapshot["closed_at_ms"],
        "completion_at_ms": completed_at,
        "suite_fingerprint": suite_fingerprint,
        "status": "completed" if timely else "missed",
        "decision": suite_decision if timely else "fail",
    }
    fingerprint = _digest(body)
    return {**body, "fingerprint": fingerprint}, CalibrationCohortExclusions(
        case_ids=cohort.case_ids,
        source_fingerprints=cohort.source_fingerprints | {snapshot_pin, fingerprint},
        evidence_fingerprints=cohort.evidence_fingerprints,
    )


def observe_suite_window(value: Any) -> dict:
    """Derive a deterministic verdict from independently pinned scheduler evidence."""
    request = _exact(
        value,
        {
            "plan",
            "expected_plan_fingerprint",
            "snapshot",
            "expected_snapshot_fingerprint",
        },
    )
    return _observe(request)[0]


def replay_suite_window(
    value: Any, target: str, expected: str
) -> tuple[dict, CalibrationCohortExclusions]:
    source = _exact(
        value,
        {
            "record",
            "expected_plan_fingerprint",
            "expected_record_fingerprint",
            "snapshot",
        },
    )
    record = source["record"]
    record_pin = _identity(source["expected_record_fingerprint"], _PIN)
    if not isinstance(record, dict) or record.get("fingerprint") != record_pin:
        raise ArtifactError("scheduled_suite_record_pin_mismatch")
    if source["expected_plan_fingerprint"] != expected:
        raise ArtifactError("release_evidence_comparison_plan_mismatch")
    rebuilt, cohort = _observe(
        {
            "plan": record.get("plan"),
            "expected_plan_fingerprint": expected,
            "snapshot": source["snapshot"],
            "expected_snapshot_fingerprint": record.get("snapshot_fingerprint"),
        }
    )
    if rebuilt != record:
        raise ArtifactError("scheduled_suite_observation_differs_from_replay")
    if rebuilt["plan"]["suite_id"] != target:
        raise ArtifactError("release_evidence_comparison_target_mismatch")
    return {"source_fingerprint": record_pin, "decision": rebuilt["decision"]}, cohort


def verify_suite_window_observation_identity(request: dict, report: dict) -> None:
    """Bind the alert observation to its scheduled occurrence and close time."""
    for target, comparison in report["comparisons"].items():
        if comparison.get("kind") == KIND:
            source = request["evidence"]["comparisons"][target]["record"]
            if request["release_id"] != source["release_id"]:
                raise ArtifactError("scheduled_suite_release_id_mismatch")
            if request["observed_at_ms"] != source["closed_at_ms"]:
                raise ArtifactError("scheduled_suite_release_time_mismatch")
