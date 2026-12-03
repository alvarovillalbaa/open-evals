"""Qualify order-balanced judge evidence against a sealed grouping and policy."""

from __future__ import annotations

from math import ceil, floor, fsum, log, sqrt
from typing import Any

from ..artifacts import ArtifactError, _fields, _fingerprint, _identifier
from .heldout import _bounded, _pin, _proportion
from .pairwise_judge import (
    PAIRWISE_JUDGE_BYTES,
    _STUDY,
    _integer,
    _study,
    resolve_pairwise_judge,
)

PAIRWISE_QUALIFICATION_BYTES = PAIRWISE_JUDGE_BYTES + 131_072
REQUEST_SCHEMA = "open-evals-pairwise-qualification-request-v1"
PLAN_SCHEMA = "open-evals-pairwise-qualification-plan-v1"
RESULT_SCHEMA = "open-evals-pairwise-qualification-report-v1"
_POLICY_RATES = {
    "confidence_level",
    "minimum_comparable_fraction",
    "minimum_agreement_lower_bound",
    "maximum_position_sensitive_fraction",
}
_PLAN_FIELDS = {"schema", "judge_plan_fingerprint", "groups", "policy", "fingerprint"}


def _seal(study: Any, groups: Any, policy: Any) -> dict[str, Any]:
    human, judge = _study(_fields(study, _STUDY, _STUDY))
    return _seal_qualification(human, judge, groups, policy)


def _seal_qualification(
    human: dict[str, Any], judge: dict[str, Any], groups: Any, policy: Any
) -> dict[str, Any]:
    row_ids = {item["row_id"] for item in human["items"]}
    if not isinstance(groups, dict) or groups.keys() != row_ids:
        raise ArtifactError("pairwise_qualification_group_membership_mismatch")
    fields = _POLICY_RATES | {"minimum_comparable_groups"}
    raw = _fields(policy, fields, fields)
    rates = {key: _proportion(raw[key]) for key in _POLICY_RATES}
    if not 0 < rates["confidence_level"] < 1:
        raise ArtifactError("invalid_pairwise_qualification_confidence")
    minimum_groups = _integer(raw["minimum_comparable_groups"], 1, 128)
    body = {
        "schema": PLAN_SCHEMA,
        "judge_plan_fingerprint": judge["fingerprint"],
        "groups": {row: _identifier(group) for row, group in groups.items()},
        "policy": {**rates, "minimum_comparable_groups": minimum_groups},
    }
    return {**body, "fingerprint": _fingerprint(body)}


def prepare_pairwise_qualification(value: Any) -> dict[str, Any]:
    fields = {"schema", "study", "groups", "policy"}
    request = _fields(value, fields, fields)
    if request["schema"] != REQUEST_SCHEMA:
        raise ArtifactError("unsupported_pairwise_qualification_request")
    _bounded(request, PAIRWISE_QUALIFICATION_BYTES)
    plan = _seal(request["study"], request["groups"], request["policy"])
    policy = plan["policy"]
    group_count = len(set(plan["groups"].values()))
    if group_count < policy["minimum_comparable_groups"]:
        raise ArtifactError("pairwise_qualification_insufficient_planned_groups")
    best_lower, _ = _agreement_interval(1.0, policy["confidence_level"], group_count)
    if best_lower < policy["minimum_agreement_lower_bound"]:
        raise ArtifactError("pairwise_qualification_agreement_bound_unattainable")
    return plan


def _agreement_interval(
    mean: float, level: float, group_count: int
) -> tuple[float, float]:
    scale = 10**12
    radius = sqrt(log(2 / (1 - level)) / (2 * group_count))
    return (
        max(0, floor((mean - radius) * scale) / scale),
        min(1, ceil((mean + radius) * scale) / scale),
    )


def _group_agreement(groups: list[dict[str, Any]], level: float) -> dict[str, Any]:
    # Each independently sampled group contributes one bounded observation.
    mean = fsum(group["agreed"] / group["planned"] for group in groups) / len(groups)
    lower, upper = _agreement_interval(mean, level, len(groups))
    return {
        "method": "hoeffding",
        "confidence_level": level,
        "estimate": round(mean, 12),
        "lower": lower,
        "upper": upper,
        "groups": len(groups),
    }


def qualify_pairwise_judge(value: Any) -> dict[str, Any]:
    fields = {"plan", "expected_qualification_fingerprint", "study"}
    request = _fields(value, fields, fields)
    _bounded(request, PAIRWISE_QUALIFICATION_BYTES)
    plan = _fields(request["plan"], _PLAN_FIELDS, _PLAN_FIELDS)
    study_fields = _STUDY | {"receipts", "human_reviews"}
    study = _fields(request["study"], study_fields, study_fields)
    if _pin(request["expected_qualification_fingerprint"]) != plan[
        "fingerprint"
    ] or plan != _seal(
        {key: study[key] for key in _STUDY}, plan["groups"], plan["policy"]
    ):
        raise ArtifactError("pairwise_qualification_plan_pin_mismatch")
    return _qualify_study(plan, resolve_pairwise_judge(study))


def _qualify_study(plan: dict[str, Any], report: dict[str, Any]) -> dict[str, Any]:
    grouped: dict[str, dict[str, Any]] = {}
    for row in report["rows"]:
        group_id = plan["groups"][row["row_id"]]
        group = grouped.setdefault(
            group_id, {"group_id": group_id, "planned": 0, "compared": 0, "agreed": 0}
        )
        match = row["human_agreement"]
        group["planned"] += 1
        group["compared"] += int(match is not None)
        group["agreed"] += int(match is True)

    groups = [grouped[group] for group in sorted(grouped)]
    comparable_groups = sum(group["compared"] > 0 for group in groups)
    policy = plan["policy"]
    agreement = _group_agreement(groups, policy["confidence_level"])
    count = len(report["rows"])
    coverage = report["human_agreement"]["compared"] / count
    complete = count - report["counts"].get("pending", 0)
    position_sensitive = report["counts"].get("position_sensitive", 0)
    position_rate = position_sensitive / complete if complete else None
    evidence_checks = {
        "machine_complete": complete == count,
        "comparable_groups": comparable_groups >= policy["minimum_comparable_groups"],
        "comparable_fraction": coverage >= policy["minimum_comparable_fraction"],
    }
    quality_checks = {
        "agreement_lower_bound": agreement["lower"]
        >= policy["minimum_agreement_lower_bound"],
        "position_sensitive_fraction": (
            position_rate is not None
            and position_rate <= policy["maximum_position_sensitive_fraction"]
        ),
    }
    decision = "inconclusive"
    if all(evidence_checks.values()):
        decision = "qualified" if all(quality_checks.values()) else "not_qualified"
    body = {
        "schema": RESULT_SCHEMA,
        "qualification_plan_fingerprint": plan["fingerprint"],
        "study_report_fingerprint": report["fingerprint"],
        "decision": decision,
        "planned_rows": count,
        "completed_rows": complete,
        "row_human_agreement": report["human_agreement"],
        "comparable_fraction": round(coverage, 12),
        "comparable_groups": comparable_groups,
        "position_sensitive_fraction": round(position_rate, 12)
        if position_rate is not None
        else None,
        "counts": report["counts"],
        "group_agreement": agreement,
        "groups": groups,
        "evidence_checks": evidence_checks,
        "quality_checks": quality_checks,
    }
    return {**body, "fingerprint": _fingerprint(body)}
