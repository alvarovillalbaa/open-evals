"""Operator-invoked capture of a text pair through OpenAI Embeddings."""

from __future__ import annotations

import re
from collections.abc import Callable
from hashlib import sha256
from http.client import HTTPException, HTTPSConnection
from typing import Any

from .artifacts import ArtifactError, encode_artifact, parse_artifact, validate_json
from .evaluators.semantic import (
    EMBEDDING_RECEIPT_SCHEMA,
    SemanticEvidenceError,
    embedding_binding,
    embedding_cosine_from_receipt,
    embedding_text_sha256,
)

EMBEDDING_CAPTURE_BYTES = 128 * 1024
EMBEDDING_STUDY_PROJECTION_BYTES = 1024 * 1024
EMBEDDING_STUDY_ASSEMBLY_BYTES = 5 * 1024 * 1024
_RESPONSE_BYTES = 512 * 1024
_TEXT_BYTES = 24 * 1024
_ARMS = ("baseline", "candidate")
_PIN = re.compile(r"[a-f0-9]{64}")
_LABEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}")
EmbeddingTransport = Callable[[bytes, str], tuple[str | None, bytes]]


def _post_embeddings(payload: bytes, key: str) -> tuple[str | None, bytes]:
    connection = HTTPSConnection("api.openai.com", timeout=20)
    try:
        connection.request(
            "POST",
            "/v1/embeddings",
            body=payload,
            headers={
                "Authorization": f"Bearer {key}",
                "Content-Type": "application/json",
            },
        )
        with connection.getresponse() as response:
            if response.status != 200:
                raise ArtifactError("embedding_provider_status")
            return response.getheader("x-request-id"), response.read(
                _RESPONSE_BYTES + 1
            )
    except (HTTPException, OSError) as exc:
        raise ArtifactError("embedding_provider_transport_failed") from exc
    finally:
        connection.close()


def _read_capture(value: Any) -> tuple[dict, str, str, str, str]:
    if (
        not isinstance(value, dict)
        or value.keys() != {"schema", "binding", "output", "reference"}
        or value["schema"] != "open-evals-embedding-capture-v1"
    ):
        raise ArtifactError("invalid_embedding_capture")
    output, reference = value["output"], value["reference"]
    try:
        binding = embedding_binding(value["binding"])
        output_sha = embedding_text_sha256(output)
        reference_sha = embedding_text_sha256(reference)
    except SemanticEvidenceError as exc:
        raise ArtifactError(str(exc)) from exc
    if any(len(text.encode("utf-8")) > _TEXT_BYTES for text in (output, reference)):
        raise ArtifactError("embedding_capture_text_too_large")
    return binding, output, reference, output_sha, reference_sha


def capture_openai_embedding_pair(
    value: Any,
    *,
    load_api_key: Callable[[], str | None],
    transport: EmbeddingTransport | None = None,
) -> dict:
    """Make one embedding request and retain only the selected pair evidence."""
    binding, output, reference, output_sha, reference_sha = _read_capture(value)
    if binding["provider"] != "openai":
        raise ArtifactError("embedding_provider_binding_mismatch")
    key = load_api_key()
    if not isinstance(key, str) or not re.fullmatch(r"[!-~]{1,512}", key):
        raise ArtifactError("embedding_api_key_required")

    request_id, raw = (transport or _post_embeddings)(
        encode_artifact(
            {
                "model": binding["model"],
                "dimensions": binding["dimensions"],
                "encoding_format": "float",
                "input": [output, reference],
            }
        ),
        key,
    )
    response = parse_artifact(raw, _RESPONSE_BYTES)
    if not isinstance(response, dict) or response.get("model") != binding["model"]:
        raise ArtifactError("embedding_provider_model_mismatch")
    data, usage = response.get("data"), response.get("usage")
    if not isinstance(data, list) or len(data) != 2 or not isinstance(usage, dict):
        raise ArtifactError("invalid_embedding_provider_result")
    vectors = {}
    for item in data:
        if not isinstance(item, dict) or item.get("object") != "embedding":
            raise ArtifactError("invalid_embedding_provider_result")
        index = item.get("index")
        if type(index) is not int or index not in (0, 1) or index in vectors:
            raise ArtifactError("invalid_embedding_provider_result")
        vectors[index] = item.get("embedding")
    receipt = {
        "schema": EMBEDDING_RECEIPT_SCHEMA,
        "binding": binding,
        "request_id": request_id,
        "input_tokens": usage.get("prompt_tokens"),
        "output_sha256": output_sha,
        "reference_sha256": reference_sha,
        "output_vector": vectors[0],
        "reference_vector": vectors[1],
    }
    try:
        embedding_cosine_from_receipt(output, reference, binding, receipt)
    except SemanticEvidenceError as exc:
        raise ArtifactError(str(exc)) from exc
    return receipt


