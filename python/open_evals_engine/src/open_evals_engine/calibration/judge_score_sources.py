"""Calibrate original judge score archives on the same admitted rubric cases."""

from __future__ import annotations

from statistics import fmean, pstdev
from typing import Any

from open_evals_engine.artifacts import (
    RECORD_BYTES,
    ArtifactError,
    _bounded_number,
    _fingerprint,
    _identifier,
    encode_artifact,
)
from open_evals_engine.calibration.judge_agreement import (
    PLAN_SCHEMA as AGREEMENT_PLAN_SCHEMA,
)
from open_evals_engine.calibration.judge_agreement import (
    execute_judge_agreement,
    prepare_judge_agreement,
)
from open_evals_engine.calibration.judge_promotion import (
    PLAN_SCHEMA as PROMOTION_PLAN_SCHEMA,
)
from open_evals_engine.calibration.judge_promotion import (
    _promotion_sources,
    execute_judge_promotion,
    prepare_judge_promotion,
)
from open_evals_engine.calibration.judge_score_review import (
    judge_score_review_fingerprints,
)
from open_evals_engine.calibration.judge_view_sensitivity import (
    PLAN_SCHEMA as VIEW_SENSITIVITY_PLAN_SCHEMA,
)
from open_evals_engine.calibration.judge_view_sensitivity import (
    execute_view_sensitivity,
    prepare_view_sensitivity,
)
from open_evals_engine.calibration.paired import (
    _SIDES,
    CalibrationCohortExclusions,
    _exact,
    execute_pair_protocol,
    prepare_pair_protocol,
    prepare_pair_protocol_from_previews,
)
from open_evals_engine.judge_scores import (
    _bounded,
    admit_judge_score_collection,
    judge_score_source_fingerprints,
    prepare_judge_score_plan,
)

PLAN_BYTES = RECORD_BYTES
RUN_BYTES = 2 * RECORD_BYTES
VERIFY_BYTES = RUN_BYTES + RECORD_BYTES
PLAN_SCHEMA = "open-evals-judge-score-calibration-plan-v1"
RECORD_SCHEMA = "open-evals-judge-score-calibration-v1"
REPEATABILITY_PLAN_SCHEMA = "open-evals-judge-score-repeatability-plan-v1"
REPEATABILITY_RECORD_SCHEMA = "open-evals-judge-score-repeatability-v1"
RELEASE_MINIMUM_REPEATS = 10
_REPEATABILITY_FIELDS = {
    "trial_ids",
    "maximum_score_stddev",
    "maximum_decision_flip_pct",
}


def _pairs(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list) or not 1 <= len(value) <= 32:
        raise ArtifactError("invalid_judge_score_calibration_pairs")
    return [_exact(pair, set(_SIDES)) for pair in value]


def _repeatability_policy(value: dict[str, Any]) -> dict[str, Any]:
    trials = value["trial_ids"]
    if not isinstance(trials, list) or not 5 <= len(trials) <= 20:
        raise ArtifactError("invalid_judge_score_repeatability_trial_count")
    trials = [_identifier(trial) for trial in trials]
    if len(set(trials)) != len(trials):
        raise ArtifactError("reused_judge_score_repeatability_trial")
    return {
        "trial_ids": trials,
        "maximum_score_stddev": _bounded_number(value["maximum_score_stddev"], 0, 50),
        "maximum_decision_flip_pct": _bounded_number(
            value["maximum_decision_flip_pct"], 0, 100
        ),
    }


def _prepare_repeatability(value: dict[str, Any]) -> dict[str, Any]:
    request = _exact(
        value,
        _REPEATABILITY_FIELDS | {"check", "request", "expected_plan_fingerprint"},
    )
    policy = _repeatability_policy(request)
    score_plan = prepare_judge_score_plan(request["request"])
    pin = score_plan["plan_fingerprint"]
    if pin != request["expected_plan_fingerprint"]:
        raise ArtifactError("judge_score_calibration_plan_pin_mismatch")
    plan = {
        "schema": REPEATABILITY_PLAN_SCHEMA,
        "score_plan_fingerprint": pin,
        **policy,
    }
    return {"plan": plan, "fingerprint": _fingerprint(plan)}


