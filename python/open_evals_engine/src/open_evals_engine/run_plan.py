"""Resolved run snapshots and typed evaluation metadata."""

from __future__ import annotations

import hashlib
import json
from dataclasses import asdict, dataclass, field
from typing import Any

from .batching import EvalStopPolicy
from .contracts import EvalRunRequest
from .contracts.target_kinds import (
    EvalTargetKind,
    normalize_target_kind,
)
from .contracts.units import EvaluationUnitSpec


@dataclass(frozen=True)
class EvalSamplingPolicy:
    source: str
    row_limit: int | None = None
    strategy: str = "seeded_random"
    seed: str | None = None
    target_scope: str | None = None
    row_ids: tuple[str, ...] = field(default_factory=tuple)


@dataclass(frozen=True)
class EvalDatasetRef:
    name: str
    dataset_kind: str
    source_kind: str
    source_path: str | None = None
    link_key: str | None = None
    fingerprint: str | None = None
    evaluator_names: tuple[str, ...] = field(default_factory=tuple)
    required: bool = True


@dataclass(frozen=True)
class EvalThresholdPlan:
    dataset_pass_rate_threshold: float
    eval_set_threshold: float
    ci_threshold: float
    criticality_thresholds: dict[str, float] = field(default_factory=dict)
    # Per-agent: % of an agent's datasets that must pass.
    agent_dataset_pass_rate_threshold: float = 100.0
    # Per-run: overall % of agents that must pass across criticality groups.
    run_overall_threshold: float = 80.0


@dataclass(frozen=True)
class EvalExecutionPolicy:
    adapter: str
    provider: str = "promptfoo"
    provider_version: int = 1
    target_execution_location: str = "provider_target"
    concurrency: int | None = None
    wait_for_completion: bool = False


@dataclass(frozen=True)
class EvalGymPolicy:
    enabled: bool = False
    gym_type: str | None = None
    context_count: int = 0
    no_persistence: bool = True


@dataclass(frozen=True)
class EvalCalibrationPolicy:
    enabled: bool = False
    golden_output_check: bool = False
    judge_stability_check: bool = False
    tolerance_pct: float | None = None


@dataclass(frozen=True)
class EvalPostEvalPolicy:
    fine_tuning_enabled: bool = False
    prompt_improvement_enabled: bool = False
    prompt_optimization_enabled: bool = False


@dataclass(frozen=True)
class EvalRunPlan:
    target_slug: str
    eval_set_name: str
    mode: str
    target_kind: str
    source: str
    include_golden_output: bool
    evaluator_names: tuple[str, ...]
    row_limit: int | None = None
    sequence_level: str | None = None
    external_url: str | None = None
    datasets: tuple[EvalDatasetRef, ...] = field(default_factory=tuple)
    thresholds: EvalThresholdPlan | None = None
    execution: EvalExecutionPolicy | None = None
    sampling: EvalSamplingPolicy | None = None
    gym: EvalGymPolicy = field(default_factory=EvalGymPolicy)
    calibration: EvalCalibrationPolicy = field(default_factory=EvalCalibrationPolicy)
    post_eval: EvalPostEvalPolicy = field(default_factory=EvalPostEvalPolicy)
    stop_policy: EvalStopPolicy = field(default_factory=EvalStopPolicy)
    # What each row is evaluated as. Defaults to a message pair, which is what
    # every historical plan implied. A `trace_span` unit additionally pins its
    # selector, so a scoped trajectory stays reproducible: the same selector
    # over a longer trace would otherwise select a different span.
    unit: dict[str, Any] = field(default_factory=lambda: EvaluationUnitSpec().to_dict())
    metadata: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_request(
        cls,
        request: EvalRunRequest,
        *,
        target_kind: str | EvalTargetKind,
        mode: str,
        external_url: str | None,
        target_scope: str | None = None,
        stop_policy: EvalStopPolicy | None = None,
        provider: str = "promptfoo",
        wait_for_completion: bool = False,
        gym_context_count: int = 0,
        gym_type: str | None = None,
    ) -> EvalRunPlan:
        normalized_kind = normalize_target_kind(target_kind)
        eval_set = request.eval_set
        metadata = dict(request.metadata or {})
        dataset_pass_rate_threshold = float(
            (eval_set.metadata or {}).get("dataset_pass_rate_threshold")
            or eval_set.eval_set_threshold.value
        )
        criticality_thresholds = {
            str(key): float(value)
            for key, value in (
                (eval_set.metadata or {}).get("criticality_thresholds") or {}
            ).items()
            if value not in (None, "")
        }
        return cls(
            target_slug=eval_set.target_slug,
            eval_set_name=eval_set.name,
            mode=mode,
            target_kind=normalized_kind.value,
            source=request.source,
            include_golden_output=request.include_golden_output,
            evaluator_names=tuple(evaluator.name for evaluator in eval_set.evaluators),
            row_limit=request.row_limit,
            sequence_level=request.sequence_level,
            external_url=external_url,
            datasets=tuple(
                EvalDatasetRef(
                    name=dataset.name,
                    dataset_kind=dataset.dataset_kind,
                    source_kind=dataset.source_kind,
                    source_path=dataset.source_path,
                    link_key=dataset.link_key,
                    fingerprint=dataset.metadata.get("fingerprint"),
                    evaluator_names=dataset.evaluator_names,
                    required=dataset.required,
                )
                for dataset in eval_set.datasets
                if dataset.dataset_kind in set(request.dataset_kinds)
            ),
            thresholds=EvalThresholdPlan(
                dataset_pass_rate_threshold=dataset_pass_rate_threshold,
                eval_set_threshold=float(eval_set.eval_set_threshold.value),
                ci_threshold=float(eval_set.ci_threshold.value),
                criticality_thresholds=criticality_thresholds,
                agent_dataset_pass_rate_threshold=float(
                    (eval_set.metadata or {}).get("agent_dataset_pass_rate_threshold")
                    or 100.0
                ),
                run_overall_threshold=float(
                    (eval_set.metadata or {}).get("run_overall_threshold")
                    or eval_set.ci_threshold.value
                ),
            ),
            execution=EvalExecutionPolicy(
                adapter=normalized_kind.value,
                provider=provider,
                target_execution_location=(
                    "provided_or_historical_output"
                    if normalized_kind
                    in {
                        EvalTargetKind.HISTORICAL_OUTPUT,
                        EvalTargetKind.PROVIDED_OUTPUT,
                    }
                    else "provider_target"
                ),
                wait_for_completion=wait_for_completion,
            ),
            sampling=EvalSamplingPolicy(
                source=request.source,
                row_limit=request.row_limit,
                strategy=str(metadata.get("sampling_strategy") or "seeded_random"),
                seed=metadata.get("sampling_seed"),
                target_scope=target_scope,
            ),
            gym=EvalGymPolicy(
                enabled=bool(gym_context_count),
                gym_type=gym_type,
                context_count=gym_context_count,
            ),
            calibration=EvalCalibrationPolicy(
                enabled=bool(request.is_calibration or metadata.get("calibration_run")),
                golden_output_check=bool(request.include_golden_output),
                judge_stability_check=bool(metadata.get("judge_stability_calibration")),
                tolerance_pct=metadata.get("calibration_tolerance_pct"),
            ),
            post_eval=EvalPostEvalPolicy(
                fine_tuning_enabled=bool(metadata.get("fine_tuning_enabled")),
                prompt_improvement_enabled=bool(
                    metadata.get("prompt_improvement_enabled")
                ),
                prompt_optimization_enabled=bool(
                    metadata.get("prompt_optimization_enabled")
                ),
            ),
            stop_policy=stop_policy or EvalStopPolicy(),
            metadata=metadata,
        )

    def to_dict(self) -> dict[str, Any]:
        payload = self._canonical_payload()
        payload["fingerprint"] = self.fingerprint
        return payload

    @property
    def fingerprint(self) -> str:
        payload = self._canonical_payload()
        encoded = json.dumps(
            payload,
            ensure_ascii=False,
            sort_keys=True,
            default=str,
        ).encode("utf-8")
        return hashlib.sha256(encoded).hexdigest()[:24]

    def _canonical_payload(self) -> dict[str, Any]:
        """Return the stable JSON shape for resolved run snapshots."""

        payload = json.loads(
            json.dumps(asdict(self), allow_nan=False, ensure_ascii=False)
        )
        thresholds = payload.get("thresholds")
        if isinstance(thresholds, dict):
            criticality_thresholds = thresholds.get("criticality_thresholds") or {}
            thresholds["criticality_thresholds"] = [
                {"criticality": str(key), "threshold": float(value)}
                for key, value in sorted(criticality_thresholds.items())
            ]
        payload["metadata"] = encode_plan_metadata(self.metadata)
        return payload


