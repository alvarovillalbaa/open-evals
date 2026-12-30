"""Replay the required evidence for a release-gate judge revision."""

from __future__ import annotations

from decimal import Decimal
from typing import Any

from ..artifacts import ArtifactError, _fingerprint
from ..judge_scores import admit_judge_score_collection
from .heldout import (
    _exact,
    _pin,
    _read_policy,
    fit_judge_from_reference_cohort,
    qualify_judge_from_reference_cohort,
    verify_reference_cohort,
)
from .judge_agreement import PLAN_SCHEMA as AGREEMENT_SCHEMA
from .judge_agreement import execute_judge_agreement
from .judge_score_review import collect_judge_score_review_cases
from .judge_view_sensitivity import PLAN_SCHEMA as VIEWS_SCHEMA
from .judge_view_sensitivity import execute_view_sensitivity

PLAN_SCHEMA = "open-evals-judge-promotion-plan-v1"
RECORD_SCHEMA = "open-evals-judge-promotion-v1"
_FIELDS = {
    "candidate",
    "previous",
    "baseline_plan_fingerprint",
    "studies",
    "accuracy",
    "fallback",
}
_STUDIES = {"repeatability", "agreement", "evidence_view"}
_SPLITS = ("fit", "holdout")
_VIEWS = {"rubric_only", "reference_aware", "context_aware", "trace_forensic"}
_SOURCE_PINS = {"score_plan_fingerprint", "reference_plan_fingerprint"}
_PROMOTION_TRIALS = 20


def _promotion_plan(value: Any) -> dict[str, Any]:
    request = _exact(value, _FIELDS)
    if _pin(request["candidate"]) == _pin(request["previous"]):
        raise ArtifactError("judge_promotion_requires_previous_revision")
    if request["fallback"] not in ("block", "previous"):
        raise ArtifactError("invalid_judge_promotion_fallback")
    accuracy = _exact(request["accuracy"], {*_SPLITS, "policy"})
    policy = _read_policy(accuracy["policy"])
    if len(policy["thresholds"]) != 1:
        raise ArtifactError("judge_promotion_requires_fixed_accuracy_threshold")
    splits = {
        split: {
            key: _pin(pin) for key, pin in _exact(accuracy[split], _SOURCE_PINS).items()
        }
        for split in _SPLITS
    }
    if any(splits["fit"][key] == splits["holdout"][key] for key in _SOURCE_PINS):
        raise ArtifactError("judge_promotion_accuracy_cohort_reused")
    studies = {
        key: _pin(pin) for key, pin in _exact(request["studies"], _STUDIES).items()
    }
    if len(set(studies.values())) != len(studies):
        raise ArtifactError("judge_promotion_study_reused")
    return {
        **request,
        "baseline_plan_fingerprint": _pin(request["baseline_plan_fingerprint"]),
        "studies": studies,
        "accuracy": {**splits, "policy": policy},
        "schema": PLAN_SCHEMA,
    }


def prepare_judge_promotion(value: Any) -> dict[str, Any]:
    request = _exact(value, _FIELDS | {"check"})
    plan = _promotion_plan({key: request[key] for key in _FIELDS})
    return {"plan": plan, "fingerprint": _fingerprint(plan)}


def _study(value: Any, schema: str, pin: str) -> dict[str, Any]:
    plan = value.get("plan") if isinstance(value, dict) else None
    if (
        not isinstance(plan, dict)
        or plan.get("schema") != schema
        or value.get("expected_plan_fingerprint") != pin
    ):
        raise ArtifactError("judge_promotion_study_pin_mismatch")
    return value


def _candidate_arm(
    arms: dict[str, Any], fingerprint: str, evaluators: list[dict[str, Any]]
) -> str:
    candidates = [
        alias
        for alias, source in arms.items()
        if source["report"]["plan"]["instrument_sha256"] == fingerprint
        and source["report"]["plan"]["evaluators"] == evaluators
    ]
    if len(candidates) != 1:
        raise ArtifactError("judge_promotion_candidate_instrument_mismatch")
    return candidates[0]


def _subjects(source: dict[str, Any]) -> list[tuple[str, str]]:
    return [
        (
            row["case"]["row_id"],
            _fingerprint([row["case"]["input"], row["case"]["output"]]),
        )
        for row in source["archive"]["request"]["cases"]
    ]


def _require_independent_holdout(
    holdout: dict[str, Any], sources: list[dict[str, Any]]
) -> None:
    rows = _subjects(holdout)
    ids, subjects = (set(values) for values in zip(*rows, strict=True))
    for source in sources:
        if any(
            case in ids or subject in subjects for case, subject in _subjects(source)
        ):
            raise ArtifactError("judge_promotion_holdout_overlap")


def _accuracy_sources(
    value: Any,
    reservation: dict[str, Any],
    candidate: str,
    evaluators: list[dict[str, Any]],
) -> dict[str, Any]:
    splits = _exact(value, set(_SPLITS))
    threshold = reservation["policy"]["thresholds"][0]
    if Decimal(str(threshold)) != Decimal(str(evaluators[0]["threshold"])) / 100:
        raise ArtifactError("judge_promotion_accuracy_threshold_mismatch")
    approved = {}
    for split in _SPLITS:
        entry = _exact(splits[split], {"source", "reference"})
        reference = entry["reference"]
        verify_reference_cohort(reference)
        cohort = {key: reference["input"][key] for key in ("plan", "plan_fingerprint")}
        source = entry["source"]
        reviewed = collect_judge_score_review_cases(
            {"source": source, "cohort": cohort}
        )
        if {
            "score_plan_fingerprint": source["report"]["plan_fingerprint"],
            "reference_plan_fingerprint": cohort["plan_fingerprint"],
        } != reservation[split]:
            raise ArtifactError("judge_promotion_accuracy_pin_mismatch")
        _candidate_arm({split: source}, candidate, evaluators)
        for row in source["report"]["results"]:
            score = row["value"]
            if score is not None and row["passed"] != (
                round(score / 100, 6) >= threshold
            ):
                raise ArtifactError("judge_promotion_accuracy_score_precision")
        approved[split] = {
            "source": source,
            "reference": reference,
            "cohort": cohort,
            **reviewed,
        }
    return approved


