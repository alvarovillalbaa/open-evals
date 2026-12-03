"""Smart sequencing for expensive AI eval runs."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class EvalSequencePhase:
    name: str
    description: str
    row_limit: int | None = None
    evaluator_fraction: float | None = None
    target_scope: str | None = None
    batch_size: int | None = None
    parallelism: int | None = None
    stop_failure_rate: float | None = None


SMART_SEQUENCE = (
    EvalSequencePhase(
        name="agent_loop",
        description="Fast loop-level checks for tool calls, reasoning, and responses.",
        row_limit=10,
        evaluator_fraction=0.40,
        target_scope="agent_loop",
        batch_size=3,
        parallelism=2,
        stop_failure_rate=0.50,
    ),
    EvalSequencePhase(
        name="trace",
        description="Trace-level checks after loop gates pass.",
        row_limit=25,
        evaluator_fraction=0.60,
        target_scope="trace",
        batch_size=3,
        parallelism=2,
        stop_failure_rate=0.50,
    ),
    EvalSequencePhase(
        name="thread",
        description="Thread and multi-turn checks after trace gates pass.",
        row_limit=50,
        evaluator_fraction=0.75,
        target_scope="thread",
        batch_size=2,
        parallelism=2,
        stop_failure_rate=0.50,
    ),
    EvalSequencePhase(
        name="single_agent",
        description="Full single-agent eval set.",
        row_limit=None,
        evaluator_fraction=1.0,
        target_scope="single_agent",
        batch_size=2,
        parallelism=2,
        stop_failure_rate=0.50,
    ),
    EvalSequencePhase(
        name="multi_agent",
        description="Multi-agent workflow eval set after single-agent gates pass.",
        row_limit=None,
        evaluator_fraction=1.0,
        target_scope="multi_agent",
        batch_size=2,
        parallelism=2,
        stop_failure_rate=0.50,
    ),
)


def sequence_phases(strategy: str) -> tuple[EvalSequencePhase, ...]:
    if strategy == "smart":
        return SMART_SEQUENCE
    return (
        EvalSequencePhase(
            name="direct",
            description="Run eval sets directly with the selected mode preset.",
        ),
    )


def should_continue_after_phase(result: dict[str, Any]) -> bool:
    """Stop once a phase produces a hard/soft gate failure."""
    status = result.get("status")
    if status in {"failed", "soft_failed", "calibration_failed"}:
        return False
    if result.get("stop_reason"):
        return False
    ci_gate = result.get("ci_gate") or {}
    if ci_gate.get("final_decision") in {"hard_fail", "soft_fail"}:
        return False
    return True


__all__ = (
    "EvalSequencePhase",
    "SMART_SEQUENCE",
    "sequence_phases",
    "should_continue_after_phase",
)
