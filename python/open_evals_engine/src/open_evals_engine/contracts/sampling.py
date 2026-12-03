"""Deterministic sampling helpers for immutable evaluation manifests."""

from __future__ import annotations

import hashlib
from collections import defaultdict
from collections.abc import Callable
from typing import Any


def sample_rank(item: Any, *, seed: str) -> str:
    """Return the stable rank used by seeded sampling."""
    return hashlib.sha256(f"{seed}:{item}".encode()).hexdigest()


def seeded_sample(items: list[Any], *, limit: int, seed: str) -> list[Any]:
    """Return a reproducible subset independent of input ordering."""

    ranked = sorted(
        items,
        key=lambda item: sample_rank(item, seed=seed),
    )
    if limit <= 0 or len(ranked) <= limit:
        return ranked
    return ranked[:limit]


def stratified_sample(
    items: list[Any],
    *,
    limit: int,
    seed: str,
    stratum: Callable[[Any], str],
    priority_strata: frozenset[str] = frozenset({"failed", "low_confidence"}),
    priority_fraction: float = 0.25,
) -> list[Any]:
    """Select deterministic strata with a bounded failure/low-confidence oversample."""

    if limit <= 0 or len(items) <= limit:
        return seeded_sample(items, limit=limit, seed=seed)
    grouped: dict[str, list[Any]] = defaultdict(list)
    for item in items:
        grouped[str(stratum(item) or "default")].append(item)

    priority = [
        item for key in sorted(priority_strata) for item in grouped.pop(key, ())
    ]
    priority_limit = min(len(priority), max(0, int(limit * priority_fraction)))
    selected = seeded_sample(priority, limit=priority_limit, seed=f"{seed}:priority")

    remaining = limit - len(selected)
    ordinary_groups = sorted(grouped.items())
    while remaining > 0 and ordinary_groups:
        progress = False
        for key, values in ordinary_groups:
            available = [item for item in values if item not in selected]
            if not available:
                continue
            selected.extend(
                seeded_sample(available, limit=1, seed=f"{seed}:{key}:{remaining}")
            )
            remaining -= 1
            progress = True
            if remaining == 0:
                break
        if not progress:
            break
    if remaining:
        unselected = [item for item in items if item not in selected]
        selected.extend(
            seeded_sample(unselected, limit=remaining, seed=f"{seed}:remainder")
        )
    return selected


__all__ = ("sample_rank", "seeded_sample", "stratified_sample")
