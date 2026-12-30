"""Coordinate materialization, grading, and stopping for an ordered row manifest."""

from __future__ import annotations

from collections.abc import Callable, Sequence, Set
from dataclasses import replace
from typing import Any

from .aggregation.thresholds import evaluate_row_gates
from .batching import EvalStopPolicy, RowBatchProgress
from .contracts import EvalCase, EvalDatasetContract, EvalSetContract, MetricResult
from .matrix import evaluate_core_metrics, metrics_for_case, partition_evaluators
from .result_normalization import (
    JudgePromptReceiptReader,
    normalize_results,
    provider_summary,
)


class BatchExecutionError(ValueError):
    """A target or provider did not produce the evidence required by the batch."""


BatchExecutionResult = tuple[
    dict[str, Any], list[MetricResult], list[dict[str, Any]], RowBatchProgress
]


def without_shadow_evaluators(
    eval_set: EvalSetContract, shadow_only_evaluators: Set[str]
) -> EvalSetContract:
    return replace(
        eval_set,
        evaluators=tuple(
            item
            for item in eval_set.evaluators
            if item.name not in shadow_only_evaluators
        ),
    )


def withhold_fallback_rows(
    results: list[MetricResult], batch: list[EvalCase], eval_set: EvalSetContract
) -> list[MetricResult]:
    """Exclude rows produced by another model unless the suite measures fallback."""
    if (eval_set.metadata or {}).get("fallback_policy") == "production":
        return results
    fell_back = {
        pair.row_id for pair in batch if pair.metadata.get("eval_target_fallback_used")
    }
    if not fell_back:
        return results
    return [
        replace(result, outcome="inconclusive_infrastructure")
        if result.row_id in fell_back
        else result
        for result in results
    ]


def _attach_local_evidence(
    rows: list[dict[str, Any]],
    batch: list[EvalCase],
    core_assertions: dict[str, list[dict[str, Any]]],
) -> None:
    by_id = {pair.row_id: pair for pair in batch}
    for row in rows:
        row_id = row["row_id"]
        row["assertions"].extend(core_assertions.get(row_id, []))
        pair = by_id[row_id]
        row["output"] = pair.output
        if pair.metadata.get("base_row_id"):
            row.update(
                source_row_id=pair.metadata["base_row_id"],
                input=pair.input,
                context=pair.context,
                history=pair.history,
                trace=pair.trace,
            )


def _local_only_response(batch: list[EvalCase]) -> dict[str, Any]:
    return {
        "status": "completed",
        "output_items": [
            {"row_id": pair.row_id, "response": pair.output, "results": []}
            for pair in batch
        ],
        "usage": {"available": True, "cost_usd": 0, "tokens": 0},
    }


def _record_batch(
    progress: RowBatchProgress,
    batch: list[EvalCase],
    results: list[MetricResult],
    grader_usage: dict[str, Any],
    authorized: EvalSetContract,
) -> RowBatchProgress:
    gates = evaluate_row_gates(authorized, results)
    threshold = float(gates.get("threshold") or progress.threshold or 80.0)
    target_usage = [pair.metadata.get("eval_target_usage") or {} for pair in batch]
    progress = replace(progress, threshold=threshold).record_batch(
        # Inconclusive rows were executed and cannot count as remaining rows.
        row_count=len(batch),
        passed_rows=gates["passed_rows"],
        usage_available=bool(grader_usage.get("available"))
        and all(item.get("available") is True for item in target_usage),
        cost_usd=float(grader_usage.get("cost_usd") or 0)
        + sum(float(item.get("cost_usd") or 0) for item in target_usage),
        tokens=int(grader_usage.get("tokens") or 0)
        + sum(int(item.get("tokens") or 0) for item in target_usage),
    )
    reason = progress.stop_reason or {}
    if not authorized.evaluators and reason.get("type") in {
        "zero_pass_after_warmup",
        "failure_rate_exceeded",
        "dataset_pass_impossible",
    }:
        return replace(progress, stop_reason=None)
    return progress


