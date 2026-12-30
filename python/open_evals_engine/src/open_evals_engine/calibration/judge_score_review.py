"""Bind blinded human reviews and archived rubric predictions to a score plan."""

from __future__ import annotations

from typing import Any

from ..artifacts import RECORD_BYTES, ArtifactError, _fingerprint, read_matrix_case
from ..evidence import CANONICAL_EVIDENCE_PATHS
from ..judge_prompt_artifact import _replay_compiled_judge, _scoped_case_evidence
from ..judge_scores import (
    SCORE_BYTES,
    judge_score_response_fingerprint,
    prepare_judge_score_plan,
    verify_judge_scores,
)
from .heldout import (
    JUDGE_SCORE_CASE_SCHEMA,
    REFERENCE_COHORT_PLAN_SCHEMA,
    _bounded,
    _exact,
    _identifier,
    _pin,
    _pinned_reference_cohort,
    prepare_calibration_manifest_row,
    prepare_reference_cohort,
    prepare_reference_review_packet,
)

REVIEW_BYTES = SCORE_BYTES + RECORD_BYTES
COLLECT_BYTES = 3 * RECORD_BYTES


def judge_score_review_evidence(request: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Project the exact reviewer view from an already verified score plan."""
    compiled = _replay_compiled_judge(request["judge"])
    views = {}
    for row in request["cases"]:
        case = read_matrix_case(row["case"])
        scoped = _scoped_case_evidence(compiled, case)
        views[row["case"]["row_id"]] = {
            "input": scoped.pop("subject.input", None),
            "output": {
                CANONICAL_EVIDENCE_PATHS[path][0]: value
                for path, value in scoped.items()
            },
            "rubric": compiled["messages"][0]["content"],
        }
    return views


def judge_score_review_fingerprints(request: dict[str, Any]) -> frozenset[str]:
    """Return the reviewer evidence identities for an already verified source."""
    return frozenset(
        _fingerprint(view) for view in judge_score_review_evidence(request).values()
    )


def _unscored_cases(approval: Any, groups: Any) -> list[dict[str, Any]]:
    source = _exact(approval, {"request", "expected_plan_fingerprint"})
    request = source["request"]
    sealed = prepare_judge_score_plan(request)
    if sealed["plan_fingerprint"] != source["expected_plan_fingerprint"]:
        raise ArtifactError("judge_score_review_plan_pin_mismatch")
    plan = sealed["plan"]
    if not isinstance(groups, dict) or groups.keys() != {
        row["row_id"] for row in plan["rows"]
    }:
        raise ArtifactError("judge_score_review_groups_do_not_cover_plan")
    views = judge_score_review_evidence(request)
    instrument = {
        "provider": plan["provider"]["id"],
        "model": plan["provider"]["model"],
        "prompt_sha256": _fingerprint(
            {key: value for key, value in plan.items() if key != "rows"}
        ),
    }
    cases = []
    for row in plan["rows"]:
        row_id = row["row_id"]
        cases.append(
            {
                "schema": JUDGE_SCORE_CASE_SCHEMA,
                "id": row_id,
                "group": _identifier(groups[row_id]),
                "source_sha256": _fingerprint(
                    [
                        "open-evals-judge-score-review-source-v1",
                        sealed["plan_fingerprint"],
                        row["case_fingerprint"],
                    ]
                ),
                "instrument": instrument,
                "evidence": views[row_id],
                "observation": None,
            }
        )
    return cases


def _cohort(
    cases: list[dict[str, Any]], cohort_id: str, tolerance: float
) -> dict[str, Any]:
    return prepare_reference_cohort(
        {
            "schema": REFERENCE_COHORT_PLAN_SCHEMA,
            "cohort_id": cohort_id,
            "agreement_tolerance": tolerance,
            "rows": [prepare_calibration_manifest_row(case) for case in cases],
        }
    )


def prepare_judge_score_review(value: Any) -> dict[str, Any]:
    """Seal the cases and assemble a reviewer packet before collecting scores."""
    _bounded(value, REVIEW_BYTES)
    request = _exact(
        value, {"score_plan", "groups", "cohort_id", "agreement_tolerance"}
    )
    cases = _unscored_cases(request["score_plan"], request["groups"])
    cohort = _cohort(cases, request["cohort_id"], request["agreement_tolerance"])
    return {
        **cohort,
        "packet": prepare_reference_review_packet({**cohort, "cases": cases}),
        "instrument": cases[0]["instrument"],
    }


def collect_judge_score_review_cases(value: Any) -> dict[str, Any]:
    """Replay original scores and join them to an independently sealed cohort."""
    _bounded(value, COLLECT_BYTES)
    request = _exact(value, {"source", "cohort"})
    reserved = _exact(request["cohort"], {"plan", "plan_fingerprint"})
    plan = _pinned_reference_cohort(reserved["plan"], reserved["plan_fingerprint"])
    verification_fields = {"report", "archive", "expected_fingerprint"}
    source = _exact(
        request["source"], verification_fields | {"expected_archive_sha256"}
    )
    verify_judge_scores({key: source[key] for key in verification_fields})
    archive = source["archive"]
    if _fingerprint(archive) != _pin(source["expected_archive_sha256"]):
        raise ArtifactError("judge_score_review_archive_pin_mismatch")
    cases = _unscored_cases(
        {key: archive[key] for key in ("request", "expected_plan_fingerprint")},
        {row["id"]: row["group"] for row in plan["rows"]},
    )
    reconstructed = _cohort(cases, plan["cohort_id"], plan["agreement_tolerance"])
    if reconstructed["plan_fingerprint"] != reserved["plan_fingerprint"]:
        raise ArtifactError("judge_score_review_cohort_changed")
    grades = {row["row_id"]: row["value"] for row in source["report"]["results"]}
    ids = {row["row_id"]: row["response_id"] for row in archive["observations"]}
    for case in cases:
        row_id = case["id"]
        grade = grades[row_id]
        case["observation"] = {
            "request_id": judge_score_response_fingerprint(ids[row_id]),
            "score": None if grade is None else round(grade / 100, 6),
        }
    result = {"instrument": cases[0]["instrument"], "cases": cases}
    _bounded(result, RECORD_BYTES)
    return result
