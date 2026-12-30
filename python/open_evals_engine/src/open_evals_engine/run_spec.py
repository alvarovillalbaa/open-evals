"""Validate evaluation run specifications and bind them to resolved assets."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from .artifacts import ArtifactError, _fingerprint
from .batching import EvalStopPolicy
from .contracts import EvalRunRequest, EvalSetContract
from .contracts.target_kinds import normalize_target_kind
from .run_plan import (
    EvalDatasetRef,
    EvalExecutionPolicy,
    EvalRunPlan,
    EvalSamplingPolicy,
    encode_plan_metadata,
)


EVAL_RUN_MODES = frozenset(
    {
        "smoke",
        "pr",
        "predeploy",
        "nightly",
        "weekly",
        "production_sample",
        "certification",
        "calibration",
    }
)
EVAL_RUN_SOURCES = frozenset({"golden", "synthetic", "real_world", "mixed"})
SAMPLING_STRATEGIES = frozenset({"all", "head", "seeded_random", "stratified_random"})


class EvalRunSpecError(ValueError):
    """A run specification is invalid or cannot be resolved exactly."""


@dataclass(frozen=True)
class EvalRunSpecV1:
    target_slug: str
    workspace_member_id: str
    target_type: str
    target_object_id: str
    target_key: str
    dataset_version_id: str
    repository_commit: str
    configuration_checksum: str
    mode: str = "smoke"
    target_kind: str = "invoke_platform_target"
    source: str = "golden"
    row_limit: int | None = None
    row_ids: tuple[str, ...] = field(default_factory=tuple)
    include_golden_output: bool = False
    evaluator_names: tuple[str, ...] = field(default_factory=tuple)
    sequence_level: str | None = None
    external_url: str | None = None
    target_scope: str | None = None
    sampling_strategy: str = "seeded_random"
    sampling_seed: str | None = None
    concurrency: int | None = None
    wait_for_completion: bool = False
    gym_context_count: int = 0
    gym_type: str | None = None
    calibration_key: str = ""
    calibration_version: int | None = None
    stop_policy: dict[str, Any] = field(default_factory=dict)
    metadata: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def load(
        cls,
        path: str | Path,
        *,
        overrides: Mapping[str, Any] | None = None,
        yaml_loader: Callable[[str], Any] | None = None,
    ) -> EvalRunSpecV1:
        """Read JSON or use the caller's YAML decoder."""
        spec_path = Path(path)
        try:
            raw = spec_path.read_text(encoding="utf-8")
        except FileNotFoundError as exc:
            raise EvalRunSpecError(f"Eval run spec not found: {spec_path}") from exc
        try:
            if spec_path.suffix.lower() == ".json":
                payload = json.loads(raw)
            elif yaml_loader is not None:
                payload = yaml_loader(raw)
            else:
                raise EvalRunSpecError("Provide a YAML decoder or use a JSON run spec")
        except json.JSONDecodeError as exc:
            raise EvalRunSpecError(f"Eval run spec cannot be parsed: {exc}") from exc
        if not isinstance(payload, dict):
            raise EvalRunSpecError("Eval run spec must be an object")
        return cls.from_mapping(payload, overrides=overrides)

    @classmethod
    def from_mapping(
        cls,
        payload: Mapping[str, Any],
        *,
        overrides: Mapping[str, Any] | None = None,
    ) -> EvalRunSpecV1:
        values = dict(payload)
        schema = values.pop("schema", None)
        schema_version = values.pop("schema_version", None)
        if schema != "eval_run_spec" or schema_version != 1:
            raise EvalRunSpecError(
                "EvalRunSpecV1 requires schema=eval_run_spec and schema_version=1"
            )
        known = set(cls.__dataclass_fields__)
        if unknown := sorted(set(values) - known):
            raise EvalRunSpecError(f"Unknown EvalRunSpecV1 fields: {unknown}")
        for key, value in (overrides or {}).items():
            if key not in known:
                raise EvalRunSpecError(f"Unknown EvalRunSpecV1 override: {key}")
            if value is not None:
                values[key] = value
        for key in ("row_ids", "evaluator_names"):
            current = values.get(key, ())
            if isinstance(current, str):
                current = tuple(
                    item.strip() for item in current.split(",") if item.strip()
                )
            elif isinstance(current, list):
                current = tuple(current)
            values[key] = current
        try:
            spec = cls(**values)
        except TypeError as exc:
            raise EvalRunSpecError(str(exc)) from exc
        spec.validate()
        return spec

    def validate(self) -> None:
        self._validate_required_fields()
        self._validate_target_contract()
        self._validate_row_selection()
        self._validate_execution_controls()
        self._validate_calibration_and_metadata()

    def _validate_required_fields(self) -> None:
        for key in (
            "target_slug",
            "workspace_member_id",
            "target_type",
            "target_object_id",
            "target_key",
            "dataset_version_id",
            "repository_commit",
            "configuration_checksum",
        ):
            if (
                not isinstance(getattr(self, key), str)
                or not getattr(self, key).strip()
            ):
                raise EvalRunSpecError(f"{key} is required")
        if self.mode not in EVAL_RUN_MODES:
            raise EvalRunSpecError(f"Unsupported eval mode: {self.mode!r}")
        if self.source not in EVAL_RUN_SOURCES:
            raise EvalRunSpecError(f"Unsupported eval source: {self.source!r}")

    def _validate_target_contract(self) -> None:
        try:
            target_kind = normalize_target_kind(self.target_kind)
        except ValueError as exc:
            raise EvalRunSpecError(str(exc)) from exc
        if target_kind.value == "invoke_external_target" and not self.external_url:
            raise EvalRunSpecError(
                "invoke_external_target requires an explicit external_url"
            )
        if target_kind.value != "invoke_external_target" and self.external_url:
            raise EvalRunSpecError(
                "external_url is only valid for invoke_external_target"
            )
        if self.sampling_strategy not in SAMPLING_STRATEGIES:
            raise EvalRunSpecError(
                f"Unsupported sampling_strategy: {self.sampling_strategy!r}"
            )

    def _validate_row_selection(self) -> None:
        if self.row_limit is not None and (
            isinstance(self.row_limit, bool)
            or not isinstance(self.row_limit, int)
            or self.row_limit < 1
        ):
            raise EvalRunSpecError("row_limit must be a positive integer")
        if any(
            not isinstance(row_id, str) or not row_id.strip() for row_id in self.row_ids
        ):
            raise EvalRunSpecError("row_ids must contain non-empty strings")
        if len(self.row_ids) != len(set(self.row_ids)):
            raise EvalRunSpecError("row_ids must be unique")
        if (
            self.row_limit is not None
            and self.row_ids
            and self.row_limit != len(self.row_ids)
        ):
            raise EvalRunSpecError(
                "row_limit must equal the number of explicit row_ids"
            )

    def _validate_execution_controls(self) -> None:
        if self.concurrency is not None and (
            isinstance(self.concurrency, bool)
            or not isinstance(self.concurrency, int)
            or self.concurrency < 1
        ):
            raise EvalRunSpecError("concurrency must be a positive integer")
        if not isinstance(self.gym_context_count, int) or self.gym_context_count < 0:
            raise EvalRunSpecError("gym_context_count must be a non-negative integer")

    def _validate_calibration_and_metadata(self) -> None:
        if bool(self.calibration_key) != (self.calibration_version is not None):
            raise EvalRunSpecError(
                "calibration_key and calibration_version must be supplied together"
            )
        if self.calibration_version not in (None, 1):
            raise EvalRunSpecError("Only calibration_version=1 is supported")
        if not isinstance(self.stop_policy, dict):
            raise EvalRunSpecError("stop_policy must be an object")
        if not isinstance(self.metadata, dict):
            raise EvalRunSpecError("metadata must be an object")

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema": "eval_run_spec",
            "schema_version": 1,
            **{
                key: list(value) if isinstance(value, tuple) else value
                for key, value in self.__dict__.items()
            },
        }


