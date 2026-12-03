"""Verify agreement and blinded review across independently scored archives."""

from __future__ import annotations

from fractions import Fraction
from itertools import combinations
from typing import Any

from ..artifacts import ArtifactError, _bounded_number, _fingerprint, _identifier
from ..judge_scores import admit_judge_score_collection, prepare_judge_score_plan
from .heldout import collect_reference_cohort
from .judge_score_review import _cohort, _unscored_cases
from .paired import _exact

PLAN_SCHEMA = "open-evals-judge-agreement-plan-v1"
RECORD_SCHEMA = "open-evals-judge-agreement-v1"
_POLICY = {"minimum_cases", "minimum_agreement_pct", "minimum_pairwise_kappa"}


def _judge_names(judges: Any) -> list[str]:
    if not isinstance(judges, dict) or not 2 <= len(judges) <= 5:
        raise ArtifactError("invalid_judge_agreement_panel")
    return sorted(_identifier(name) for name in judges)


def prepare_judge_agreement(value: Any) -> dict[str, Any]:
    """Pin each judge, the common case manifest, the review cohort and the limits."""
    request = _exact(value, {"check", "judges", "review", *_POLICY})
    review = _exact(request["review"], {"cohort_id", "groups", "agreement_tolerance"})
    minimum = request["minimum_cases"]
    if type(minimum) is not int or not 2 <= minimum <= 128:
        raise ArtifactError("invalid_judge_agreement_minimum_cases")
    policy = {
        "minimum_cases": minimum,
        "minimum_agreement_pct": _bounded_number(
            request["minimum_agreement_pct"], 0, 100
        ),
        "minimum_pairwise_kappa": _bounded_number(
            request["minimum_pairwise_kappa"], -1, 1
        ),
    }
    judges = request["judges"]
    names = _judge_names(judges)
    common = None
    arms, slots, instruments = {}, set(), set()
    for name in names:
        source = _exact(judges[name], {"id", "request", "expected_plan_fingerprint"})
        slot = _identifier(source["id"])
        if slot in slots:
            raise ArtifactError("judge_agreement_slot_reused")
        sealed = prepare_judge_score_plan(source["request"])
        if sealed["plan_fingerprint"] != source["expected_plan_fingerprint"]:
            raise ArtifactError("judge_agreement_score_plan_pin_mismatch")
        plan = sealed["plan"]
        instrument = plan["instrument_sha256"]
        if instrument in instruments:
            raise ArtifactError("judge_agreement_instrument_reused")
        comparison_pin = _fingerprint(
            {
                key: plan[key]
                for key in (
                    "dataset",
                    "dataset_kind",
                    "eval_set",
                    "threshold",
                    "evaluators",
                    "rows",
                    "judge_fingerprint",
                )
            }
        )
        if common is not None and comparison_pin != common:
            raise ArtifactError("judge_agreement_case_or_rubric_changed")
        if len(plan["rows"]) < minimum:
            raise ArtifactError("judge_agreement_insufficient_cases")
        common = comparison_pin
        slots.add(slot)
        instruments.add(instrument)
        arms[name] = {"id": slot, "score_plan_fingerprint": sealed["plan_fingerprint"]}
    first = judges[names[0]]
    cases = _unscored_cases(
        {key: first[key] for key in ("request", "expected_plan_fingerprint")},
        review["groups"],
    )
    reference = _cohort(cases, review["cohort_id"], review["agreement_tolerance"])
    plan = {"schema": PLAN_SCHEMA, "judges": arms, "reference": reference, **policy}
    return {"plan": plan, "fingerprint": _fingerprint(plan)}


def _kappa(observed: Fraction, expected: Fraction) -> Fraction | None:
    return None if expected == 1 else (observed - expected) / (1 - expected)


def _pairwise(
    names: list[str], complete: dict[str, dict[str, bool]], plan: dict[str, Any]
) -> list[dict[str, Any]]:
    count = len(complete)
    minimum_agreement = Fraction(str(plan["minimum_agreement_pct"]))
    minimum_kappa = Fraction(str(plan["minimum_pairwise_kappa"]))
    comparisons = []
    for left, right in combinations(names, 2):
        agreements = sum(votes[left] == votes[right] for votes in complete.values())
        left_passes = sum(votes[left] for votes in complete.values())
        right_passes = sum(votes[right] for votes in complete.values())
        observed = Fraction(agreements, count) if count else None
        kappa = None
        if observed is not None:
            expected = Fraction(
                left_passes * right_passes
                + (count - left_passes) * (count - right_passes),
                count * count,
            )
            kappa = _kappa(observed, expected)
        verdict = "inconclusive"
        if kappa is not None:
            verdict = (
                "pass"
                if (100 * observed >= minimum_agreement and kappa >= minimum_kappa)
                else "fail"
            )
        comparisons.append(
            {
                "judges": [left, right],
                "matched_cases": count,
                "agreements": agreements,
                "pass_counts": [left_passes, right_passes],
                "agreement_pct": round(float(100 * observed), 6)
                if observed is not None
                else None,
                "cohen_kappa": round(float(kappa), 6) if kappa is not None else None,
                "decision": verdict,
            }
        )
    return comparisons