def _matches(pattern: re.Pattern, value: Any) -> bool:
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _projection_captures(value: Any, expected_fingerprint: str) -> dict:
    if (
        not isinstance(value, dict)
        or value.keys() != {"schema", "fingerprint", "planFingerprint", "sourceFingerprints", "gates"}
        or value["schema"] != "open-evals-scenario-study-embedding-inputs-v1"
        or not _matches(_PIN, expected_fingerprint)
        or value["fingerprint"] != expected_fingerprint
        or not _matches(_PIN, value["planFingerprint"])
    ):
        raise ArtifactError("invalid_embedding_study_projection")
    validate_json(value)
    body = {key: item for key, item in value.items() if key != "fingerprint"}
    if sha256(encode_artifact(body)).hexdigest() != expected_fingerprint:
        raise ArtifactError("embedding_study_projection_pin_mismatch")
    sources, gates = value["sourceFingerprints"], value["gates"]
    if (
        not isinstance(sources, dict)
        or sources.keys() != set(_ARMS)
        or not all(_matches(_PIN, source) for source in sources.values())
        or sources["baseline"] == sources["candidate"]
        or not isinstance(gates, list)
        or not 1 <= len(gates) <= 8
    ):
        raise ArtifactError("invalid_embedding_study_projection")
    captures = {}
    for gate in gates:
        if (
            not isinstance(gate, dict)
            or gate.keys() != {"id", *_ARMS}
            or not _matches(_LABEL, gate["id"])
            or gate["id"] in captures
        ):
            raise ArtifactError("invalid_embedding_study_gate")
        by_arm = {}
        for arm in _ARMS:
            case = gate[arm]
            if (
                not isinstance(case, dict)
                or case.keys() != {"runId", "turns", "capture"}
                or not _matches(_LABEL, case["runId"])
                or not isinstance(case["turns"], list)
                or not 1 <= len(case["turns"]) <= 20
            ):
                raise ArtifactError("invalid_embedding_study_arm")
            _read_capture(case["capture"])
            by_arm[arm] = case["capture"]
        baseline, candidate = by_arm["baseline"], by_arm["candidate"]
        if (
            baseline["binding"] != candidate["binding"]
            or baseline["reference"] != candidate["reference"]
        ):
            raise ArtifactError("embedding_study_instrument_mismatch")
        captures[gate["id"]] = by_arm
    return captures


def select_study_embedding_capture(value: Any, expected_fingerprint: str, gate: str, arm: str) -> dict:
    captures = _projection_captures(value, expected_fingerprint)
    if gate not in captures or arm not in _ARMS:
        raise ArtifactError("unknown_embedding_study_capture")
    return captures[gate][arm]


def assemble_study_embedding_evidence(value: Any, expected_fingerprint: str) -> dict:
    """Verify all receipts against a pinned capture projection offline."""
    if not isinstance(value, dict) or value.keys() != {"projection", "receipts"}:
        raise ArtifactError("invalid_embedding_study_assembly")
    captures = _projection_captures(value["projection"], expected_fingerprint)
    receipts = value["receipts"]
    if not isinstance(receipts, dict) or receipts.keys() != captures.keys():
        raise ArtifactError("embedding_study_receipt_coverage")
    for gate, by_arm in captures.items():
        submitted = receipts[gate]
        if not isinstance(submitted, dict) or submitted.keys() != set(_ARMS):
            raise ArtifactError("embedding_study_receipt_coverage")
        for arm, capture in by_arm.items():
            try:
                embedding_cosine_from_receipt(
                    capture["output"], capture["reference"], capture["binding"], submitted[arm]
                )
            except SemanticEvidenceError as exc:
                raise ArtifactError(str(exc)) from exc
    return receipts
