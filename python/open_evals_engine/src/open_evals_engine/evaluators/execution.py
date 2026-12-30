"""Bind registered metric ids to the code that computes them.

The registry says what a metric *is*; this module says how to *run* it. Keeping
them separate matters: a metric can be registered and referenced by a contract
before an adapter can emit it, and the registry stays readable as a catalogue
rather than a dispatch table.

Only ``core:`` implementations are executable here. ``promptfoo:`` ones are
delegated by the adapter, which is what keeps this package free of any provider.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from typing import Any

from open_evals_engine.evaluators import (
    benchmarks,
    bfcl,
    bfcl_agentic,
    bfcl_multiturn,
    lexical,
    retrieval,
    semantic,
    structural,
    trajectory,
)
from open_evals_engine.evaluators.registry import (
    UnsupportedMetricError,
    resolve_metric,
)
from open_evals_engine.evaluators.trajectory import AssertionOutcome


class MetricExecutionError(ValueError):
    """A metric was invoked without the evidence or parameters it needs."""


def _require(params: Mapping[str, Any], *names: str) -> tuple[Any, ...]:
    missing = [name for name in names if params.get(name) is None]
    if missing:
        raise MetricExecutionError(f"Missing required parameter(s): {missing}")
    return tuple(params[name] for name in names)


def _scored(value: float, threshold: float | None, detail: str) -> AssertionOutcome:
    """Wrap a continuous metric, passing only when it clears its threshold."""
    passed = True if threshold is None else value >= threshold
    return AssertionOutcome(passed=passed, score=value, detail=detail)


# --------------------------------------------------------------------------
# Lexical
# --------------------------------------------------------------------------


def _overlap(fn, output, params, label):
    (reference,) = _require(params, "reference")
    score = fn(str(output), str(reference))
    return _scored(
        score.f1,
        params.get("threshold"),
        f"{label} p={score.precision:.3f} r={score.recall:.3f} f1={score.f1:.3f}",
    )


def _run_rouge_l(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
    return _overlap(lexical.rouge_l, output, params, "rouge_l")


def _run_rouge_n(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
    (reference,) = _require(params, "reference")
    n = int(params.get("n", 1))
    score = lexical.rouge_n(str(output), str(reference), n=n)
    return _scored(
        score.f1,
        params.get("threshold"),
        f"rouge_{n} p={score.precision:.3f} r={score.recall:.3f} f1={score.f1:.3f}",
    )


def _simple(fn, *, label: str, **kwargs):
    def run(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
        (reference,) = _require(params, "reference")
        value = fn(str(output), str(reference), **kwargs)
        return _scored(value, params.get("threshold"), f"{label}={value:.3f}")

    return run


# --------------------------------------------------------------------------
# Trajectory
# --------------------------------------------------------------------------


def _calls(params: Mapping[str, Any]):
    return trajectory.normalize_tool_calls(params.get("trace"))


def _run_tool_used(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
    del output
    (tool,) = _require(params, "tool")
    return trajectory.tool_used(_calls(params), tool=str(tool))


def _run_tool_not_used(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
    del output
    (tool,) = _require(params, "tool")
    names = (
        [str(name) for name in tool] if isinstance(tool, (list, tuple)) else [str(tool)]
    )
    return trajectory.tool_not_used(_calls(params), tool=names)


def _run_tool_args_match(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
    del output
    tool, expected = _require(params, "tool", "expected")
    return trajectory.tool_arguments_match(
        _calls(params), tool=str(tool), expected=dict(expected)
    )


def _run_tool_sequence(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
    del output
    (expected,) = _require(params, "expected")
    return trajectory.tool_sequence(
        _calls(params),
        expected=list(expected),
        strict=bool(params.get("strict", False)),
    )


def _run_route_matches(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
    del output
    (expected_route,) = _require(params, "expected_route")
    return trajectory.route_matches(_calls(params), expected_route=str(expected_route))


def _run_step_count(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
    del output
    return trajectory.step_count_within(
        _calls(params),
        minimum=int(params.get("minimum", 0)),
        maximum=None if params.get("maximum") is None else int(params["maximum"]),
    )


def _run_tool_call_f1(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
    del output
    (expected,) = _require(params, "expected")
    outcome = trajectory.tool_call_f1(_calls(params), expected=list(expected))
    threshold = params.get("threshold")
    if threshold is None:
        return outcome
    return AssertionOutcome(
        passed=outcome.score >= threshold, score=outcome.score, detail=outcome.detail
    )


# --------------------------------------------------------------------------
# Retrieval
# --------------------------------------------------------------------------


def _ranked(fn, *, label: str, needs: str = "relevant"):
    def run(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
        retrieved = params.get("retrieved", output)
        (reference,) = _require(params, needs)
        value = fn(retrieved, reference, k=params.get("k"))
        return _scored(value, params.get("threshold"), f"{label}={value:.3f}")

    return run


def _run_unauthorized_rate(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
    retrieved = params.get("retrieved", output)
    (authorized,) = _require(params, "authorized")
    value = retrieval.unauthorized_document_rate(retrieved, authorized)
    # Inverted: any leak fails, regardless of a configured threshold.
    return AssertionOutcome(
        passed=value == 0.0,
        score=1.0 - value,
        detail=f"unauthorized_rate={value:.3f}",
    )


def _run_citation_coverage(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
    cited = params.get("cited", output)
    (retrieved,) = _require(params, "retrieved")
    value = retrieval.citation_coverage(cited, retrieved)
    return _scored(value, params.get("threshold"), f"citation_coverage={value:.3f}")


def _run_duplicate_document_rate(
    output: Any, params: Mapping[str, Any]
) -> AssertionOutcome:
    rate = retrieval.duplicate_document_rate(
        params.get("retrieved", output), k=params.get("k")
    )
    return _scored(1.0 - rate, params.get("threshold"), f"duplicate_rate={rate:.3f}")


def _run_document_freshness(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
    dates, as_of, max_age_days = _require(
        params, "document_dates", "as_of", "max_age_days"
    )
    value = retrieval.document_freshness(
        params.get("retrieved", output),
        dates,
        as_of=as_of,
        max_age_days=max_age_days,
        k=params.get("k"),
    )
    return _scored(value, params.get("threshold"), f"freshness={value:.3f}")


def _run_embedding_cosine(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
    reference, binding, receipt = _require(params, "reference", "binding", "receipt")
    cosine = semantic.embedding_cosine_from_receipt(output, reference, binding, receipt)
    return _scored(max(0.0, cosine), params.get("threshold"), f"cosine={cosine:.6f}")


# --------------------------------------------------------------------------
# Budgets
# --------------------------------------------------------------------------


def _budget(label: str):
    def run(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
        del output
        observed, maximum = _require(params, "observed", "maximum")
        try:
            observed_value = float(observed)
            maximum_value = float(maximum)
        except (TypeError, ValueError) as exc:
            raise MetricExecutionError(f"{label} budget needs numbers: {exc}") from exc
        passed = observed_value <= maximum_value
        return AssertionOutcome(
            passed=passed,
            score=1.0 if passed else 0.0,
            detail=f"{label}={observed_value:g} max={maximum_value:g}",
        )

    return run


# --------------------------------------------------------------------------
# Structural
# --------------------------------------------------------------------------


def _structural(fn, *, arg_names: tuple[str, ...] = (), optional: tuple[str, ...] = ()):
    def run(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
        required = dict(zip(arg_names, _require(params, *arg_names)))
        extras = {
            name: params[name] for name in optional if params.get(name) is not None
        }
        return fn(output, **required, **extras)

    return run


def _text_field_assertion(
    fn: Callable[[Any, Any], AssertionOutcome],
) -> Callable[[Any, Mapping[str, Any]], AssertionOutcome]:
    def run(output: Any, params: Mapping[str, Any]) -> AssertionOutcome:
        path, reference = _require(params, "path", "reference")
        return fn(structural.text_field(output, path), reference)

    return run


METRIC_RUNNERS: dict[str, Callable[[Any, Mapping[str, Any]], AssertionOutcome]] = {
    "core:bfcl_python_calls": _structural(
        bfcl.bfcl_python_calls, arg_names=("question", "reference")
    ),
    "core:bfcl_multi_turn_replay": _structural(
        bfcl_multiturn.bfcl_multi_turn_replay, arg_names=("reference",)
    ),
    "core:bfcl_agentic_last_answer": _structural(
        bfcl_agentic.bfcl_agentic_last_answer, arg_names=("reference",)
    ),
    "core:rouge_l": _run_rouge_l,
    "core:rouge_n": _run_rouge_n,
    "core:bleu": _simple(lexical.bleu, label="bleu"),
    "core:chrf": _simple(lexical.chrf, label="chrf"),
    "core:levenshtein_similarity": _simple(
        lexical.normalized_edit_similarity, label="levenshtein_similarity"
    ),
    "core:jaro_winkler_similarity": _simple(
        lexical.jaro_winkler_similarity, label="jaro_winkler"
    ),
    "core:token_sort_ratio": _simple(lexical.token_sort_ratio, label="token_sort"),
    "core:token_set_ratio": _simple(lexical.token_set_ratio, label="token_set"),
    "core:trajectory_tool_used": _run_tool_used,
    "core:trajectory_tool_not_used": _run_tool_not_used,
    "core:trajectory_tool_args_match": _run_tool_args_match,
    "core:trajectory_tool_sequence": _run_tool_sequence,
    "core:trajectory_step_count": _run_step_count,
    "core:trajectory_route_matches": _run_route_matches,
    "core:trajectory_tool_call_f1": _run_tool_call_f1,
    "core:recall_at_k": _ranked(retrieval.recall_at_k, label="recall_at_k"),
    "core:precision_at_k": _ranked(retrieval.precision_at_k, label="precision_at_k"),
    "core:hit_at_k": _ranked(retrieval.hit_at_k, label="hit_at_k"),
    "core:mean_reciprocal_rank": _ranked(retrieval.mean_reciprocal_rank, label="mrr"),
    "core:ndcg": _ranked(
        retrieval.normalized_discounted_cumulative_gain, label="ndcg", needs="relevance"
    ),
    "core:average_precision": _ranked(retrieval.average_precision, label="map"),
    "core:unauthorized_document_rate": _run_unauthorized_rate,
    "core:latency_budget": _budget("latency_ms"),
    "core:cost_budget": _budget("cost_usd"),
    "core:citation_coverage": _run_citation_coverage,
    "core:embedding_cosine_from_receipt": _run_embedding_cosine,
    "core:duplicate_document_rate": _run_duplicate_document_rate,
    "core:document_freshness": _run_document_freshness,
    "core:text_equals": _structural(structural.text_equals, arg_names=("reference",)),
    "core:text_contains": _structural(
        structural.text_contains, arg_names=("reference",)
    ),
    "core:text_field_equals": _text_field_assertion(structural.text_equals),
    "core:text_field_contains": _text_field_assertion(structural.text_contains),
    "core:is_valid_json": _structural(structural.is_valid_json),
    "core:gsm8k_exact_match": _structural(
        benchmarks.gsm8k_exact_match, arg_names=("reference",)
    ),
    "core:json_path_equals": _structural(
        structural.json_path_equals, arg_names=("path", "expected")
    ),
    "core:has_keys": _structural(structural.has_keys, arg_names=("keys",)),
    "core:numeric_within": _structural(
        structural.numeric_within, optional=("minimum", "maximum", "path")
    ),
    "core:temporal_within": _structural(
        structural.temporal_within, optional=("minimum", "maximum", "path")
    ),
    "core:one_of": _structural(
        structural.one_of, arg_names=("allowed",), optional=("path",)
    ),
    "core:contains_all": _structural(
        structural.contains_all, arg_names=("needles",), optional=("case_sensitive",)
    ),
    "core:contains_any": _structural(
        structural.contains_any, arg_names=("needles",), optional=("case_sensitive",)
    ),
    "core:set_equals": _structural(structural.set_equals, arg_names=("expected",)),
    "core:is_subset_of": _structural(structural.is_subset_of, arg_names=("allowed",)),
}


def is_core_executable(metric_id: str) -> bool:
    """Whether this package can compute ``metric_id`` without any provider."""
    try:
        implementation = resolve_metric(metric_id)
    except UnsupportedMetricError:
        return False
    return implementation.implementation_id in METRIC_RUNNERS


def execute_metric(
    metric_id: str, output: Any, params: Mapping[str, Any] | None = None
) -> AssertionOutcome:
    """Compute ``metric_id`` over ``output``.

    Raises rather than returning a failing outcome when the metric cannot be
    computed at all: "the check failed" and "the check never ran" must never
    look the same to a gate.
    """
    implementation = resolve_metric(metric_id)
    runner = METRIC_RUNNERS.get(implementation.implementation_id)
    if runner is None:
        raise UnsupportedMetricError(
            f"Metric {metric_id!r} resolves to "
            f"{implementation.implementation_id!r}, which this package does not "
            "execute; it must be delegated to an adapter"
        )
    return runner(output, params or {})


__all__ = (
    "METRIC_RUNNERS",
    "MetricExecutionError",
    "execute_metric",
    "is_core_executable",
)
