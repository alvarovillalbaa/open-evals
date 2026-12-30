"""Score exact text pairs from an operator-retained embedding observation."""

from __future__ import annotations

import math
import re
from hashlib import sha256
from typing import Any

EMBEDDING_RECEIPT_SCHEMA = "open-evals-embedding-pair-v1"
_IDENTITY = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}")
_SHA256 = re.compile(r"[a-f0-9]{64}")


class SemanticEvidenceError(ValueError):
    """The score cannot be calculated from the supplied evidence."""


def embedding_binding(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or value.keys() != {
        "provider",
        "model",
        "dimensions",
        "revision_sha256",
    }:
        raise SemanticEvidenceError("invalid_embedding_binding")
    if any(
        not isinstance(value[key], str) or not _IDENTITY.fullmatch(value[key])
        for key in ("provider", "model")
    ):
        raise SemanticEvidenceError("invalid_embedding_binding")
    dimensions, revision = value["dimensions"], value["revision_sha256"]
    if (
        type(dimensions) is not int
        or not 1 <= dimensions <= 4096
        or not isinstance(revision, str)
        or not _SHA256.fullmatch(revision)
    ):
        raise SemanticEvidenceError("invalid_embedding_binding")
    return dict(value)


def embedding_text_sha256(value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        raise SemanticEvidenceError("embedding_text_required")
    try:
        raw = value.encode("utf-8", errors="strict")
    except UnicodeError as exc:
        raise SemanticEvidenceError("invalid_embedding_text") from exc
    return sha256(raw).hexdigest()


def _normalized_vector(value: Any, dimensions: int) -> list[float]:
    if (
        not isinstance(value, list)
        or len(value) != dimensions
        or any(type(component) not in (int, float) for component in value)
    ):
        raise SemanticEvidenceError("invalid_embedding_vector")
    try:
        components = [float(component) for component in value]
    except OverflowError as exc:
        raise SemanticEvidenceError("invalid_embedding_vector") from exc
    if not all(math.isfinite(component) for component in components):
        raise SemanticEvidenceError("invalid_embedding_vector")
    peak = max(map(abs, components))
    if peak == 0.0:
        raise SemanticEvidenceError("zero_embedding_vector")
    scaled = [component / peak for component in components]
    norm = math.hypot(*scaled)
    return [component / norm for component in scaled]


def embedding_cosine_from_receipt(
    output: Any, reference: Any, expected_binding: Any, receipt: Any
) -> float:
    """Compute raw cosine after checking model configuration and text digests."""
    binding = embedding_binding(expected_binding)
    if not isinstance(receipt, dict) or receipt.keys() != {
        "schema",
        "binding",
        "request_id",
        "input_tokens",
        "output_sha256",
        "reference_sha256",
        "output_vector",
        "reference_vector",
    }:
        raise SemanticEvidenceError("invalid_embedding_receipt")
    request_id, tokens = receipt["request_id"], receipt["input_tokens"]
    if (
        receipt["schema"] != EMBEDDING_RECEIPT_SCHEMA
        or not isinstance(request_id, str)
        or not _IDENTITY.fullmatch(request_id)
        or type(tokens) is not int
        or tokens < 0
    ):
        raise SemanticEvidenceError("invalid_embedding_receipt")
    if embedding_binding(receipt["binding"]) != binding:
        raise SemanticEvidenceError("embedding_binding_mismatch")
    if receipt["output_sha256"] != embedding_text_sha256(output) or receipt[
        "reference_sha256"
    ] != embedding_text_sha256(reference):
        raise SemanticEvidenceError("embedding_text_mismatch")
    left = _normalized_vector(receipt["output_vector"], binding["dimensions"])
    right = _normalized_vector(receipt["reference_vector"], binding["dimensions"])
    cosine = math.fsum(a * b for a, b in zip(left, right, strict=True))
    return min(1.0, max(-1.0, cosine))
