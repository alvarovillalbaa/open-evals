"""Require independent candidate score parity alongside the native release gate."""

from __future__ import annotations

from typing import Any

from ..artifacts import PLAN_BYTES, RECORD_BYTES, ArtifactError
from ..calibration.paired import CalibrationCohortExclusions
from ..inspect_ai_archive import read_inspect_ai_parity_plan, verify_inspect_ai_parity
from .release import (
    _PIN,
    SOURCE_VERIFY_BYTES,
    _bounded_source_artifact,
    _digest,
    _exact,
    _identity,
    check_release_calibration_suite,
    release_calibration_exclusions,
    verify_release_sources,
)

KIND = "engine-inspect-parity"
PLAN_SCHEMA = "open-evals-inspect-ai-release-plan-v1"
REPORT_SCHEMA = "open-evals-inspect-ai-release-report-v1"
CHECK_BYTES = SOURCE_VERIFY_BYTES + RECORD_BYTES + 262_144
_PLAN_FIELDS = {
    "schema",
    "target",
    "comparison_plan_fingerprint",
    "parity_plan_fingerprint",
}
_EVIDENCE_FIELDS = {"expected_plan_fingerprint", "comparison", "parity"}


def prepare_inspect_ai_release(value: Any) -> dict:
    """Seal the paired release plan and Inspect plan for the same engine candidate."""
    _bounded_source_artifact(value, PLAN_BYTES)
    request = _exact(value, {"comparison_plan", "parity_plan"})
    comparison = request["comparison_plan"]
    parity = read_inspect_ai_parity_plan(request["parity_plan"])
    if not isinstance(comparison, dict) or not isinstance(
        comparison.get("candidate"), dict
    ):
        raise ArtifactError("inspect_release_requires_source_comparison_plan")
    candidate = comparison["candidate"]
    if candidate.get("kind") != "engine" or _identity(
        candidate.get("result_fingerprint"), _PIN
    ) != _identity(parity["native_run_fingerprint"], _PIN):
        raise ArtifactError("inspect_release_candidate_mismatch")
    _identity(parity["inspect_log_fingerprint"], _PIN)
    plan = {
        "schema": PLAN_SCHEMA,
        "target": _identity(comparison.get("target")),
        "comparison_plan_fingerprint": _digest(comparison),
        "parity_plan_fingerprint": _digest(parity),
    }
    return {"plan": plan, "plan_fingerprint": _digest(plan)}


def _check(request: dict) -> tuple[dict, CalibrationCohortExclusions]:
    plan = _exact(request["plan"], _PLAN_FIELDS)
    expected = _identity(request["expected_plan_fingerprint"], _PIN)
    if plan["schema"] != PLAN_SCHEMA or _digest(plan) != expected:
        raise ArtifactError("inspect_release_plan_pin_mismatch")
    comparison = _exact(request["comparison"], {"record", "sources"})
    parity = _exact(
        request["parity"], {"record", "inspect_log", "expected_record_fingerprint"}
    )
    if not isinstance(comparison["record"], dict) or not isinstance(
        parity["record"], dict
    ):
        raise ArtifactError("inspect_release_invalid_records")
    comparison_plan, parity_plan = (
        comparison["record"].get("plan"),
        parity["record"].get("plan"),
    )
    prepared = prepare_inspect_ai_release(
        {"comparison_plan": comparison_plan, "parity_plan": parity_plan}
    )
    if prepared["plan_fingerprint"] != expected:
        raise ArtifactError("inspect_release_source_plan_mismatch")
    native_result = verify_release_sources(
        {**comparison, "expected_plan_fingerprint": plan["comparison_plan_fingerprint"]}
    )
    inspect_result = verify_inspect_ai_parity(
        {**parity, "native_run": comparison["sources"]["candidate"]}
    )
    native_cohort = release_calibration_exclusions(
        comparison["record"], comparison["sources"]
    )
    pins = native_cohort.source_fingerprints | {
        parity_plan["inspect_log_fingerprint"],
        inspect_result["fingerprint"],
    }
    exclusions = CalibrationCohortExclusions(native_cohort.case_ids, frozenset(pins))
    calibration = comparison["sources"].get("calibration")
    if calibration is not None:
        check_release_calibration_suite(comparison_plan, calibration, exclusions)

    report = {
        "schema": REPORT_SCHEMA,
        "plan": plan,
        "plan_fingerprint": expected,
        "comparison_fingerprint": native_result["fingerprint"],
        "parity_fingerprint": inspect_result["fingerprint"],
        "comparison_decision": native_result["decision"],
        "parity_decision": inspect_result["decision"],
        "decision": (
            "pass"
            if native_result["decision"] == inspect_result["decision"] == "pass"
            else "fail"
        ),
    }
    sealed = {**report, "fingerprint": _digest(report)}
    complete_cohort = CalibrationCohortExclusions(
        exclusions.case_ids, pins | {sealed["fingerprint"]}
    )
    return sealed, complete_cohort


def check_inspect_ai_release(value: Any) -> dict:
    """Replay the original sources and apply both release requirements."""
    _bounded_source_artifact(value, CHECK_BYTES)
    result, _ = _check(_exact(value, _EVIDENCE_FIELDS | {"plan"}))
    return result


def replay_inspect_ai_release(
    value: Any, target: str, expected: str
) -> tuple[dict, CalibrationCohortExclusions]:
    source = _exact(value, _EVIDENCE_FIELDS | {"record", "expected_record_fingerprint"})
    if source["expected_plan_fingerprint"] != expected:
        raise ArtifactError("release_evidence_comparison_plan_mismatch")
    record = source["record"]
    plan = record.get("plan") if isinstance(record, dict) else None
    if not isinstance(plan, dict) or plan.get("target") != target:
        raise ArtifactError("release_evidence_comparison_target_mismatch")
    rebuilt, exclusions = _check(
        {**{key: source[key] for key in _EVIDENCE_FIELDS}, "plan": plan}
    )
    if rebuilt["fingerprint"] != _identity(
        source["expected_record_fingerprint"], _PIN
    ) or _digest(record) != _digest(rebuilt):
        raise ArtifactError("inspect_release_report_pin_mismatch")
    return {
        "source_fingerprint": rebuilt["fingerprint"],
        "decision": rebuilt["decision"],
    }, exclusions
