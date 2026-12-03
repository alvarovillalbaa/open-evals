"""Bind a submitted evaluation plan to the host's execution and dataset pins."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from .batching import EvalStopPolicy
from .contracts import EvalSetContract
from .pinned_run_inputs import PinnedRunInputError, resolve_pinned_dataset


@dataclass(frozen=True)
class ExecutionPinPolicy:
    provider_key: str
    provider_version: int
    adapter_version: int
    grader_version: int
    calibration_version: int


@dataclass(frozen=True)
class DatasetRevisionPin:
    name: str
    kind: str
    checksum: str


class RunAdmissionError(ValueError):
    """An evaluation plan disagrees with its independently supplied pins."""

    def __init__(self, code: str, detail: str) -> None:
        self.code = code
        super().__init__(detail)


def validate_run_admission(
    plan_snapshot: object,
    *,
    lookup_eval_set: Callable[[str], EvalSetContract | None],
    dataset: DatasetRevisionPin,
    policy: ExecutionPinPolicy,
    execution_adapter_key: str,
    execution_adapter_version: int,
    grader_key: str,
    grader_version: int,
    calibration_key: str = "",
    calibration_version: int | None = None,
) -> dict[str, Any]:
    """Check the submitted pins and return a copy ready for a host-issued fingerprint."""
    if not isinstance(plan_snapshot, dict):
        raise RunAdmissionError("plan_object", "plan_snapshot must be an object")
    plan = dict(plan_snapshot)
    try:
        EvalStopPolicy(**(plan.get("stop_policy") or {})).validate()
    except (TypeError, ValueError) as exc:
        raise RunAdmissionError("stop_policy", f"Invalid stop_policy: {exc}") from exc

    eval_set = lookup_eval_set(str(plan.get("target_slug") or ""))
    if eval_set is None:
        raise RunAdmissionError("target_slug", "target_slug is not registered")
    if plan.get("eval_set_name") != eval_set.name:
        raise RunAdmissionError("eval_set", "eval_set_name does not match target_slug")

    execution = plan.get("execution")
    if not isinstance(execution, dict):
        raise RunAdmissionError("execution_object", "execution pin is required")
    if execution.get("provider") != policy.provider_key:
        raise RunAdmissionError(
            "provider_key", "Execution provider does not match the pin"
        )
    if execution.get("provider_version") != policy.provider_version:
        raise RunAdmissionError(
            "provider_version", "Unsupported execution provider version"
        )
    if execution.get("adapter") != execution_adapter_key:
        raise RunAdmissionError(
            "adapter_key", "execution_adapter_key does not match the plan"
        )
    if execution_adapter_version != policy.adapter_version:
        raise RunAdmissionError(
            "adapter_version", "Unsupported execution adapter version"
        )
    if grader_key != eval_set.name or grader_version != policy.grader_version:
        raise RunAdmissionError("grader_pin", "Grader pin does not match the eval set")

    calibration = plan.get("calibration")
    calibration_enabled = bool(
        isinstance(calibration, dict) and calibration.get("enabled")
    )
    if calibration_enabled != bool(calibration_key):
        raise RunAdmissionError(
            "calibration_enabled",
            "Calibration pin must be supplied exactly when calibration is enabled",
        )
    if bool(calibration_key) != (calibration_version is not None):
        raise RunAdmissionError(
            "calibration_pair", "Calibration key and version must be supplied together"
        )
    if (
        calibration_version is not None
        and calibration_version != policy.calibration_version
    ):
        raise RunAdmissionError(
            "calibration_version", "Unsupported calibration version"
        )

    evaluator_names = plan.get("evaluator_names")
    if not isinstance(evaluator_names, list) or not evaluator_names:
        raise RunAdmissionError(
            "evaluator_count", "At least one evaluator pin is required"
        )
    if any(not isinstance(name, str) for name in evaluator_names):
        raise RunAdmissionError("evaluator_name", "Evaluator pins must be strings")
    selected_evaluators = set(evaluator_names)
    if len(evaluator_names) != len(selected_evaluators):
        raise RunAdmissionError("evaluator_duplicate", "Evaluator pins must be unique")
    known_evaluators = {item.name for item in eval_set.evaluators}
    if unknown := sorted(selected_evaluators - known_evaluators):
        raise RunAdmissionError(
            "evaluator_unknown", f"Unknown evaluator pins: {unknown}"
        )

    dataset_refs = plan.get("datasets")
    if not isinstance(dataset_refs, list) or len(dataset_refs) != 1:
        raise RunAdmissionError(
            "dataset_count", "Exactly one dataset revision must be pinned per run"
        )
    dataset_ref = dataset_refs[0]
    if not isinstance(dataset_ref, dict):
        raise RunAdmissionError("dataset_object", "Dataset pin must be an object")
    if dataset_ref.get("name") != dataset.name:
        raise RunAdmissionError(
            "dataset_name", "Dataset key does not match its version"
        )
    if dataset_ref.get("dataset_kind") != dataset.kind:
        raise RunAdmissionError(
            "dataset_kind", "Dataset kind does not match its version"
        )
    if dataset_ref.get("fingerprint") != dataset.checksum:
        raise RunAdmissionError("dataset_checksum", "Dataset checksum pin is not exact")
    if dataset_ref.get("source_path") is not None:
        raise RunAdmissionError(
            "dataset_path", "Pinned datasets require a revision without a source path"
        )
    try:
        resolve_pinned_dataset(
            eval_set,
            dataset_ref,
            key=dataset.name,
            kind=dataset.kind,
            evaluator_names=tuple(evaluator_names),
        )
    except PinnedRunInputError as exc:
        raise RunAdmissionError("dataset_contract", str(exc)) from exc

    sampling = plan.get("sampling")
    if not isinstance(sampling, dict):
        raise RunAdmissionError("sampling_object", "sampling pin is required")
    row_ids = sampling.get("row_ids")
    if not isinstance(row_ids, list) or any(
        not isinstance(row_id, str) or not row_id for row_id in row_ids
    ):
        raise RunAdmissionError("row_ids", "sampling.row_ids must be an array of IDs")
    if len(row_ids) != len(set(row_ids)):
        raise RunAdmissionError("row_duplicate", "sampling.row_ids must be unique")

    plan["fingerprint"] = ""
    return plan
