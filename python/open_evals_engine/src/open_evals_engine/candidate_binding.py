"""Bind reviewed candidate bytes to evaluation rows and verify rematerialization."""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import replace
from typing import Any, Protocol

from .candidate_materialization import MaterializedCandidate, _sha256
from .contracts import EvalCase


class CandidateOverrideError(ValueError):
    """A candidate disagrees with its expected content or component patch."""

    def __init__(self, code: str, detail: str) -> None:
        self.code = code
        super().__init__(detail)


class CandidateMaterializer(Protocol):
    def __call__(
        self, patch: Mapping[str, str], *, candidate_id: str | None = None
    ) -> MaterializedCandidate: ...


def read_pinned_candidate_override(
    encoded: str, *, expected_checksum: str
) -> dict[str, Any]:
    """Read a saved override and compare its exact text to a separately held pin."""
    try:
        override = json.loads(encoded)
    except (TypeError, json.JSONDecodeError) as exc:
        raise CandidateOverrideError(
            "invalid_json", "Candidate override is invalid"
        ) from exc
    if not isinstance(override, dict):
        raise CandidateOverrideError(
            "invalid_object", "Candidate override must be an object"
        )
    content = override.get("rendered_content")
    if not isinstance(content, str) or _sha256(content) != expected_checksum:
        raise CandidateOverrideError(
            "configuration_checksum",
            "Candidate content checksum does not match the evaluation configuration pin",
        )
    return override


def bind_candidate_overrides(
    pairs: list[EvalCase],
    *,
    configuration_checksum: str,
    prompt_override: dict[str, Any] | None = None,
    model_candidate: dict[str, Any] | None = None,
) -> list[EvalCase]:
    """Attach already verified candidate identities to otherwise identical rows."""
    if prompt_override is None and model_candidate is None:
        return pairs
    pins: dict[str, Any] = {}
    if prompt_override is not None:
        pins["optimization_candidate_override"] = prompt_override
    if model_candidate is not None:
        pins["model_optimization_candidate"] = model_candidate
    pins["evaluation_configuration_checksum"] = configuration_checksum
    return [replace(pair, metadata={**pair.metadata, **pins}) for pair in pairs]


def read_runtime_candidate_content(candidate: dict[str, Any]) -> str | None:
    """Check the stored candidate content, checksum, and patch before rematerializing."""
    content = candidate.get("rendered_content")
    if not isinstance(content, str) or not content.strip():
        return None
    expected = candidate.get("checksum")
    patch = candidate.get("component_patch")
    if not isinstance(expected, str) or not expected:
        raise CandidateOverrideError(
            "missing_checksum", "Candidate override requires a checksum"
        )
    if not isinstance(patch, dict) or not patch:
        raise CandidateOverrideError(
            "missing_patch", "Candidate override requires a component patch"
        )
    if _sha256(content) != expected:
        raise CandidateOverrideError(
            "invalid_checksum", "Candidate override checksum is invalid"
        )
    return content


def verify_candidate_materialization(
    candidate: dict[str, Any], *, materialize: CandidateMaterializer
) -> MaterializedCandidate:
    """Require exact agreement with the current registry's materialized candidate."""
    patch = candidate.get("component_patch")
    if not isinstance(patch, dict) or not patch:
        raise CandidateOverrideError(
            "missing_patch", "Candidate override requires a component patch"
        )
    try:
        materialized = materialize(
            {str(key): str(value) for key, value in patch.items()},
            candidate_id=str(candidate["candidate_id"])
            if candidate.get("candidate_id")
            else None,
        )
    except (TypeError, ValueError) as exc:
        raise CandidateOverrideError(
            "cannot_materialize", "Candidate override cannot be rematerialized"
        ) from exc
    if (
        materialized.rendered_content != candidate.get("rendered_content")
        or materialized.checksum != candidate.get("checksum")
        or materialized.component_patch != patch
    ):
        raise CandidateOverrideError(
            "materialization_mismatch",
            "Candidate override differs from its materialization",
        )
    return materialized
