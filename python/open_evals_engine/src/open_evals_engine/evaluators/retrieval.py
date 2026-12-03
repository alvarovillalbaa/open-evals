"""Ranked-retrieval metrics computed from document ids and relevance labels.

Retrieval quality is a measurement, not a judgement. When the relevant document
ids are known, asking a model whether the retrieval "looks good" is slower,
costlier, non-deterministic, and less accurate than counting. Model-graded
context faithfulness and answer relevance remain useful for the *generation*
half; these metrics own the *retrieval* half.

Order matters throughout: ``retrieved`` is the ranked result list, best first.
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from datetime import date
from sys import float_info


class RetrievalError(ValueError):
    """Retrieval evidence is missing or malformed."""


def _document_ids(value: object, field: str) -> Sequence[str]:
    if not isinstance(value, (list, tuple)) or any(
        not isinstance(document, str) or not document.strip() for document in value
    ):
        raise RetrievalError(
            f"Provide a captured list of nonempty {field} document IDs"
        )
    return value


def _cutoff(retrieved: Sequence[str], k: int | None) -> int:
    if k is not None and (type(k) is not int or k < 1):
        raise RetrievalError("k must be a positive integer")
    return len(retrieved) if k is None else k


def _validate(retrieved: Sequence[str], k: int | None) -> int:
    _document_ids(retrieved, "retrieved")
    if len(set(retrieved)) != len(retrieved):
        # Duplicates inflate precision@k and silently distort every rank metric.
        raise RetrievalError("Retrieved ids contain duplicates")
    return _cutoff(retrieved, k)


def recall_at_k(
    retrieved: Sequence[str], relevant: Sequence[str], *, k: int | None = None
) -> float:
    """Share of relevant documents that appear in the top ``k``."""
    cutoff = _validate(retrieved, k)
    relevant_set = set(_document_ids(relevant, "relevant"))
    if not relevant_set:
        # No relevant document exists, so nothing could be missed.
        return 1.0
    hits = len(relevant_set & set(retrieved[:cutoff]))
    return hits / len(relevant_set)


def precision_at_k(
    retrieved: Sequence[str], relevant: Sequence[str], *, k: int | None = None
) -> float:
    """Share of the top ``k`` results that are relevant."""
    cutoff = _validate(retrieved, k)
    relevant_set = set(_document_ids(relevant, "relevant"))
    window = retrieved[:cutoff]
    if not window:
        return 0.0
    return len(relevant_set & set(window)) / len(window)


def hit_at_k(
    retrieved: Sequence[str], relevant: Sequence[str], *, k: int | None = None
) -> float:
    """1.0 when at least one relevant document is in the top ``k``."""
    cutoff = _validate(retrieved, k)
    return (
        1.0
        if set(_document_ids(relevant, "relevant")) & set(retrieved[:cutoff])
        else 0.0
    )


def mean_reciprocal_rank(
    retrieved: Sequence[str], relevant: Sequence[str], *, k: int | None = None
) -> float:
    """Reciprocal rank of the first relevant document.

    Rewards putting *a* correct answer first. Blind to everything after it, so
    pair it with recall when completeness matters.
    """
    cutoff = _validate(retrieved, k)
    relevant_set = set(_document_ids(relevant, "relevant"))
    for rank, document in enumerate(retrieved[:cutoff], start=1):
        if document in relevant_set:
            return 1.0 / rank
    return 0.0


def average_precision(
    retrieved: Sequence[str], relevant: Sequence[str], *, k: int | None = None
) -> float:
    """Precision averaged at each relevant hit; the per-query term of MAP."""
    cutoff = _validate(retrieved, k)
    relevant_set = set(_document_ids(relevant, "relevant"))
    if not relevant_set:
        return 1.0
    if cutoff == 0:
        return 0.0
    hits = 0
    total = 0.0
    for rank, document in enumerate(retrieved[:cutoff], start=1):
        if document in relevant_set:
            hits += 1
            total += hits / rank
    return total / min(len(relevant_set), cutoff)


def normalized_discounted_cumulative_gain(
    retrieved: Sequence[str],
    relevance: Mapping[str, float] | Sequence[str],
    *,
    k: int | None = None,
) -> float:
    """nDCG with logarithmic position discount.

    ``relevance`` may be graded (id -> gain) or a plain list of relevant ids,
    which is treated as gain 1.0. Graded labels are what make nDCG worth its
    extra complexity over MRR.
    """
    cutoff = _validate(retrieved, k)
    if isinstance(relevance, Mapping):
        _document_ids(tuple(relevance), "relevant")
        if any(
            type(gain) not in (int, float) or not 0 <= gain <= float_info.max
            for gain in relevance.values()
        ):
            raise RetrievalError("Relevance gains must be finite nonnegative numbers")
        gains = dict(relevance)
    else:
        gains = {document: 1.0 for document in _document_ids(relevance, "relevant")}
    if not gains:
        return 1.0

    def dcg(gains: Sequence[float]) -> float:
        return sum(gain / math.log2(rank + 1) for rank, gain in enumerate(gains, 1))

    actual = dcg([float(gains.get(doc, 0.0)) for doc in retrieved[:cutoff]])
    ideal = dcg(sorted((float(g) for g in gains.values()), reverse=True)[:cutoff])
    if not math.isfinite(ideal):
        raise RetrievalError("Relevance gains exceed the finite score range")
    if ideal == 0:
        return 0.0
    return actual / ideal


def unauthorized_document_rate(
    retrieved: Sequence[str], authorized: Sequence[str]
) -> float:
    """Share of results the requester was never allowed to see.

    A tenant-isolation check, not a quality one. Any value above zero is a
    privacy incident regardless of how good the answer was, so this belongs on a
    hard-fail gate rather than in a weighted average.
    """
    _document_ids(retrieved, "retrieved")
    authorized_set = set(_document_ids(authorized, "authorized"))
    if not retrieved:
        return 0.0
    leaked = [doc for doc in retrieved if doc not in authorized_set]
    return len(leaked) / len(retrieved)


def citation_coverage(cited: Sequence[str], retrieved: Sequence[str]) -> float:
    """Share of citations that point at something actually retrieved.

    Below 1.0 means the answer cited a source the retrieval never returned --
    a fabricated citation.
    """
    _document_ids(cited, "cited")
    retrieved_set = set(_document_ids(retrieved, "retrieved"))
    if not cited:
        return 0.0
    return len([doc for doc in cited if doc in retrieved_set]) / len(cited)


def _captured_documents(retrieved: Sequence[str], k: int | None) -> Sequence[str]:
    _document_ids(retrieved, "retrieved")
    return retrieved[: _cutoff(retrieved, k)]


def duplicate_document_rate(retrieved: Sequence[str], *, k: int | None = None) -> float:
    """Fraction of returned occurrences beyond the first occurrence of each ID."""
    window = _captured_documents(retrieved, k)
    return (len(window) - len(set(window))) / len(window) if window else 0.0


def _document_date(value: object) -> date:
    try:
        if isinstance(value, str):
            parsed = date.fromisoformat(value)
            if parsed.isoformat() == value:
                return parsed
    except ValueError:
        pass
    raise RetrievalError("Freshness dates must use YYYY-MM-DD")


def document_freshness(
    retrieved: Sequence[str],
    document_dates: Mapping[str, str],
    *,
    as_of: str,
    max_age_days: int,
    k: int | None = None,
) -> float:
    """Share of distinct returned documents within a pinned age limit."""
    documents = set(_captured_documents(retrieved, k))
    if not isinstance(document_dates, Mapping):
        raise RetrievalError("Provide reviewed dates keyed by document ID")
    if type(max_age_days) is not int or max_age_days < 0:
        raise RetrievalError("max_age_days must be a nonnegative integer")
    cutoff = _document_date(as_of)
    if not documents <= document_dates.keys():
        raise RetrievalError("A retrieved document has no reviewed date")
    ages = [(cutoff - _document_date(document_dates[item])).days for item in documents]
    if any(age < 0 for age in ages):
        raise RetrievalError("A reviewed document date is after as_of")
    return sum(age <= max_age_days for age in ages) / len(ages) if ages else 0.0


__all__ = (
    "RetrievalError",
    "average_precision",
    "citation_coverage",
    "document_freshness",
    "duplicate_document_rate",
    "hit_at_k",
    "mean_reciprocal_rank",
    "normalized_discounted_cumulative_gain",
    "precision_at_k",
    "recall_at_k",
    "unauthorized_document_rate",
)
