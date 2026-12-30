"""Provider-independent agreement and adjudication for two primary reviewers."""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Context, Decimal, localcontext


@dataclass(frozen=True)
class HumanJudgment:
    pk: str
    role: str
    outcome_key: str
    normalized_score: Decimal
    critical_failure: bool


def consensus(judgments: list[HumanJudgment], threshold: Decimal):
    """Resolve the Clous two-review protocol from validated judgments."""
    primary = [judgment for judgment in judgments if judgment.role == "primary"]
    adjudication = [
        judgment for judgment in judgments if judgment.role == "adjudication"
    ]
    if len(primary) != 2:
        return None
    with localcontext(Context(prec=28)):
        delta = abs(primary[0].normalized_score - primary[1].normalized_score)
        agree = (
            primary[0].outcome_key == primary[1].outcome_key
            and primary[0].critical_failure == primary[1].critical_failure
            and delta <= threshold
        )
        if not agree and not adjudication:
            return None
        chosen = primary if agree else [*primary, adjudication[0]]
        score = (
            (sum(row.normalized_score for row in primary) / 2).quantize(
                Decimal("0.0001")
            )
            if agree
            else adjudication[0].normalized_score
        )
        selected = primary[0] if agree else adjudication[0]
        return {
            "source_judgment_ids": [row.pk for row in chosen],
            "outcome_key": selected.outcome_key,
            "critical_failure": selected.critical_failure,
            "normalized_score": score,
            "agreement_score": Decimal(1) - delta,
        }
