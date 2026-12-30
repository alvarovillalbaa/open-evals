"""Run registry metrics that no provider computes.

Promptfoo owns delegated judging and assertions. Literal text, lexical overlap,
tool-call and trajectory checks, and ranked-retrieval metrics run
deterministically in-process without a provider call.

Splitting execution this way keeps a single evaluator manifest: a contract lists
the metrics it wants without caring which side runs them, and both sides produce
the same ``MetricResult`` shape so gates and reports see one uniform surface.
"""

from __future__ import annotations

import logging
from collections.abc import Sequence
from typing import Any

from open_evals_engine.contracts import (
    EvalCase,
    MetricResult,
    MetricSpec,
    bind_params,
    extract_text,
    is_applicable,
)
from open_evals_engine.evaluators.execution import (
    MetricExecutionError,
    execute_metric,
    is_core_executable,
)
from open_evals_engine.evaluators.registry import (
    UnsupportedMetricError,
    resolve_metric,
)
from open_evals_engine.evidence.judge_view import resolve_judge_view

logger = logging.getLogger(__name__)

_TEXT_FIELD_METRICS = {"text_field_equals", "text_field_contains"}
_LITERAL_TEXT_METRICS = _TEXT_FIELD_METRICS | {"text_equals", "text_contains"}


def partition_evaluators(
    evaluators: Sequence[MetricSpec],
) -> tuple[tuple[MetricSpec, ...], tuple[MetricSpec, ...]]:
    """Split evaluators into provider-delegated and core-executed.

    An evaluator whose metric neither side can run raises here rather than being
    dropped: a metric silently missing from a run is indistinguishable from one
    that passed.
    """
    delegated: list[MetricSpec] = []
    core: list[MetricSpec] = []
    for evaluator in evaluators:
        metric_id = evaluator.metric_id
        if is_core_executable(metric_id):
            core.append(evaluator)
        else:
            resolve_metric(metric_id)  # raises when nothing can run it
            delegated.append(evaluator)
    return tuple(delegated), tuple(core)


def metrics_for_case(
    evaluators: Sequence[MetricSpec], case_vars: dict[str, Any]
) -> tuple[MetricSpec, ...]:
    """The metrics one case is in scope for.

    A dataset row or pinned scenario may narrow its metrics by name
    (``metadata.evaluator_names``), and a metric runs only when its
    ``applies_when`` evidence is present. Both the Promptfoo config and the
    sealed-matrix check use this one rule, so a row can never be graded by a
    different set than the one it is checked against.
    """
    metadata = case_vars.get("metadata") or {}
    names = {str(name) for name in metadata.get("evaluator_names") or [] if name}
    selected = (
        tuple(evaluators)
        if not names
        else tuple(item for item in evaluators if item.name in names)
    )
    return tuple(item for item in selected if is_applicable(item, case_vars))


def evaluate_core_metrics(
    *,
    evaluators: Sequence[MetricSpec],
    pairs: Sequence[EvalCase],
    dataset_name: str,
    dataset_kind: str,
) -> tuple[list[MetricResult], dict[str, list[dict[str, Any]]]]:
    """Compute every core-executed evaluator over every row.

    Returns the row results plus per-row normalized assertions, shaped exactly
    like the provider's so the two merge without special-casing downstream.
    """
    _delegated, core_evaluators = partition_evaluators(evaluators)
    if not core_evaluators:
        return [], {}

    results: list[MetricResult] = []
    assertions_by_row: dict[str, list[dict[str, Any]]] = {}

    for pair in pairs:
        row_id = str((pair.metadata or {}).get("row_id") or "")
        if not row_id:
            raise MetricExecutionError(
                "Core metrics require a stable row_id on every pair"
            )
        for evaluator in metrics_for_case(core_evaluators, pair.to_vars()):
            result, assertion = _evaluate_one(
                evaluator=evaluator,
                pair=pair,
                row_id=row_id,
                dataset_name=dataset_name,
                dataset_kind=dataset_kind,
            )
            results.append(result)
            assertions_by_row.setdefault(row_id, []).append(assertion)
    return results, assertions_by_row


