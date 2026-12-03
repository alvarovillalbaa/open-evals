"""Runtime target-kind contract for eval execution."""

from __future__ import annotations

from enum import StrEnum


class EvalTargetKind(StrEnum):
    HISTORICAL_OUTPUT = "historical_output"
    INVOKE_PLATFORM_TARGET = "invoke_platform_target"
    INVOKE_INTERNAL_API = "invoke_internal_api"
    INVOKE_EXTERNAL_TARGET = "invoke_external_target"
    PROVIDED_OUTPUT = "provided_output"


_VALUES = {kind.value: kind for kind in EvalTargetKind}


def normalize_target_kind(value: str | EvalTargetKind | None) -> EvalTargetKind:
    """Return a validated target kind."""
    if isinstance(value, EvalTargetKind):
        return value
    key = str(value or EvalTargetKind.HISTORICAL_OUTPUT.value).strip()
    try:
        return _VALUES[key]
    except KeyError as exc:
        raise ValueError(f"Unsupported eval target_kind: {value!r}") from exc


def target_kind_for_metadata(value: str | EvalTargetKind | None) -> str:
    return normalize_target_kind(value).value


__all__ = (
    "EvalTargetKind",
    "normalize_target_kind",
    "target_kind_for_metadata",
)
