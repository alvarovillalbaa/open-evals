"""Apply a qualified judge's fallback policy to settled score collections."""

from __future__ import annotations

from typing import Any

from ..artifacts import (
    RECORD_BYTES,
    ArtifactError,
    _fingerprint,
    encode_artifact,
    read_matrix_case,
)
from ..contracts import MetricResult
from ..judge_prompt_artifact import _replay_compiled_judge, _scoped_case_evidence
from ..judge_scores import (
    SCORE_BYTES,
    _bounded,
    _summarize_scores,
    prepare_judge_score_plan,
    score_spec,
    verify_judge_scores,
)
from ..judge_scores import (
    VERIFY_BYTES as SCORE_VERIFY_BYTES,
)
from .judge_promotion import RECORD_SCHEMA as PROMOTION_SCHEMA
from .judge_score_sources import VERIFY_BYTES as CALIBRATION_VERIFY_BYTES
from .judge_score_sources import verify_judge_score_calibration
from .paired import _exact

PLAN_SCHEMA = "open-evals-judge-score-fallback-plan-v1"
ROUTE_SCHEMA = "open-evals-judge-score-fallback-route-v1"
RECORD_SCHEMA = "open-evals-judge-score-fallback-v1"
PLAN_BYTES = CALIBRATION_VERIFY_BYTES + 2 * SCORE_BYTES + 1024
ROUTE_BYTES = PLAN_BYTES + SCORE_VERIFY_BYTES + 1024
RUN_BYTES = ROUTE_BYTES + SCORE_VERIFY_BYTES + 1024
VERIFY_BYTES = RUN_BYTES + RECORD_BYTES


def _approved(value: Any) -> dict[str, Any]:
    approval = _exact(value, {"request", "expected_plan_fingerprint"})
    scored = prepare_judge_score_plan(approval["request"])
    if scored["plan_fingerprint"] != approval["expected_plan_fingerprint"]:
        raise ArtifactError("judge_fallback_score_plan_pin_mismatch")
    return scored["plan"]


def _check_subjects(candidate: dict[str, Any], previous: dict[str, Any]) -> None:
    if (
        candidate["dataset"] != previous["dataset"]
        or candidate["evaluator"] != previous["evaluator"]
    ):
        raise ArtifactError("judge_fallback_measurement_changed")
    if len(candidate["cases"]) != len(previous["cases"]):
        raise ArtifactError("judge_fallback_cases_changed")
    current_judge = _replay_compiled_judge(candidate["judge"])
    old_judge = _replay_compiled_judge(previous["judge"])
    for primary, alternate in zip(candidate["cases"], previous["cases"], strict=True):
        current, old = primary["case"], alternate["case"]
        keys = ("row_id", "input", "output")
        if any(
            encode_artifact(current[key]) != encode_artifact(old[key]) for key in keys
        ):
            raise ArtifactError("judge_fallback_cases_changed")
        allowed = _scoped_case_evidence(current_judge, read_matrix_case(current))
        offered = _scoped_case_evidence(old_judge, read_matrix_case(old))
        if not offered.keys() <= allowed.keys() or any(
            encode_artifact(value) != encode_artifact(allowed[field])
            for field, value in offered.items()
        ):
            raise ArtifactError("judge_fallback_evidence_scope_changed")


def prepare_judge_fallback(value: Any) -> dict[str, Any]:
    """Reserve a runtime score cohort and the predecessor named by qualification."""
    _bounded(value, PLAN_BYTES)
    request = _exact(value, {"promotion", "candidate", "previous"})
    promotion = request["promotion"]
    verified = verify_judge_score_calibration(promotion)
    record = promotion["record"]
    if record["schema"] != PROMOTION_SCHEMA or verified["decision"] != "pass":
        raise ArtifactError("judge_fallback_requires_passed_promotion")
    candidate = _approved(request["candidate"])
    qualified = promotion["request"]["studies"]["repeatability"]["trials"][0]["report"][
        "plan"
    ]
    measurement = ("eval_set", "evaluators", "threshold")
    if candidate["instrument_sha256"] != record["candidate"] or any(
        candidate[field] != qualified[field] for field in measurement
    ):
        raise ArtifactError("judge_fallback_candidate_changed")
    previous_pin = None
    if record["fallback"] == "previous":
        previous = _approved(request["previous"])
        if previous["instrument_sha256"] != record["previous"]:
            raise ArtifactError("judge_fallback_previous_changed")
        _check_subjects(request["candidate"]["request"], request["previous"]["request"])
        previous_pin = request["previous"]["expected_plan_fingerprint"]
    elif request["previous"] is not None:
        raise ArtifactError("judge_fallback_block_forbids_previous")
    plan = {
        "schema": PLAN_SCHEMA,
        "promotion_fingerprint": verified["fingerprint"],
        "policy": record["fallback"],
        "candidate_plan_fingerprint": request["candidate"]["expected_plan_fingerprint"],
        "previous_plan_fingerprint": previous_pin,
    }
    return {"plan": plan, "fingerprint": _fingerprint(plan)}


