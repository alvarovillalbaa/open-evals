"""Replay how the same rubric judge reacts to explicitly scoped evidence."""

from __future__ import annotations

from statistics import fmean
from typing import Any

from ..artifacts import ArtifactError, _bounded_number, _fingerprint, _identifier
from ..judge_scores import admit_judge_score_collection, prepare_judge_score_plan
from .paired import _exact

PLAN_SCHEMA = "open-evals-judge-view-sensitivity-plan-v1"
RECORD_SCHEMA = "open-evals-judge-view-sensitivity-v1"
_BASELINE = "rubric_only"
_CASE_FIELDS = {"row_id", "input", "output"}
_EXPOSURES = {
    "reference_aware": ("expected", {"expected"}),
    "context_aware": ("context", {"context", "metadata"}),
    "trace_forensic": ("trace", {"trace", "history"}),
}
_POLICY = {"minimum_pairs", "maximum_score_delta", "maximum_verdict_flip_pct"}


def _view_names(value: Any) -> list[str]:
    if (
        not isinstance(value, dict)
        or _BASELINE not in value
        or not 2 <= len(value) <= 4
        or not value.keys() <= {_BASELINE, *_EXPOSURES}
    ):
        raise ArtifactError("invalid_judge_view_sensitivity_views")
    return [_BASELINE, *sorted(value.keys() - {_BASELINE})]


def _case_identity(view: str, cases: list[dict[str, Any]]) -> tuple[str, int]:
    primary, extra = _EXPOSURES.get(view, (None, set()))
    common = []
    for row in cases:
        case = row["case"]
        if not case.keys() <= _CASE_FIELDS | extra:
            raise ArtifactError("judge_view_sensitivity_case_outside_scope")
        if primary is not None and case.get(primary) in (None, "", [], {}):
            raise ArtifactError("judge_view_sensitivity_exposure_missing")
        common.append({field: case[field] for field in _CASE_FIELDS})
    return _fingerprint(common), len(common)


def prepare_view_sensitivity(value: Any) -> dict[str, Any]:
    """Seal the fixed judge, ordered common cases and intended evidence views."""
    request = _exact(value, {"check", "views", *_POLICY})
    views = request["views"]
    profiles = _view_names(views)
    minimum = request["minimum_pairs"]
    if type(minimum) is not int or not 2 <= minimum <= 128:
        raise ArtifactError("invalid_judge_view_sensitivity_minimum_pairs")
    policy = {
        "minimum_pairs": minimum,
        "maximum_score_delta": _bounded_number(request["maximum_score_delta"], 0, 100),
        "maximum_verdict_flip_pct": _bounded_number(
            request["maximum_verdict_flip_pct"], 0, 100
        ),
    }
    arms, slots = {}, set()
    common_pins = None
    for profile in profiles:
        source = _exact(views[profile], {"id", "request", "expected_plan_fingerprint"})
        slot = _identifier(source["id"])
        if slot in slots:
            raise ArtifactError("judge_view_sensitivity_slot_reused")
        slots.add(slot)
        draft = source["request"]
        sealed = prepare_judge_score_plan(draft)
        if source["expected_plan_fingerprint"] != sealed["plan_fingerprint"]:
            raise ArtifactError("judge_view_sensitivity_score_plan_pin_mismatch")
        judge = draft["judge"]["request"]
        view = judge["judge_view"]
        if view["profile"] != profile or view.get("allow") or view.get("deny"):
            raise ArtifactError("judge_view_sensitivity_profile_changed")
        case_pin, count = _case_identity(profile, draft["cases"])
        study_pins = (
            _fingerprint(
                {name: draft[name] for name in ("provider", "dataset", "evaluator")}
            ),
            _fingerprint(
                {name: field for name, field in judge.items() if name != "judge_view"}
            ),
            case_pin,
        )
        if common_pins is None:
            common_pins = study_pins
        elif study_pins != common_pins:
            raise ArtifactError("judge_view_sensitivity_common_case_or_rubric_changed")
        if count < minimum:
            raise ArtifactError("judge_view_sensitivity_insufficient_cases")
        arms[profile] = {
            "id": slot,
            "score_plan_fingerprint": sealed["plan_fingerprint"],
        }
    plan = {"schema": PLAN_SCHEMA, "views": arms, **policy}
    return {"plan": plan, "fingerprint": _fingerprint(plan)}


