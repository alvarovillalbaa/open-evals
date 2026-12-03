"""Row results rolled up into gates, and the final decision they imply."""

from __future__ import annotations

from open_evals_engine.aggregation.reporting import (
    EvaluationReportError,
    build_final_report,
)
from open_evals_engine.aggregation.thresholds import (
    evaluate_agent_gate,
    evaluate_ci_gate,
    evaluate_dataset_gate,
    evaluate_eval_set_gate,
    evaluate_evaluator_gate,
    evaluate_row_gates,
    evaluate_run_gate,
    group_results_by_evaluator,
    presuite_abort_reason,
    run_group_for_eval_set,
)

__all__ = (
    "EvaluationReportError",
    "build_final_report",
    "evaluate_agent_gate",
    "evaluate_ci_gate",
    "evaluate_dataset_gate",
    "evaluate_eval_set_gate",
    "evaluate_evaluator_gate",
    "evaluate_row_gates",
    "evaluate_run_gate",
    "group_results_by_evaluator",
    "presuite_abort_reason",
    "run_group_for_eval_set",
)