def encode_plan_metadata(metadata: dict[str, Any]) -> list[dict[str, Any]]:
    """Encode the typed metadata entries used in resolved plans."""
    entries: list[dict[str, Any]] = []
    for key, value in sorted(metadata.items()):
        if not isinstance(key, str) or not key.strip():
            raise ValueError("Evaluation metadata keys must be non-empty strings")
        entry: dict[str, Any] = {"key": key}
        if isinstance(value, bool):
            entry.update(value_type="boolean", boolean_value=value)
        elif isinstance(value, int):
            entry.update(value_type="integer", integer_value=value)
        elif isinstance(value, float):
            entry.update(value_type="number", number_value=value)
        elif isinstance(value, str):
            entry.update(value_type="string", string_value=value)
        elif isinstance(value, (list, tuple)) and all(
            isinstance(item, str) for item in value
        ):
            entry.update(value_type="string_list", string_values=list(value))
        else:
            raise ValueError(
                f"Evaluation metadata value for '{key}' is not a supported typed value"
            )
        entries.append(entry)
    return entries


def decoded_plan_metadata(plan: dict[str, Any]) -> dict[str, Any]:
    """Read the closed typed metadata transport without losing booleans/lists."""
    entries = plan.get("metadata") or []
    if not isinstance(entries, list):
        raise ValueError("Evaluation metadata must use typed entries")
    value_fields = {
        "boolean": "boolean_value",
        "integer": "integer_value",
        "number": "number_value",
        "string": "string_value",
        "string_list": "string_values",
    }
    result = {}
    for entry in entries:
        if not isinstance(entry, dict) or entry.get("value_type") not in value_fields:
            raise ValueError("Invalid evaluation metadata entry")
        key = entry.get("key")
        field_name = value_fields[entry["value_type"]]
        if (
            not isinstance(key, str)
            or not key
            or key in result
            or field_name not in entry
        ):
            raise ValueError("Invalid or duplicate evaluation metadata key")
        result[key] = entry[field_name]
    return result


__all__ = (
    "EvalCalibrationPolicy",
    "EvalDatasetRef",
    "EvalExecutionPolicy",
    "EvalGymPolicy",
    "EvalPostEvalPolicy",
    "EvalRunPlan",
    "EvalSamplingPolicy",
    "EvalStopPolicy",
    "EvalThresholdPlan",
    "decoded_plan_metadata",
    "encode_plan_metadata",
)
