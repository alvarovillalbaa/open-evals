"""Verify reviewed training splits before exporting method-specific JSONL."""

from __future__ import annotations

import json
from collections.abc import Callable
from hashlib import sha256
from typing import Any, Literal
from unicodedata import normalize

from open_evals_engine.artifacts import (
    PLAN_BYTES,
    RECORD_BYTES,
    ArtifactError,
    _fields,
    _fingerprint,
    _identifier,
    encode_artifact,
    validate_json,
)
from open_evals_engine.dataset_revision_artifact import (
    REQUEST_SCHEMA as REVISION_REQUEST_SCHEMA,
)
from open_evals_engine.dataset_revision_artifact import prepare_dataset_revision

PREPARE_BYTES = 3 * PLAN_BYTES + 65536
VERIFY_BYTES = PREPARE_BYTES + RECORD_BYTES + 1024
_SPLITS = ("train", "validation", "holdout")
_FORMATS = ("trl-conversational-v1", "openai-dpo-v1")
TrainingMethod = Literal["sft", "dpo"]


def _message_content(value: Any, method: TrainingMethod) -> str:
    if value is None or isinstance(value, str) and not value.strip():
        raise ArtifactError(f"{method}_input_and_reference_required")
    return value if isinstance(value, str) else encode_artifact(value).decode("utf-8")


def _training_example(
    prompt: str,
    reference: Any,
    system_prompt: str | None,
    method: TrainingMethod,
    output_format: str | None,
) -> dict[str, Any]:
    messages = [{"role": "system", "content": system_prompt}] if system_prompt else []
    messages.append({"role": "user", "content": prompt})
    if method == "sft":
        messages.append(
            {"role": "assistant", "content": _message_content(reference, method)}
        )
        return {"messages": messages}
    if not isinstance(reference, dict) or set(reference) != {"chosen", "rejected"}:
        raise ArtifactError("dpo_invalid_preference_pair")
    chosen = _message_content(reference["chosen"], method)
    rejected = _message_content(reference["rejected"], method)
    if chosen == rejected:
        raise ArtifactError("dpo_identical_responses")
    preferred = [{"role": "assistant", "content": chosen}]
    nonpreferred = [{"role": "assistant", "content": rejected}]
    if output_format == "openai-dpo-v1":
        return {
            "input": {"messages": messages},
            "preferred_output": preferred,
            "non_preferred_output": nonpreferred,
        }
    return {"prompt": messages, "chosen": preferred, "rejected": nonpreferred}