def _read_stop_policy(spec: EvalRunSpecV1) -> EvalStopPolicy:
    try:
        policy = EvalStopPolicy(**spec.stop_policy)
        policy.validate()
    except (TypeError, ValueError) as exc:
        raise EvalRunSpecError(f"Invalid stop_policy: {exc}") from exc
    return policy


def _run_metadata(spec: EvalRunSpecV1) -> dict[str, Any]:
    metadata = {**spec.metadata, "sampling_strategy": spec.sampling_strategy}
    if spec.sampling_seed is not None:
        metadata["sampling_seed"] = spec.sampling_seed
    return metadata


def build_eval_run_plan(
    spec: EvalRunSpecV1,
    *,
    eval_set: EvalSetContract,
    dataset: EvalDatasetRef,
    evaluator_names: tuple[str, ...],
    provider: str,
    provider_version: int,
) -> EvalRunPlan:
    """Construct the exact snapshot from a spec and caller-resolved assets."""
    request = EvalRunRequest(
        eval_set=eval_set,
        mode=spec.mode,
        source=spec.source,
        dataset_kinds=(dataset.dataset_kind,),
        row_limit=spec.row_limit,
        include_golden_output=spec.include_golden_output,
        is_calibration=bool(spec.calibration_key),
        sequence_level=spec.sequence_level,
        metadata=_run_metadata(spec),
    )
    base = EvalRunPlan.from_request(
        request,
        target_kind=spec.target_kind,
        mode=spec.mode,
        external_url=spec.external_url,
        target_scope=spec.target_scope,
        stop_policy=_read_stop_policy(spec),
        provider=provider,
        wait_for_completion=spec.wait_for_completion,
        gym_context_count=spec.gym_context_count,
        gym_type=spec.gym_type,
    )
    return replace(
        base,
        evaluator_names=tuple(evaluator_names),
        datasets=(dataset,),
        execution=EvalExecutionPolicy(
            adapter=base.target_kind,
            provider=provider,
            provider_version=provider_version,
            target_execution_location=(
                "provided_or_historical_output"
                if spec.target_kind in {"provided_output", "historical_output"}
                else "provider_target"
            ),
            concurrency=spec.concurrency,
            wait_for_completion=spec.wait_for_completion,
        ),
        sampling=EvalSamplingPolicy(
            source=spec.source,
            row_limit=spec.row_limit,
            strategy=spec.sampling_strategy,
            seed=spec.sampling_seed,
            target_scope=spec.target_scope,
            row_ids=tuple(spec.row_ids),
        ),
    )


def preview_eval_run_spec(value: Any) -> dict[str, Any]:
    """Normalize a JSON authoring spec and fingerprint the resulting payload."""
    if not isinstance(value, dict):
        raise ArtifactError("Eval run spec must be an object")
    try:
        spec = EvalRunSpecV1.from_mapping(value)
        _read_stop_policy(spec)
        encode_plan_metadata(_run_metadata(spec))
        body = {"schema": "open-evals-run-spec-preview-v1", "spec": spec.to_dict()}
        return {**body, "fingerprint": _fingerprint(body)}
    except (TypeError, ValueError, RecursionError) as exc:
        raise ArtifactError(f"Invalid eval run spec: {exc}") from exc