def _evaluate_one(
    *,
    evaluator: MetricSpec,
    pair: EvalCase,
    row_id: str,
    dataset_name: str,
    dataset_kind: str,
) -> tuple[MetricResult, dict[str, Any]]:
    metric_id = evaluator.metric_id
    implementation = resolve_metric(metric_id)
    judge_view = resolve_judge_view(evaluator.metadata)
    params = _params_for(evaluator, pair, implementation.metric_id)

    try:
        outcome = execute_metric(metric_id, _subject_for(pair, metric_id), params)
        # Core runners score 0..1; every gate reads the canonical 0-100 scale
        # that Promptfoo results are normalized to.
        value: float | None = (
            None if outcome.score is None else round(float(outcome.score) * 100, 4)
        )
        passed: bool | None = outcome.passed
        detail = outcome.detail
    except (MetricExecutionError, UnsupportedMetricError, ValueError) as exc:
        # A metric that could not run is an error, never a zero: recording it as
        # a failing score would let a broken contract masquerade as a real
        # regression, and a missing one as a pass.
        logger.warning("Core metric %s failed on row %s: %s", metric_id, row_id, exc)
        value, passed, detail = None, None, f"metric_error: {exc}"

    assertion = {
        "name": evaluator.name,
        "score": value,
        "confidence": None,
        "label": None,
        "value": value,
        "passed": passed,
        "reasoning": "",
        "annotation": detail,
        "metric_id": implementation.metric_id,
        "metric_implementation": implementation.identity,
        "evidence_view": judge_view.profile,
        "evidence_view_fingerprint": judge_view.fingerprint(),
        "saw_answer_key": False,
    }
    result = MetricResult(
        evaluator_name=evaluator.name,
        row_id=row_id,
        dataset_name=dataset_name,
        dataset_kind=dataset_kind,
        value=value,
        annotation=detail,
        passed=passed,
        metric_id=implementation.metric_id,
        metric_implementation_id=implementation.implementation_id,
        metric_implementation_version=implementation.version,
        evidence_view_fingerprint=judge_view.fingerprint(),
        outcome=(
            "invalid_protocol"
            if value is None and implementation.metric_id in _TEXT_FIELD_METRICS
            else None
        ),
    )
    return result, assertion


def _subject_for(pair: EvalCase, metric_id: str) -> Any:
    """What the metric scores.

    Retrieval, trajectory and budget metrics read their bound parameters.
    Literal text and embedding metrics see the raw output.
    Other structural metrics can read an adapter envelope's ``output_json``.
    """
    if (
        metric_id in _LITERAL_TEXT_METRICS
        or metric_id == "embedding_cosine_from_vectors"
    ):
        return pair.output
    family = resolve_metric(metric_id).family
    if family in {"trace", "retrieval"}:
        return None
    if family == "deterministic_structural":
        output = pair.output
        if isinstance(output, dict) and "output_json" in output:
            return output["output_json"]
        if isinstance(output, (dict, list)):
            return output
    return extract_text(pair.output)


def _params_for(
    evaluator: MetricSpec, pair: EvalCase, metric_id: str
) -> dict[str, Any]:
    """Assemble a metric's parameters from its spec and the case.

    Spec ``params`` win, with ``"$<path>"`` values bound to the case. The case
    supplies the default evidence: ``expected`` as the lexical reference, the
    ``trace`` for trajectory metrics, and retrieval evidence from metadata.
    """
    params = bind_params(dict(evaluator.params or {}), pair.to_vars())
    row_metadata = pair.metadata or {}

    implementation = resolve_metric(metric_id)
    if metric_id == "bfcl_python_calls":
        params.update(question=pair.input, reference=pair.expected)
    elif metric_id in {
        "gsm8k_exact_match",
        "bfcl_multi_turn_replay",
        "bfcl_agentic_last_answer",
    }:
        params["reference"] = pair.expected
    elif metric_id == "embedding_cosine_from_vectors":
        params["reference"] = pair.expected
        params.setdefault("receipt", row_metadata.get("embedding_receipt"))
    elif metric_id in _LITERAL_TEXT_METRICS:
        params.setdefault("reference", pair.expected)
    elif implementation.family == "lexical":
        # Only supply a reference when the case actually carries one. Passing
        # the empty string that `extract_text(None)` yields would let every
        # reference-free row score 0.0, which is indistinguishable from a real
        # regression; leaving the key absent makes the metric raise instead.
        if "reference" not in params and pair.expected is not None:
            params["reference"] = extract_text(pair.expected)
    if metric_id.startswith("trajectory_"):
        params.setdefault("trace", pair.trace)
    if metric_id.startswith("retrieval_"):
        for key, field in (
            ("retrieved", "retrieved_documents"),
            ("cited", "cited_documents"),
            ("relevant", "relevant_documents"),
            ("relevance", "relevance_labels"),
            ("authorized", "authorized_documents"),
            ("k", "k"),
        ):
            if field in row_metadata:
                params.setdefault(key, row_metadata[field])
            elif key in row_metadata:
                params.setdefault(key, row_metadata[key])

    threshold = evaluator.primary_threshold
    if "threshold" not in params and threshold is not None:
        value = float(threshold.value)
        params["threshold"] = value / 100.0 if value > 1 else value
    return params


__all__ = (
    "evaluate_core_metrics",
    "metrics_for_case",
    "partition_evaluators",
)
