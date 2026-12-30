"""Project evaluation gates into evidence for reviewable prompt proposals."""

from __future__ import annotations

import json
from typing import Any

from open_evals_engine.artifacts import ArtifactError, _fingerprint, verify_record
from open_evals_engine.promptfoo import verify_promptfoo


def project_improvement_evidence(
    *,
    target_slug: str,
    row_gates: list[dict[str, Any]],
    evaluator_gates: list[dict[str, Any]],
) -> dict[str, Any]:
    """Summarize authorized gate records without attaching case content."""
    scores = [
        float(item["weighted_score"])
        for item in row_gates
        if isinstance(item, dict) and item.get("weighted_score") is not None
    ]
    if not scores:
        raise ArtifactError("Evaluation result has no scored rows")
    return {
        "target_slug": target_slug,
        "average_score": sum(scores) / len(scores),
        "passed_rows": sum(
            1 for item in row_gates if isinstance(item, dict) and item.get("passed")
        ),
        "row_count": len(row_gates),
        "low_rows": sorted(
            (
                {
                    "row_id": str(item.get("row_id") or ""),
                    "score": item.get("weighted_score"),
                    "critical_failures": item.get("critical_failures") or [],
                }
                for item in row_gates
                if isinstance(item, dict) and not item.get("passed")
            ),
            key=lambda item: float(item["score"] or 0),
        )[:10],
        "evaluator_gates": [
            {
                key: item.get(key)
                for key in ("name", "score", "final_decision", "failure_type")
            }
            for item in evaluator_gates
            if isinstance(item, dict)
        ],
    }


def render_improvement_prompt(evidence: dict[str, Any]) -> str:
    """Render the aggregate evidence for a human-reviewed model proposal."""
    # Projected field order is stable, including when evidence is read from JSON.
    gates = [
        {key: gate[key] for key in ("name", "score", "final_decision", "failure_type")}
        for gate in evidence["evaluator_gates"]
    ]
    rows = [
        {key: row[key] for key in ("row_id", "score", "critical_failures")}
        for row in evidence["low_rows"]
    ]
    return f"""Analyse the sealed evaluation evidence for '{evidence["target_slug"]}' and propose 3-5 precise instruction improvements for human review.

Average score: {evidence["average_score"]:.2f}
Passed rows: {evidence["passed_rows"]}/{evidence["row_count"]}
Evaluator gates: {json.dumps(gates, ensure_ascii=False)}
Lowest failing rows: {json.dumps(rows, ensure_ascii=False)}

For each proposal, identify the measured weakness, explain the likely instruction gap, and provide exact replacement wording. Do not claim to apply any change."""


def prepare_improvement_evidence(source: Any) -> dict[str, Any]:
    """Replay a complete native run or pinned Promptfoo import before projection."""
    if isinstance(source, dict) and "report" in source:
        verified = verify_promptfoo(source)
        record = source["report"]
    else:
        verified = verify_record(source)
        record = source
    if (
        record["unusable_metrics"]
        or record["uncovered_rows"]
        or record.get("unexecuted_row_ids")
        or (record.get("batch_progress") or {}).get("stop_reason")
    ):
        raise ArtifactError("improvement_requires_complete_scored_evidence")
    gates = record["gates"]
    evidence = project_improvement_evidence(
        target_slug=record["plan"]["eval_set"],
        row_gates=gates["rows"]["rows"],
        evaluator_gates=gates["evaluators"],
    )
    result = {
        "schema": "open-evals-improvement-evidence-v1",
        "source_run_fingerprint": verified["fingerprint"],
        "evidence": evidence,
    }
    return {**result, "fingerprint": _fingerprint(result)}
