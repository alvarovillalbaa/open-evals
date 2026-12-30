"""Resume or cancel native matrix grading at pinned batch boundaries."""

from __future__ import annotations

from dataclasses import asdict, fields, replace
from typing import Any

from . import __version__
from .artifacts import (
    BATCHED_PLAN_SCHEMA,
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _batch_policy,
    _fields,
    _fingerprint,
    _implementation_pins,
    _matrix_eval_set,
    _record_native_batch,
    _run_native_batch,
    _seal_matrix,
    encode_artifact,
    read_matrix_plan,
    validate_json,
)
from .batching import RowBatchProgress
from .contracts import EvalCase, EvalSetContract, MetricResult, MetricSpec
from .evidence.judge_view import resolve_judge_view
from .matrix import metrics_for_case

REQUEST_BYTES = PLAN_BYTES + RECORD_BYTES + 4096
CHECKPOINT_SCHEMA = "open-evals-matrix-checkpoint-v1"
_IDENTITY_FIELDS = {"plan_fingerprint", "engine_version", "implementations"}
_METRIC_FIELDS = {field.name for field in fields(MetricResult)}


def _batched_plan(
    value: Any,
) -> tuple[dict[str, Any], tuple[MetricSpec, ...], list[EvalCase]]:
    plan, specs, cases = read_matrix_plan(value)
    if plan["schema"] != BATCHED_PLAN_SCHEMA:
        raise ArtifactError("matrix_checkpoint_requires_batched_plan")
    return plan, specs, cases


def _identity(plan: dict[str, Any], specs: tuple[MetricSpec, ...]) -> dict[str, Any]:
    return {
        "plan_fingerprint": _fingerprint(plan),
        "engine_version": __version__,
        "implementations": _implementation_pins(specs),
    }


def plan_matrix_batches(value: Any) -> dict[str, Any]:
    plan, specs, _cases = _batched_plan(value)
    return _identity(plan, specs)


def _checked_bytes(checkpoint: dict[str, Any]) -> bytes:
    try:
        validate_json(checkpoint)
        data = encode_artifact(checkpoint)
    except UnicodeError as exc:
        raise ArtifactError("invalid_matrix_checkpoint_text") from exc
    if len(data) >= RECORD_BYTES:
        raise ArtifactError("matrix_checkpoint_too_large")
    return data


def _measurements(
    value: Any,
    plan: dict[str, Any],
    batch: list[EvalCase],
    specs: tuple[MetricSpec, ...],
    implementations: dict[str, dict[str, Any]],
) -> list[MetricResult]:
    expected = [
        (case.row_id, spec)
        for case in batch
        for spec in metrics_for_case(specs, case.to_vars())
    ]
    if not isinstance(value, list) or len(value) != len(expected):
        raise ArtifactError("matrix_checkpoint_measurements_mismatch")
    results = []
    for raw, (row_id, spec) in zip(value, expected, strict=True):
        item = _fields(raw, _METRIC_FIELDS, _METRIC_FIELDS)
        implementation = implementations[spec.name]
        score, passed = item["value"], item["passed"]
        if (
            item["row_id"] != row_id
            or item["evaluator_name"] != spec.name
            or item["dataset_name"] != plan["dataset"]
            or item["dataset_kind"] != plan["dataset_kind"]
            or item["metric_id"] != spec.metric_id
            or item["metric_implementation_id"] != implementation["implementation_id"]
            or type(item["metric_implementation_version"]) is not int
            or item["metric_implementation_version"] != implementation["version"]
            or item["evidence_view_fingerprint"]
            != resolve_judge_view(spec.metadata).fingerprint()
            or item["reasoning"] != ""
            or item["confidence"] is not None
            or item["outcome"] is not None
            or not isinstance(item["annotation"], str)
            or (
                score is not None
                and (type(score) not in (int, float) or not 0 <= score <= 100)
            )
            or (passed is not None and type(passed) is not bool)
        ):
            raise ArtifactError("matrix_checkpoint_measurement_identity_mismatch")
        results.append(MetricResult(**item))
    return results


def _restore(
    value: Any,
    plan: dict[str, Any],
    eval_set: EvalSetContract,
    cases: list[EvalCase],
    identity: dict[str, Any],
    progress: RowBatchProgress,
) -> tuple[list[list[MetricResult]], RowBatchProgress]:
    if value is None:
        return [], progress
    source = _fields(
        value,
        {"checkpoint", "expected_fingerprint"},
        {"checkpoint", "expected_fingerprint"},
    )
    names = _IDENTITY_FIELDS | {"schema", "batches", "batch_progress", "fingerprint"}
    checkpoint = _fields(source["checkpoint"], names, names)
    _checked_bytes(checkpoint)
    body = {key: item for key, item in checkpoint.items() if key != "fingerprint"}
    fingerprint = _fingerprint(body)
    if not (source["expected_fingerprint"] == checkpoint["fingerprint"] == fingerprint):
        raise ArtifactError("matrix_checkpoint_pin_mismatch")
    retained_identity = {key: checkpoint[key] for key in _IDENTITY_FIELDS}
    if checkpoint["schema"] != CHECKPOINT_SCHEMA or encode_artifact(
        retained_identity
    ) != encode_artifact(identity):
        raise ArtifactError("matrix_checkpoint_instrument_mismatch")
    batches = checkpoint["batches"]
    if not isinstance(batches, list) or not 1 <= len(batches) <= len(cases):
        raise ArtifactError("invalid_matrix_checkpoint_batches")
    implementations = {item["name"]: item for item in identity["implementations"]}
    restored = []
    for value in batches:
        if not progress.can_continue:
            raise ArtifactError("matrix_checkpoint_after_stop")
        offset = progress.observed_rows
        batch = cases[offset : offset + progress.policy.batch_size]
        results = _measurements(
            value, plan, batch, eval_set.evaluators, implementations
        )
        progress = _record_native_batch(plan, eval_set, results, len(batch), progress)
        restored.append(results)
    if not progress.can_continue:
        raise ArtifactError("matrix_checkpoint_after_stop")
    if encode_artifact(checkpoint["batch_progress"]) != encode_artifact(
        progress.to_dict()
    ):
        raise ArtifactError("matrix_checkpoint_progress_mismatch")
    return restored, progress


