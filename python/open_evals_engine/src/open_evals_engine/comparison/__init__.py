"""Candidate versus baseline: what changed, and did it get worse.

Two questions an aggregate score cannot answer: *which* rows changed verdict,
and whether any cohort is failing behind a healthy average. Both are paired,
identity-keyed comparisons rather than deltas between two numbers.

Callers supply paired measurements after resolving access to their artifacts.
"""

from __future__ import annotations

from open_evals_engine.comparison.flips import (
    ComparisonKey,
    Flip,
    FlipKind,
    FlipMatrix,
    Measurement,
    RegressionPolicy,
    build_flip_matrix,
    mean_score_delta,
)
from open_evals_engine.comparison.slices import (
    Operator,
    SliceCondition,
    SliceDefinition,
    SliceError,
    SliceGate,
    SliceResult,
    SliceRow,
    evaluate_slices,
    worst_slices,
)

__all__ = (
    "ComparisonKey",
    "Flip",
    "FlipKind",
    "FlipMatrix",
    "Measurement",
    "Operator",
    "RegressionPolicy",
    "SliceCondition",
    "SliceDefinition",
    "SliceError",
    "SliceGate",
    "SliceResult",
    "SliceRow",
    "build_flip_matrix",
    "evaluate_slices",
    "mean_score_delta",
    "worst_slices",
)
