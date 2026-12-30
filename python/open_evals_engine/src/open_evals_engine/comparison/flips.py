"""Which rows changed verdict between a baseline and a candidate.

An aggregate delta hides the shape of a change. "Mean score fell 2 points" can
mean everything degraded slightly, or that four rows broke outright while the
rest improved. Only the second is a regression worth blocking, and only a paired
comparison can tell them apart.

Pairing is on identity, never position. Two runs over the same sealed dataset
can emit rows in different orders, and an evaluator revision or span selector
that changed between them means the two measurements are not comparable at all —
so they are reported as unpairable rather than quietly diffed.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, field
from math import fsum
from typing import Any, Literal

FlipKind = Literal["stable_pass", "regression", "improvement", "persistent_failure"]


@dataclass(frozen=True)
class ComparisonKey:
    """What makes two measurements the same measurement.

    The evaluator revision and the unit selector are part of the key on purpose:
    comparing a row scored by evaluator v3 against the same row scored by v4 is
    not a regression signal, it is a change of instrument.
    """

    row_id: str
    evaluator_name: str
    evaluator_revision: str = ""
    unit_fingerprint: str = ""

    def as_tuple(self) -> tuple[str, str, str, str]:
        return (
            self.row_id,
            self.evaluator_name,
            self.evaluator_revision,
            self.unit_fingerprint,
        )


@dataclass(frozen=True)
class Measurement:
    """One evaluator's verdict on one row."""

    key: ComparisonKey
    passed: bool | None
    score: float | None = None
    critical: bool = False


@dataclass(frozen=True)
class Flip:
    """A paired verdict change."""

    key: ComparisonKey
    kind: FlipKind
    baseline_score: float | None
    candidate_score: float | None
    critical: bool

    @property
    def delta(self) -> float | None:
        if self.baseline_score is None or self.candidate_score is None:
            return None
        return self.candidate_score - self.baseline_score


@dataclass(frozen=True)
class FlipMatrix:
    """The four-cell contingency table plus the rates a gate reads."""

    stable_pass: int = 0
    regression: int = 0
    improvement: int = 0
    persistent_failure: int = 0
    critical_regressions: int = 0
    unpaired_baseline: tuple[str, ...] = field(default_factory=tuple)
    unpaired_candidate: tuple[str, ...] = field(default_factory=tuple)
    indeterminate: tuple[str, ...] = field(default_factory=tuple)
    flips: tuple[Flip, ...] = field(default_factory=tuple)

    @property
    def paired(self) -> int:
        return (
            self.stable_pass
            + self.regression
            + self.improvement
            + self.persistent_failure
        )

    @property
    def baseline_passes(self) -> int:
        return self.stable_pass + self.regression

    @property
    def baseline_failures(self) -> int:
        return self.improvement + self.persistent_failure

    @property
    def pass_to_fail_rate(self) -> float:
        """Share of previously-passing measurements that now fail."""
        if not self.baseline_passes:
            return 0.0
        return self.regression / self.baseline_passes

    @property
    def fail_to_pass_rate(self) -> float:
        """Share of previously-failing measurements that now pass."""
        if not self.baseline_failures:
            return 0.0
        return self.improvement / self.baseline_failures

    @property
    def regressions(self) -> tuple[Flip, ...]:
        return tuple(flip for flip in self.flips if flip.kind == "regression")

    @property
    def improvements(self) -> tuple[Flip, ...]:
        return tuple(flip for flip in self.flips if flip.kind == "improvement")

    def to_dict(self) -> dict[str, Any]:
        return {
            "paired": self.paired,
            "stable_pass": self.stable_pass,
            "regression": self.regression,
            "improvement": self.improvement,
            "persistent_failure": self.persistent_failure,
            "critical_regressions": self.critical_regressions,
            "pass_to_fail_rate": round(self.pass_to_fail_rate, 6),
            "fail_to_pass_rate": round(self.fail_to_pass_rate, 6),
            "unpaired_baseline": list(self.unpaired_baseline),
            "unpaired_candidate": list(self.unpaired_candidate),
            "indeterminate": list(self.indeterminate),
            "regressed_rows": [
                {
                    "row_id": flip.key.row_id,
                    "evaluator": flip.key.evaluator_name,
                    "baseline_score": flip.baseline_score,
                    "candidate_score": flip.candidate_score,
                    "critical": flip.critical,
                }
                for flip in self.regressions
            ],
        }


def _measurements_by_key(
    measurements: Iterable[Measurement], side: str
) -> dict[tuple[str, str, str, str], Measurement]:
    indexed = {}
    for measurement in measurements:
        key = measurement.key.as_tuple()
        if key in indexed:
            raise ValueError(f"duplicate {side} measurement key: {key!r}")
        indexed[key] = measurement
    return indexed


