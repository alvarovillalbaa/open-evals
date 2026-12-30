"""Continuation policy for an ordered, bounded evaluation run."""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass, field, replace
from decimal import Decimal
from typing import Any


@dataclass(frozen=True)
class EvalStopPolicy:
    warmup_rows: int = 30
    batch_size: int = 30
    zero_pass_stop: bool = True
    max_failure_rate: float | None = None
    max_cost_usd: float | None = None
    max_tokens: int | None = None
    math_early_stop: bool = True

    def validate(self) -> None:
        for name in ("warmup_rows", "batch_size"):
            value = getattr(self, name)
            if type(value) is not int or value < 1:
                raise ValueError(f"{name} must be a positive integer")
        if self.batch_size > 1000:
            raise ValueError("batch_size must not exceed 1000")
        for name in ("max_cost_usd", "max_failure_rate"):
            value = getattr(self, name)
            if value is not None and not _nonnegative(value):
                raise ValueError(f"{name} must be a finite non-negative number")
        if self.max_tokens is not None and (
            type(self.max_tokens) is not int or self.max_tokens < 0
        ):
            raise ValueError("max_tokens must be a non-negative integer")
        if self.max_failure_rate is not None and self.max_failure_rate > 100:
            raise ValueError("max_failure_rate must not exceed 100")
        if (
            type(self.zero_pass_stop) is not bool
            or type(self.math_early_stop) is not bool
        ):
            raise ValueError("Stop switches must be booleans")

    def start(self, *, total_rows: int, threshold: float) -> RowBatchProgress:
        self.validate()
        if type(total_rows) is not int or total_rows < 1:
            raise ValueError("total_rows must be a positive integer")
        if not _nonnegative(threshold) or threshold > 100:
            raise ValueError("threshold must be between 0 and 100")
        return RowBatchProgress(
            policy=self,
            total_rows=total_rows,
            threshold=float(threshold),
            stop_reason={"type": "zero_budget"}
            if self.max_cost_usd == 0 or self.max_tokens == 0
            else None,
        )


def _nonnegative(value: Any) -> bool:
    return type(value) in (int, float) and 0 <= value < math.inf


@dataclass(frozen=True)
class RowBatchProgress:
    policy: EvalStopPolicy = field(repr=False)
    total_rows: int
    threshold: float
    observed_rows: int = 0
    passed_rows: int = 0
    failed_rows: int = 0
    batch_count: int = 0
    pass_rate: float = 0.0
    max_possible_pass_rate: float = 100.0
    failure_rate: float = 0.0
    cost_usd: float = 0.0
    tokens: int = 0
    usage_available: bool = False
    stop_reason: dict[str, Any] | None = None

    @property
    def complete(self) -> bool:
        return self.observed_rows == self.total_rows

    @property
    def can_continue(self) -> bool:
        return not self.complete and self.stop_reason is None

    def to_dict(self) -> dict[str, Any]:
        result = asdict(self)
        del result["policy"]
        return result

    def record_batch(
        self,
        *,
        row_count: int,
        passed_rows: int,
        cost_usd: float = 0.0,
        tokens: int = 0,
        usage_available: bool = False,
    ) -> RowBatchProgress:
        if not self.can_continue:
            raise ValueError("The run cannot accept another batch")
        if (
            type(row_count) is not int
            or not 1
            <= row_count
            <= min(self.policy.batch_size, self.total_rows - self.observed_rows)
            or type(passed_rows) is not int
            or not 0 <= passed_rows <= row_count
        ):
            raise ValueError("Invalid batch row counts")
        if (
            not _nonnegative(cost_usd)
            or type(tokens) is not int
            or tokens < 0
            or type(usage_available) is not bool
        ):
            raise ValueError("Invalid batch usage")
        cost = float(Decimal(str(self.cost_usd)) + Decimal(str(cost_usd)))
        if not math.isfinite(cost):
            raise ValueError("Invalid accumulated batch cost")
        observed = self.observed_rows + row_count
        passed = self.passed_rows + passed_rows
        remaining = self.total_rows - observed
        progress = replace(
            self,
            observed_rows=observed,
            passed_rows=passed,
            failed_rows=observed - passed,
            batch_count=self.batch_count + 1,
            pass_rate=passed / observed * 100,
            max_possible_pass_rate=(passed + remaining) / self.total_rows * 100,
            failure_rate=(observed - passed) / observed,
            cost_usd=cost,
            tokens=self.tokens + tokens,
            usage_available=usage_available
            and (self.batch_count == 0 or self.usage_available),
        )
        return replace(
            progress,
            stop_reason=progress._stop_reason(),
            pass_rate=round(progress.pass_rate, 3),
            max_possible_pass_rate=round(progress.max_possible_pass_rate, 3),
            failure_rate=round(progress.failure_rate, 6),
        )

    def _stop_reason(self) -> dict[str, Any] | None:
        policy = self.policy
        if (
            policy.max_cost_usd is not None or policy.max_tokens is not None
        ) and not self.usage_available:
            return {
                "type": "usage_missing_for_budget_enforcement",
                "cost_limit_usd": policy.max_cost_usd,
                "token_limit": policy.max_tokens,
            }
        for limit, used, name, usage_key in (
            (policy.max_cost_usd, self.cost_usd, "cost_limit_exceeded", "cost_usd"),
            (policy.max_tokens, self.tokens, "token_limit_exceeded", "tokens"),
        ):
            if limit is not None and (
                used > limit or (used == limit and not self.complete)
            ):
                return {"type": name, usage_key: used, "threshold": limit}
        if self.complete:
            return None
        if (
            policy.zero_pass_stop
            and self.observed_rows >= policy.warmup_rows
            and self.passed_rows == 0
        ):
            return {
                "type": "zero_pass_after_warmup",
                "observed_rows": self.observed_rows,
                "passed_rows": 0,
                "threshold": self.threshold,
            }
        cap = policy.max_failure_rate
        if cap is not None:
            cap = cap / 100 if cap > 1 else cap
            if self.failure_rate >= cap:
                return {
                    "type": "failure_rate_exceeded",
                    "observed_rows": self.observed_rows,
                    "failed_rows": self.failed_rows,
                    "failure_rate": round(self.failure_rate, 6),
                    "threshold": cap,
                }
        if policy.math_early_stop and self.max_possible_pass_rate < self.threshold:
            return {
                "type": "dataset_pass_impossible",
                "observed_rows": self.observed_rows,
                "passed_rows": self.passed_rows,
                "current_pass_rate": round(self.pass_rate, 3),
                "max_possible_pass_rate": round(self.max_possible_pass_rate, 3),
                "threshold": self.threshold,
            }
        return None
