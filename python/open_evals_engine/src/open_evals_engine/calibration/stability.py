"""Calibration helpers for evaluating eval inputs before full eval runs."""

from __future__ import annotations

from fractions import Fraction
from sys import float_info
from typing import Any


def result_score(result: dict[str, Any] | None) -> float | None:
    """Extract the canonical final score from an EvaluationExecution result."""
    if not result:
        return None
    final_report = result.get("final_report")
    if (
        isinstance(final_report, dict)
        and final_report.get("final_weighted_score") is not None
    ):
        return float(final_report["final_weighted_score"])
    return None


def compare_golden_calibration(
    *,
    input_only_result: dict[str, Any],
    with_golden_result: dict[str, Any],
    tolerance: float = 0.0,
) -> dict[str, Any]:
    """Decide whether a golden dataset resists expected-output overfitting."""
    input_only_score = result_score(input_only_result)
    with_golden_score = result_score(with_golden_result)
    if input_only_score is None or with_golden_score is None:
        return {
            "status": "skipped",
            "final_decision": "unknown",
            "reason": "missing_scores",
            "input_only_score": input_only_score,
            "with_golden_score": with_golden_score,
        }

    delta = round(with_golden_score - input_only_score, 3)
    if delta > tolerance:
        return {
            "status": "failed",
            "final_decision": "hard_fail",
            "reason": "expected_improved_score",
            "input_only_score": input_only_score,
            "with_golden_score": with_golden_score,
            "delta": delta,
        }
    if delta < -tolerance:
        return {
            "status": "passed",
            "final_decision": "pass",
            "reason": "expected_reduced_score",
            "input_only_score": input_only_score,
            "with_golden_score": with_golden_score,
            "delta": delta,
        }
    return {
        "status": "soft_failed",
        "final_decision": "soft_fail",
        "reason": "expected_no_score_separation",
        "input_only_score": input_only_score,
        "with_golden_score": with_golden_score,
        "delta": delta,
    }


def compare_golden_calibration_paired(
    *,
    input_only_rows: dict[str, float],
    with_golden_rows: dict[str, float],
    tolerance: float = 0.0,
) -> dict[str, Any]:
    """Row-paired golden calibration over the *same* frozen input-output pairs.

    ``*_rows`` map row_id -> score. We only compare rows scored both ways, so a
    golden output that lifts the score for the same pair (overfitting) is caught
    per row rather than across two independently-sampled aggregate runs.
    """
    paired = sorted(set(input_only_rows) & set(with_golden_rows))
    if not paired:
        return {
            "status": "skipped",
            "final_decision": "unknown",
            "reason": "no_paired_rows",
            "paired_rows": 0,
        }
    deltas = [with_golden_rows[row] - input_only_rows[row] for row in paired]
    improved_rows = [
        row
        for row in paired
        if with_golden_rows[row] - input_only_rows[row] > tolerance
    ]
    mean_delta = round(sum(deltas) / len(deltas), 3)
    if improved_rows:
        status, decision, reason = (
            "failed",
            "hard_fail",
            "expected_improved_rows",
        )
    elif mean_delta < -tolerance:
        status, decision, reason = ("passed", "pass", "expected_reduced_score")
    else:
        status, decision, reason = (
            "soft_failed",
            "soft_fail",
            "expected_no_score_separation",
        )
    return {
        "status": status,
        "final_decision": decision,
        "reason": reason,
        "paired_rows": len(paired),
        "improved_rows": improved_rows,
        "mean_delta": mean_delta,
    }


def compare_golden_calibration_with_fallback(
    *,
    input_only_rows: dict[str, float],
    with_golden_rows: dict[str, float],
    input_only_result: dict[str, Any],
    with_golden_result: dict[str, Any],
    tolerance: float = 0.0,
) -> dict[str, Any]:
    """Prefer row-paired golden calibration and fail closed on lost pairing.

    Aggregate scores remain useful diagnostic evidence, but they must not turn
    a missing row pairing into a passing calibration result.
    """
    paired = compare_golden_calibration_paired(
        input_only_rows=input_only_rows,
        with_golden_rows=with_golden_rows,
        tolerance=tolerance,
    )
    if paired["reason"] != "no_paired_rows":
        return paired
    aggregate = compare_golden_calibration(
        input_only_result=input_only_result,
        with_golden_result=with_golden_result,
        tolerance=tolerance,
    )
    return {
        "status": "failed",
        "final_decision": "hard_fail",
        "reason": "calibration_row_pairing_missing",
        "paired_rows": 0,
        "aggregate_fallback": aggregate,
    }