def prepare_training_data(
    value: Any, *, method: TrainingMethod, record_limit: int
) -> dict[str, Any]:
    fields = {"schema", "target_id", "system_prompt", "minimum_rows", "splits"}
    if method == "dpo":
        fields.add("format")
    request = _fields(value, fields, fields)
    if request["schema"] != f"open-evals-{method}-data-request-v1":
        raise ArtifactError(f"unsupported_{method}_data_request")
    output_format = request.get("format")
    if method == "dpo" and output_format not in _FORMATS:
        raise ArtifactError("invalid_dpo_format")
    target_id = _identifier(request["target_id"])
    system_prompt = request["system_prompt"]
    if system_prompt is not None and (
        not isinstance(system_prompt, str) or not system_prompt.strip()
    ):
        raise ArtifactError(f"invalid_{method}_system_prompt")
    try:
        validate_json(request)
    except UnicodeError as exc:
        raise ArtifactError(f"invalid_{method}_data_text") from exc
    if len(encode_artifact(request)) > PREPARE_BYTES:
        raise ArtifactError("artifact_too_large")
    prompt_pin = _fingerprint(system_prompt)
    split_names = set(_SPLITS)
    minima = _fields(request["minimum_rows"], split_names, split_names)
    if any(type(count) is not int or count < 1 for count in minima.values()):
        raise ArtifactError(f"invalid_{method}_split_minimum")
    sources = _fields(request["splits"], split_names, split_names)
    row_ids: set[str] = set()
    prompts: set[str] = set()
    groups: dict[str, str] = {}
    splits = {}
    exported_bytes = 0
    role_prefix = "fine_tuning" if method == "sft" else "preference"
    for split in _SPLITS:
        source_fields = {"request", "expected_fingerprint"}
        source = _fields(sources[split], source_fields, source_fields)
        revision_request = source["request"]
        if (
            not isinstance(revision_request, dict)
            or revision_request.get("schema") != REVISION_REQUEST_SCHEMA
            or revision_request.get("role") != f"{role_prefix}_{split}"
        ):
            raise ArtifactError(f"{method}_split_revision_role_mismatch")
        revision = prepare_dataset_revision(
            revision_request, require_explicit_reference=True
        )
        if source["expected_fingerprint"] != revision["fingerprint"]:
            raise ArtifactError(f"{method}_split_revision_pin_mismatch")
        plan = revision["plan"]
        if method == "dpo" and plan["prompt_package_checksum"] != prompt_pin:
            raise ArtifactError("dpo_split_system_prompt_pin_mismatch")
        if plan["row_count"] < minima[split]:
            raise ArtifactError(f"{method}_split_below_minimum")
        lines = []
        for line in revision["rows_jsonl"].removesuffix("\n").split("\n"):
            row = json.loads(line)
            row_id = _identifier(row["metadata"]["row_id"])
            group_id = _identifier(row["metadata"].get("source_group"))
            if row_id in row_ids:
                raise ArtifactError(f"{method}_duplicate_row_id")
            if groups.setdefault(group_id, split) != split:
                raise ArtifactError(f"{method}_source_group_crosses_splits")
            if row["context"] is not None or row["history"] or row["trace"]:
                raise ArtifactError(f"{method}_requires_single_turn_examples")
            prompt = _message_content(row["input"], method)
            example = _training_example(
                prompt, row["expected"], system_prompt, method, output_format
            )
            comparable_prompt = " ".join(normalize("NFC", prompt).split())
            if comparable_prompt in prompts:
                raise ArtifactError(f"{method}_duplicate_input")
            row_ids.add(row_id)
            prompts.add(comparable_prompt)
            if split != "holdout":
                exported = encode_artifact(example) + b"\n"
                exported_bytes += len(exported)
                if exported_bytes > record_limit:
                    raise ArtifactError(f"{method}_record_too_large")
                lines.append(exported)
        splits[split] = {
            "revision_fingerprint": revision["fingerprint"],
            "row_count": plan["row_count"],
        }
        if split != "holdout":
            raw = b"".join(lines)
            splits[split].update(
                jsonl=raw.decode("utf-8"), sha256=sha256(raw).hexdigest()
            )
    body = {
        "schema": f"open-evals-{method}-data-v1",
        "target_id": target_id,
        "system_prompt_fingerprint": prompt_pin,
        "minimum_rows": minima,
        "splits": splits,
    }
    if output_format is not None:
        body["format"] = output_format
    if len(encode_artifact(body)) > record_limit:
        raise ArtifactError(f"{method}_record_too_large")
    return {**body, "fingerprint": _fingerprint(body)}


def verify_training_data(
    value: Any, *, method: TrainingMethod, prepare: Callable[[Any], dict[str, Any]]
) -> dict[str, Any]:
    keys = {"request", "record", "expected_fingerprint"}
    payload = _fields(value, keys, keys)
    result = prepare(payload["request"])
    if payload["expected_fingerprint"] != result["fingerprint"]:
        raise ArtifactError(f"{method}_data_pin_mismatch")
    try:
        validate_json(payload["record"])
    except UnicodeError as exc:
        raise ArtifactError(f"invalid_{method}_data_text") from exc
    if encode_artifact(payload["record"]) != encode_artifact(result):
        raise ArtifactError(f"{method}_data_replay_mismatch")
    return {"verified": True, "fingerprint": result["fingerprint"]}
