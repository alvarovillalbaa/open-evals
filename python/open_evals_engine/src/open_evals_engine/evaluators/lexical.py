"""Lexical overlap metrics: how much wording two texts share.

This family exists because ``semantic_rouge_l`` once compiled to an embedding
similarity assertion, so a ROUGE-L threshold gated a number that was never a
ROUGE-L score. Lexical overlap and semantic similarity answer different
questions and routinely disagree -- "the mat was sat on by a cat" is a near-
paraphrase of "the cat sat on the mat" but shares little word order -- so one
can never stand in for the other.

Every function here is deterministic, dependency-free, and paired with a
characterization test that pins it to known values.

Tokenization is deliberately simple and explicit: lowercase, then split on
runs of non-alphanumeric characters. Metrics are only comparable across runs
when tokenization is fixed, so it is defined here rather than left to a caller.
"""

from __future__ import annotations

import math
import re
from collections import Counter
from dataclasses import dataclass

_TOKEN_RE = re.compile(r"[^\w]+", re.UNICODE)


def tokenize(text: str) -> tuple[str, ...]:
    """Lowercase and split on non-word runs."""
    if not text:
        return ()
    return tuple(token for token in _TOKEN_RE.split(text.lower()) if token)


@dataclass(frozen=True)
class OverlapScore:
    """Precision, recall and F1 for one overlap measurement.

    All three are reported because a single F1 hides which side is failing: a
    verbose output and a truncated one both lose F1, for opposite reasons.
    """

    precision: float
    recall: float
    f1: float

    @property
    def value(self) -> float:
        return self.f1


def _f1(precision: float, recall: float) -> float:
    if precision + recall == 0:
        return 0.0
    return 2 * precision * recall / (precision + recall)


# --------------------------------------------------------------------------
# Edit distance
# --------------------------------------------------------------------------


def levenshtein_distance(left: str, right: str) -> int:
    """Minimum single-character insertions, deletions and substitutions."""
    if left == right:
        return 0
    if not left:
        return len(right)
    if not right:
        return len(left)

    # Two-row dynamic programming: O(min) memory rather than the full matrix.
    if len(left) < len(right):
        left, right = right, left
    previous = list(range(len(right) + 1))
    for i, left_char in enumerate(left, start=1):
        current = [i]
        for j, right_char in enumerate(right, start=1):
            current.append(
                min(
                    previous[j] + 1,  # deletion
                    current[j - 1] + 1,  # insertion
                    previous[j - 1] + (left_char != right_char),  # substitution
                )
            )
        previous = current
    return previous[-1]


def normalized_edit_similarity(left: str, right: str) -> float:
    """Edit distance rescaled to 1.0 (identical) .. 0.0 (wholly different)."""
    if not left and not right:
        return 1.0
    longest = max(len(left), len(right))
    return 1.0 - (levenshtein_distance(left, right) / longest)


# --------------------------------------------------------------------------
# Jaro / Jaro-Winkler
# --------------------------------------------------------------------------


def _jaro_matches(
    left: str,
    right: str,
    window: int,
) -> tuple[list[bool], list[bool], int]:
    left_matched = [False] * len(left)
    right_matched = [False] * len(right)
    matches = 0
    for index, char in enumerate(left):
        start = max(0, index - window)
        end = min(index + window + 1, len(right))
        for candidate in range(start, end):
            if right_matched[candidate] or right[candidate] != char:
                continue
            left_matched[index] = right_matched[candidate] = True
            matches += 1
            break
    return left_matched, right_matched, matches


def _jaro_transpositions(
    left: str,
    right: str,
    left_matched: list[bool],
    right_matched: list[bool],
) -> int:
    transpositions = 0
    right_index = 0
    for left_index, matched in enumerate(left_matched):
        if not matched:
            continue
        while not right_matched[right_index]:
            right_index += 1
        if left[left_index] != right[right_index]:
            transpositions += 1
        right_index += 1
    return transpositions // 2


def jaro_similarity(left: str, right: str) -> float:
    """Jaro similarity: matches within a sliding window, minus transpositions."""
    if left == right:
        return 1.0
    if not left or not right:
        return 0.0

    window = max(len(left), len(right)) // 2 - 1
    window = max(window, 0)

    left_matched, right_matched, matches = _jaro_matches(left, right, window)
    if matches == 0:
        return 0.0

    transpositions = _jaro_transpositions(
        left,
        right,
        left_matched,
        right_matched,
    )

    return (
        matches / len(left)
        + matches / len(right)
        + (matches - transpositions) / matches
    ) / 3


def jaro_winkler_similarity(
    left: str, right: str, *, prefix_weight: float = 0.1
) -> float:
    """Jaro, boosted for shared leading characters (capped at four)."""
    jaro = jaro_similarity(left, right)
    prefix = 0
    for left_char, right_char in zip(left, right):
        if left_char != right_char:
            break
        prefix += 1
        if prefix == 4:
            break
    return jaro + prefix * prefix_weight * (1 - jaro)


# --------------------------------------------------------------------------
# Token-set fuzzy ratios
# --------------------------------------------------------------------------


def token_sort_ratio(left: str, right: str) -> float:
    """Edit similarity after sorting tokens: order-insensitive, count-sensitive."""
    return normalized_edit_similarity(
        " ".join(sorted(tokenize(left))), " ".join(sorted(tokenize(right)))
    )


def token_set_ratio(left: str, right: str) -> float:
    """Edit similarity over deduplicated sorted tokens.

    Insensitive to both order and repetition, so it stays high when one side
    merely repeats itself.
    """
    return normalized_edit_similarity(
        " ".join(sorted(set(tokenize(left)))),
        " ".join(sorted(set(tokenize(right)))),
    )