def prepare_judge_score_calibration(value: Any) -> dict[str, Any]:
    """Reserve the score plans and slots before observing the judges' answers."""
    _bounded(value, PLAN_BYTES)
    if isinstance(value, dict) and value.get("check") == "repeatability":
        return _prepare_repeatability(value)
    if isinstance(value, dict) and value.get("check") == "evidence_view":
        return prepare_view_sensitivity(value)
    if isinstance(value, dict) and value.get("check") == "inter_judge":
        return prepare_judge_agreement(value)
    if isinstance(value, dict) and value.get("check") == "promotion":
        return prepare_judge_promotion(value)
    request = _exact(value, {"check", "threshold", "pairs"})
    if request["check"] not in ("labels", "stability"):
        raise ArtifactError("unsupported_judge_score_calibration_check")
    previews, plans = [], []
    evaluator = None
    for pair in _pairs(request["pairs"]):
        preview, plan_pins = {}, {}
        for side in _SIDES:
            source = _exact(pair[side], {"id", "request", "expected_plan_fingerprint"})
            sealed = prepare_judge_score_plan(source["request"])
            if sealed["plan_fingerprint"] != source["expected_plan_fingerprint"]:
                raise ArtifactError("judge_score_calibration_plan_pin_mismatch")
            plan = sealed["plan"]
            if evaluator is None:
                evaluator = encode_artifact(plan["evaluators"])
            if encode_artifact(plan["evaluators"]) != evaluator:
                raise ArtifactError("judge_score_calibration_evaluator_changed")
            preview[side] = {
                "id": source["id"],
                "rows": {
                    row["row_id"]: row["case_fingerprint"] for row in plan["rows"]
                },
                "dataset_sha256": _fingerprint(
                    {
                        "dataset": plan["dataset"],
                        "kind": plan["dataset_kind"],
                        "rows": plan["rows"],
                    }
                ),
                "instrument_sha256": plan["instrument_sha256"],
            }
            plan_pins[side] = sealed["plan_fingerprint"]
        previews.append(preview)
        plans.append(plan_pins)
    paired = prepare_pair_protocol_from_previews(
        {
            "check": request["check"],
            "threshold": request["threshold"],
            "pairs": previews,
        }
    )
    plan = {"schema": PLAN_SCHEMA, "paired": paired, "score_plans": plans}
    return {"plan": plan, "fingerprint": _fingerprint(plan)}


def _repeatability_row(
    row_id: str, scores: list[float], passes: int, policy: dict[str, Any]
) -> dict[str, Any]:
    trials = len(scores)
    stddev = pstdev(scores)
    # There are passes * failures disagreeing unordered pairs out of C(trials, 2).
    flip_pct = 200 * passes * (trials - passes) / (trials * (trials - 1))
    return {
        "row_id": row_id,
        "pass_count": passes,
        "mean_score": round(fmean(scores), 6),
        "score_stddev": round(stddev, 6),
        "decision_flip_pct": round(flip_pct, 6),
        "stable": stddev <= policy["maximum_score_stddev"]
        and flip_pct <= policy["maximum_decision_flip_pct"],
    }


def _execute_repeatability(value: Any) -> dict[str, Any]:
    request = _exact(value, {"plan", "expected_plan_fingerprint", "trials"})
    plan = _exact(
        request["plan"], _REPEATABILITY_FIELDS | {"schema", "score_plan_fingerprint"}
    )
    plan_pin = _fingerprint(plan)
    if plan_pin != request["expected_plan_fingerprint"]:
        raise ArtifactError("judge_score_calibration_pin_mismatch")
    policy = _repeatability_policy(plan)
    trials = request["trials"]
    trial_ids = policy["trial_ids"]
    if not isinstance(trials, list) or len(trials) != len(trial_ids):
        raise ArtifactError("invalid_judge_score_repeatability_trial_count")
    archives: set[str] = set()
    responses: set[str] = set()
    source_pins, measurements = [], []
    for trial_id, source in zip(trial_ids, trials, strict=True):
        pin = admit_judge_score_collection(source, archives, responses)
        report = source["report"]
        if source["id"] != trial_id:
            raise ArtifactError("judge_score_repeatability_trial_not_reserved")
        if report["plan_fingerprint"] != plan["score_plan_fingerprint"]:
            raise ArtifactError("judge_score_repeatability_score_plan_changed")
        source_pins.append(pin)
        measurements.append({row["row_id"]: row["value"] for row in report["results"]})
    report = trials[0]["report"]
    return _repeatability_record(
        plan_pin=plan_pin,
        policy=policy,
        threshold=report["plan"]["evaluators"][0]["threshold"],
        row_ids=[row["row_id"] for row in report["plan"]["rows"]],
        source_pins=source_pins,
        measurements=measurements,
    )