def _fleiss(complete: dict[str, dict[str, bool]], judges: int) -> float | None:
    if judges < 3 or not complete:
        return None
    passes = [sum(votes.values()) for votes in complete.values()]
    # Ordered pair agreement per case and chance agreement from pooled labels.
    observed = Fraction(
        sum(p * (p - 1) + (judges - p) * (judges - p - 1) for p in passes),
        len(passes) * judges * (judges - 1),
    )
    proportion = Fraction(sum(passes), len(passes) * judges)
    kappa = _kappa(observed, proportion**2 + (1 - proportion) ** 2)
    return round(float(kappa), 6) if kappa is not None else None


def execute_judge_agreement(value: Any) -> dict[str, Any]:
    """Rebuild the plan from archived judges and resolve all disputed labels."""
    request = _exact(value, {"plan", "expected_plan_fingerprint", "judges", "reviews"})
    plan = _exact(request["plan"], {"schema", "judges", "reference", *_POLICY})
    pin = request["expected_plan_fingerprint"]
    if plan["schema"] != PLAN_SCHEMA or _fingerprint(plan) != pin:
        raise ArtifactError("judge_agreement_plan_pin_mismatch")
    judges = request["judges"]
    names = _judge_names(judges)
    if names != _judge_names(plan["judges"]):
        raise ArtifactError("judge_agreement_unreserved_judge")
    reference = _exact(plan["reference"], {"plan", "plan_fingerprint"})
    review_plan = reference["plan"]
    review = collect_reference_cohort({**reference, "reviews": request["reviews"]})
    groups = {row["id"]: row["group"] for row in review["references"]}
    archives: set[str] = set()
    responses: set[str] = set()
    source_pins, drafts, votes = {}, {}, {case: {} for case in groups}
    for name in names:
        source = judges[name]
        source_pins[name] = admit_judge_score_collection(source, archives, responses)
        drafts[name] = {
            "id": source["id"],
            "request": source["archive"]["request"],
            "expected_plan_fingerprint": source["report"]["plan_fingerprint"],
        }
    rebuilt = prepare_judge_agreement(
        {
            "check": "inter_judge",
            "judges": drafts,
            "review": {
                key: review_plan[key] for key in ("cohort_id", "agreement_tolerance")
            }
            | {"groups": groups},
            **{key: plan[key] for key in _POLICY},
        }
    )
    if rebuilt["fingerprint"] != pin:
        raise ArtifactError("judge_agreement_plan_changed")
    for name in names:
        for row in judges[name]["report"]["results"]:
            votes[row["row_id"]][name] = row["passed"]

    unavailable, complete, disputes = {}, {}, {}
    labels = {row["id"]: row["label"] for row in review["references"]}
    for case, by_judge in votes.items():
        missing = [name for name, verdict in by_judge.items() if verdict is None]
        if missing:
            unavailable[case] = missing
            continue
        complete[case] = by_judge
        if len(set(by_judge.values())) > 1:
            disputes[case] = {
                "labels": {
                    name: "pass" if passed else "fail"
                    for name, passed in by_judge.items()
                },
                "reviewed_label": labels[case]
                if labels[case] in ("pass", "fail")
                else None,
            }
    pairs = _pairwise(names, complete, plan)
    unreviewed = [
        case for case, dispute in disputes.items() if dispute["reviewed_label"] is None
    ]
    decision = "pass"
    if unavailable:
        decision = "inconclusive"
    elif any(pair["decision"] == "fail" for pair in pairs):
        decision = "fail"
    elif unreviewed or any(pair["decision"] == "inconclusive" for pair in pairs):
        decision = "inconclusive"
    report = {
        "schema": RECORD_SCHEMA,
        "plan_fingerprint": pin,
        "source_fingerprints": source_pins,
        "review_fingerprint": review["fingerprint"],
        "planned_cases": len(votes),
        "complete_cases": len(complete),
        "unavailable": unavailable,
        "pairwise": pairs,
        "fleiss_kappa": _fleiss(complete, len(names)),
        "disagreements": disputes,
        "unreviewed_disagreements": unreviewed,
        "decision": decision,
    }
    return {**report, "fingerprint": _fingerprint(report)}
