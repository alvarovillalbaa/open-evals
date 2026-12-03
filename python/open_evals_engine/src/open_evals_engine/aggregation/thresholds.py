"""Threshold and gate evaluation for AI evals."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable
from typing import Any

from open_evals_engine.contracts import (
    EvalGateResult,
    EvalSetContract,
    EvalThreshold,
    MetricResult,
    MetricSpec,
    is_scored,
)


def _numeric(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _result_score(result: MetricResult) -> float | None:
    """A result's score on the canonical 0-100 scale.

    Every producer (Promptfoo extraction and core execution) already writes
    0-100, so a bare pass/fail verdict with no number maps to 100 or 0.
    """
    score = _numeric(result.value)
    if score is not None:
        return score
    if result.passed is not None:
        return 100.0 if result.passed else 0.0
    return None


def evaluate_evaluator_gate(
    evaluator: MetricSpec,
    results: Iterable[MetricResult],
) -> EvalGateResult:
    threshold = evaluator.primary_threshold
    all_results = list(results)
    result_list = [result for result in all_results if is_scored(result.outcome)]
    inconclusive_count = len(all_results) - len(result_list)
    if not all_results:
        # No row was in this metric's scope. A metric the suite requires must
        # not read as a pass -- that is how nominal coverage hides.
        if evaluator.require_applicable:
            return EvalGateResult(
                name=evaluator.name,
                score=None,
                passed=False,
                final_decision="hard_fail",
                failure_type="hard_fail_condition",
                details={
                    "reason": "no_applicable_rows",
                    "sample_count": 0,
                    "applies_when": list(evaluator.applies_when),
                },
            )
        return EvalGateResult(
            name=evaluator.name,
            score=None,
            passed=True,
            final_decision="pass",
            failure_type="none",
            details={
                "reason": "not_applicable",
                "sample_count": 0,
                "applies_when": list(evaluator.applies_when),
            },
        )
    if not result_list:
        return EvalGateResult(
            name=evaluator.name,
            score=None,
            passed=False,
            final_decision="hard_fail",
            failure_type="metric_threshold_failure",
            details={
                "reason": "all_results_inconclusive",
                "sample_count": 0,
                "inconclusive_count": inconclusive_count,
            },
        )
    scores = [
        score
        for score in (_result_score(result) for result in result_list)
        if score is not None
    ]
    if not scores:
        return EvalGateResult(
            name=evaluator.name,
            score=None,
            passed=False,
            final_decision="hard_fail",
            failure_type="metric_threshold_failure",
            details={
                "reason": "no_numeric_scores",
                "sample_count": 0,
                "inconclusive_count": inconclusive_count,
            },
        )
    average = sum(scores) / len(scores)
    hard_floor = threshold.hard_fail_below
    verdict_failed = any(result.passed is False for result in result_list)
    missing_retrieval_evidence = evaluator.metric_id.startswith("retrieval_") and any(
        result.value is None for result in result_list
    )
    hard_failed = (
        missing_retrieval_evidence
        or (evaluator.metric_id == "retrieval_unauthorized_rate" and verdict_failed)
        or (hard_floor is not None and any(score < hard_floor for score in scores))
    )
    passed = average >= threshold.value and not hard_failed
    if hard_failed:
        decision = "hard_fail"
        failure_type = "hard_fail_condition"
    elif passed:
        decision = "pass"
        failure_type = "none"
    else:
        decision = threshold.failure_policy
        failure_type = "metric_threshold_failure"
    return EvalGateResult(
        name=evaluator.name,
        score=round(average, 3),
        passed=passed,
        final_decision=decision,
        failure_type=failure_type,
        details={
            "threshold": threshold.value,
            "hard_fail_below": hard_floor,
            "applicable_rows": len(all_results),
            "sample_count": len(scores),
            "inconclusive_count": inconclusive_count,
            "minimum_score": min(scores),
            "failed_row_verdicts": verdict_failed,
            **(
                {"missing_retrieval_evidence": True}
                if missing_retrieval_evidence
                else {}
            ),
        },
    )


def evaluate_eval_set_gate(
    eval_set: EvalSetContract,
    item_gates: Iterable[EvalGateResult],
) -> EvalGateResult:
    gates = list(item_gates)
    if not gates:
        return EvalGateResult(
            name=eval_set.name,
            score=None,
            passed=False,
            final_decision="hard_fail",
            failure_type="metric_threshold_failure",
            details={"reason": "no_evaluator_gates"},
        )
    by_name = {gate.name: gate for gate in gates}
    weighted = 0.0
    total_weight = 0.0
    hard_failed = any(gate.final_decision == "hard_fail" for gate in gates)
    for evaluator in eval_set.evaluators:
        gate = by_name.get(evaluator.name)
        if gate is None or gate.score is None:
            continue
        weight = evaluator.primary_threshold.weight
        weighted += gate.score * weight
        total_weight += weight
    score = weighted / total_weight if total_weight else None
    threshold = eval_set.eval_set_threshold.value
    critical_failures = [
        evaluator.name
        for evaluator in eval_set.evaluators
        if evaluator.criticality == "critical"
        and by_name.get(evaluator.name) is not None
        and not by_name[evaluator.name].passed
    ]
    criticality_groups = _criticality_group_summary(eval_set, by_name)
    criticality_threshold_failures = [
        group
        for group, summary in criticality_groups.items()
        if not summary.get("passed", False)
        and summary.get("threshold") is not None
        and summary.get("evaluator_count", 0) > 0
    ]
    passed = (
        score is not None
        and score >= threshold
        and not hard_failed
        and not critical_failures
        and not criticality_threshold_failures
    )
    if hard_failed or critical_failures or criticality_threshold_failures:
        decision = "hard_fail"
        failure_type = "hard_fail_condition"
    elif passed:
        decision = "pass"
        failure_type = "none"
    else:
        decision = eval_set.eval_set_threshold.failure_policy
        failure_type = "metric_threshold_failure"
    return EvalGateResult(
        name=eval_set.name,
        score=round(score, 3) if score is not None else None,
        passed=passed,
        final_decision=decision,
        failure_type=failure_type,
        details={
            "threshold": threshold,
            "ci_threshold": eval_set.ci_threshold.value,
            "ci_weight": eval_set.ci_threshold.weight,
            "critical_failures": critical_failures,
            "criticality_groups": criticality_groups,
            "criticality_threshold_failures": criticality_threshold_failures,
            "evaluator_gates": [gate.details | {"name": gate.name} for gate in gates],
        },
    )


def evaluate_ci_gate(
    eval_set_gates: Iterable[EvalGateResult],
    *,
    threshold: EvalThreshold | float | None = None,
) -> EvalGateResult:
    gates = list(eval_set_gates)
    if not gates:
        return EvalGateResult(
            name="ci",
            score=None,
            passed=False,
            final_decision="hard_fail",
            failure_type="metric_threshold_failure",
            details={"reason": "no_eval_sets"},
        )
    weighted_score = 0.0
    total_weight = 0.0
    scores = []
    for gate in gates:
        if gate.score is None:
            continue
        weight = float((gate.details or {}).get("ci_weight") or 1.0)
        weighted_score += gate.score * weight
        total_weight += weight
        scores.append(gate.score)
    hard_failed = any(gate.final_decision == "hard_fail" for gate in gates)
    score = weighted_score / total_weight if total_weight else None
    threshold_value = (
        threshold.value
        if isinstance(threshold, EvalThreshold)
        else float(threshold)
        if threshold is not None
        else 80.0
    )
    hard_floor = (
        threshold.hard_fail_below if isinstance(threshold, EvalThreshold) else None
    )
    hard_failed = hard_failed or (
        hard_floor is not None
        and any(score_value < hard_floor for score_value in scores)
    )
    failure_policy = (
        threshold.failure_policy
        if isinstance(threshold, EvalThreshold)
        else "soft_fail"
    )
    passed = score is not None and score >= threshold_value and not hard_failed
    if hard_failed:
        decision = "hard_fail"
        failure_type = "hard_fail_condition"
    elif passed:
        decision = "pass"
        failure_type = "none"
    else:
        decision = failure_policy
        failure_type = "metric_threshold_failure"
    return EvalGateResult(
        name="ci",
        score=round(score, 3) if score is not None else None,
        passed=passed,
        final_decision=decision,
        failure_type=failure_type,
        details={
            "threshold": threshold_value,
            "hard_fail_below": hard_floor,
            "total_weight": total_weight,
            "eval_sets": [gate.details | {"name": gate.name} for gate in gates],
        },
    )


# Maps an eval set's risk profile to a run-level criticality group so the
# per-run gate can apply group thresholds (e.g. critical agents must all pass).
RISK_PROFILE_TO_GROUP = {
    "critical_risk": "critical",
    "high_risk": "high",
    "low_medium_risk_default": "standard",
}


def run_group_for_eval_set(eval_set: EvalSetContract) -> str:
    """Return the run-level criticality group for an eval set/agent."""
    return RISK_PROFILE_TO_GROUP.get(eval_set.risk_profile, "standard")


def presuite_abort_reason(
    smoke_results: Iterable[dict[str, Any]],
    *,
    abort_groups: tuple[str, ...] = ("critical",),
) -> dict[str, Any] | None:
    """Decide whether a CI suite should abort after a per-agent smoke batch.

    ``smoke_results`` is a list of ``{"slug", "risk_group", "final_decision"}``.
    The suite aborts when an agent in an ``abort_groups`` criticality group
    hard-fails its smoke batch, so we never spend the full matrix behind a
    critical regression.
    """
    failed: list[str] = []
    for result in smoke_results:
        group = str(result.get("risk_group") or "standard")
        decision = str(result.get("final_decision") or "")
        if group in abort_groups and decision == "hard_fail":
            failed.append(str(result.get("slug") or result.get("name") or "?"))
    if failed:
        return {
            "type": "presuite_critical_hard_fail",
            "failed_agents": failed,
            "abort_groups": list(abort_groups),
        }
    return None


def evaluate_dataset_gate(
    eval_set: EvalSetContract,
    results: Iterable[MetricResult],
    *,
    dataset_name: str,
    pass_rate_threshold: float | None = None,
) -> EvalGateResult:
    """Per-dataset gate: the fraction of passing rows must clear the threshold.

    Reuses :func:`evaluate_row_gates` (which already computes per-row pass/fail
    and the dataset pass rate) so the row semantics stay in one place.
    """
    result_list = list(results)
    if dataset_name and any(result.dataset_name for result in result_list):
        result_list = [
            result for result in result_list if result.dataset_name == dataset_name
        ]
    summary = evaluate_row_gates(eval_set, result_list)
    threshold = (
        pass_rate_threshold
        if pass_rate_threshold is not None
        else float(summary["threshold"])
    )
    pass_rate = float(summary["pass_rate"])
    row_count = int(summary["row_count"])
    passed = row_count > 0 and pass_rate >= threshold
    if passed:
        decision = "pass"
        failure_type = "none"
    elif row_count == 0:
        decision = "hard_fail"
        failure_type = "metric_threshold_failure"
    else:
        decision = eval_set.eval_set_threshold.failure_policy
        failure_type = "metric_threshold_failure"
    return EvalGateResult(
        name=dataset_name,
        score=round(pass_rate, 3) if row_count else None,
        passed=passed,
        final_decision=decision,
        failure_type=failure_type,
        details={
            "level": "dataset",
            "threshold": threshold,
            "row_count": row_count,
            "inconclusive_row_count": int(summary["inconclusive_row_count"]),
            "passed_rows": int(summary["passed_rows"]),
            "pass_rate": pass_rate,
        },
    )


def evaluate_agent_gate(
    eval_set: EvalSetContract,
    dataset_gates: Iterable[EvalGateResult],
    evaluator_gates: Iterable[EvalGateResult],
    *,
    dataset_pass_rate_threshold: float | None = None,
) -> EvalGateResult:
    """Per-agent gate: enough datasets pass AND all critical evaluators pass.

    An agent is one :class:`EvalSetContract` that may own several datasets
    (e.g. a benchmark). The evaluator-level criticality logic is delegated to
    :func:`evaluate_eval_set_gate`; this function layers the multi-dataset
    pass-rate requirement on top.
    """
    eval_set_gate = evaluate_eval_set_gate(eval_set, evaluator_gates)
    datasets = list(dataset_gates)
    considered_datasets = [
        gate
        for gate in datasets
        if bool((gate.details or {}).get("required", True))
        or int((gate.details or {}).get("row_count") or 0) > 0
    ]
    if dataset_pass_rate_threshold is None:
        dataset_pass_rate_threshold = float(
            (eval_set.metadata or {}).get("agent_dataset_pass_rate_threshold") or 100.0
        )
    dataset_pass_rate = (
        (
            sum(1 for gate in considered_datasets if gate.passed)
            / len(considered_datasets)
        )
        * 100.0
        if considered_datasets
        else None
    )
    datasets_passed = (
        dataset_pass_rate is None or dataset_pass_rate >= dataset_pass_rate_threshold
    )
    hard_failed = eval_set_gate.final_decision == "hard_fail" or any(
        gate.final_decision == "hard_fail" for gate in considered_datasets
    )
    passed = eval_set_gate.passed and datasets_passed
    if hard_failed:
        decision = "hard_fail"
        failure_type = "hard_fail_condition"
    elif passed:
        decision = "pass"
        failure_type = "none"
    else:
        decision = eval_set.eval_set_threshold.failure_policy
        failure_type = "metric_threshold_failure"
    return EvalGateResult(
        name=eval_set.name,
        score=eval_set_gate.score,
        passed=passed,
        final_decision=decision,
        failure_type=failure_type,
        details={
            "level": "agent",
            "risk_group": run_group_for_eval_set(eval_set),
            "eval_set_gate": eval_set_gate.details | {"passed": eval_set_gate.passed},
            "eval_set_score": eval_set_gate.score,
            "dataset_pass_rate": round(dataset_pass_rate, 3)
            if dataset_pass_rate is not None
            else None,
            "dataset_pass_rate_threshold": dataset_pass_rate_threshold,
            "dataset_count": len(considered_datasets),
            "datasets_passed": datasets_passed,
            "dataset_gates": [
                {
                    "name": gate.name,
                    "passed": gate.passed,
                    "score": gate.score,
                    "required": bool((gate.details or {}).get("required", True)),
                    "row_count": int((gate.details or {}).get("row_count") or 0),
                }
                for gate in datasets
            ],
        },
    )


def evaluate_run_gate(
    agent_gates: Iterable[EvalGateResult],
    *,
    groups: dict[str, str] | None = None,
    criticality_thresholds: dict[str, float] | None = None,
    overall_threshold: float = 80.0,
) -> EvalGateResult:
    """Per-run gate: agents grouped by criticality, each group + overall gated.

    ``groups`` maps an agent gate name to its criticality group (see
    :func:`run_group_for_eval_set`). Each group has a required pass rate
    (``criticality_thresholds``); ``critical`` defaults to 100%. An overall
    pass-rate threshold is then applied across all agents.
    """
    gates = list(agent_gates)
    if not gates:
        return EvalGateResult(
            name="run",
            score=None,
            passed=False,
            final_decision="hard_fail",
            failure_type="metric_threshold_failure",
            details={"reason": "no_agents"},
        )
    groups = dict(groups or {})
    thresholds = dict(criticality_thresholds or {})
    grouped: dict[str, list[EvalGateResult]] = defaultdict(list)
    for gate in gates:
        grouped[groups.get(gate.name, "standard")].append(gate)
    if "critical" in grouped and "critical" not in thresholds:
        thresholds["critical"] = 100.0

    group_summary: dict[str, dict[str, Any]] = {}
    group_failures: list[str] = []
    for group, group_gates in grouped.items():
        group_pass_rate = (
            sum(1 for gate in group_gates if gate.passed) / len(group_gates)
        ) * 100.0
        threshold = thresholds.get(group)
        group_passed = threshold is None or group_pass_rate >= threshold
        if not group_passed:
            group_failures.append(group)
        group_summary[group] = {
            "agent_count": len(group_gates),
            "passed_count": sum(1 for gate in group_gates if gate.passed),
            "pass_rate": round(group_pass_rate, 3),
            "threshold": threshold,
            "passed": group_passed,
            "failed_agents": [gate.name for gate in group_gates if not gate.passed],
        }

    overall_pass_rate = (sum(1 for gate in gates if gate.passed) / len(gates)) * 100.0
    hard_failed = any(gate.final_decision == "hard_fail" for gate in gates)
    overall_passed = overall_pass_rate >= overall_threshold
    passed = overall_passed and not group_failures and not hard_failed
    if hard_failed or group_failures:
        decision = "hard_fail"
        failure_type = "hard_fail_condition"
    elif passed:
        decision = "pass"
        failure_type = "none"
    else:
        decision = "soft_fail"
        failure_type = "metric_threshold_failure"
    return EvalGateResult(
        name="run",
        score=round(overall_pass_rate, 3),
        passed=passed,
        final_decision=decision,
        failure_type=failure_type,
        details={
            "level": "run",
            "overall_threshold": overall_threshold,
            "overall_pass_rate": round(overall_pass_rate, 3),
            "agent_count": len(gates),
            "criticality_groups": group_summary,
            "criticality_group_failures": group_failures,
            "agents": [
                {"name": gate.name, "passed": gate.passed, "score": gate.score}
                for gate in gates
            ],
        },
    )


def group_results_by_evaluator(
    results: Iterable[MetricResult],
) -> dict[str, list[MetricResult]]:
    grouped: dict[str, list[MetricResult]] = defaultdict(list)
    for result in results:
        grouped[result.evaluator_name].append(result)
    return dict(grouped)


def evaluate_row_gates(
    eval_set: EvalSetContract,
    results: Iterable[MetricResult],
    *,
    dataset_name: str | None = None,
) -> dict[str, Any]:
    """Evaluate row pass/fail across evaluators before aggregate gates."""
    result_list = list(results)
    if dataset_name and any(result.dataset_name for result in result_list):
        result_list = [
            result for result in result_list if result.dataset_name == dataset_name
        ]
    evaluators_by_name = {
        evaluator.name: evaluator for evaluator in eval_set.evaluators
    }
    grouped: dict[tuple[str | None, str], list[MetricResult]] = defaultdict(list)
    for result in result_list:
        grouped[(result.dataset_name, result.row_id)].append(result)

    row_gates: list[dict[str, Any]] = []
    inconclusive_rows: list[dict[str, Any]] = []
    passed_rows = 0
    for (_, row_id), row_results in grouped.items():
        evaluator_decisions = []
        inconclusive_evaluators = []
        critical_failures = []
        numeric_scores = []
        weighted_score = 0.0
        total_weight = 0.0
        for result in row_results:
            evaluator = evaluators_by_name.get(result.evaluator_name)
            if evaluator is None:
                continue
            if not is_scored(result.outcome):
                inconclusive_evaluators.append(
                    {"evaluator_name": evaluator.name, "outcome": result.outcome}
                )
                continue
            passed = _row_result_passed(evaluator, result)
            score = _result_score(result)
            if score is not None:
                numeric_scores.append(score)
                weight = float(evaluator.primary_threshold.weight or 1.0)
                weighted_score += score * weight
                total_weight += weight
            evaluator_decisions.append(
                {
                    "evaluator_name": evaluator.name,
                    "criticality": evaluator.criticality,
                    "score": round(score, 3) if score is not None else None,
                    "weight": float(evaluator.primary_threshold.weight or 1.0),
                    "passed": passed,
                }
            )
            if evaluator.criticality == "critical" and not passed:
                critical_failures.append(evaluator.name)
        row_unweighted_mean = (
            sum(numeric_scores) / len(numeric_scores) if numeric_scores else None
        )
        row_weighted_score = (
            weighted_score / total_weight if total_weight else row_unweighted_mean
        )
        row_passed = (
            bool(evaluator_decisions)
            and not critical_failures
            and all(decision["passed"] for decision in evaluator_decisions)
        )
        if row_passed:
            passed_rows += 1
        row_gate = {
            "row_id": row_id,
            "dataset_name": next(
                (result.dataset_name for result in row_results if result.dataset_name),
                dataset_name,
            ),
            "score": round(row_weighted_score, 3)
            if row_weighted_score is not None
            else None,
            "weighted_score": round(row_weighted_score, 3)
            if row_weighted_score is not None
            else None,
            "unweighted_mean": round(row_unweighted_mean, 3)
            if row_unweighted_mean is not None
            else None,
            "total_weight": round(total_weight, 6),
            "passed": row_passed,
            "critical_failures": critical_failures,
            "evaluator_decisions": evaluator_decisions,
            "inconclusive_evaluators": inconclusive_evaluators,
        }
        if inconclusive_evaluators and not evaluator_decisions:
            inconclusive_rows.append(row_gate)
        else:
            row_gates.append(row_gate)

    total_rows = len(row_gates)
    pass_rate = (passed_rows / total_rows) * 100.0 if total_rows else 0.0
    threshold = float(
        (eval_set.metadata or {}).get("dataset_pass_rate_threshold")
        or eval_set.eval_set_threshold.value
    )
    dataset_passed = total_rows > 0 and pass_rate >= threshold
    return {
        "schema_version": "eval-row-gates-v1",
        "threshold": threshold,
        "row_count": total_rows,
        "inconclusive_row_count": len(inconclusive_rows),
        "passed_rows": passed_rows,
        "pass_rate": round(pass_rate, 3),
        "passed": dataset_passed,
        "rows": row_gates,
        "inconclusive_rows": inconclusive_rows,
    }


def _row_result_passed(evaluator: MetricSpec, result: MetricResult) -> bool:
    """A row verdict follows the score whenever there is one.

    Pass/fail is derived from the metric's threshold, never trusted from the
    grader: Promptfoo's own ``pass`` compares a judge's score against a 0-1
    threshold, so a judge answering on the 0-100 rubric scale would "pass" any
    score. An unauthorized retrieval is a deterministic blocking verdict.
    A bare verdict is used for other metrics only when no number exists.
    """
    if evaluator.metric_id == "retrieval_unauthorized_rate" and result.passed is False:
        return False
    numeric = _numeric(result.value)
    if numeric is None:
        return bool(result.passed) if result.passed is not None else False
    threshold = evaluator.primary_threshold
    if threshold.hard_fail_below is not None and numeric < threshold.hard_fail_below:
        return False
    return numeric >= threshold.value


def _criticality_group_summary(
    eval_set: EvalSetContract,
    gates_by_name: dict[str, EvalGateResult],
) -> dict[str, dict[str, Any]]:
    configured_thresholds = {
        str(key): float(value)
        for key, value in (
            (eval_set.metadata or {}).get("criticality_thresholds") or {}
        ).items()
        if value not in (None, "")
    }
    if "critical" not in configured_thresholds:
        configured_thresholds["critical"] = 100.0

    grouped: dict[str, list[EvalGateResult]] = defaultdict(list)
    for evaluator in eval_set.evaluators:
        gate = gates_by_name.get(evaluator.name)
        if gate is not None:
            grouped[evaluator.criticality].append(gate)

    summary: dict[str, dict[str, Any]] = {}
    for group in ("critical", "standard", "diagnostic"):
        gates = grouped.get(group, [])
        pass_rate = (
            (sum(1 for gate in gates if gate.passed) / len(gates)) * 100.0
            if gates
            else None
        )
        threshold = configured_thresholds.get(group)
        hard_failed = any(gate.final_decision == "hard_fail" for gate in gates)
        passed = (
            True
            if threshold is None or pass_rate is None
            else pass_rate >= threshold and not hard_failed
        )
        summary[group] = {
            "evaluator_count": len(gates),
            "passed_count": sum(1 for gate in gates if gate.passed),
            "pass_rate": round(pass_rate, 3) if pass_rate is not None else None,
            "threshold": threshold,
            "passed": passed,
            "hard_failed": hard_failed,
            "failed_evaluators": [gate.name for gate in gates if not gate.passed],
        }
    return summary


__all__ = (
    "RISK_PROFILE_TO_GROUP",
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