def _qualify_accuracy(
    approved: dict[str, Any], policy: dict[str, Any]
) -> dict[str, Any]:
    fit, holdout = (approved[split] for split in _SPLITS)
    fitted = fit_judge_from_reference_cohort(
        {
            "reference": fit["reference"],
            "cases": fit["cases"],
            "instrument": fit["instrument"],
            "holdout": holdout["cohort"],
            "policy": policy,
        }
    )
    qualified = None
    if fitted["decision"] == "pass":
        qualified = qualify_judge_from_reference_cohort(
            {
                "reference": holdout["reference"],
                "cases": holdout["cases"],
                "fit": fitted,
                "fit_fingerprint": fitted["fingerprint"],
            }
        )
    return {
        "fit_fingerprint": fitted["fingerprint"],
        "holdout_fingerprint": qualified["fingerprint"] if qualified else None,
        "assessment": qualified["assessment"] if qualified else None,
        "decision": qualified["decision"] if qualified else fitted["decision"],
    }


def _promotion_sources(request: dict[str, Any]) -> list[dict[str, Any]]:
    studies = request["studies"]
    return [
        *studies["repeatability"]["trials"],
        *studies["agreement"]["judges"].values(),
        *studies["evidence_view"]["views"].values(),
        request["previous"],
        *(request["accuracy"][split]["source"] for split in _SPLITS),
    ]


def execute_judge_promotion(value: Any) -> dict[str, Any]:
    from .judge_score_sources import REPEATABILITY_PLAN_SCHEMA, _execute_repeatability

    request = _exact(
        value, {"plan", "expected_plan_fingerprint", "studies", "accuracy", "previous"}
    )
    fields = _exact(request["plan"], _FIELDS | {"schema"})
    plan = _promotion_plan({key: fields[key] for key in _FIELDS})
    if fields != plan or _fingerprint(plan) != request["expected_plan_fingerprint"]:
        raise ArtifactError("judge_promotion_plan_pin_mismatch")
    reserved = plan["studies"]
    studies = _exact(request["studies"], _STUDIES)
    repeat = _study(
        studies["repeatability"], REPEATABILITY_PLAN_SCHEMA, reserved["repeatability"]
    )
    repeated = _execute_repeatability(repeat)
    if repeated["trial_count"] != _PROMOTION_TRIALS:
        raise ArtifactError("judge_promotion_requires_twenty_trials")
    first = repeat["trials"][0]
    score_plan = first["report"]["plan"]
    candidate, evaluators = plan["candidate"], score_plan["evaluators"]
    _candidate_arm({"repeatability": first}, candidate, evaluators)

    agreement = _study(studies["agreement"], AGREEMENT_SCHEMA, reserved["agreement"])
    agreed = execute_judge_agreement(agreement)
    _candidate_arm(agreement["judges"], candidate, evaluators)
    views = _study(studies["evidence_view"], VIEWS_SCHEMA, reserved["evidence_view"])
    exposed = execute_view_sensitivity(views)
    if views["views"].keys() != _VIEWS:
        raise ArtifactError("judge_promotion_requires_all_evidence_views")
    profile = _candidate_arm(views["views"], candidate, evaluators)

    previous = request["previous"]
    previous_pin = admit_judge_score_collection(previous, set(), set())
    _candidate_arm({"previous": previous}, plan["previous"], evaluators)
    if previous["report"]["plan_fingerprint"] != plan[
        "baseline_plan_fingerprint"
    ] or _subjects(previous) != _subjects(first):
        raise ArtifactError("judge_promotion_baseline_mismatch")
    baseline_available = all(
        row["passed"] is not None for row in previous["report"]["results"]
    )

    approved = _accuracy_sources(
        request["accuracy"], plan["accuracy"], candidate, evaluators
    )
    sources = _promotion_sources(request)
    _require_independent_holdout(approved["holdout"]["source"], sources[:-1])
    responses = [
        row["response_id"]
        for source in sources
        for row in source["archive"]["observations"]
    ]
    if len(set(responses)) != len(responses):
        raise ArtifactError("judge_promotion_response_reused")
    accuracy = _qualify_accuracy(approved, plan["accuracy"]["policy"])

    results = {
        key: {field: report[field] for field in ("fingerprint", "decision")}
        for key, report in (
            ("repeatability", repeated),
            ("agreement", agreed),
            ("evidence_view", exposed),
        )
    }
    states = {report["decision"] for report in (*results.values(), accuracy)}
    body = {
        "schema": RECORD_SCHEMA,
        "plan_fingerprint": request["expected_plan_fingerprint"],
        "candidate": candidate,
        "previous": plan["previous"],
        "baseline_fingerprint": previous_pin,
        "baseline_available": baseline_available,
        "fallback": plan["fallback"],
        "candidate_view": profile,
        "studies": results,
        "accuracy": accuracy,
        "decision": "fail"
        if "fail" in states
        else "pass"
        if states == {"pass"} and baseline_available
        else "inconclusive",
    }
    return {**body, "fingerprint": _fingerprint(body)}
