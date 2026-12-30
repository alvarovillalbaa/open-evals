"""Evaluate the uncertainty of a fixed-horizon release comparison."""

from __future__ import annotations

from math import ceil, fsum
from random import Random
from typing import Any

from ..artifacts import ArtifactError, _bounded_number, _fields
from ..uncertainty import wilson_lower_pass_rate
from .flips import FlipMatrix

BOOTSTRAP_DRAWS = 2048
_POLICY_FIELDS = {
    "expected_pairs",
    "minimum_pairs",
    "confidence",
    "minimum_candidate_pass_rate_lower_bound",
    "minimum_mean_delta_lower_bound",
}


def compile_paired_statistics(value: Any, *, maximum_pairs: int) -> dict[str, Any]:
    policy = _fields(value, _POLICY_FIELDS, _POLICY_FIELDS)
    minimum = policy["minimum_pairs"]
    expected = policy["expected_pairs"]
    if (
        type(minimum) is not int
        or not 2 <= minimum <= maximum_pairs
        or type(expected) is not int
        or not 1 <= expected <= maximum_pairs
    ):
        raise ArtifactError("invalid_release_statistical_sample_size")
    return {
        "expected_pairs": expected,
        "minimum_pairs": minimum,
        "confidence": _bounded_number(policy["confidence"], 0.5, 0.999),
        "minimum_candidate_pass_rate_lower_bound": _bounded_number(
            policy["minimum_candidate_pass_rate_lower_bound"], 0, 100
        ),
        "minimum_mean_delta_lower_bound": _bounded_number(
            policy["minimum_mean_delta_lower_bound"], -100, 100
        ),
    }


def _bootstrap_delta(deltas: list[float], confidence: float) -> tuple[float, float]:
    count = len(deltas)
    # Private exports re-key the same rows. Sampling should depend on their
    # measurements and give the same bounds on every authorized export.
    population = sorted(deltas)
    if population[0] == population[-1]:
        return population[0], population[0]
    generator = Random(0)
    means = sorted(
        fsum(generator.choices(population, k=count)) / count
        for _ in range(BOOTSTRAP_DRAWS)
    )
    tail = (1 - confidence) / 2
    return means[ceil(tail * BOOTSTRAP_DRAWS) - 1], means[
        ceil((1 - tail) * BOOTSTRAP_DRAWS) - 1
    ]


def _mcnemar_exact(regressions: int, improvements: int) -> float:
    """Return the two-sided exact binomial p-value on discordant pairs."""
    discordant = regressions + improvements
    coefficient = tail = 1
    for index in range(1, min(regressions, improvements) + 1):
        coefficient = coefficient * (discordant - index + 1) // index
        tail += coefficient
    return min(1.0, (2 * tail) / (1 << discordant))


def evaluate_paired_statistics(
    matrix: FlipMatrix, policy: dict[str, Any]
) -> tuple[dict[str, Any], list[str]]:
    deltas = [delta for flip in matrix.flips if (delta := flip.delta) is not None]
    count = matrix.paired
    if not count or len(deltas) != count:
        raise ArtifactError("release_statistics_requires_scored_pairs")
    passed = matrix.stable_pass + matrix.improvement
    confidence = policy["confidence"]
    expected = policy["expected_pairs"]
    lower_rate = interval = p_value = None
    reasons = []
    if count != expected:
        reasons.append("paired_sample_size_mismatch")
    if count < policy["minimum_pairs"]:
        reasons.append("insufficient_paired_samples")
    if not reasons:
        lower_rate = wilson_lower_pass_rate(passed, count, confidence)
        lower, upper = _bootstrap_delta(deltas, confidence)
        interval = {"lower": round(lower, 6), "upper": round(upper, 6)}
        p_value = _mcnemar_exact(matrix.regression, matrix.improvement)
        if lower_rate < policy["minimum_candidate_pass_rate_lower_bound"]:
            reasons.append("candidate_pass_rate_lower_bound_failed")
        if lower < policy["minimum_mean_delta_lower_bound"]:
            reasons.append("paired_mean_delta_lower_bound_failed")
    return {
        "expected_pairs": expected,
        "paired_rows": count,
        "missing_pairs": max(0, expected - count),
        "unexpected_pairs": max(0, count - expected),
        "baseline_passes": matrix.baseline_passes,
        "candidate_passes": passed,
        "confidence": confidence,
        "candidate_pass_rate_lower_bound": None
        if lower_rate is None
        else round(lower_rate, 6),
        "mean_paired_score_delta": round(fsum(deltas) / count, 6),
        "mean_delta_bootstrap_interval": interval,
        "bootstrap_draws": BOOTSTRAP_DRAWS if interval is not None else 0,
        "discordant_rows": matrix.regression + matrix.improvement,
        "mcnemar_exact_p_value": p_value,
    }, reasons