def judge_stability_decision(
    *,
    baseline_rows: dict[str, float],
    candidate_rows: dict[str, float],
    tolerance_pct: float = 5.0,
    exact_threshold: bool = False,
) -> dict[str, Any]:
    """Compare an old vs new judge over identical frozen pairs (±tolerance).

    A judge-prompt change must not shift aggregate scores by more than
    ``tolerance_pct`` relative to the baseline mean. At a zero baseline the
    absolute score delta is used. Per-row outliers remain diagnostic. Used to gate changes
    under ``messages/instructions/evals/**`` before they can score production.
    """
    paired = sorted(set(baseline_rows) & set(candidate_rows))
    if not paired:
        return {
            "status": "skipped",
            "final_decision": "unknown",
            "reason": "no_paired_rows",
            "paired_rows": 0,
        }
    baseline_mean = sum(baseline_rows[row] for row in paired) / len(paired)
    candidate_mean = sum(candidate_rows[row] for row in paired) / len(paired)
    row_deltas = {
        row: round(candidate_rows[row] - baseline_rows[row], 3) for row in paired
    }
    max_row_delta = max(abs(delta) for delta in row_deltas.values())
    if exact_threshold:
        # Compare the supplied decimal scores before display rounding.
        baseline_total = sum(Fraction(str(baseline_rows[row])) for row in paired)
        candidate_total = sum(Fraction(str(candidate_rows[row])) for row in paired)
        delta = abs(candidate_total - baseline_total)
        variance = (
            delta * 100 / abs(baseline_total) if baseline_total else delta / len(paired)
        )
        within_tolerance = variance <= Fraction(str(tolerance_pct))
        aggregate_variance_pct = float(variance) if variance <= float_info.max else None
    else:
        absolute_delta = abs(candidate_mean - baseline_mean)
        aggregate_variance_pct = round(
            absolute_delta / abs(baseline_mean) * 100
            if baseline_mean
            else absolute_delta,
            3,
        )
        within_tolerance = aggregate_variance_pct <= tolerance_pct
    return {
        "status": "passed" if within_tolerance else "failed",
        "final_decision": "pass" if within_tolerance else "hard_fail",
        "reason": "within_tolerance"
        if within_tolerance
        else "variance_exceeds_tolerance",
        "paired_rows": len(paired),
        "tolerance_pct": tolerance_pct,
        "baseline_mean": round(baseline_mean, 3),
        "candidate_mean": round(candidate_mean, 3),
        "aggregate_variance_pct": aggregate_variance_pct,
        "max_row_delta": round(max_row_delta, 3),
        "outlier_rows": [
            row for row, delta in row_deltas.items() if abs(delta) > tolerance_pct
        ],
        "row_deltas": row_deltas,
    }


def label_agreement_decision(
    *,
    baseline_labels: dict[str, str],
    candidate_labels: dict[str, str],
    minimum_agreement_pct: float = 95.0,
    exact_threshold: bool = False,
) -> dict[str, Any]:
    """Gate pass/fail metric scorers by paired label agreement."""
    paired = sorted(set(baseline_labels) & set(candidate_labels))
    if not paired:
        return {
            "status": "failed",
            "final_decision": "hard_fail",
            "reason": "no_paired_labels",
            "paired_rows": 0,
        }
    disagreements = [
        row for row in paired if baseline_labels[row] != candidate_labels[row]
    ]
    matches = len(paired) - len(disagreements)
    if exact_threshold:
        agreement = Fraction(matches * 100, len(paired))
        passed = agreement >= Fraction(str(minimum_agreement_pct))
        agreement_pct = float(agreement)
    else:
        agreement_pct = round(matches * 100 / len(paired), 3)
        passed = agreement_pct >= minimum_agreement_pct
    return {
        "status": "passed" if passed else "failed",
        "final_decision": "pass" if passed else "hard_fail",
        "reason": "within_label_agreement"
        if passed
        else "label_agreement_below_threshold",
        "paired_rows": len(paired),
        "agreement_pct": agreement_pct,
        "minimum_agreement_pct": minimum_agreement_pct,
        "disagreement_rows": disagreements,
    }


__all__ = (
    "compare_golden_calibration",
    "compare_golden_calibration_paired",
    "compare_golden_calibration_with_fallback",
    "judge_stability_decision",
    "label_agreement_decision",
    "result_score",
)
