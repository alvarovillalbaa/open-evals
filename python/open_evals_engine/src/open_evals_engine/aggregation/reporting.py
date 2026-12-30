"""Terminal evaluation decisions and aggregate-only Markdown reports."""

from __future__ import annotations

import math
from typing import Any


class EvaluationReportError(ValueError):
    """Raised when result gates cannot produce one authoritative report."""


def result_status_for_agent_decision(decision: str) -> str:
    status = {
        "pass": "passed",
        "soft_fail": "soft_failed",
        "hard_fail": "failed",
        "withhold": "withheld",
    }.get(decision)
    if status is None:
        raise EvaluationReportError("Agent gate has an unsupported final decision")
    return status


def build_final_report(result: dict[str, Any]) -> dict[str, Any]:
    """Attach the exact deploy/review/block decision for one canonical run."""

    status = str(result.get("status") or "")
    agent_gate = _required_gate(result, "agent_gate")
    decision = str(agent_gate["final_decision"])
    expected_status = result_status_for_agent_decision(decision)
    if status != "withheld" and status != expected_status:
        raise EvaluationReportError("Result status does not match the agent gate")

    failure_summary = _failure_summary(result)
    row_summary = result["row_gate_summary"]
    inconclusive_count = count_inconclusive_rows(row_summary)
    withheld = status == "withheld" or inconclusive_count > 0
    score = agent_gate.get("score")
    if score is not None and (
        isinstance(score, bool)
        or not isinstance(score, (int, float))
        or not math.isfinite(score)
    ):
        raise EvaluationReportError("Agent gate requires a finite numeric score")
    if score is None and not withheld and decision != "hard_fail":
        raise EvaluationReportError("Agent gate requires a numeric score")
    if withheld:
        decision = "withhold"
        result = {
            **result,
            "status": "withheld",
            "agent_gate": {**agent_gate, "passed": False, "final_decision": decision},
        }
        if isinstance(result.get("ci_gate"), dict):
            result["ci_gate"] = {
                **result["ci_gate"],
                "passed": False,
                "final_decision": decision,
            }
    recommended_action = {
        "pass": "deploy",
        "soft_fail": "review",
        "hard_fail": "block",
        "withhold": "review",
    }[decision]
    benchmark = result.get("benchmark")
    comparability = (
        str(benchmark.get("comparability") or "internal_only")
        if isinstance(benchmark, dict) and benchmark
        else "not_applicable"
    )
    if withheld:
        comparability = "inconclusive"
    return {
        **result,
        "final_report": {
            "final_weighted_score": float(score) if score is not None else None,
            "final_decision": decision,
            "recommended_action": recommended_action,
            "review_required": recommended_action in {"review", "block"},
            "inconclusive_count": inconclusive_count,
            "comparability": comparability,
            "failure_summary": failure_summary,
        },
    }


def count_inconclusive_rows(row_summary: dict[str, Any]) -> int:
    return int(row_summary.get("inconclusive_row_count") or 0) + sum(
        1
        for row in row_summary["rows"]
        if isinstance(row, dict) and row.get("inconclusive_evaluators")
    )


def render_evaluation_report(
    result: dict[str, Any],
    *,
    target_label: str = "Target",
    local_benchmark_label: str = "Local benchmark",
    row_evidence_note: str | None = None,
) -> str:
    """Render trusted summary fields without including individual row evidence."""
    final = result.get("final_report") or {}
    agent_gate = result.get("agent_gate") or {}
    benchmark = result.get("benchmark") or {}
    comparability = str(final.get("comparability") or "not_applicable")
    inconclusive = int(final.get("inconclusive_count") or 0)
    lines = [
        "# AI Evaluation Report",
        "",
        f"- Evaluation run: `{result.get('evaluation_run_id', '')}`",
        f"- {target_label}: `{result.get('target_slug', '')}`",
        f"- Status: `{result.get('status', 'failed')}`",
        f"- Final decision: `{final.get('final_decision', 'unknown')}`",
        f"- Recommended action: `{final.get('recommended_action', 'review')}`",
        f"- Score: `{agent_gate.get('score', 'n/a')}`",
        f"- Executed rows: `{len(result.get('executed_row_ids') or [])}`",
        f"- Inconclusive rows: `{inconclusive}`",
        f"- Comparability: `{comparability}`",
        *(
            [
                "- Coverage: local metrics only; excluded evaluators were not measured.",
                "- This partial production sample cannot authorize automatic promotion.",
            ]
            if result.get("coverage", {}).get("kind") == "local_only_partial"
            else []
        ),
        *_benchmark_lines(benchmark, comparability, local_benchmark_label),
    ]
    if row_evidence_note is not None:
        lines.extend(("", row_evidence_note))
    return "\n".join(lines) + "\n"


def _benchmark_lines(
    benchmark: dict[str, Any], comparability: str, local_benchmark_label: str
) -> list[str]:
    benchmark_id = benchmark.get("benchmark_id")
    if not benchmark_id:
        return []
    if comparability == "upstream_comparable":
        return [f"- Upstream benchmark: `{benchmark_id}`"]
    inspired_names = [
        str(reference.get("name"))
        for reference in (benchmark.get("upstream_references") or [])
        if isinstance(reference, dict)
        and reference.get("relationship") == "inspiration_only"
        and reference.get("name")
    ]
    inspired = f" (inspired by: {', '.join(inspired_names)})" if inspired_names else ""
    return [
        f"- {local_benchmark_label}: `{benchmark_id}`{inspired}",
        "- This score is NOT comparable with upstream benchmark results.",
    ]


def _required_gate(result: dict[str, Any], key: str) -> dict[str, Any]:
    gate = result.get(key)
    if not isinstance(gate, dict):
        raise EvaluationReportError(f"Result requires {key}")
    return gate


def _failure_summary(result: dict[str, Any]) -> dict[str, Any]:
    row_summary = result.get("row_gate_summary")
    if not isinstance(row_summary, dict):
        raise EvaluationReportError("Result requires row_gate_summary")
    rows = row_summary.get("rows")
    if not isinstance(rows, list):
        raise EvaluationReportError("Row gate summary requires rows")

    evaluator_gates = result.get("evaluator_gates")
    dataset_gates = result.get("dataset_gates")
    if not isinstance(evaluator_gates, list) or not all(
        isinstance(item, dict) for item in evaluator_gates
    ):
        raise EvaluationReportError("Result requires evaluator_gates")
    if not isinstance(dataset_gates, list) or not all(
        isinstance(item, dict) for item in dataset_gates
    ):
        raise EvaluationReportError("Result requires dataset_gates")

    failed_rows = [
        str(item.get("row_id") or "")
        for item in rows
        if isinstance(item, dict) and item.get("passed") is not True
    ]
    failed_evaluators = [
        {
            "name": str(item.get("name") or ""),
            "final_decision": str(item.get("final_decision") or ""),
            "failure_type": item.get("failure_type"),
        }
        for item in evaluator_gates
        if item.get("final_decision") != "pass"
    ]
    failed_datasets = [
        {
            "name": str(item.get("name") or ""),
            "final_decision": str(item.get("final_decision") or ""),
            "failure_type": item.get("failure_type"),
        }
        for item in dataset_gates
        if item.get("final_decision") != "pass"
    ]
    return {
        "failed_row_count": len(failed_rows),
        "failed_row_ids": failed_rows,
        "failed_evaluators": failed_evaluators,
        "failed_datasets": failed_datasets,
    }


__all__ = ("EvaluationReportError", "build_final_report", "render_evaluation_report")