def _compare_view(
    baseline: list[dict[str, Any]], candidate: list[dict[str, Any]], policy: dict
) -> dict[str, Any]:
    rows, deltas, unavailable = [], [], []
    flips = 0
    for original, exposed in zip(baseline, candidate, strict=True):
        row_id = original["row_id"]
        if original["passed"] is None or exposed["passed"] is None:
            unavailable.append(row_id)
            continue
        delta = exposed["value"] - original["value"]
        flipped = exposed["passed"] != original["passed"]
        deltas.append(delta)
        flips += flipped
        rows.append(
            {"row_id": row_id, "delta": round(delta, 6), "verdict_flipped": flipped}
        )
    maximum = max(map(abs, deltas), default=None)
    flip_pct = 100 * flips / len(rows) if rows else None
    reasons = []
    if maximum is not None and maximum > policy["maximum_score_delta"]:
        reasons.append("maximum_score_delta_exceeded")
    if flip_pct is not None and flip_pct > policy["maximum_verdict_flip_pct"]:
        reasons.append("maximum_verdict_flip_pct_exceeded")
    return {
        "observed_pairs": len(rows),
        "unavailable": unavailable,
        "mean_score_delta": round(fmean(deltas), 6) if deltas else None,
        "maximum_absolute_score_delta": round(maximum, 6)
        if maximum is not None
        else None,
        "verdict_flips": flips,
        "verdict_flip_pct": round(flip_pct, 6) if flip_pct is not None else None,
        "rows": rows,
        "reasons": reasons,
        "decision": "inconclusive" if unavailable else ("fail" if reasons else "pass"),
    }


def execute_view_sensitivity(value: Any) -> dict[str, Any]:
    """Verify every archived source and replay the approved per-view comparison."""
    request = _exact(value, {"plan", "expected_plan_fingerprint", "views"})
    plan = _exact(request["plan"], {"schema", "views", *_POLICY})
    pin = request["expected_plan_fingerprint"]
    if plan["schema"] != PLAN_SCHEMA or _fingerprint(plan) != pin:
        raise ArtifactError("judge_view_sensitivity_plan_pin_mismatch")
    views = request["views"]
    profiles = _view_names(views)
    if set(profiles) != set(_view_names(plan["views"])):
        raise ArtifactError("judge_view_sensitivity_unreserved_view")
    archive_ids: set[str] = set()
    response_ids: set[str] = set()
    source_pins, drafts = {}, {}
    for profile in profiles:
        source = views[profile]
        source_pins[profile] = admit_judge_score_collection(
            source, archive_ids, response_ids
        )
        drafts[profile] = {
            "id": source["id"],
            "request": source["archive"]["request"],
            "expected_plan_fingerprint": source["report"]["plan_fingerprint"],
        }
    rebuilt = prepare_view_sensitivity(
        {
            "check": "evidence_view",
            "views": drafts,
            **{key: plan[key] for key in _POLICY},
        }
    )
    if rebuilt["fingerprint"] != pin:
        raise ArtifactError("judge_view_sensitivity_plan_changed")
    baseline = views[_BASELINE]["report"]["results"]
    comparisons = {
        profile: _compare_view(baseline, views[profile]["report"]["results"], plan)
        for profile in profiles
        if profile != _BASELINE
    }
    decisions = {record["decision"] for record in comparisons.values()}
    decision = (
        "inconclusive"
        if "inconclusive" in decisions
        else ("fail" if "fail" in decisions else "pass")
    )
    report = {
        "schema": RECORD_SCHEMA,
        "plan_fingerprint": pin,
        "source_fingerprints": source_pins,
        "baseline_view": _BASELINE,
        "planned_pairs": len(baseline),
        "comparisons": comparisons,
        "decision": decision,
    }
    return {**report, "fingerprint": _fingerprint(report)}
