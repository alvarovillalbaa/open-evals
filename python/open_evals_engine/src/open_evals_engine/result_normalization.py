"""Reconcile provider results with the sealed row and evaluator manifest."""

from __future__ import annotations

from typing import Any, Protocol

from .contracts import DatasetKind, MetricResult, MetricSpec, OutcomeClass
from .evaluators import resolve_metric
from .evidence import resolve_judge_view, sees_answer_key
from .promptfoo_results import extract_output_item_results, extract_output_item_row_id


class ResultNormalizationError(ValueError):
    """A provider result does not match the sealed execution manifest."""


class JudgePromptReceiptReader(Protocol):
    def __call__(
        self, assertion: dict[str, Any], *, view_fingerprint: str
    ) -> dict[str, Any] | None: ...


def derive_outcome(assertion: dict[str, Any]) -> OutcomeClass | None:
    """Classify why one assertion has (or lacks) a verdict about the target.

    ``None`` means nothing exceptional happened, so the row scores normally.
    A grader that raised is ``failed_verifier`` and a grader that returned no
    judgment at all is ``inconclusive_infrastructure``; neither is evidence
    that the target failed, so both leave the gate denominator.
    """

    properties = assertion.get("properties")
    properties = properties if isinstance(properties, dict) else {}
    grading = properties.get("grading")
    grading = grading if isinstance(grading, dict) else {}
    if str(properties.get("error") or grading.get("error") or "").strip():
        return "failed_verifier"
    passed = assertion.get("passed")
    if passed is True:
        return "passed"
    if passed is False:
        return "failed_task"
    if assertion.get("value") is None and assertion.get("score") is None:
        return "inconclusive_infrastructure"
    return None


def normalize_results(
    *,
    output_items: list[dict[str, Any]],
    expected_row_ids: tuple[str, ...],
    dataset_name: str,
    dataset_kind: DatasetKind,
    expected_evaluator_names: dict[str, tuple[str, ...]] | None = None,
    evaluators: tuple[MetricSpec, ...] = (),
    judge_receipt: JudgePromptReceiptReader | None = None,
) -> tuple[list[MetricResult], list[dict[str, Any]]]:
    """Validate the matrix and project metric and judge evidence for each row."""
    row_ids = [extract_output_item_row_id(item) for item in output_items]
    if any(row_id in (None, "") for row_id in row_ids):
        raise ResultNormalizationError("Provider output is missing a row_id")
    normalized_ids = [str(row_id) for row_id in row_ids]
    if len(normalized_ids) != len(set(normalized_ids)):
        raise ResultNormalizationError("Provider output contains duplicate row_ids")
    expected = set(expected_row_ids)
    if len(expected) != len(expected_row_ids) or set(normalized_ids) != expected:
        raise ResultNormalizationError(
            "Provider row_ids do not match the sealed manifest"
        )

    # Every stored row result carries the identity of the code that produced its
    # number, so a report can never attribute a score to a metric that did not
    # compute it, plus the fingerprint of the evidence its judge could see.
    metric_identity = {
        evaluator.name: resolve_metric(evaluator.metric_id) for evaluator in evaluators
    }
    judge_views = {
        evaluator.name: resolve_judge_view(evaluator.metadata)
        for evaluator in evaluators
    }

    item_results: list[MetricResult] = []
    rows: list[dict[str, Any]] = []
    by_id = dict(zip(normalized_ids, output_items, strict=True))
    for row_id in expected_row_ids:
        assertions = []
        raw_assertions = extract_output_item_results(by_id[row_id])
        assertion_names = [str(item.get("name") or "") for item in raw_assertions]
        if any(not name for name in assertion_names):
            raise ResultNormalizationError(
                "Provider assertion is missing its grader name"
            )
        if len(assertion_names) != len(set(assertion_names)):
            raise ResultNormalizationError("Provider output contains duplicate graders")
        if expected_evaluator_names is not None and set(assertion_names) != set(
            expected_evaluator_names.get(row_id, ())
        ):
            raise ResultNormalizationError(
                "Provider graders do not match the sealed evaluator manifest"
            )
        for name, assertion in zip(assertion_names, raw_assertions, strict=True):
            normalized = {
                "name": name,
                "score": assertion.get("score"),
                "confidence": assertion.get("confidence"),
                "label": assertion.get("label"),
                "value": assertion.get("value"),
                "passed": assertion.get("passed"),
                "reasoning": assertion.get("reasoning") or "",
                "annotation": assertion.get("annotation") or "",
                "outcome": derive_outcome(assertion),
            }
            implementation = metric_identity.get(name)
            judge_view = judge_views.get(name)
            view_fingerprint = judge_view.fingerprint() if judge_view else None
            if implementation is not None:
                normalized["metric_id"] = implementation.metric_id
                normalized["metric_implementation"] = implementation.identity
                if (
                    implementation.provider_role == "judge"
                    and view_fingerprint is not None
                    and judge_receipt is not None
                    and normalized["outcome"] in {"passed", "failed_task"}
                    and (
                        receipt := judge_receipt(
                            assertion, view_fingerprint=view_fingerprint
                        )
                    )
                    is not None
                ):
                    normalized["judge_prompt"] = receipt
            if judge_view is not None:
                normalized["evidence_view"] = judge_view.profile
                normalized["evidence_view_fingerprint"] = view_fingerprint
                normalized["saw_answer_key"] = sees_answer_key(judge_view)
            assertions.append(normalized)
            item_results.append(
                MetricResult(
                    evaluator_name=normalized["name"],
                    row_id=row_id,
                    dataset_name=dataset_name,
                    dataset_kind=dataset_kind,
                    value=normalized["value"],
                    confidence=normalized["confidence"],
                    reasoning=normalized["reasoning"],
                    annotation=normalized["annotation"],
                    passed=normalized["passed"],
                    outcome=normalized["outcome"],
                    metric_id=(implementation.metric_id if implementation else None),
                    metric_implementation_id=(
                        implementation.implementation_id if implementation else None
                    ),
                    metric_implementation_version=(
                        implementation.version if implementation else None
                    ),
                    evidence_view_fingerprint=view_fingerprint,
                )
            )
        rows.append(
            {
                "row_id": row_id,
                "output": by_id[row_id].get("response"),
                "assertions": assertions,
            }
        )
    return item_results, rows


def provider_summary(provider_result: dict[str, Any]) -> dict[str, Any]:
    """Project execution metadata for the report's provider section."""
    return {
        "status": provider_result.get("status"),
        "run_id": provider_result.get("run_id"),
        "exit_code": provider_result.get("exit_code"),
        "duration_sec": provider_result.get("duration_sec"),
        "usage": provider_result.get("usage") or {},
        **(
            {"batches": provider_result["batches"]}
            if "batches" in provider_result
            else {}
        ),
    }


__all__ = (
    "ResultNormalizationError",
    "derive_outcome",
    "normalize_results",
    "provider_summary",
)