def execute_row_batches(
    *,
    pairs: Sequence[EvalCase],
    eval_set: EvalSetContract,
    dataset: EvalDatasetContract,
    policy: EvalStopPolicy,
    threshold: float,
    materialize: Callable[[list[EvalCase]], list[EvalCase] | None],
    grade: Callable[[list[EvalCase], int], dict[str, Any]],
    should_cancel: Callable[[], bool],
    shadow_only_evaluators: Set[str] = frozenset(),
    judge_receipt: JudgePromptReceiptReader | None = None,
) -> BatchExecutionResult:
    """Run the ordered manifest with host-supplied target and grader callbacks.

    A materializer returns None when it cancels before completing a batch.
    A grader receives the materialized cases and the zero-based batch index.
    Providers return the normalized output items and their reported usage.
    """
    delegated, _ = partition_evaluators(eval_set.evaluators)
    progress = policy.start(total_rows=len(pairs), threshold=threshold)
    manifest = tuple(pair.row_id for pair in pairs)
    if None in manifest or len(set(manifest)) != len(manifest):
        raise BatchExecutionError("Sealed rows require distinct row_ids")
    authorized = without_shadow_evaluators(eval_set, shadow_only_evaluators)
    results: list[MetricResult] = []
    rows: list[dict[str, Any]] = []
    provider_result: dict[str, Any] = {"status": "completed", "batches": []}
    if progress.stop_reason is not None:
        return provider_result, results, rows, progress

    for offset in range(0, len(pairs), policy.batch_size):
        if should_cancel():
            provider_result["status"] = "cancelled"
            break
        end = offset + policy.batch_size
        batch = materialize(list(pairs[offset:end]))
        if batch is None:
            provider_result["status"] = "cancelled"
            break
        row_ids = tuple(pair.row_id for pair in batch)
        if row_ids != manifest[offset:end]:
            raise BatchExecutionError("Target execution changed pinned row identities")
        response = (
            grade(list(batch), progress.batch_count)
            if delegated
            else _local_only_response(batch)
        )
        provider_result["batches"].append(provider_summary(response))
        status = str(response.get("status") or "failed")
        if status in {"cancelled", "canceled"}:
            provider_result["status"] = "cancelled"
            break
        if status != "completed":
            raise BatchExecutionError(
                str(response.get("error") or "Pinned eval batch failed")
            )
        if tuple(pair.row_id for pair in batch) != row_ids:
            raise BatchExecutionError("Grading changed pinned row identities")

        checked_ids = tuple(str(row_id) for row_id in row_ids)
        batch_results, batch_rows = normalize_results(
            output_items=response.get("output_items") or [],
            expected_row_ids=checked_ids,
            dataset_name=dataset.name,
            dataset_kind=dataset.dataset_kind,
            expected_evaluator_names={
                row_id: tuple(
                    item.name for item in metrics_for_case(delegated, pair.to_vars())
                )
                for row_id, pair in zip(checked_ids, batch, strict=True)
            },
            evaluators=delegated,
            judge_receipt=judge_receipt,
        )
        core_results, core_assertions = evaluate_core_metrics(
            evaluators=eval_set.evaluators,
            pairs=batch,
            dataset_name=dataset.name,
            dataset_kind=dataset.dataset_kind,
        )
        batch_results.extend(core_results)
        batch_results = withhold_fallback_rows(batch_results, batch, eval_set)
        _attach_local_evidence(batch_rows, batch, core_assertions)
        results.extend(batch_results)
        rows.extend(batch_rows)
        progress = _record_batch(
            progress, batch, batch_results, response.get("usage") or {}, authorized
        )
        if not progress.can_continue:
            break

    provider_result["usage"] = {
        "available": progress.usage_available,
        "cost_usd": progress.cost_usd,
        "tokens": progress.tokens,
    }
    return provider_result, results, rows, progress
