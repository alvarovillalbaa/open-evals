"""Review paired evaluator verdicts without exporting the evaluated content."""

from __future__ import annotations

from typing import Any

from ..artifacts import ArtifactError
from .flips import ComparisonKey, Measurement, build_flip_matrix
from .release import (
    SOURCE_COMPARE_BYTES,
    _digest,
    _exact,
    compare_release_sources,
)

MATRIX_REVIEW_BYTES = SOURCE_COMPARE_BYTES + 256
PAGE_LIMIT = 200
REGRESSION_FILTERS = ("regressions", "critical_regressions")


def _observations(record: dict) -> dict[ComparisonKey, dict]:
    rows = record["gates"]["rows"]
    cells = {}
    for row in (*rows["rows"], *rows["inconclusive_rows"]):
        for verdict in row["evaluator_decisions"]:
            key = ComparisonKey(row["row_id"], verdict["evaluator_name"])
            cells[key] = {"score": verdict["score"], "passed": verdict["passed"]}
        for verdict in row["inconclusive_evaluators"]:
            key = ComparisonKey(row["row_id"], verdict["evaluator_name"])
            cells[key] = {"score": None, "passed": None, "outcome": verdict["outcome"]}
    return cells


def review_release_matrix(value: Any) -> dict:
    """Replay a native release pair and page through its scored evaluator cells."""
    request = _exact(value, {"plan", "sources", "page"})
    page = request["page"]
    if isinstance(page, dict) and "filter" in page:
        page = _exact(page, {"offset", "limit", "filter"})
        if page["filter"] not in REGRESSION_FILTERS:
            raise ArtifactError("invalid_release_matrix_filter")
    else:
        page = _exact(page, {"offset", "limit"})
    filter_name = page.get("filter")
    offset, limit = page["offset"], page["limit"]
    if (
        type(offset) is not int
        or offset < 0
        or type(limit) is not int
        or not 1 <= limit <= PAGE_LIMIT
    ):
        raise ArtifactError("invalid_release_matrix_page")
    plan = request["plan"]
    if not isinstance(plan, dict) or any(
        not isinstance(plan.get(side), dict) or plan[side].get("kind") != "engine"
        for side in ("baseline", "candidate")
    ):
        raise ArtifactError("release_matrix_requires_engine_sources")
    sources = request["sources"]
    comparison = compare_release_sources({"plan": plan, "sources": sources})
    before = _observations(sources["baseline"])
    after = _observations(sources["candidate"])
    critical = {
        item["name"]
        for item in sources["baseline"]["plan"]["evaluators"]
        if item.get("critical")
    }

    def measurements(cells: dict[ComparisonKey, dict]):
        return (
            Measurement(
                key, cell["passed"], cell["score"], key.evaluator_name in critical
            )
            for key, cell in cells.items()
        )

    matrix = build_flip_matrix(measurements(before), measurements(after))
    transitions = {flip.key: flip.kind for flip in matrix.flips}
    keys = sorted(before.keys() | after.keys(), key=ComparisonKey.as_tuple)
    matching_keys = keys
    if filter_name is not None:
        matching_keys = [
            key
            for key in keys
            if transitions.get(key) == "regression"
            and (filter_name == "regressions" or key.evaluator_name in critical)
        ]
    if offset > len(matching_keys):
        raise ArtifactError("release_matrix_offset_out_of_range")
    cells = []
    for key in matching_keys[offset : offset + limit]:
        baseline, candidate = before.get(key), after.get(key)
        if baseline is None:
            transition = "candidate_only"
        elif candidate is None:
            transition = "baseline_only"
        else:
            transition = transitions.get(key, "inconclusive")
        cells.append(
            {
                "row_id": key.row_id,
                "evaluator": key.evaluator_name,
                "critical": key.evaluator_name in critical,
                "transition": transition,
                "baseline": baseline,
                "candidate": candidate,
            }
        )
    report = {
        "schema": "open-evals-release-matrix-review-v1",
        "comparison_fingerprint": comparison["fingerprint"],
        "plan_fingerprint": comparison["plan_fingerprint"],
        "decision": comparison["decision"],
        "counts": {
            "stable_pass": matrix.stable_pass,
            "regression": matrix.regression,
            "improvement": matrix.improvement,
            "persistent_failure": matrix.persistent_failure,
            "critical_regressions": matrix.critical_regressions,
            "baseline_only": len(matrix.unpaired_baseline),
            "candidate_only": len(matrix.unpaired_candidate),
            "inconclusive": len(matrix.indeterminate),
        },
        "total_cells": len(keys),
        "offset": offset,
        "limit": limit,
        "next_offset": (
            offset + len(cells) if offset + len(cells) < len(matching_keys) else None
        ),
        "cells": cells,
    }
    if filter_name is not None:
        report.update(
            schema="open-evals-release-matrix-review-v2",
            filter=filter_name,
            matched_cells=len(matching_keys),
        )
    return {**report, "fingerprint": _digest(report)}
