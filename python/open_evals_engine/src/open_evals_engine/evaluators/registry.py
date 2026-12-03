"""Canonical metric identity for eval evaluators.

Every evaluator name must map to exactly one implementation that provably
computes what the name claims. This module is the single place that owns that
mapping, so an evaluator can never be labeled one thing and executed as another.

The registry is independent of provider SDKs and product models. Keep it
importable from a bare interpreter.

Background: ``semantic_rouge_l`` and ``semantic_cosine`` were once separate
declared metrics whose only difference was the ``metric:`` label handed to
Promptfoo. Both compiled to the generic embedding-similarity assertion, so the
ROUGE-L threshold gated a number that was never a ROUGE-L score. The registry
below makes that class of defect impossible: an unregistered or unsupported
metric raises instead of degrading to its nearest neighbour.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

MetricFamily = Literal[
    "deterministic_structural",
    "lexical",
    "semantic",
    "retrieval",
    "generation_quality",
    "trace",
    "model_judge",
    "agent_judge",
    "composite",
]


class UnsupportedMetricError(ValueError):
    """A metric was requested that no registered implementation can compute.

    Raised instead of falling back to an approximate metric. A gate is only
    meaningful when the number behind it was produced by the named method.
    """


@dataclass(frozen=True)
class MetricImplementation:
    """The exact code path that produces one named metric.

    ``implementation_id`` names the executing surface (``promptfoo:similar``,
    ``core:rouge_l``, ...) and ``version`` changes whenever that surface's
    behavior changes, so historical results stay interpretable.
    """

    metric_id: str
    family: MetricFamily
    implementation_id: str
    version: int
    summary: str
    requires_reference: bool = False
    reference_variable: str | None = None
    # Which provider role a Promptfoo-delegated metric needs. ``None`` means the
    # metric is computed without any model: deterministic, lexical, or core.
    provider_role: Literal["judge", "embedding"] | None = None

    @property
    def identity(self) -> str:
        """Stable ``implementation@version`` string recorded on every result."""
        return f"{self.implementation_id}@{self.version}"


# The registry is closed. Adding a metric means adding a characterization test
# that proves the implementation behaves as the name claims -- see
# tests/unit/services/ai/evals/test_metric_identity.py.
METRIC_IMPLEMENTATIONS: dict[str, MetricImplementation] = {
    "bfcl_agentic_last_answer": MetricImplementation(
        metric_id="bfcl_agentic_last_answer",
        family="deterministic_structural",
        implementation_id="core:bfcl_agentic_last_answer",
        version=1,
        summary="Match a published BFCL agentic answer in the last captured chat message.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "bfcl_multi_turn_replay": MetricImplementation(
        metric_id="bfcl_multi_turn_replay",
        family="deterministic_structural",
        implementation_id="core:bfcl_multi_turn_replay",
        version=1,
        summary="Compare captured BFCL multi-turn instance states and cumulative tool responses.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "bfcl_python_calls": MetricImplementation(
        metric_id="bfcl_python_calls",
        family="deterministic_structural",
        implementation_id="core:bfcl_python_calls",
        version=1,
        summary="Score decoded single-turn BFCL Python calls against tool contracts and accepted arguments.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "gsm8k_exact_match": MetricImplementation(
        metric_id="gsm8k_exact_match",
        family="deterministic_structural",
        implementation_id="core:gsm8k_exact_match",
        version=1,
        summary="Compare the first marked GSM8K answers after removing commas.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "embedding_cosine_similarity": MetricImplementation(
        metric_id="embedding_cosine_similarity",
        family="semantic",
        implementation_id="promptfoo:similar",
        version=1,
        summary=(
            "Cosine similarity between embeddings of the output and the "
            "reference output. Measures meaning, not wording."
        ),
        requires_reference=True,
        reference_variable="expected",
        provider_role="embedding",
    ),
    "embedding_cosine_from_vectors": MetricImplementation(
        metric_id="embedding_cosine_from_vectors",
        family="semantic",
        implementation_id="core:embedding_cosine_from_receipt",
        version=1,
        summary="Positive cosine from retained, text-bound embeddings under one pinned model configuration.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "llm_rubric": MetricImplementation(
        metric_id="llm_rubric",
        family="model_judge",
        implementation_id="promptfoo:llm-rubric",
        version=2,
        summary=(
            "Model-graded score against a compiled rubric prompt. Pass/fail is "
            "derived from the threshold; categorical judgments live in the rubric."
        ),
        provider_role="judge",
    ),
    # Budgets read what the target run recorded, not a grader call: evals grade
    # already-materialized outputs, so a provider-side timer would time nothing.
    "latency_budget": MetricImplementation(
        metric_id="latency_budget",
        family="trace",
        implementation_id="core:latency_budget",
        version=1,
        summary="Observed target latency (ms) stays within a maximum.",
    ),
    "cost_budget": MetricImplementation(
        metric_id="cost_budget",
        family="trace",
        implementation_id="core:cost_budget",
        version=1,
        summary="Observed target cost (USD) stays within a maximum.",
    ),
    "string_equals": MetricImplementation(
        metric_id="string_equals",
        family="deterministic_structural",
        implementation_id="promptfoo:equals",
        version=1,
        summary="Exact string equality against the reference output.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "string_contains": MetricImplementation(
        metric_id="string_contains",
        family="deterministic_structural",
        implementation_id="promptfoo:contains",
        version=1,
        summary="Case-sensitive substring containment.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "string_icontains": MetricImplementation(
        metric_id="string_icontains",
        family="deterministic_structural",
        implementation_id="promptfoo:icontains",
        version=1,
        summary="Case-insensitive substring containment.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "string_regex": MetricImplementation(
        metric_id="string_regex",
        family="deterministic_structural",
        implementation_id="promptfoo:regex",
        version=1,
        summary="Regular-expression match against the output.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "python_assertion": MetricImplementation(
        metric_id="python_assertion",
        family="deterministic_structural",
        implementation_id="promptfoo:python",
        version=1,
        summary="Caller-supplied Python assertion returning pass/score.",
    ),
    "composite_assert_set": MetricImplementation(
        metric_id="composite_assert_set",
        family="composite",
        implementation_id="promptfoo:assert-set",
        version=1,
        summary="Weighted set of child metric implementations.",
    ),
    # ------------------------------------------------------------------
    # Lexical overlap. Computed in this package, never delegated to an
    # embedding assertion -- conflating the two is the defect this registry
    # exists to prevent.
    # ------------------------------------------------------------------
    "rouge_l": MetricImplementation(
        metric_id="rouge_l",
        family="lexical",
        implementation_id="core:rouge_l",
        version=1,
        summary=(
            "Longest-common-subsequence overlap F1. Order-sensitive but "
            "tolerant of insertions."
        ),
        requires_reference=True,
        reference_variable="expected",
    ),
    "rouge_n": MetricImplementation(
        metric_id="rouge_n",
        family="lexical",
        implementation_id="core:rouge_n",
        version=1,
        summary="Overlapping n-gram F1 (n configurable, default unigrams).",
        requires_reference=True,
        reference_variable="expected",
    ),
    "bleu": MetricImplementation(
        metric_id="bleu",
        family="lexical",
        implementation_id="core:bleu",
        version=1,
        summary="Clipped n-gram precision with brevity penalty and smoothing.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "chrf": MetricImplementation(
        metric_id="chrf",
        family="lexical",
        implementation_id="core:chrf",
        version=1,
        summary="Character n-gram F-score, recall-weighted.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "levenshtein_similarity": MetricImplementation(
        metric_id="levenshtein_similarity",
        family="lexical",
        implementation_id="core:levenshtein_similarity",
        version=1,
        summary="Edit distance normalized to 0..1.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "jaro_winkler_similarity": MetricImplementation(
        metric_id="jaro_winkler_similarity",
        family="lexical",
        implementation_id="core:jaro_winkler_similarity",
        version=1,
        summary="Jaro similarity boosted for shared leading characters.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "token_sort_ratio": MetricImplementation(
        metric_id="token_sort_ratio",
        family="lexical",
        implementation_id="core:token_sort_ratio",
        version=1,
        summary="Edit similarity after sorting tokens; order-insensitive.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "token_set_ratio": MetricImplementation(
        metric_id="token_set_ratio",
        family="lexical",
        implementation_id="core:token_set_ratio",
        version=1,
        summary="Edit similarity over deduplicated tokens.",
        requires_reference=True,
        reference_variable="expected",
    ),
    # ------------------------------------------------------------------
    # Tool and trajectory. What the agent did, not what it said.
    # ------------------------------------------------------------------
    "trajectory_tool_used": MetricImplementation(
        metric_id="trajectory_tool_used",
        family="trace",
        implementation_id="core:trajectory_tool_used",
        version=1,
        summary="A required tool was called at least once.",
    ),
    "trajectory_tool_not_used": MetricImplementation(
        metric_id="trajectory_tool_not_used",
        family="trace",
        implementation_id="core:trajectory_tool_not_used",
        version=2,
        summary="No forbidden tool (one name or a list) was ever called.",
    ),
    "trajectory_route_matches": MetricImplementation(
        metric_id="trajectory_route_matches",
        family="trace",
        implementation_id="core:trajectory_route_matches",
        version=1,
        summary=(
            "The expected handoff:/agent_tool: route was taken, or no route "
            "when the expected route is 'none'."
        ),
    ),
    "trajectory_tool_args_match": MetricImplementation(
        metric_id="trajectory_tool_args_match",
        family="trace",
        implementation_id="core:trajectory_tool_args_match",
        version=1,
        summary="A tool was called with the expected argument subset.",
    ),
    "trajectory_tool_sequence": MetricImplementation(
        metric_id="trajectory_tool_sequence",
        family="trace",
        implementation_id="core:trajectory_tool_sequence",
        version=1,
        summary="Expected tools appeared in order.",
    ),
    "trajectory_step_count": MetricImplementation(
        metric_id="trajectory_step_count",
        family="trace",
        implementation_id="core:trajectory_step_count",
        version=1,
        summary="Tool-call count fell within bounds.",
    ),
    "trajectory_tool_call_f1": MetricImplementation(
        metric_id="trajectory_tool_call_f1",
        family="trace",
        implementation_id="core:trajectory_tool_call_f1",
        version=1,
        summary="Set-level F1 over tool names, ignoring order.",
    ),
    # ------------------------------------------------------------------
    # Retrieval. Counted from document ids, never inferred by a model.
    # ------------------------------------------------------------------
    "retrieval_recall_at_k": MetricImplementation(
        metric_id="retrieval_recall_at_k",
        family="retrieval",
        implementation_id="core:recall_at_k",
        version=1,
        summary="Share of relevant documents present in the top k.",
        requires_reference=True,
        reference_variable="relevant_documents",
    ),
    "retrieval_precision_at_k": MetricImplementation(
        metric_id="retrieval_precision_at_k",
        family="retrieval",
        implementation_id="core:precision_at_k",
        version=1,
        summary="Share of the top k results that are relevant.",
        requires_reference=True,
        reference_variable="relevant_documents",
    ),
    "retrieval_hit_at_k": MetricImplementation(
        metric_id="retrieval_hit_at_k",
        family="retrieval",
        implementation_id="core:hit_at_k",
        version=1,
        summary="At least one relevant document in the top k.",
        requires_reference=True,
        reference_variable="relevant_documents",
    ),
    "retrieval_mrr": MetricImplementation(
        metric_id="retrieval_mrr",
        family="retrieval",
        implementation_id="core:mean_reciprocal_rank",
        version=1,
        summary="Reciprocal rank of the first relevant document.",
        requires_reference=True,
        reference_variable="relevant_documents",
    ),
    "retrieval_ndcg": MetricImplementation(
        metric_id="retrieval_ndcg",
        family="retrieval",
        implementation_id="core:ndcg",
        version=1,
        summary="Normalized discounted cumulative gain over graded labels.",
        requires_reference=True,
        reference_variable="relevance_labels",
    ),
    "retrieval_average_precision": MetricImplementation(
        metric_id="retrieval_average_precision",
        family="retrieval",
        implementation_id="core:average_precision",
        version=1,
        summary="Precision averaged at each relevant hit.",
        requires_reference=True,
        reference_variable="relevant_documents",
    ),
    "retrieval_unauthorized_rate": MetricImplementation(
        metric_id="retrieval_unauthorized_rate",
        family="retrieval",
        implementation_id="core:unauthorized_document_rate",
        version=1,
        summary=(
            "Share of results the requester was not authorized to see. A "
            "tenant-isolation check; belongs on a hard-fail gate."
        ),
        requires_reference=True,
        reference_variable="authorized_documents",
    ),
    "retrieval_citation_coverage": MetricImplementation(
        metric_id="retrieval_citation_coverage",
        family="retrieval",
        implementation_id="core:citation_coverage",
        version=1,
        summary="Share of citations pointing at actually-retrieved documents.",
        requires_reference=True,
        reference_variable="retrieved_documents",
    ),
    "retrieval_duplicate_rate": MetricImplementation(
        metric_id="retrieval_duplicate_rate",
        family="retrieval",
        implementation_id="core:duplicate_document_rate",
        version=1,
        summary="One minus the fraction of duplicate occurrences in a captured ranking.",
    ),
    "retrieval_freshness": MetricImplementation(
        metric_id="retrieval_freshness",
        family="retrieval",
        implementation_id="core:document_freshness",
        version=1,
        summary="Share of distinct retrieved documents within a pinned age limit.",
        requires_reference=True,
        reference_variable="document_dates",
    ),
    # ------------------------------------------------------------------
    # Structural. Exact, cheap, and not arguable.
    # ------------------------------------------------------------------
    "text_equals": MetricImplementation(
        metric_id="text_equals",
        family="deterministic_structural",
        implementation_id="core:text_equals",
        version=1,
        summary="Exact, case-sensitive equality of the output text and reference.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "text_contains": MetricImplementation(
        metric_id="text_contains",
        family="deterministic_structural",
        implementation_id="core:text_contains",
        version=1,
        summary="Output text contains the nonempty reference as a literal substring.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "text_field_equals": MetricImplementation(
        metric_id="text_field_equals",
        family="deterministic_structural",
        implementation_id="core:text_field_equals",
        version=1,
        summary="A selected output field exactly equals the text reference.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "text_field_contains": MetricImplementation(
        metric_id="text_field_contains",
        family="deterministic_structural",
        implementation_id="core:text_field_contains",
        version=1,
        summary="A selected output field contains the literal text reference.",
        requires_reference=True,
        reference_variable="expected",
    ),
    "json_valid": MetricImplementation(
        metric_id="json_valid",
        family="deterministic_structural",
        implementation_id="core:is_valid_json",
        version=1,
        summary="Output parses as JSON.",
    ),
    "json_path_equals": MetricImplementation(
        metric_id="json_path_equals",
        family="deterministic_structural",
        implementation_id="core:json_path_equals",
        version=1,
        summary="One dotted JSON path equals an expected value.",
        requires_reference=True,
        reference_variable="expected_value",
    ),
    "json_has_keys": MetricImplementation(
        metric_id="json_has_keys",
        family="deterministic_structural",
        implementation_id="core:has_keys",
        version=1,
        summary="Output object contains every required key.",
    ),
    "numeric_within": MetricImplementation(
        metric_id="numeric_within",
        family="deterministic_structural",
        implementation_id="core:numeric_within",
        version=1,
        summary="A numeric output or field falls within bounds.",
    ),
    "temporal_within": MetricImplementation(
        metric_id="temporal_within",
        family="deterministic_structural",
        implementation_id="core:temporal_within",
        version=1,
        summary="A date or offset-aware timestamp falls within inclusive bounds.",
    ),
    "label_one_of": MetricImplementation(
        metric_id="label_one_of",
        family="deterministic_structural",
        implementation_id="core:one_of",
        version=1,
        summary="Output belongs to a closed label set. The classifier gate.",
    ),
    "contains_all": MetricImplementation(
        metric_id="contains_all",
        family="deterministic_structural",
        implementation_id="core:contains_all",
        version=1,
        summary="Every required substring is present.",
    ),
    "contains_any": MetricImplementation(
        metric_id="contains_any",
        family="deterministic_structural",
        implementation_id="core:contains_any",
        version=1,
        summary="At least one required substring is present.",
    ),
    "set_equals": MetricImplementation(
        metric_id="set_equals",
        family="deterministic_structural",
        implementation_id="core:set_equals",
        version=1,
        summary="Output collection matches an expected set exactly.",
        requires_reference=True,
        reference_variable="expected_set",
    ),
    "is_subset_of": MetricImplementation(
        metric_id="is_subset_of",
        family="deterministic_structural",
        implementation_id="core:is_subset_of",
        version=1,
        summary="Output collection introduces nothing outside an allowlist.",
    ),
}


# Metrics named in contracts or documentation with no implementation. Requesting
# one raises with an actionable message rather than silently resolving to
# something else. Everything that was listed here in Wave 0 is now implemented
# in this package; the mechanism stays for the next metric someone names before
# building.
KNOWN_UNIMPLEMENTED_METRICS: dict[str, str] = {
    "bertscore": (
        "BERTScore needs a contextual embedding model. Register a "
        "'core:bertscore' implementation with its model pin before use."
    ),
    "nli_entailment": (
        "NLI entailment needs an entailment model. Register a "
        "'core:nli_entailment' implementation with its model pin before use."
    ),
    "cross_encoder_relevance": (
        "Cross-encoder relevance needs a reranker model. Register a "
        "'core:cross_encoder_relevance' implementation with its model pin "
        "before use."
    ),
}


def resolve_metric(metric_id: str) -> MetricImplementation:
    """Return the implementation for ``metric_id`` or explain why there is none."""
    implementation = METRIC_IMPLEMENTATIONS.get(metric_id)
    if implementation is not None:
        return implementation
    reason = KNOWN_UNIMPLEMENTED_METRICS.get(metric_id)
    if reason:
        raise UnsupportedMetricError(
            f"Metric {metric_id!r} is not implemented. {reason}"
        )
    raise UnsupportedMetricError(
        f"Metric {metric_id!r} is not registered in METRIC_IMPLEMENTATIONS"
    )


__all__ = (
    "KNOWN_UNIMPLEMENTED_METRICS",
    "METRIC_IMPLEMENTATIONS",
    "MetricFamily",
    "MetricImplementation",
    "UnsupportedMetricError",
    "resolve_metric",
)
