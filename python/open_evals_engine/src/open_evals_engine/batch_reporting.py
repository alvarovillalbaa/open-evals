"""Build the verdict and evidence for a sealed row-batched evaluation."""

from __future__ import annotations

from collections.abc import Sequence, Set
from dataclasses import asdict, dataclass
from typing import Any

from .aggregation.reporting import (
    EvaluationReportError,
    build_final_report,
    result_status_for_agent_decision,
)
from .aggregation.thresholds import (
    evaluate_agent_gate,
    evaluate_ci_gate,
    evaluate_dataset_gate,
    evaluate_eval_set_gate,
    evaluate_evaluator_gate,
    evaluate_row_gates,
    group_results_by_evaluator,
    run_group_for_eval_set,
)
from .batch_execution import BatchExecutionResult, without_shadow_evaluators
from .contracts import EvalCase, EvalDatasetContract, EvalSetContract
from .result_normalization import provider_summary


@dataclass(frozen=True)
class PartialEvaluationCoverage:
    """Evaluator selection for a local-only run under reduced coverage."""

    evaluated_evaluators: Sequence[str]
    excluded_evaluators: Sequence[str]


def _benchmark_provenance(eval_set: EvalSetContract) -> dict[str, Any]:
    metadata = eval_set.metadata or {}
    comparability = metadata.get("benchmark_comparability")
    if not isinstance(comparability, dict):
        return {}
    return {
        "benchmark_id": metadata.get("benchmark_id"),
        "benchmark_version": metadata.get("benchmark_version"),
        "gate_id": metadata.get("benchmark_gate_id"),
        "comparability": comparability.get("status") or "internal_only",
        "upstream_references": list(comparability.get("upstream_references") or ()),
        "license": metadata.get("benchmark_license") or {},
        "provenance": metadata.get("benchmark_provenance") or {},
    }


def finalize_batched_run(
    execution: BatchExecutionResult,
    *,
    pairs: Sequence[EvalCase],
    eval_set: EvalSetContract,
    dataset: EvalDatasetContract,
    shadow_only_evaluators: Set[str] = frozenset(),
    partial_coverage: PartialEvaluationCoverage | None = None,
) -> dict[str, Any]:
    """Build the terminal fields from an authorized manifest and its execution."""
    provider, measurements, rows, progress = execution
    manifest = [pair.row_id for pair in pairs]
    executed = [row.get("row_id") for row in rows]
    observed = progress.observed_rows
    if (
        None in manifest
        or len(set(manifest)) != len(manifest)
        or len(manifest) != progress.total_rows
        or not 0 <= observed <= len(manifest)
        or executed != manifest[:observed]
    ):
        raise EvaluationReportError(
            "Completed rows do not match the pinned batch prefix"
        )
    executed_ids = set(executed)
    evaluator_names = {spec.name for spec in eval_set.evaluators}
    identities = {(item.row_id, item.evaluator_name) for item in measurements}
    if len(identities) != len(measurements) or any(
        row_id not in executed_ids or evaluator not in evaluator_names
        for row_id, evaluator in identities
    ):
        raise EvaluationReportError(
            "Measurements do not match the completed rows and evaluators"
        )

    evidence = {
        "target_slug": eval_set.target_slug,
        "provider": provider_summary(provider),
        "rows": rows,
        "executed_row_ids": executed,
        "unrun_row_ids": manifest[observed:],
        "batch_progress": progress.to_dict(),
    }
    if provider.get("status") == "cancelled":
        return {
            **evidence,
            "status": "cancelled",
            "final_report": {
                "final_decision": "withhold",
                "recommended_action": "review",
                "review_required": True,
                "comparability": "cancelled_execution",
            },
        }
    if provider.get("status") != "completed":
        raise EvaluationReportError("Batch execution has no terminal status")

    authorized = without_shadow_evaluators(eval_set, shadow_only_evaluators)
    grouped = group_results_by_evaluator(measurements)
    evaluator_gates = [
        evaluate_evaluator_gate(evaluator, grouped.get(evaluator.name, []))
        for evaluator in eval_set.evaluators
    ]
    active_gates = [
        gate for gate in evaluator_gates if gate.name not in shadow_only_evaluators
    ]
    dataset_gate = evaluate_dataset_gate(
        authorized, measurements, dataset_name=dataset.name
    )
    dataset_gate.details.update(
        dataset_kind=dataset.dataset_kind,
        source_kind=dataset.source_kind,
        required=dataset.required,
    )
    agent_gate = evaluate_agent_gate(authorized, [dataset_gate], active_gates)
    ci_gate = evaluate_ci_gate([agent_gate], threshold=eval_set.ci_threshold.value)
    policy_withheld = not progress.complete or progress.stop_reason is not None
    only_shadow = bool(eval_set.evaluators) and not authorized.evaluators
    status = (
        "withheld"
        if policy_withheld or only_shadow
        else result_status_for_agent_decision(agent_gate.final_decision)
    )
    result = build_final_report(
        {
            **evidence,
            "status": status,
            "row_gate_summary": evaluate_row_gates(authorized, measurements),
            "evaluator_gates": [
                {**asdict(gate), "shadow_only": gate.name in shadow_only_evaluators}
                for gate in evaluator_gates
            ],
            "dataset_gates": [asdict(dataset_gate)],
            "gate": asdict(evaluate_eval_set_gate(authorized, active_gates)),
            "agent_gate": asdict(agent_gate),
            "ci_gate": asdict(ci_gate),
            "risk_group": run_group_for_eval_set(eval_set),
            "benchmark": _benchmark_provenance(eval_set),
        }
    )
    if policy_withheld:
        result["final_report"]["comparability"] = (
            "partial_row_execution"
            if not progress.complete
            else "execution_policy_stop"
        )
    if partial_coverage is not None:
        result["coverage"] = {
            "kind": "local_only_partial",
            "promotion_eligible": False,
            "evaluated_evaluators": list(partial_coverage.evaluated_evaluators),
            "excluded_evaluators": list(partial_coverage.excluded_evaluators),
        }
        result["status"] = "withheld"
        for gate in (result["agent_gate"], result["ci_gate"]):
            gate.update(passed=False, final_decision="withhold")
        result["final_report"].update(
            final_decision="withhold",
            recommended_action="review",
            review_required=True,
            comparability="partial_local_only",
        )
    return result
