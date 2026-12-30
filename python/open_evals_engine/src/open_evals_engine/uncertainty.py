"""Statistical calculations shared by evaluation gates."""

from math import sqrt
from statistics import NormalDist


def wilson_lower_pass_rate(passed: int, count: int, confidence: float) -> float:
    """Return a one-sided Wilson lower bound on the 0–100 pass-rate scale."""
    proportion = passed / count
    z = NormalDist().inv_cdf(confidence)
    adjustment = z * z / count
    center = proportion + adjustment / 2
    radius = z * sqrt((proportion * (1 - proportion) + adjustment / 4) / count)
    return max(0.0, (center - radius) / (1 + adjustment)) * 100