def build_flip_matrix(
    baseline: Iterable[Measurement], candidate: Iterable[Measurement]
) -> FlipMatrix:
    """Pair measurements by identity and classify every verdict change.

    Measurements present on only one side are reported rather than dropped: a
    row that vanished between runs is a dataset or execution problem, and
    silently excluding it would shrink the denominator and flatter the gate.
    """
    baseline_by_key = _measurements_by_key(baseline, "baseline")
    candidate_by_key = _measurements_by_key(candidate, "candidate")

    shared = baseline_by_key.keys() & candidate_by_key.keys()
    counts = dict(stable_pass=0, regression=0, improvement=0, persistent_failure=0)
    critical_regressions = 0
    flips: list[Flip] = []
    indeterminate: list[str] = []

    for key in sorted(shared):
        before, after = baseline_by_key[key], candidate_by_key[key]
        if before.passed is None or after.passed is None:
            # A measurement that could not be taken is not a verdict. Counting
            # it as a failure would manufacture a regression from an outage.
            indeterminate.append(f"{key[0]}::{key[1]}")
            continue

        kind: FlipKind
        if before.passed and after.passed:
            kind = "stable_pass"
        elif before.passed and not after.passed:
            kind = "regression"
        elif not before.passed and after.passed:
            kind = "improvement"
        else:
            kind = "persistent_failure"

        counts[kind] += 1
        critical = before.critical or after.critical
        if kind == "regression" and critical:
            critical_regressions += 1
        flips.append(
            Flip(
                key=before.key,
                kind=kind,
                baseline_score=before.score,
                candidate_score=after.score,
                critical=critical,
            )
        )

    return FlipMatrix(
        **counts,
        critical_regressions=critical_regressions,
        unpaired_baseline=tuple(
            f"{key[0]}::{key[1]}"
            for key in sorted(baseline_by_key.keys() - candidate_by_key.keys())
        ),
        unpaired_candidate=tuple(
            f"{key[0]}::{key[1]}"
            for key in sorted(candidate_by_key.keys() - baseline_by_key.keys())
        ),
        indeterminate=tuple(sorted(indeterminate)),
        flips=tuple(flips),
    )


@dataclass(frozen=True)
class RegressionPolicy:
    """The bar a candidate must clear against its baseline.

    Separate from absolute thresholds: a candidate can sit above the absolute
    bar while still having broken rows that used to work.
    """

    pass_to_fail_rate_max: float = 0.01
    critical_pass_to_fail_max: int = 0
    mean_score_delta_min: float = -0.02
    allow_unpaired: bool = False

    def evaluate(
        self, matrix: FlipMatrix, *, mean_score_delta: float | None = None
    ) -> dict[str, Any]:
        """Return the pass/fail decision and every reason behind it."""
        reasons: list[str] = []

        if matrix.pass_to_fail_rate > self.pass_to_fail_rate_max:
            reasons.append(
                f"pass_to_fail_rate {matrix.pass_to_fail_rate:.4f} exceeds "
                f"{self.pass_to_fail_rate_max:.4f} "
                f"({matrix.regression}/{matrix.baseline_passes} rows)"
            )
        if matrix.critical_regressions > self.critical_pass_to_fail_max:
            reasons.append(
                f"{matrix.critical_regressions} critical regression(s) exceed "
                f"{self.critical_pass_to_fail_max}"
            )
        if (
            mean_score_delta is not None
            and mean_score_delta < self.mean_score_delta_min
        ):
            reasons.append(
                f"mean score delta {mean_score_delta:.4f} below "
                f"{self.mean_score_delta_min:.4f}"
            )
        if not self.allow_unpaired and (
            matrix.unpaired_baseline or matrix.unpaired_candidate
        ):
            reasons.append(
                f"{len(matrix.unpaired_baseline)} baseline and "
                f"{len(matrix.unpaired_candidate)} candidate measurement(s) "
                "could not be paired"
            )
        if not self.allow_unpaired and matrix.indeterminate:
            reasons.append(
                f"missing verdicts for {len(matrix.indeterminate)} paired measurement(s)"
            )
        if not matrix.paired:
            reasons.append("no measurements could be paired at all")

        return {
            "passed": not reasons,
            "reasons": reasons,
            "policy": {
                "pass_to_fail_rate_max": self.pass_to_fail_rate_max,
                "critical_pass_to_fail_max": self.critical_pass_to_fail_max,
                "mean_score_delta_min": self.mean_score_delta_min,
            },
            "matrix": matrix.to_dict(),
        }


def mean_score_delta(
    baseline: Iterable[Measurement], candidate: Iterable[Measurement]
) -> float | None:
    """Mean candidate-minus-baseline score over keys with both scores present."""
    baseline_by_key = _measurements_by_key(baseline, "baseline")
    candidate_by_key = _measurements_by_key(candidate, "candidate")
    shared = baseline_by_key.keys() & candidate_by_key.keys()
    deltas = []
    for key in sorted(shared):
        before, after = baseline_by_key[key].score, candidate_by_key[key].score
        if before is not None and after is not None:
            deltas.append(after - before)
    return fsum(deltas) / len(deltas) if deltas else None


__all__ = (
    "ComparisonKey",
    "Flip",
    "FlipKind",
    "FlipMatrix",
    "Measurement",
    "RegressionPolicy",
    "build_flip_matrix",
    "mean_score_delta",
)