def _repeatability_record(
    *,
    plan_pin: str,
    policy: dict[str, Any],
    threshold: float,
    row_ids: list[str],
    source_pins: list[str],
    measurements: list[dict[str, float | None]],
) -> dict[str, Any]:
    trial_ids = policy["trial_ids"]
    unavailable = []
    scores: dict[str, list[float]] = {}
    passes: dict[str, int] = {}
    for trial_id, trial in zip(trial_ids, measurements, strict=True):
        missing = []
        for row_id in row_ids:
            score = trial[row_id]
            if score is None:
                missing.append(row_id)
                continue
            scores.setdefault(row_id, []).append(score)
            passes[row_id] = passes.get(row_id, 0) + int(score >= threshold)
        if missing:
            unavailable.append({"id": trial_id, "row_ids": missing})
    rows = [
        _repeatability_row(row_id, observed, passes[row_id], policy)
        for row_id, observed in sorted(scores.items())
        if len(observed) == len(trial_ids)
    ]
    decision = (
        "inconclusive"
        if unavailable
        else ("pass" if all(row["stable"] for row in rows) else "fail")
    )
    body = {
        "schema": REPEATABILITY_RECORD_SCHEMA,
        "plan_fingerprint": plan_pin,
        "source_fingerprints": source_pins,
        "trial_count": len(trial_ids),
        "score_threshold": threshold,
        "unavailable": unavailable,
        "rows": rows,
        "decision": decision,
    }
    return {**body, "fingerprint": _fingerprint(body)}


def execute_judge_score_calibration(value: Any) -> dict[str, Any]:
    """Rebuild the approved comparison from verified independent collections."""
    _bounded(value, RUN_BYTES)
    requested_plan = value.get("plan") if isinstance(value, dict) else None
    schema = requested_plan.get("schema") if isinstance(requested_plan, dict) else None
    if schema == REPEATABILITY_PLAN_SCHEMA:
        return _execute_repeatability(value)
    if schema == VIEW_SENSITIVITY_PLAN_SCHEMA:
        return execute_view_sensitivity(value)
    if schema == AGREEMENT_PLAN_SCHEMA:
        return execute_judge_agreement(value)
    if schema == PROMOTION_PLAN_SCHEMA:
        return execute_judge_promotion(value)
    request = _exact(value, {"plan", "expected_plan_fingerprint", "pairs"})
    plan = _exact(request["plan"], {"schema", "paired", "score_plans"})
    if (
        plan["schema"] != PLAN_SCHEMA
        or _fingerprint(plan) != request["expected_plan_fingerprint"]
    ):
        raise ArtifactError("judge_score_calibration_pin_mismatch")
    paired = _exact(plan["paired"], {"protocol", "fingerprint"})
    normalized = prepare_pair_protocol(paired["protocol"])
    if normalized["fingerprint"] != paired["fingerprint"]:
        raise ArtifactError("judge_score_calibration_paired_pin_mismatch")
    protocol = normalized["protocol"]
    check, threshold = protocol["check"], protocol["threshold"]
    pairs = _pairs(request["pairs"])
    planned, observed, source_pins, unavailable = [], [], [], []
    responses: set[str] = set()
    archives: set[str] = set()
    for pair in pairs:
        draft, measures, pins = {}, {}, {}
        for side in _SIDES:
            source = pair[side]
            pin = admit_judge_score_collection(source, archives, responses)
            report, archive = source["report"], source["archive"]
            slot = source["id"]
            draft[side] = {
                "id": slot,
                "request": archive["request"],
                "expected_plan_fingerprint": report["plan_fingerprint"],
            }
            pins[side] = pin
            missing = [
                row["row_id"] for row in report["results"] if row["passed"] is None
            ]
            if missing:
                unavailable.append({"id": slot, "row_ids": missing})
            evidence = {
                row["row_id"]: row["case_fingerprint"] for row in report["plan"]["rows"]
            }
            measures[side] = {
                "id": slot,
                "source_sha256": pin,
                "instrument_sha256": report["plan"]["instrument_sha256"],
                "rows": {
                    row["row_id"]: {
                        "evidence_sha256": evidence[row["row_id"]],
                        "value": ("pass" if row["passed"] else "fail")
                        if check == "labels"
                        else row["value"],
                    }
                    for row in report["results"]
                    if row["passed"] is not None
                },
            }
        planned.append(draft)
        observed.append(measures)
        source_pins.append(pins)
    rebuilt = prepare_judge_score_calibration(
        {"check": check, "threshold": threshold, "pairs": planned}
    )
    if rebuilt["fingerprint"] != request["expected_plan_fingerprint"]:
        raise ArtifactError("judge_score_calibration_plan_changed")

    record = (
        None
        if unavailable
        else execute_pair_protocol(
            {
                "protocol": protocol,
                "protocol_fingerprint": paired["fingerprint"],
                "pairs": observed,
            }
        )
    )
    body = {
        "schema": RECORD_SCHEMA,
        "plan_fingerprint": rebuilt["fingerprint"],
        "source_fingerprints": source_pins,
        "decision": "inconclusive" if record is None else record["decision"],
        "unavailable": unavailable,
        "paired_record": record,
    }
    return {**body, "fingerprint": _fingerprint(body)}