def _route(value: Any) -> tuple[dict[str, Any], dict[str, Any]]:
    _bounded(value, ROUTE_BYTES)
    request = _exact(value, {"admission", "expected_plan_fingerprint", "candidate"})
    retained = prepare_judge_fallback(request["admission"])
    if retained["fingerprint"] != request["expected_plan_fingerprint"]:
        raise ArtifactError("judge_fallback_plan_pin_mismatch")
    source = request["candidate"]
    verified = verify_judge_scores(source)
    report = source["report"]
    if report["plan_fingerprint"] != retained["plan"]["candidate_plan_fingerprint"]:
        raise ArtifactError("judge_fallback_candidate_source_changed")
    unresolved = [row["row_id"] for row in report["results"] if row["passed"] is None]
    dispatch = None
    if unresolved and retained["plan"]["policy"] == "previous":
        earlier = request["admission"]["previous"]["request"]
        selected = set(unresolved)
        subset = {
            **earlier,
            "cases": [
                row for row in earlier["cases"] if row["case"]["row_id"] in selected
            ],
        }
        dispatch = {
            "request": subset,
            "expected_plan_fingerprint": prepare_judge_score_plan(subset)[
                "plan_fingerprint"
            ],
        }
    body = {
        "schema": ROUTE_SCHEMA,
        "plan_fingerprint": retained["fingerprint"],
        "candidate_fingerprint": verified["fingerprint"],
        "ungraded_rows": unresolved,
        "dispatch": dispatch,
    }
    return {**body, "fingerprint": _fingerprint(body)}, report


def route_judge_fallback(value: Any) -> dict[str, Any]:
    """Return a collector request containing only settled ungraded cases."""
    return _route(value)[0]


def run_judge_fallback(value: Any) -> dict[str, Any]:
    """Apply the original gates and retain the instrument used for each grade."""
    _bounded(value, RUN_BYTES)
    request = _exact(value, {"routing", "expected_route_fingerprint", "previous"})
    route, candidate = _route(request["routing"])
    if route["fingerprint"] != request["expected_route_fingerprint"]:
        raise ArtifactError("judge_fallback_route_pin_mismatch")
    previous_pin, replacements = None, {}
    source = request["previous"]
    dispatch = route["dispatch"]
    if dispatch is not None:
        verified = verify_judge_scores(source)
        if (
            source["report"]["plan_fingerprint"]
            != dispatch["expected_plan_fingerprint"]
        ):
            raise ArtifactError("judge_fallback_previous_source_changed")
        candidate_responses = {
            row["response_id"]
            for row in request["routing"]["candidate"]["archive"]["observations"]
        }
        if any(
            row["response_id"] in candidate_responses
            for row in source["archive"]["observations"]
        ):
            raise ArtifactError("judge_fallback_response_reused")
        previous_pin = verified["fingerprint"]
        replacements = {row["row_id"]: row for row in source["report"]["results"]}
    elif source is not None:
        raise ArtifactError("judge_fallback_unrequested_source")
    rows, results = [], []
    for primary in candidate["results"]:
        row_id = primary["row_id"]
        effective = replacements.get(row_id, primary)
        results.append(MetricResult(**effective))
        rows.append(
            {
                "row_id": row_id,
                "stage": "previous" if row_id in replacements else "candidate",
                "primary_annotation": primary["annotation"],
                "score": effective["value"],
                "passed": effective["passed"],
                "annotation": effective["annotation"],
            }
        )
    plan = candidate["plan"]
    body = {
        "schema": RECORD_SCHEMA,
        "plan_fingerprint": route["plan_fingerprint"],
        "route_fingerprint": route["fingerprint"],
        "candidate_fingerprint": route["candidate_fingerprint"],
        "previous_fingerprint": previous_pin,
        "rows": rows,
        **_summarize_scores(plan, score_spec(plan["evaluators"][0]), results),
    }
    return {**body, "fingerprint": _fingerprint(body)}


def verify_judge_fallback(value: Any) -> dict[str, Any]:
    _bounded(value, VERIFY_BYTES)
    request = _exact(value, {"request", "record", "expected_fingerprint"})
    rebuilt = run_judge_fallback(request["request"])
    if rebuilt["fingerprint"] != request["expected_fingerprint"] or encode_artifact(
        rebuilt
    ) != encode_artifact(request["record"]):
        raise ArtifactError("judge_fallback_record_mismatch")
    return {
        "verified": True,
        **{key: rebuilt[key] for key in ("fingerprint", "decision")},
    }


COMMANDS = {
    "judge-score-fallback-plan": (prepare_judge_fallback, PLAN_BYTES),
    "judge-score-fallback-route": (route_judge_fallback, ROUTE_BYTES),
    "judge-score-fallback-run": (run_judge_fallback, RUN_BYTES),
    "judge-score-fallback-verify": (verify_judge_fallback, VERIFY_BYTES),
}