# --------------------------------------------------------------------------
# ROUGE
# --------------------------------------------------------------------------


def _ngrams(tokens: tuple[str, ...], n: int) -> Counter[tuple[str, ...]]:
    if n <= 0:
        raise ValueError("n must be positive")
    return Counter(tuple(tokens[i : i + n]) for i in range(len(tokens) - n + 1))


def rouge_n(candidate: str, reference: str, *, n: int = 1) -> OverlapScore:
    """Overlapping n-grams between candidate and reference.

    Recall is the ROUGE family's headline number (how much of the reference the
    candidate covered); precision and F1 are reported alongside it.
    """
    candidate_grams = _ngrams(tokenize(candidate), n)
    reference_grams = _ngrams(tokenize(reference), n)
    if not candidate_grams or not reference_grams:
        return OverlapScore(0.0, 0.0, 0.0)

    overlap = sum((candidate_grams & reference_grams).values())
    precision = overlap / sum(candidate_grams.values())
    recall = overlap / sum(reference_grams.values())
    return OverlapScore(precision, recall, _f1(precision, recall))


def longest_common_subsequence_length(
    left: tuple[str, ...], right: tuple[str, ...]
) -> int:
    """Length of the longest common subsequence (not substring).

    Subsequence, so the shared tokens need not be adjacent -- that is what makes
    ROUGE-L tolerant of insertions while still sensitive to order.
    """
    if not left or not right:
        return 0
    previous = [0] * (len(right) + 1)
    for left_token in left:
        current = [0]
        for j, right_token in enumerate(right, start=1):
            if left_token == right_token:
                current.append(previous[j - 1] + 1)
            else:
                current.append(max(previous[j], current[j - 1]))
        previous = current
    return previous[-1]


def rouge_l(candidate: str, reference: str) -> OverlapScore:
    """Longest-common-subsequence overlap. The real ROUGE-L.

    F1 is reported (beta = 1), matching Google's ``rouge-score`` and what people
    generally mean by "ROUGE-L". The original paper's F_lcs uses beta = P/R,
    which is recall-dominant; precision and recall are exposed separately so a
    caller who needs that weighting can compute it rather than be surprised by
    it.
    """
    candidate_tokens = tokenize(candidate)
    reference_tokens = tokenize(reference)
    if not candidate_tokens or not reference_tokens:
        return OverlapScore(0.0, 0.0, 0.0)

    lcs = longest_common_subsequence_length(candidate_tokens, reference_tokens)
    precision = lcs / len(candidate_tokens)
    recall = lcs / len(reference_tokens)
    return OverlapScore(precision, recall, _f1(precision, recall))


# --------------------------------------------------------------------------
# BLEU / chrF
# --------------------------------------------------------------------------


def bleu(candidate: str, reference: str, *, max_n: int = 4) -> float:
    """Sentence-level BLEU with clipped n-gram precision and brevity penalty.

    Uses add-one smoothing on higher-order n-grams. Unsmoothed sentence BLEU
    collapses to zero whenever any order has no match, which is common on short
    strings and makes the metric useless as a per-row gate.
    """
    candidate_tokens = tokenize(candidate)
    reference_tokens = tokenize(reference)
    if not candidate_tokens or not reference_tokens:
        return 0.0

    log_precisions = []
    for n in range(1, max_n + 1):
        candidate_grams = _ngrams(candidate_tokens, n)
        if not candidate_grams:
            continue
        reference_grams = _ngrams(reference_tokens, n)
        overlap = sum((candidate_grams & reference_grams).values())
        total = sum(candidate_grams.values())
        if n > 1:  # smoothing
            overlap += 1
            total += 1
        if overlap == 0:
            return 0.0
        log_precisions.append(math.log(overlap / total))
    if not log_precisions:
        return 0.0

    brevity = 1.0
    if len(candidate_tokens) < len(reference_tokens):
        brevity = math.exp(1 - len(reference_tokens) / len(candidate_tokens))
    return brevity * math.exp(sum(log_precisions) / len(log_precisions))


def chrf(candidate: str, reference: str, *, max_n: int = 6, beta: float = 2.0) -> float:
    """Character n-gram F-score, recall-weighted by ``beta``.

    Character-level, so it degrades gracefully on morphology and typos where
    word-level metrics fall off a cliff.
    """
    candidate_text = " ".join(tokenize(candidate))
    reference_text = " ".join(tokenize(reference))
    if not candidate_text or not reference_text:
        return 0.0

    precisions, recalls = [], []
    for n in range(1, max_n + 1):
        candidate_grams = Counter(
            candidate_text[i : i + n] for i in range(len(candidate_text) - n + 1)
        )
        reference_grams = Counter(
            reference_text[i : i + n] for i in range(len(reference_text) - n + 1)
        )
        if not candidate_grams or not reference_grams:
            continue
        overlap = sum((candidate_grams & reference_grams).values())
        precisions.append(overlap / sum(candidate_grams.values()))
        recalls.append(overlap / sum(reference_grams.values()))
    if not precisions:
        return 0.0

    precision = sum(precisions) / len(precisions)
    recall = sum(recalls) / len(recalls)
    if precision + recall == 0:
        return 0.0
    beta_squared = beta * beta
    return (1 + beta_squared) * precision * recall / (beta_squared * precision + recall)


__all__ = (
    "OverlapScore",
    "bleu",
    "chrf",
    "jaro_similarity",
    "jaro_winkler_similarity",
    "levenshtein_distance",
    "longest_common_subsequence_length",
    "normalized_edit_similarity",
    "rouge_l",
    "rouge_n",
    "token_set_ratio",
    "token_sort_ratio",
    "tokenize",
)