def verify_judge_score_calibration(value: Any) -> dict[str, Any]:
    _bounded(value, VERIFY_BYTES)
    request = _exact(value, {"request", "record", "expected_fingerprint"})
    rebuilt = execute_judge_score_calibration(request["request"])
    if rebuilt["fingerprint"] != request["expected_fingerprint"]:
        raise ArtifactError("judge_score_calibration_record_pin_mismatch")
    if encode_artifact(rebuilt) != encode_artifact(request["record"]):
        raise ArtifactError("judge_score_calibration_record_changed")
    return {
        "verified": True,
        "fingerprint": rebuilt["fingerprint"],
        "decision": rebuilt["decision"],
    }


def replay_judge_score_suite_check(
    value: Any, expected_plan_fingerprint: str, *, for_release: bool = False
) -> tuple[dict[str, Any], CalibrationCohortExclusions]:
    """Replay original grades and recover cohort identities for release checks."""
    source = _exact(value, {"request", "record", "fingerprint"})
    request = source["request"]
    verified = verify_judge_score_calibration(
        {
            "request": request,
            "record": source["record"],
            "expected_fingerprint": source["fingerprint"],
        }
    )
    if request["expected_plan_fingerprint"] != expected_plan_fingerprint:
        raise ArtifactError("calibration_suite_judge_score_plan_pin_mismatch")
    if request["plan"]["schema"] == REPEATABILITY_PLAN_SCHEMA:
        arms = request["trials"]
        if for_release and len(arms) < RELEASE_MINIMUM_REPEATS:
            raise ArtifactError("judge_score_repeatability_release_requires_ten_trials")
    elif request["plan"]["schema"] == VIEW_SENSITIVITY_PLAN_SCHEMA:
        arms = list(request["views"].values())
    elif request["plan"]["schema"] == AGREEMENT_PLAN_SCHEMA:
        arms = list(request["judges"].values())
    elif request["plan"]["schema"] == PROMOTION_PLAN_SCHEMA:
        arms = _promotion_sources(request)
    else:
        arms = [arm for pair in request["pairs"] for arm in pair.values()]
    return verified, _calibration_cohort(arms)


def _calibration_cohort(arms: list[dict[str, Any]]) -> CalibrationCohortExclusions:
    return CalibrationCohortExclusions(
        case_ids=frozenset(
            row["row_id"] for arm in arms for row in arm["report"]["plan"]["rows"]
        ),
        source_fingerprints=frozenset().union(
            *(
                judge_score_source_fingerprints(arm["report"], arm["archive"])
                for arm in arms
            )
        ),
        evidence_fingerprints=frozenset().union(
            *(
                judge_score_review_fingerprints(arm["archive"]["request"])
                for arm in arms
            )
        ),
    )