def _advance_batches(
    plan: dict[str, Any],
    eval_set: EvalSetContract,
    cases: list[EvalCase],
    batches: list[list[MetricResult]],
    progress: RowBatchProgress,
    limit: int,
) -> RowBatchProgress:
    for _ in range(limit):
        if not progress.can_continue:
            break
        offset = progress.observed_rows
        batch = cases[offset : offset + progress.policy.batch_size]
        results, progress = _run_native_batch(plan, eval_set, batch, progress)
        batches.append(results)
    return progress


def _seal_checkpoint(
    identity: dict[str, Any],
    batches: list[list[MetricResult]],
    progress: RowBatchProgress,
) -> dict[str, Any]:
    body = {
        "schema": CHECKPOINT_SCHEMA,
        **identity,
        "batches": [[asdict(result) for result in batch] for batch in batches],
        "batch_progress": progress.to_dict(),
    }
    checkpoint = {**body, "fingerprint": _fingerprint(body)}
    _checked_bytes(checkpoint)
    return checkpoint


def _seal_cancellation(
    plan: dict[str, Any],
    eval_set: EvalSetContract,
    batches: list[list[MetricResult]],
    progress: RowBatchProgress,
    checkpoint_fingerprint: str,
) -> dict[str, Any]:
    stopped = replace(
        progress,
        stop_reason={
            "type": "cancelled",
            "checkpoint_fingerprint": checkpoint_fingerprint,
        },
    )
    return _seal_matrix(
        plan, eval_set, [result for batch in batches for result in batch], stopped
    )


def _matrix_batch_request(value: Any, *, cancel: bool) -> dict[str, Any]:
    wanted = {"plan", "expected_plan_fingerprint", "resume"}
    if not cancel:
        wanted.add("max_batches")
    request = _fields(value, wanted, wanted)
    if cancel and request["resume"] is None:
        raise ArtifactError("matrix_cancellation_requires_checkpoint")
    plan, specs, cases = _batched_plan(request["plan"])
    identity = _identity(plan, specs)
    if request["expected_plan_fingerprint"] != identity["plan_fingerprint"]:
        raise ArtifactError("matrix_checkpoint_plan_pin_mismatch")
    limit = request.get("max_batches")
    if not cancel and (type(limit) is not int or not 1 <= limit <= 128):
        raise ArtifactError("invalid_matrix_checkpoint_batch_limit")
    policy = _batch_policy(plan["stop_policy"])
    start = policy.start(total_rows=len(cases), threshold=plan["threshold"])
    eval_set = _matrix_eval_set(plan, specs)
    batches, progress = _restore(
        request["resume"], plan, eval_set, cases, identity, start
    )
    if cancel:
        return {
            "status": "cancelled",
            "record": _seal_cancellation(
                plan,
                eval_set,
                batches,
                progress,
                request["resume"]["expected_fingerprint"],
            ),
        }
    progress = _advance_batches(plan, eval_set, cases, batches, progress, limit)
    if not progress.can_continue:
        record = _seal_matrix(
            plan, eval_set, [result for batch in batches for result in batch], progress
        )
        return {
            "status": "stopped" if progress.stop_reason is not None else "completed",
            "record": record,
        }
    return {
        "status": "pending",
        "checkpoint": _seal_checkpoint(identity, batches, progress),
    }


def step_matrix_batches(value: Any) -> dict[str, Any]:
    return _matrix_batch_request(value, cancel=False)


def cancel_matrix_batches(value: Any) -> dict[str, Any]:
    """Close a verified checkpoint without grading any row."""
    return _matrix_batch_request(value, cancel=True)


def replay_cancelled_matrix(
    value: Any, batch_count: Any, stop_reason: dict[str, Any]
) -> dict[str, Any]:
    """Rebuild exactly the checkpoint that preceded a cancellation."""
    plan, specs, cases = _batched_plan(value)
    policy = _batch_policy(plan["stop_policy"])
    if (
        type(batch_count) is not int
        or not 1 <= batch_count <= (len(cases) - 1) // policy.batch_size
    ):
        raise ArtifactError("invalid_matrix_cancellation_boundary")
    eval_set = _matrix_eval_set(plan, specs)
    batches = []
    start = policy.start(total_rows=len(cases), threshold=plan["threshold"])
    progress = _advance_batches(plan, eval_set, cases, batches, start, batch_count)
    if not progress.can_continue:
        raise ArtifactError("invalid_matrix_cancellation_boundary")
    checkpoint = _seal_checkpoint(_identity(plan, specs), batches, progress)
    if checkpoint["fingerprint"] != stop_reason.get("checkpoint_fingerprint"):
        raise ArtifactError("matrix_cancellation_checkpoint_mismatch")
    return _seal_cancellation(
        plan, eval_set, batches, progress, checkpoint["fingerprint"]
    )
